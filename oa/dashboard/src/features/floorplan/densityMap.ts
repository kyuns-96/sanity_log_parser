/**
 * High-resolution Floorplan Cell Density Map engine.
 *
 * Computes real spatial std-cell utilization directly from loaded `DAFPCELL`
 * high-res coverage rasters using an exact sliding-window integral image masked
 * strictly to occupied std-cell pixels (preserving the true cell footprint/outline
 * with smooth thermal coloring and zero bleed into empty space), falling back
 * cleanly to `scene.density_grid` when no cell pack is present.
 */

import type { FloorplanMetricsData, FloorplanPpaContext, FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'
import {
  DRIVE_CROSS_QUADRANTS,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  DRIVE_POWER_VERDICT_META,
  computeDriveModuleRankings,
  computeDriveStrengthMap as computeDriveStrengthMapEngine,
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
import {
  computeHeatmapGridDims,
  computeMaskedRasterDims,
  computePhysicalSatHalfPx,
  forEachMaskedDieRasterPixel,
  forEachUpsampledCoarsePixel,
  rasterizeUpsampledCoarseToDataUrl,
  renderRgbaCanvasToDataUrl,
  sampleCoarseBilinearChannels,
  sampleColorRamp,
  sampleColorRampInto,
} from './heatmapRasterCommon'

export {
  DRIVE_CROSS_QUADRANTS,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  DRIVE_POWER_VERDICT_META,
  computeDriveModuleRankings,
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
}

export type VtDensityKey = 'lvt' | 'rvt' | 'hvt'
export type VtDetailKey = 'lvt' | 'lvt_llp' | 'rvt' | 'rvt_llp' | 'hvt' | 'hvt_llp'
export type VtFocusClass = 'all' | VtDetailKey
export type DensityMapMode = 'off' | 'cell_fc' | 'vt_ratio' | 'drive_strength' | 'routing_density' | 'power_density' | 'ppa_area_delta' | 'ppa_power_delta'
export type VtFilterMode = 'all' | 'near' | 'over'

export const DEFAULT_VT_TARGET_LVT_PCT = 25
export const VT_NEAR_TARGET_RATIO = 0.8

export const VT_DETAIL_CLASSES: readonly {
  key: VtDetailKey
  label: string
  shortLabel: string
  family: VtDensityKey
  isLlp: boolean
  color: string
  rgb: readonly [number, number, number]
}[] = [
  { key: 'lvt', label: 'LVT', shortLabel: 'LVT', family: 'lvt', isLlp: false, color: '#ea580c', rgb: [234, 88, 12] },
  { key: 'lvt_llp', label: 'LVT_LLP', shortLabel: 'L·LLP', family: 'lvt', isLlp: true, color: '#eab308', rgb: [234, 179, 8] },
  { key: 'rvt', label: 'RVT', shortLabel: 'RVT', family: 'rvt', isLlp: false, color: '#2563eb', rgb: [37, 99, 235] },
  { key: 'rvt_llp', label: 'RVT_LLP', shortLabel: 'R·LLP', family: 'rvt', isLlp: true, color: '#06b6d4', rgb: [6, 182, 212] },
  { key: 'hvt', label: 'HVT', shortLabel: 'HVT', family: 'hvt', isLlp: false, color: '#15803d', rgb: [21, 128, 61] },
  { key: 'hvt_llp', label: 'HVT_LLP', shortLabel: 'H·LLP', family: 'hvt', isLlp: true, color: '#84cc16', rgb: [132, 204, 22] },
]

export const VT_DETAIL_CLASS_MAP: Record<VtDetailKey, (typeof VT_DETAIL_CLASSES)[number]> = {
  lvt: VT_DETAIL_CLASSES[0],
  lvt_llp: VT_DETAIL_CLASSES[1],
  rvt: VT_DETAIL_CLASSES[2],
  rvt_llp: VT_DETAIL_CLASSES[3],
  hvt: VT_DETAIL_CLASSES[4],
  hvt_llp: VT_DETAIL_CLASSES[5],
}

export function isVtLvtFocus(focus: VtFocusClass): boolean {
  return focus === 'all' || focus === 'lvt' || focus === 'lvt_llp'
}

export interface VtTargetThresholds {
  targetPct: number
  nearPct: number
  hiPct: number
  isCustomTarget: boolean
}

export function formatVtPct(pct: number): string {
  const rounded = Math.round(pct * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function computeVtTargetThresholds(rawTargetPct?: number | null): VtTargetThresholds {
  const isCustom =
    typeof rawTargetPct === 'number'
    && Number.isFinite(rawTargetPct)
    && rawTargetPct >= 0.1
    && rawTargetPct <= 100
  const targetPct = isCustom ? Math.round(rawTargetPct * 10) / 10 : DEFAULT_VT_TARGET_LVT_PCT
  const nearPct = Math.round(targetPct * VT_NEAR_TARGET_RATIO * 10) / 10
  const hiPct = Math.min(100, Math.round(targetPct * 1.6 * 10) / 10)
  return { targetPct, nearPct, hiPct, isCustomTarget: isCustom }
}

const SINGLE_VT_RAMPS: Record<'rvt' | 'rvt_llp' | 'hvt' | 'hvt_llp', {
  stops: [number, number, number, number][]
  gradientCss: string
}> = {
  rvt: {
    stops: [
      [0.0, 219, 234, 254], // blue-100
      [0.35, 96, 165, 250], // blue-400
      [0.7, 37, 99, 235],   // blue-600
      [1.0, 30, 58, 138],   // blue-900
    ],
    gradientCss: 'linear-gradient(90deg, #dbeafe 0%, #60a5fa 35%, #2563eb 70%, #1e3a8a 100%)',
  },
  rvt_llp: {
    stops: [
      [0.0, 207, 250, 254], // cyan-100
      [0.35, 34, 211, 238], // cyan-400
      [0.7, 6, 182, 212],   // cyan-500
      [1.0, 21, 94, 117],   // cyan-800
    ],
    gradientCss: 'linear-gradient(90deg, #cffafe 0%, #22d3ee 35%, #06b6d4 70%, #155e75 100%)',
  },
  hvt: {
    stops: [
      [0.0, 220, 252, 231], // green-100
      [0.35, 74, 222, 128], // green-400
      [0.7, 21, 128, 61],   // green-700
      [1.0, 20, 83, 45],    // green-900
    ],
    gradientCss: 'linear-gradient(90deg, #dcfce7 0%, #4ade80 35%, #15803d 70%, #14532d 100%)',
  },
  hvt_llp: {
    stops: [
      [0.0, 236, 252, 203], // lime-100
      [0.35, 163, 230, 53], // lime-400
      [0.7, 101, 163, 13],  // lime-600
      [1.0, 54, 83, 20],    // lime-900
    ],
    gradientCss: 'linear-gradient(90deg, #ecfccb 0%, #a3e635 35%, #65a30d 70%, #365314 100%)',
  },
}

const VT_LVT_LLP_OVER_STOPS: [number, number, number, number][] = [
  [0.0, 250, 204, 21],  // yellow-400 (#facc15)
  [0.45, 245, 158, 11], // amber-500 (#f59e0b)
  [1.0, 180, 83, 9],    // amber-700 (#b45309)
]

export interface VtLegendSpec {
  gradientCss: string
  stops: [number, number, number, number][]
  targetStopPct: number | null
  ticks: { label: string; isTarget?: boolean }[]
}

export function buildVtLegendSpec(
  rawTargetPct?: number | null,
  splitLlp = false,
  focusClass: VtFocusClass = 'all',
  hiPctOverride?: number | null,
): VtLegendSpec {
  const { targetPct, nearPct, hiPct } = computeVtTargetThresholds(rawTargetPct)
  const effectiveHiPct =
    typeof hiPctOverride === 'number' && Number.isFinite(hiPctOverride) && hiPctOverride > targetPct
      ? Math.min(100, Math.round(hiPctOverride * 10) / 10)
      : hiPct
  const hiLabel = effectiveHiPct <= targetPct ? `${formatVtPct(targetPct)}%` : `${formatVtPct(effectiveHiPct)}%+`
  if (splitLlp && focusClass !== 'all') {
    if (focusClass === 'lvt') {
      return {
        gradientCss: 'linear-gradient(90deg, #e2e8f0 0%, #fde047 36%, #f59e0b 52%, #f97316 58%, #ef4444 80%, #b91c1c 100%)',
        stops: [
          [0.0, 226, 232, 240],
          [0.36, 253, 224, 71],
          [0.52, 245, 158, 11],
          [0.58, 249, 115, 22],
          [0.8, 239, 68, 68],
          [1.0, 185, 28, 28],
        ],
        targetStopPct: 58,
        ticks: [
          { label: '0%' },
          { label: `근접 ${formatVtPct(nearPct)}%` },
          { label: `목표 ${formatVtPct(targetPct)}%`, isTarget: true },
          { label: hiLabel },
        ],
      }
    }
    if (focusClass === 'lvt_llp') {
      return {
        gradientCss: 'linear-gradient(90deg, #e2e8f0 0%, #fef08a 36%, #facc15 58%, #f59e0b 80%, #b45309 100%)',
        stops: [
          [0.0, 226, 232, 240],
          [0.36, 254, 240, 138],
          [0.58, 250, 204, 21],
          [0.8, 245, 158, 11],
          [1.0, 180, 83, 9],
        ],
        targetStopPct: 58,
        ticks: [
          { label: '0%' },
          { label: `근접 ${formatVtPct(nearPct)}%` },
          { label: `목표 ${formatVtPct(targetPct)}%`, isTarget: true },
          { label: hiLabel },
        ],
      }
    }
    const spec = SINGLE_VT_RAMPS[focusClass]
    return {
      gradientCss: spec.gradientCss,
      stops: spec.stops,
      targetStopPct: null,
      ticks: [
        { label: '0%' },
        { label: '20%' },
        { label: '40%' },
        { label: '60%' },
        { label: '80%+' },
      ],
    }
  }
  return {
    gradientCss:
      'linear-gradient(90deg, #16a34a 0%, #0891b2 14%, #2563eb 28%, #fde047 42%, #f59e0b 58%, #f97316 64%, #ef4444 82%, #b91c1c 100%)',
    stops: VT_UNIFIED_LEGEND_STOPS,
    targetStopPct: 64,
    ticks: [
      { label: 'HVT' },
      { label: 'RVT' },
      { label: `근접 ${formatVtPct(nearPct)}%` },
      { label: `목표 ${formatVtPct(targetPct)}%`, isTarget: true },
      { label: hiLabel },
    ],
  }
}

export function normalizeDensityMapMode(raw: unknown): DensityMapMode {
  if (
    raw === 'cell_fc' || raw === 'routing_density' || raw === 'vt_ratio' || raw === 'drive_strength'
    || raw === 'power_density' || raw === 'ppa_area_delta' || raw === 'ppa_power_delta'
  ) {
    return raw
  }
  if (raw === 'vt_lvt' || raw === 'vt_rvt' || raw === 'vt_hvt') {
    return 'vt_ratio'
  }
  return 'off'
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
  [0.0, 29, 78, 216],   // deep blue
  [0.25, 6, 182, 212],  // cyan
  [0.50, 16, 185, 129], // green
  [0.70, 250, 204, 21], // yellow
  [0.85, 249, 115, 22], // orange
  [1.0, 220, 38, 38],   // red
]

/** Cool HVT (green) -> RVT (blue) spectrum for safe below-target std-cell regions. */
const VT_COOL_STOPS: [number, number, number, number][] = [
  [0.0, 22, 163, 74],   // HVT green (#16a34a)
  [0.5, 8, 145, 178],   // HVT+RVT teal (#0891b2)
  [1.0, 37, 99, 235],   // RVT blue (#2563eb)
]

/** Near-target LVT ramp (yellow -> amber) emphasizing regions approaching the block's Target LVT. */
const VT_LVT_NEAR_STOPS: [number, number, number, number][] = [
  [0.0, 253, 224, 71],  // yellow-300 (#fde047)
  [0.5, 250, 204, 21],  // yellow-400 (#facc15)
  [1.0, 245, 158, 11],  // amber-500 (#f59e0b)
]

/** Over-target LVT ramp (vivid orange -> red -> crimson) emphasizing regions meeting/exceeding Target LVT. */
const VT_LVT_OVER_STOPS: [number, number, number, number][] = [
  [0.0, 249, 115, 22],  // orange-500 (#f97316)
  [0.45, 239, 68, 68],  // red-500 (#ef4444)
  [1.0, 185, 28, 28],   // red-700 (#b91c1c)
]

/** Unified Vth legend ramp (cool HVT/RVT context -> near-target yellow/amber -> over-target orange/red/crimson). */
const VT_UNIFIED_LEGEND_STOPS: [number, number, number, number][] = [
  [0.0, 22, 163, 74],   // HVT green
  [0.14, 8, 145, 178],  // teal
  [0.28, 37, 99, 235],  // RVT blue
  [0.42, 253, 224, 71], // Near-target yellow
  [0.58, 245, 158, 11], // Near-target amber
  [0.64, 249, 115, 22], // Target orange
  [0.82, 239, 68, 68],  // Over-target red
  [1.0, 185, 28, 28],   // High over-target deep crimson
]

const ROUTING_DENSITY_STOPS: [number, number, number, number][] = [
  [0.0, 29, 78, 216],   // deep blue
  [0.25, 6, 182, 212],  // cyan
  [0.50, 16, 185, 129], // green
  [0.72, 250, 204, 21], // yellow
  [0.88, 249, 115, 22], // orange
  [0.96, 220, 38, 38],  // red
  [1.0, 192, 38, 211],  // magenta (>100% overflow)
]

export const DENSITY_MAP_META: Record<DensityMapMode, DensityMapMeta> = {
  off: {
    mode: 'off',
    label: '끄기 (전체 셀 윤곽만)',
    shortLabel: '끔',
    ticks: [],
    gradientCss: '',
    stops: [],
    hotspotThresholdPct: 85,
    hotspotLabel: '고밀도(>85%)',
    readoutLabel: '밀도',
  },
  cell_fc: {
    mode: 'cell_fc',
    label: 'Cell Density',
    shortLabel: 'Cell Density',
    ticks: ['0%', '25%', '50%', '70%', '85%', '100%'],
    gradientCss: 'linear-gradient(90deg, #1d4ed8 0%, #06b6d4 25%, #10b981 50%, #facc15 70%, #f97316 85%, #dc2626 100%)',
    stops: CELL_DENSITY_STOPS,
    hotspotThresholdPct: 85,
    hotspotLabel: '고밀도(>85%)',
    readoutLabel: '밀도',
  },
  vt_ratio: {
    mode: 'vt_ratio',
    label: 'Vth Heatmap (LVT · RVT · HVT)',
    shortLabel: 'Vth (LVT)',
    ticks: ['HVT', 'RVT', '근접 20%', '목표 25%', '40%+'],
    gradientCss: 'linear-gradient(90deg, #16a34a 0%, #0891b2 14%, #2563eb 28%, #fde047 42%, #f59e0b 58%, #f97316 64%, #ef4444 82%, #b91c1c 100%)',
    stops: VT_UNIFIED_LEGEND_STOPS,
    hotspotThresholdPct: DEFAULT_VT_TARGET_LVT_PCT,
    hotspotLabel: '목표 초과',
    readoutLabel: 'Vth',
  },
  drive_strength: {
    mode: 'drive_strength',
    label: 'Drive 전력밀도 (고구동 D4+/D8+ 집중 분석)',
    shortLabel: '고구동 전력밀도',
    ticks: DRIVE_FOCUS_META.all.ticks,
    gradientCss: DRIVE_FOCUS_META.all.gradientCss,
    stops: DRIVE_FOCUS_META.all.stops,
    hotspotThresholdPct: DRIVE_FOCUS_META.all.defaultHotspotPct,
    hotspotLabel: '고밀도 ≥16%',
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
    hotspotLabel: '혼잡(≥85%)',
    readoutLabel: '배선',
  },
  power_density: {
    mode: 'power_density',
    label: 'Power Density (mW / 계층)',
    shortLabel: 'Power Density',
    ticks: ['Low', '25%', '50%', '75%', 'Peak'],
    gradientCss: 'linear-gradient(90deg, #0ea5e9 0%, #22c55e 30%, #facc15 60%, #f97316 82%, #dc2626 100%)',
    stops: CELL_DENSITY_STOPS,
    hotspotThresholdPct: 75,
    hotspotLabel: '고전력(≥75%)',
    readoutLabel: '전력',
  },
  ppa_area_delta: {
    mode: 'ppa_area_delta',
    label: 'PPA Area Δ% (기준 대비)',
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
    hotspotLabel: '증가(≥+10%)',
    readoutLabel: 'Area Δ',
  },
  ppa_power_delta: {
    mode: 'ppa_power_delta',
    label: 'PPA Power Δ% (기준 대비)',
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
    hotspotLabel: '증가(≥+10%)',
    readoutLabel: 'Power Δ',
  },
}

export interface VtBreakdownSummary {
  /** Per-bin combined family area fractions [0, 1] (regular + LLP) on a strict std-cell-only basis. */
  lvtGrid: Float32Array
  rvtGrid: Float32Array
  hvtGrid: Float32Array
  /** Per-bin mutually-exclusive 6-class area fractions [0, 1] (regular vs LLP). */
  lvtRegGrid: Float32Array
  lvtLlpGrid: Float32Array
  rvtRegGrid: Float32Array
  rvtLlpGrid: Float32Array
  hvtRegGrid: Float32Array
  hvtLlpGrid: Float32Array
  meanLvtPct: number
  meanRvtPct: number
  meanHvtPct: number
  meanLvtRegPct: number
  meanLvtLlpPct: number
  meanRvtRegPct: number
  meanRvtLlpPct: number
  meanHvtRegPct: number
  meanHvtLlpPct: number
  targetLvtPct: number
  nearLvtPct: number
  hiLvtPct: number
  isCustomTarget: boolean
  filterMode: VtFilterMode
  splitLlp: boolean
  focusClass: VtFocusClass
  hasLlpData: boolean
  focusPeakPct: number
  focusMeanPct: number
  nearBins: number
  overBins: number
  /** Square physical pixel size in µm when sourced from `DAFPCELL` v3 `vt_raster`. */
  vtRasterPixelUm?: number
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
  source: 'cell_pack' | 'cell_pack_vt_raster' | 'cell_pack_drive_raster' | 'density_grid' | 'def_vt_grid' | 'def_drive_grid' | 'csv_hierarchy'
  /** Square physical pixel size in µm when sourced from a high-res `DAFPCELL` raster. */
  rasterPixelUm?: number
  vtBreakdown?: VtBreakdownSummary
  driveBreakdown?: DriveBreakdownSummary
}

function parseFinitePct(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, n))
}

function pickVthDetailPct(
  vth: Record<string, string | number | null | undefined> | null | undefined,
  vtKey: VtDetailKey,
): number | null {
  if (!vth) return null
  if (vtKey === 'lvt') return parseFinitePct(vth.vt_lvt_pct)
  if (vtKey === 'lvt_llp') return parseFinitePct(vth.vt_lvt_llp_pct)
  if (vtKey === 'rvt') return parseFinitePct(vth.vt_rvt_pct)
  if (vtKey === 'rvt_llp') return parseFinitePct(vth.vt_rvt_llp_pct)
  if (vtKey === 'hvt') return parseFinitePct(vth.vt_hvt_pct)
  return parseFinitePct(vth.vt_hvt_llp_pct)
}

const ALL_VT_DETAIL_KEYS: readonly VtDetailKey[] = ['lvt', 'lvt_llp', 'rvt', 'rvt_llp', 'hvt', 'hvt_llp']

export function hasVtHeatmapData(
  scene: FloorplanScene | null | undefined,
  metrics?: FloorplanMetricsData | null,
  cellPackStore?: CellPackStore | null,
): boolean {
  if (cellPackStore?.hasVtRaster) return true
  if (scene) {
    const g = scene.density_grid_size
    const grids = scene.vt_density_grids
    if (g > 0 && grids) {
      const expected = g * g
      for (const k of ALL_VT_DETAIL_KEYS) {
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
    for (const k of ALL_VT_DETAIL_KEYS) {
      if (pickVthDetailPct(metrics.root?.vth, k) !== null) return true
      for (const inst of metrics.instances || []) {
        if (pickVthDetailPct(inst.vth, k) !== null) return true
      }
    }
  }
  return false
}

type DriveTriplet = readonly [number, number, number] // [sub1x, d1_d3, d4_plus] fractions in [0, 1]

const DRIVE_SUB1X_BIN_KEYS = ['D0P5', 'D0P7'] as const
const DRIVE_D1_D3_BIN_KEYS = ['D1', 'D2', 'D3'] as const
const DRIVE_D4_PLUS_BIN_KEYS = ['D4', 'D5', 'D6', 'D7', 'D8', 'D10', 'D12', 'D14', 'D16'] as const

function sumDriveBinsPct(
  bins: Record<string, string | number> | null | undefined,
  keys: readonly string[],
): number | null {
  if (!bins) return null
  let total = 0
  let found = false
  for (const k of keys) {
    const v = parseFinitePct(bins[k])
    if (v !== null) {
      total += v
      found = true
    }
  }
  return found ? Math.max(0, Math.min(100, total)) : null
}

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

function normalizeHierPath(raw: string | null | undefined): string {
  return String(raw || '').replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
}

function buildCsvHierarchyIndex<T>(
  metrics: FloorplanMetricsData | null | undefined,
  extractValue: (inst: FloorplanMetricsData['instances'][number]) => T | null,
  rootValue: T | null,
  samplePaths?: readonly string[],
  designName?: string,
): { lookup: (rawPath: string) => T | null; lookupStrict: (rawPath: string) => T | null; hasAny: boolean; mapSize: number } {
  const exactMap = new Map<string, T>()
  const lowerMap = new Map<string, T>()
  const instances = metrics?.instances || []

  let rootPrefix = normalizeHierPath(metrics?.root_path)
  if (!rootPrefix) {
    const rootInst = instances.find(inst => inst.depth === 0 && normalizeHierPath(inst.path))
    if (rootInst) rootPrefix = normalizeHierPath(rootInst.path)
  }

  const register = (key: string, val: T) => {
    if (!key) return
    if (!exactMap.has(key)) exactMap.set(key, val)
    const lower = key.toLowerCase()
    if (!lowerMap.has(lower)) lowerMap.set(lower, val)
  }

  for (const inst of instances) {
    const val = extractValue(inst)
    if (!val) continue
    const clean = normalizeHierPath(inst.path)
    if (!clean) continue
    if (inst.depth === 0 && clean === rootPrefix) continue
    if (rootPrefix && clean.startsWith(`${rootPrefix}/`)) {
      const stripped = clean.slice(rootPrefix.length + 1)
      if (stripped) register(stripped, val)
    }
    register(clean, val)
  }

  const lookupInMaps = (rawPath: string, prefix = ''): T | null => {
    const clean = normalizeHierPath(rawPath)
    if (!clean || clean === '(top)') return null
    const target = prefix ? `${prefix}/${clean}` : clean
    const minLen = prefix ? prefix.length + 1 : 0

    const exact = exactMap.get(target)
    if (exact !== undefined) return exact
    let cur = target
    while (cur.includes('/')) {
      const idx = cur.lastIndexOf('/')
      if (idx <= minLen) break
      cur = cur.slice(0, idx)
      const hit = exactMap.get(cur)
      if (hit !== undefined) return hit
    }

    const lowerTarget = target.toLowerCase()
    const lowerExact = lowerMap.get(lowerTarget)
    if (lowerExact !== undefined) return lowerExact
    let lowerCur = lowerTarget
    while (lowerCur.includes('/')) {
      const idx = lowerCur.lastIndexOf('/')
      if (idx <= minLen) break
      lowerCur = lowerCur.slice(0, idx)
      const hit = lowerMap.get(lowerCur)
      if (hit !== undefined) return hit
    }
    return null
  }

  let activePrefix = ''
  if (exactMap.size > 0 && samplePaths && samplePaths.length > 0) {
    const validSamples: string[] = []
    const seenSamples = new Set<string>()
    for (const raw of samplePaths) {
      const clean = normalizeHierPath(raw)
      if (!clean || clean === '(top)' || seenSamples.has(clean)) continue
      seenSamples.add(clean)
      validSamples.push(clean)
      if (validSamples.length >= 256) break
    }
    if (validSamples.length > 0) {
      let directHits = 0
      for (const s of validSamples) {
        if (lookupInMaps(s) !== null) directHits += 1
      }
      if (directHits === 0) {
        // Reconcile parent-scope CSV or legacy root-prefixed paths (e.g. `top/u_blk/u_core` vs DEF `u_core`)
        const candidatePrefixes = new Set<string>()
        for (const k of exactMap.keys()) {
          const s1 = k.indexOf('/')
          if (s1 > 0) {
            candidatePrefixes.add(k.slice(0, s1))
            const s2 = k.indexOf('/', s1 + 1)
            if (s2 > s1 + 1) candidatePrefixes.add(k.slice(0, s2))
          }
        }
        const designLower = normalizeHierPath(designName).toLowerCase()
        let bestPrefix = ''
        let bestHits = 0
        let bestMatchesDesign = false
        let tieCount = 0
        for (const pref of candidatePrefixes) {
          let hits = 0
          for (const s of validSamples) {
            if (lookupInMaps(s, pref) !== null) hits += 1
          }
          if (hits === 0) continue
          const leafLower = (pref.includes('/') ? pref.slice(pref.lastIndexOf('/') + 1) : pref).toLowerCase()
          const matchesDesign = Boolean(designLower && leafLower === designLower)
          if (
            hits > bestHits
            || (hits === bestHits && matchesDesign && !bestMatchesDesign)
          ) {
            bestPrefix = pref
            bestHits = hits
            bestMatchesDesign = matchesDesign
            tieCount = 1
          } else if (hits === bestHits && matchesDesign === bestMatchesDesign) {
            tieCount += 1
          }
        }
        const minNeeded = bestMatchesDesign ? 1 : Math.min(2, validSamples.length)
        if (bestPrefix && bestHits >= minNeeded && (bestMatchesDesign || tieCount === 1)) {
          activePrefix = bestPrefix
        }
      }
    }
  }

  const hasAny = rootValue !== null || exactMap.size > 0
  const lookupStrict = (rawPath: string): T | null => lookupInMaps(rawPath, activePrefix)
  const lookup = (rawPath: string): T | null => lookupStrict(rawPath) ?? rootValue
  return { lookup, lookupStrict, hasAny, mapSize: exactMap.size }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function mapGridValueToRgba(v: number): [number, number, number, number] {
  if (v < 0.03) return [0, 0, 0, 0]
  const [r, g, b] = sampleColorRamp(v, CELL_DENSITY_STOPS)
  const a = Math.round((0.28 + Math.pow(Math.min(1, v), 0.7) * 0.56) * 255)
  return [r, g, b, a]
}

// [lvtReg, rvtReg, hvtReg, lvtLlp, rvtLlp, hvtLlp] mutually-exclusive fractions in [0, 1] (std-cell only area basis)
type VtSixTuple = readonly [number, number, number, number, number, number]

function pickVthSix(
  vth: Record<string, string | number | null | undefined> | null | undefined,
): VtSixTuple | null {
  if (!vth) return null
  const l = pickVthDetailPct(vth, 'lvt')
  const r = pickVthDetailPct(vth, 'rvt')
  const h = pickVthDetailPct(vth, 'hvt')
  const ll = pickVthDetailPct(vth, 'lvt_llp')
  const rl = pickVthDetailPct(vth, 'rvt_llp')
  const hl = pickVthDetailPct(vth, 'hvt_llp')
  if (l === null && r === null && h === null && ll === null && rl === null && hl === null) return null
  return [(l ?? 0) / 100, (r ?? 0) / 100, (h ?? 0) / 100, (ll ?? 0) / 100, (rl ?? 0) / 100, (hl ?? 0) / 100]
}

function buildCsvVtSixLookup(
  metrics: FloorplanMetricsData | null | undefined,
  samplePaths?: readonly string[],
  designName?: string,
): { lookup: (rawPath: string) => VtSixTuple | null; rootSix: VtSixTuple | null; hasAny: boolean; hasLlp: boolean } {
  const rootSix = pickVthSix(metrics?.root?.vth)
  let hasLlp = Boolean(rootSix && (rootSix[3] > 0 || rootSix[4] > 0 || rootSix[5] > 0))
  const idx = buildCsvHierarchyIndex(
    metrics,
    inst => {
      const six = pickVthSix(inst.vth)
      if (six && (six[3] > 0 || six[4] > 0 || six[5] > 0)) hasLlp = true
      return six
    },
    rootSix,
    samplePaths,
    designName,
  )
  return { lookup: idx.lookup, rootSix, hasAny: idx.hasAny, hasLlp }
}

const _vtRampRgbA: [number, number, number] = [0, 0, 0]
const _vtRampRgbB: [number, number, number] = [0, 0, 0]

/**
 * Zero-allocation 3-class or 6-class (LLP-separated) Vth pixel shader anchored to the block's Target LVT ratio.
 * Writes directly into an ImageData RGBA buffer at `byteOff` so real-time target LVT sliding runs smoothly.
 */
function writeVtSixToImageData(
  data: Uint8ClampedArray,
  byteOff: number,
  lvtReg: number,
  rvtReg: number,
  hvtReg: number,
  lvtLlp: number,
  rvtLlp: number,
  hvtLlp: number,
  cellCov: number,
  targetFrac: number,
  nearFrac: number,
  hiFrac: number,
  filterMode: VtFilterMode,
  splitLlp: boolean,
  focusClass: VtFocusClass,
): void {
  const totLvt = lvtReg + lvtLlp > 1 ? 1 : lvtReg + lvtLlp
  const totRvt = rvtReg + rvtLlp > 1 ? 1 : rvtReg + rvtLlp
  const totHvt = hvtReg + hvtLlp > 1 ? 1 : hvtReg + hvtLlp
  if (totLvt + totRvt + totHvt < 0.01) return
  const eps = 1e-6

  // Single-class focus mode when LLP separation is ON
  if (splitLlp && focusClass !== 'all') {
    if (focusClass === 'lvt' || focusClass === 'lvt_llp') {
      const val = focusClass === 'lvt' ? lvtReg : lvtLlp
      const overStops = focusClass === 'lvt' ? VT_LVT_OVER_STOPS : VT_LVT_LLP_OVER_STOPS
      if (val + eps >= targetFrac) {
        const overSpan = Math.max(0.01, hiFrac - targetFrac)
        const overT = hiFrac > targetFrac + eps ? Math.max(0, Math.min(1, (val - targetFrac) / overSpan)) : 1
        sampleColorRampInto(overT, overStops, _vtRampRgbA)
        const alpha = Math.round(cellCov * (0.78 + 0.18 * Math.pow(overT, 0.55)) * 255)
        if (alpha > 0) {
          data[byteOff] = _vtRampRgbA[0]
          data[byteOff + 1] = _vtRampRgbA[1]
          data[byteOff + 2] = _vtRampRgbA[2]
          data[byteOff + 3] = alpha
        }
        return
      }
      if (filterMode === 'over') return
      if (val + eps >= nearFrac) {
        const nearSpan = Math.max(1e-4, targetFrac - nearFrac)
        const nearT = Math.max(0, Math.min(1, (val - nearFrac) / nearSpan))
        sampleColorRampInto(nearT, VT_LVT_NEAR_STOPS, _vtRampRgbA)
        const baseAlpha = filterMode === 'near' ? 0.60 : 0.52
        const alpha = Math.round(cellCov * (baseAlpha + 0.22 * nearT) * 255)
        if (alpha > 0) {
          data[byteOff] = _vtRampRgbA[0]
          data[byteOff + 1] = _vtRampRgbA[1]
          data[byteOff + 2] = _vtRampRgbA[2]
          data[byteOff + 3] = alpha
        }
        return
      }
      if (filterMode === 'near' || val < 0.01) return
      const lowT = Math.max(0, Math.min(1, val / Math.max(1e-4, nearFrac)))
      const alpha = Math.round(cellCov * (0.16 + 0.24 * lowT) * 255)
      if (alpha > 0) {
        if (focusClass === 'lvt') {
          data[byteOff] = Math.round(lerp(203, 253, lowT))
          data[byteOff + 1] = Math.round(lerp(213, 224, lowT))
          data[byteOff + 2] = Math.round(lerp(225, 130, lowT))
        } else {
          data[byteOff] = Math.round(lerp(203, 254, lowT))
          data[byteOff + 1] = Math.round(lerp(213, 240, lowT))
          data[byteOff + 2] = Math.round(lerp(225, 160, lowT))
        }
        data[byteOff + 3] = alpha
      }
      return
    }
    const val =
      focusClass === 'rvt' ? rvtReg
        : focusClass === 'rvt_llp' ? rvtLlp
          : focusClass === 'hvt' ? hvtReg
            : hvtLlp
    if (val < 0.01) return
    const intensity = Math.max(0, Math.min(1, val / 0.80))
    sampleColorRampInto(intensity, SINGLE_VT_RAMPS[focusClass].stops, _vtRampRgbA)
    const alpha = Math.round(cellCov * (0.20 + 0.72 * Math.pow(intensity, 0.55)) * 255)
    if (alpha > 0) {
      data[byteOff] = _vtRampRgbA[0]
      data[byteOff + 1] = _vtRampRgbA[1]
      data[byteOff + 2] = _vtRampRgbA[2]
      data[byteOff + 3] = alpha
    }
    return
  }

  // Unified 6-class mode (`splitLlp === true, focusClass === 'all'`):
  // separates regular LVT (crimson/red) vs LVT_LLP (gold/amber) and RVT/RVT_LLP/HVT/HVT_LLP cool palette
  if (splitLlp) {
    const regShare = totLvt > 1e-4 ? Math.max(0, Math.min(1, lvtReg / totLvt)) : 1
    if (totLvt + eps >= targetFrac) {
      const overSpan = Math.max(0.01, hiFrac - targetFrac)
      const overT = hiFrac > targetFrac + eps ? Math.max(0, Math.min(1, (totLvt - targetFrac) / overSpan)) : 1
      sampleColorRampInto(overT, VT_LVT_OVER_STOPS, _vtRampRgbA)
      sampleColorRampInto(overT, VT_LVT_LLP_OVER_STOPS, _vtRampRgbB)
      const alpha = Math.round(cellCov * (0.78 + 0.18 * Math.pow(overT, 0.55)) * 255)
      if (alpha > 0) {
        data[byteOff] = Math.round(lerp(_vtRampRgbB[0], _vtRampRgbA[0], regShare))
        data[byteOff + 1] = Math.round(lerp(_vtRampRgbB[1], _vtRampRgbA[1], regShare))
        data[byteOff + 2] = Math.round(lerp(_vtRampRgbB[2], _vtRampRgbA[2], regShare))
        data[byteOff + 3] = alpha
      }
      return
    }
    if (filterMode === 'over') return
    if (totLvt + eps >= nearFrac) {
      const nearSpan = Math.max(1e-4, targetFrac - nearFrac)
      const nearT = Math.max(0, Math.min(1, (totLvt - nearFrac) / nearSpan))
      const baseAlpha = filterMode === 'near' ? 0.60 : 0.52
      const alpha = Math.round(cellCov * (baseAlpha + 0.22 * nearT) * 255)
      if (alpha > 0) {
        data[byteOff] = Math.round(lerp(254, 251, regShare))
        data[byteOff + 1] = Math.round(lerp(240, 158, regShare))
        data[byteOff + 2] = Math.round(lerp(138, 42, regShare))
        data[byteOff + 3] = alpha
      }
      return
    }
    if (filterMode === 'near') return
    const coolSum = rvtReg + rvtLlp + hvtReg + hvtLlp
    if (coolSum <= 1e-4) return
    const inv = 1 / coolSum
    const baseR = (rvtReg * 37 + rvtLlp * 6 + hvtReg * 21 + hvtLlp * 132) * inv
    const baseG = (rvtReg * 99 + rvtLlp * 182 + hvtReg * 128 + hvtLlp * 204) * inv
    const baseB = (rvtReg * 235 + rvtLlp * 212 + hvtReg * 61 + hvtLlp * 22) * inv
    const lvtRatio = nearFrac > 1e-4 ? Math.max(0, Math.min(1, totLvt / nearFrac)) : 0
    const warmMix = lvtRatio > 0.25 ? ((lvtRatio - 0.25) / 0.75) * 0.34 : 0
    const alpha = Math.round(cellCov * (0.28 + 0.20 * lvtRatio) * 255)
    if (alpha > 0) {
      data[byteOff] = Math.round(lerp(baseR, 253, warmMix))
      data[byteOff + 1] = Math.round(lerp(baseG, 234, warmMix))
      data[byteOff + 2] = Math.round(lerp(baseB, 138, warmMix))
      data[byteOff + 3] = alpha
    }
    return
  }

  // Default 3-class mode (combined regular + LLP per family):
  if (totLvt + eps >= targetFrac) {
    const overSpan = Math.max(0.01, hiFrac - targetFrac)
    const overT = hiFrac > targetFrac + eps ? Math.max(0, Math.min(1, (totLvt - targetFrac) / overSpan)) : 1
    sampleColorRampInto(overT, VT_LVT_OVER_STOPS, _vtRampRgbA)
    const alpha = Math.round(cellCov * (0.78 + 0.18 * Math.pow(overT, 0.55)) * 255)
    if (alpha > 0) {
      data[byteOff] = _vtRampRgbA[0]
      data[byteOff + 1] = _vtRampRgbA[1]
      data[byteOff + 2] = _vtRampRgbA[2]
      data[byteOff + 3] = alpha
    }
    return
  }

  if (filterMode === 'over') return

  if (totLvt + eps >= nearFrac) {
    const nearSpan = Math.max(1e-4, targetFrac - nearFrac)
    const nearT = Math.max(0, Math.min(1, (totLvt - nearFrac) / nearSpan))
    sampleColorRampInto(nearT, VT_LVT_NEAR_STOPS, _vtRampRgbA)
    const baseAlpha = filterMode === 'near' ? 0.60 : 0.52
    const alpha = Math.round(cellCov * (baseAlpha + 0.22 * nearT) * 255)
    if (alpha > 0) {
      data[byteOff] = _vtRampRgbA[0]
      data[byteOff + 1] = _vtRampRgbA[1]
      data[byteOff + 2] = _vtRampRgbA[2]
      data[byteOff + 3] = alpha
    }
    return
  }

  if (filterMode === 'near') return

  const nonLvt = totRvt + totHvt
  const rvtShare = nonLvt > 1e-4 ? Math.max(0, Math.min(1, totRvt / nonLvt)) : 0.5
  sampleColorRampInto(rvtShare, VT_COOL_STOPS, _vtRampRgbA)
  const lvtRatio = nearFrac > 1e-4 ? Math.max(0, Math.min(1, totLvt / nearFrac)) : 0
  const warmMix = lvtRatio > 0.25 ? ((lvtRatio - 0.25) / 0.75) * 0.34 : 0
  const alpha = Math.round(cellCov * (0.26 + 0.22 * lvtRatio) * 255)
  if (alpha > 0) {
    data[byteOff] = Math.round(lerp(_vtRampRgbA[0], 253, warmMix))
    data[byteOff + 1] = Math.round(lerp(_vtRampRgbA[1], 234, warmMix))
    data[byteOff + 2] = Math.round(lerp(_vtRampRgbA[2], 138, warmMix))
    data[byteOff + 3] = alpha
  }
}

const INV_U16 = 1 / 65535
const VT_SPATIAL_CACHE_LIMIT = 3

interface PreparedVtSpatialField {
  scene: FloorplanScene
  cellPackStore: CellPackStore | null
  allCellNodeIds: number[]
  allCellNodeIdsLen: number
  coverageRev: number
  loadedVtRasterCount: number
  metrics: FloorplanMetricsData | null | undefined
  splitLlpMatters: boolean
  splitLlpPref: boolean
  source: 'cell_pack_vt_raster' | 'def_vt_grid' | 'csv_hierarchy'
  vtRasterPixelUm?: number
  hasLlp: boolean
  cols: number
  rows: number
  binUmW: number
  binUmH: number
  lvtRegBins: Float32Array
  rvtRegBins: Float32Array
  hvtRegBins: Float32Array
  lvtLlpBins: Float32Array
  rvtLlpBins: Float32Array
  hvtLlpBins: Float32Array
  lvtBins: Float32Array
  rvtBins: Float32Array
  hvtBins: Float32Array
  statBinIndices: Uint32Array
  sumLvtReg: number
  sumRvtReg: number
  sumHvtReg: number
  sumLvtLlp: number
  sumRvtLlp: number
  sumHvtLlp: number
  weightTotal: number
  meanLvtRegPct: number
  meanRvtRegPct: number
  meanHvtRegPct: number
  meanLvtLlpPct: number
  meanRvtLlpPct: number
  meanHvtLlpPct: number
  meanLvtPct: number
  meanRvtPct: number
  meanHvtPct: number
  outW: number
  outH: number
  occCount: number
  occByteOff: Uint32Array
  occLvtReg: Uint16Array
  occRvtReg: Uint16Array
  occHvtReg: Uint16Array
  occLvtLlp: Uint16Array
  occRvtLlp: Uint16Array
  occHvtLlp: Uint16Array
  occCellCov: Uint16Array
}

const vtSpatialFieldCache: PreparedVtSpatialField[] = []
let vtScratchCanvas: HTMLCanvasElement | null = null
let vtScratchCtx: CanvasRenderingContext2D | null = null
let vtScratchImg: ImageData | null = null
let vtScratchU32: Uint32Array | null = null
let vtScratchW = 0
let vtScratchH = 0

function acquireVtScratchSurface(outW: number, outH: number): {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  img: ImageData
  u32: Uint32Array
} | null {
  if (!vtScratchCanvas) {
    vtScratchCanvas = document.createElement('canvas')
    vtScratchCtx = vtScratchCanvas.getContext('2d')
  }
  if (!vtScratchCtx) return null
  if (vtScratchW !== outW || vtScratchH !== outH || !vtScratchImg || !vtScratchU32) {
    vtScratchCanvas.width = outW
    vtScratchCanvas.height = outH
    vtScratchImg = vtScratchCtx.createImageData(outW, outH)
    vtScratchU32 = new Uint32Array(vtScratchImg.data.buffer)
    vtScratchW = outW
    vtScratchH = outH
  }
  vtScratchU32.fill(0)
  return { canvas: vtScratchCanvas, ctx: vtScratchCtx, img: vtScratchImg, u32: vtScratchU32 }
}

function getOrPrepareVtSpatialField(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics: FloorplanMetricsData | null | undefined,
  splitLlp: boolean,
): PreparedVtSpatialField | null {
  const coverageRev = cellPackStore?.coverageRev ?? 0
  const loadedVtRasterCount = cellPackStore?.loadedVtRasterCount ?? 0
  for (let i = 0; i < vtSpatialFieldCache.length; i++) {
    const entry = vtSpatialFieldCache[i]
    if (
      entry.scene === scene
      && entry.cellPackStore === cellPackStore
      && entry.allCellNodeIds === allCellNodeIds
      && entry.allCellNodeIdsLen === allCellNodeIds.length
      && entry.coverageRev === coverageRev
      && entry.loadedVtRasterCount === loadedVtRasterCount
      && entry.metrics === metrics
      && (!entry.splitLlpMatters || entry.splitLlpPref === splitLlp)
    ) {
      if (i > 0) {
        vtSpatialFieldCache.splice(i, 1)
        vtSpatialFieldCache.unshift(entry)
      }
      return entry
    }
  }

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

  const g = scene.density_grid_size
  const expected = g > 0 ? g * g : 0
  const pickDefGrid = (k: VtDetailKey): number[] | null => {
    const arr = scene.vt_density_grids?.[k]
    return g > 0 && Array.isArray(arr) && arr.length === expected ? arr : null
  }
  const rawLvt = pickDefGrid('lvt')
  const rawRvt = pickDefGrid('rvt')
  const rawHvt = pickDefGrid('hvt')
  const rawLvtLlp = pickDefGrid('lvt_llp')
  const rawRvtLlp = pickDefGrid('rvt_llp')
  const rawHvtLlp = pickDefGrid('hvt_llp')
  const hasDefVtGrid = Boolean(
    expected > 0
    && (rawLvt || rawRvt || rawHvt || rawLvtLlp || rawRvtLlp || rawHvtLlp)
    && Array.from(
      { length: expected },
      (_, i) =>
        (rawLvt?.[i] || 0)
        + (rawRvt?.[i] || 0)
        + (rawHvt?.[i] || 0)
        + (rawLvtLlp?.[i] || 0)
        + (rawRvtLlp?.[i] || 0)
        + (rawHvtLlp?.[i] || 0),
    ).some(v => v > 0),
  )
  const hasDefLlpGrid = Boolean(
    hasDefVtGrid
    && (rawLvtLlp || rawRvtLlp || rawHvtLlp)
    && Array.from({ length: expected }, (_, i) => (rawLvtLlp?.[i] || 0) + (rawRvtLlp?.[i] || 0) + (rawHvtLlp?.[i] || 0)).some(v => v > 0),
  )
  const collectDefSamplePaths = (): string[] => {
    const out: string[] = []
    if (cellPackStore && allCellNodeIds.length > 0) {
      for (const nid of allCellNodeIds) {
        const p = cellPackStore.treeById.get(nid)?.node.path
        if (p) out.push(p)
      }
    }
    if (out.length === 0) {
      for (const mr of scene.module_regions || []) {
        if (mr.hier_path) out.push(mr.hier_path)
      }
    }
    return out
  }
  const csv = buildCsvVtSixLookup(metrics, collectDefSamplePaths(), scene.design_name)
  const splitLlpMatters = hasDefVtGrid && !hasDefLlpGrid && csv.hasLlp
  const useDefPath = hasDefVtGrid && !(splitLlp && !hasDefLlpGrid && csv.hasLlp)
  const hasCoarseDensity = expected > 0 && scene.density_grid.length === expected
  const cellPackRaster = buildRasterSum(cellPackStore, allCellNodeIds)

  const lvtRegBins = new Float32Array(totalBins)
  const rvtRegBins = new Float32Array(totalBins)
  const hvtRegBins = new Float32Array(totalBins)
  const lvtLlpBins = new Float32Array(totalBins)
  const rvtLlpBins = new Float32Array(totalBins)
  const hvtLlpBins = new Float32Array(totalBins)
  const lvtBins = new Float32Array(totalBins)
  const rvtBins = new Float32Array(totalBins)
  const hvtBins = new Float32Array(totalBins)
  const statBinBuf = new Uint32Array(totalBins)
  let statBinCount = 0
  let sumLvtReg = 0
  let sumRvtReg = 0
  let sumHvtReg = 0
  let sumLvtLlp = 0
  let sumRvtLlp = 0
  let sumHvtLlp = 0
  let weightTotal = 0

  const recordBin = (
    bi: number,
    lvR: number,
    rvR: number,
    hvR: number,
    lvL: number,
    rvL: number,
    hvL: number,
    includeStats: boolean,
    statWeight: number,
  ) => {
    const totLv = Math.min(1, lvR + lvL)
    const totRv = Math.min(1, rvR + rvL)
    const totHv = Math.min(1, hvR + hvL)
    lvtRegBins[bi] = lvR
    rvtRegBins[bi] = rvR
    hvtRegBins[bi] = hvR
    lvtLlpBins[bi] = lvL
    rvtLlpBins[bi] = rvL
    hvtLlpBins[bi] = hvL
    lvtBins[bi] = totLv
    rvtBins[bi] = totRv
    hvtBins[bi] = totHv
    if (includeStats) {
      statBinBuf[statBinCount++] = bi
      sumLvtReg += lvR * statWeight
      sumRvtReg += rvR * statWeight
      sumHvtReg += hvR * statWeight
      sumLvtLlp += lvL * statWeight
      sumRvtLlp += rvL * statWeight
      sumHvtLlp += hvL * statWeight
      weightTotal += statWeight
    }
  }

  const commitField = (
    source: 'cell_pack_vt_raster' | 'def_vt_grid' | 'csv_hierarchy',
    hasLlp: boolean,
    outW: number,
    outH: number,
    occCount: number,
    occByteOff: Uint32Array,
    occLvtReg: Uint16Array,
    occRvtReg: Uint16Array,
    occHvtReg: Uint16Array,
    occLvtLlp: Uint16Array,
    occRvtLlp: Uint16Array,
    occHvtLlp: Uint16Array,
    occCellCov: Uint16Array,
    vtRasterPixelUm?: number,
  ): PreparedVtSpatialField => {
    const invW = weightTotal > 0 ? 100 / weightTotal : 0
    const meanLvtRegPct = Math.round(sumLvtReg * invW)
    const meanRvtRegPct = Math.round(sumRvtReg * invW)
    const meanHvtRegPct = Math.round(sumHvtReg * invW)
    const meanLvtLlpPct = Math.round(sumLvtLlp * invW)
    const meanRvtLlpPct = Math.round(sumRvtLlp * invW)
    const meanHvtLlpPct = Math.round(sumHvtLlp * invW)
    const meanLvtPct = Math.min(100, Math.round((sumLvtReg + sumLvtLlp) * invW))
    const meanRvtPct = Math.min(100, Math.round((sumRvtReg + sumRvtLlp) * invW))
    const meanHvtPct = Math.min(100, Math.round((sumHvtReg + sumHvtLlp) * invW))
    const field: PreparedVtSpatialField = {
      scene,
      cellPackStore,
      allCellNodeIds,
      allCellNodeIdsLen: allCellNodeIds.length,
      coverageRev,
      loadedVtRasterCount,
      metrics,
      splitLlpMatters,
      splitLlpPref: splitLlp,
      source,
      vtRasterPixelUm,
      hasLlp,
      cols,
      rows,
      binUmW,
      binUmH,
      lvtRegBins,
      rvtRegBins,
      hvtRegBins,
      lvtLlpBins,
      rvtLlpBins,
      hvtLlpBins,
      lvtBins,
      rvtBins,
      hvtBins,
      statBinIndices: statBinBuf.slice(0, statBinCount),
      sumLvtReg,
      sumRvtReg,
      sumHvtReg,
      sumLvtLlp,
      sumRvtLlp,
      sumHvtLlp,
      weightTotal,
      meanLvtRegPct,
      meanRvtRegPct,
      meanHvtRegPct,
      meanLvtLlpPct,
      meanRvtLlpPct,
      meanHvtLlpPct,
      meanLvtPct,
      meanRvtPct,
      meanHvtPct,
      outW,
      outH,
      occCount,
      occByteOff: occByteOff.slice(0, occCount),
      occLvtReg: occLvtReg.slice(0, occCount),
      occRvtReg: occRvtReg.slice(0, occCount),
      occHvtReg: occHvtReg.slice(0, occCount),
      occLvtLlp: occLvtLlp.slice(0, occCount),
      occRvtLlp: occRvtLlp.slice(0, occCount),
      occHvtLlp: occHvtLlp.slice(0, occCount),
      occCellCov: occCellCov.slice(0, occCount),
    }
    vtSpatialFieldCache.unshift(field)
    if (vtSpatialFieldCache.length > VT_SPATIAL_CACHE_LIMIT) {
      vtSpatialFieldCache.length = VT_SPATIAL_CACHE_LIMIT
    }
    return field
  }

  const commitVtOccField = (
    source: 'cell_pack_vt_raster' | 'def_vt_grid' | 'csv_hierarchy',
    hasLlp: boolean,
    outW: number,
    outH: number,
    populate: (
      pushOcc: (
        byteOff: number,
        lvR: number,
        rvR: number,
        hvR: number,
        lvL: number,
        rvL: number,
        hvL: number,
        cellCov: number,
      ) => void,
    ) => void,
    vtRasterPixelUm?: number,
  ): PreparedVtSpatialField => {
    const cap = outW * outH
    const occByteOff = new Uint32Array(cap)
    const occLvtReg = new Uint16Array(cap)
    const occRvtReg = new Uint16Array(cap)
    const occHvtReg = new Uint16Array(cap)
    const occLvtLlp = new Uint16Array(cap)
    const occRvtLlp = new Uint16Array(cap)
    const occHvtLlp = new Uint16Array(cap)
    const occCellCov = new Uint16Array(cap)
    let occCount = 0
    populate((byteOff, lvR, rvR, hvR, lvL, rvL, hvL, cellCov) => {
      if (Math.min(1, lvR + lvL) + Math.min(1, rvR + rvL) + Math.min(1, hvR + hvL) < 0.01) return
      occByteOff[occCount] = byteOff
      occLvtReg[occCount] = Math.round(lvR * 65535)
      occRvtReg[occCount] = Math.round(rvR * 65535)
      occHvtReg[occCount] = Math.round(hvR * 65535)
      occLvtLlp[occCount] = Math.round(lvL * 65535)
      occRvtLlp[occCount] = Math.round(rvL * 65535)
      occHvtLlp[occCount] = Math.round(hvL * 65535)
      occCellCov[occCount] = Math.round(cellCov * 65535)
      occCount += 1
    })
    return commitField(
      source,
      hasLlp,
      outW,
      outH,
      occCount,
      occByteOff,
      occLvtReg,
      occRvtReg,
      occHvtReg,
      occLvtLlp,
      occRvtLlp,
      occHvtLlp,
      occCellCov,
      vtRasterPixelUm,
    )
  }

  // Path 0 (v3 priority): Native square-physical-pixel Vth raster from `DAFPCELL` v3 (`index.vt_raster`).
  // Zero aspect-ratio distortion, macro channels preserved, self-contained (sum(channels) = pixel occupancy).
  const vtRasterIndex = cellPackStore?.index.vt_raster ?? null
  if (cellPackStore?.isVtRasterReady && vtRasterIndex) {
    const idx = cellPackStore.index
    const [vw, vh] = vtRasterIndex.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)
    const nPix = vw * vh
    const chLvt = new Float32Array(nPix)
    const chLvtLlp = new Float32Array(nPix)
    const chRvt = new Float32Array(nPix)
    const chRvtLlp = new Float32Array(nPix)
    const chHvt = new Float32Array(nPix)
    const chHvtLlp = new Float32Array(nPix)
    const chTotOcc = new Float32Array(nPix)

    const splatChannel = (
      chName: 'lvt' | 'lvt_llp' | 'rvt' | 'rvt_llp' | 'hvt' | 'hvt_llp' | 'slvt' | 'slvt_llp' | 'other',
      dst: Float32Array | null,
    ): boolean => {
      const blk = cellPackStore.getVtRasterChannel(chName)
      if (!blk) return false
      let anyNonZero = false
      for (let py = 0; py < blk.bh; py++) {
        const gy = blk.by + py
        if (gy < 0 || gy >= vh) continue
        const srcRow = py * blk.bw
        const dstRow = gy * vw
        for (let px = 0; px < blk.bw; px++) {
          const gx = blk.bx + px
          if (gx < 0 || gx >= vw) continue
          const v = blk.data[srcRow + px]
          if (v > 0) {
            anyNonZero = true
            const f = v / 255
            const di = dstRow + gx
            chTotOcc[di] += f
            if (dst) dst[di] += f
          }
        }
      }
      return anyNonZero
    }

    const hasLvtR = splatChannel('lvt', chLvt)
    const hasSlvt = splatChannel('slvt', chLvt) // fallback fold slvt -> lvt
    const hasLvtL = splatChannel('lvt_llp', chLvtLlp)
    const hasSlvtL = splatChannel('slvt_llp', chLvtLlp) // fallback fold slvt_llp -> lvt_llp
    const hasRvtR = splatChannel('rvt', chRvt)
    const hasRvtL = splatChannel('rvt_llp', chRvtLlp)
    const hasHvtR = splatChannel('hvt', chHvt)
    const hasHvtL = splatChannel('hvt_llp', chHvtLlp)
    splatChannel('other', null)

    const hasAnyVt = hasLvtR || hasSlvt || hasLvtL || hasSlvtL || hasRvtR || hasRvtL || hasHvtR || hasHvtL
    const hasVrLlp = hasLvtL || hasSlvtL || hasRvtL || hasHvtL
    if (hasAnyVt) {
      const binOcc = new Float32Array(totalBins)
      const binCls = new Float32Array(totalBins)
      const binL = new Float32Array(totalBins)
      const binLL = new Float32Array(totalBins)
      const binR = new Float32Array(totalBins)
      const binRL = new Float32Array(totalBins)
      const binH = new Float32Array(totalBins)
      const binHL = new Float32Array(totalBins)
      const binPx = new Uint32Array(totalBins)

      for (let ry = 0; ry < vh; ry++) {
        const wy = pDieY0 + ((ry + 0.5) / vh) * pDieH
        const by = Math.floor(((wy - y0) / dh) * rows)
        if (by < 0 || by >= rows) continue
        const rRow = ry * vw
        const bRow = by * cols
        for (let rx = 0; rx < vw; rx++) {
          const wx = pDieX0 + ((rx + 0.5) / vw) * pDieW
          const bx = Math.floor(((wx - x0) / dw) * cols)
          if (bx < 0 || bx >= cols) continue
          const ri = rRow + rx
          const bi = bRow + bx
          binPx[bi] += 1
          const occ = Math.min(1, chTotOcc[ri])
          if (occ <= 0) continue
          binOcc[bi] += occ
          const lv = chLvt[ri], ll = chLvtLlp[ri], rv = chRvt[ri], rl = chRvtLlp[ri], hv = chHvt[ri], hl = chHvtLlp[ri]
          const cls = lv + ll + rv + rl + hv + hl
          if (cls > 0) {
            binCls[bi] += cls
            binL[bi] += lv
            binLL[bi] += ll
            binR[bi] += rv
            binRL[bi] += rl
            binH[bi] += hv
            binHL[bi] += hl
          }
        }
      }
      for (let i = 0; i < totalBins; i++) {
        if (binCls[i] <= 0 || binPx[i] === 0) continue
        const util = Math.min(1, binOcc[i] / binPx[i])
        const invC = 1 / binCls[i]
        recordBin(
          i,
          Math.max(0, Math.min(1, binL[i] * invC)),
          Math.max(0, Math.min(1, binR[i] * invC)),
          Math.max(0, Math.min(1, binH[i] * invC)),
          Math.max(0, Math.min(1, binLL[i] * invC)),
          Math.max(0, Math.min(1, binRL[i] * invC)),
          Math.max(0, Math.min(1, binHL[i] * invC)),
          util >= 0.04,
          Math.max(0.04, util),
        )
      }

      const { outW, outH } = computeMaskedRasterDims(vw, vh)
      const pixelUm = vtRasterIndex.pixel_um > 0
        ? vtRasterIndex.pixel_um
        : Math.max(pDieW, pDieH) / Math.max(vw, vh)
      // Compute a compact local SAT box ratio on fine rasters (<8 µm/px) so 1× overview stays smooth
      // without single-pixel Vth speckle while `maskBuf = chTotOcc` keeps macro channels razor-sharp.
      const halfPx = pixelUm < 8.0 ? Math.min(3, Math.max(1, Math.floor(4.5 / Math.max(0.25, pixelUm)))) : 0
      if (halfPx > 0) {
        const satW = vw + 1
        const satCls = new Float64Array(satW * (vh + 1))
        const satL = new Float64Array(satW * (vh + 1))
        const satR = new Float64Array(satW * (vh + 1))
        const satH = new Float64Array(satW * (vh + 1))
        const satLL = new Float64Array(satW * (vh + 1))
        const satRL = new Float64Array(satW * (vh + 1))
        const satHL = new Float64Array(satW * (vh + 1))
        for (let ry = 0; ry < vh; ry++) {
          let accC = 0, accL = 0, accR = 0, accH = 0, accLL = 0, accRL = 0, accHL = 0
          const srcRow = ry * vw
          const curRow = (ry + 1) * satW
          const prevRow = ry * satW
          for (let rx = 0; rx < vw; rx++) {
            const ri = srcRow + rx
            const lv = chLvt[ri], ll = chLvtLlp[ri], rv = chRvt[ri], rl = chRvtLlp[ri], hv = chHvt[ri], hl = chHvtLlp[ri]
            accC += lv + ll + rv + rl + hv + hl
            accL += lv
            accR += rv
            accH += hv
            accLL += ll
            accRL += rl
            accHL += hl
            satCls[curRow + rx + 1] = satCls[prevRow + rx + 1] + accC
            satL[curRow + rx + 1] = satL[prevRow + rx + 1] + accL
            satR[curRow + rx + 1] = satR[prevRow + rx + 1] + accR
            satH[curRow + rx + 1] = satH[prevRow + rx + 1] + accH
            satLL[curRow + rx + 1] = satLL[prevRow + rx + 1] + accLL
            satRL[curRow + rx + 1] = satRL[prevRow + rx + 1] + accRL
            satHL[curRow + rx + 1] = satHL[prevRow + rx + 1] + accHL
          }
        }
        return commitVtOccField('cell_pack_vt_raster', hasVrLlp, outW, outH, pushOcc => {
          forEachMaskedDieRasterPixel(
            { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw: vw, rh: vh, maskBuf: chTotOcc },
            (byteOff, rx, ry, _nx, _ny, _wx, _wy, _cov, cellCov) => {
              const sy0 = Math.max(0, ry - halfPx)
              const sy1 = Math.min(vh - 1, ry + halfPx)
              const satRow0 = sy0 * satW
              const satRow1 = (sy1 + 1) * satW
              const sx0 = Math.max(0, rx - halfPx)
              const sx1 = Math.min(vw - 1, rx + halfPx)
              const c11 = satRow1 + sx1 + 1
              const c01 = satRow0 + sx1 + 1
              const c10 = satRow1 + sx0
              const c00 = satRow0 + sx0
              const sumC = satCls[c11] - satCls[c01] - satCls[c10] + satCls[c00]
              if (sumC <= 1e-6) return
              const invC = 1 / sumC
              const lv = Math.max(0, Math.min(1, (satL[c11] - satL[c01] - satL[c10] + satL[c00]) * invC))
              const rv = Math.max(0, Math.min(1, (satR[c11] - satR[c01] - satR[c10] + satR[c00]) * invC))
              const hv = Math.max(0, Math.min(1, (satH[c11] - satH[c01] - satH[c10] + satH[c00]) * invC))
              const ll = Math.max(0, Math.min(1, (satLL[c11] - satLL[c01] - satLL[c10] + satLL[c00]) * invC))
              const rl = Math.max(0, Math.min(1, (satRL[c11] - satRL[c01] - satRL[c10] + satRL[c00]) * invC))
              const hl = Math.max(0, Math.min(1, (satHL[c11] - satHL[c01] - satHL[c10] + satHL[c00]) * invC))
              pushOcc(byteOff, lv, rv, hv, ll, rl, hl, cellCov)
            },
          )
        }, pixelUm)
      }

      return commitVtOccField('cell_pack_vt_raster', hasVrLlp, outW, outH, pushOcc => {
        forEachMaskedDieRasterPixel(
          { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw: vw, rh: vh, maskBuf: chTotOcc },
          (byteOff, rx, ry, _nx, _ny, _wx, _wy, _cov, cellCov) => {
            const ri = ry * vw + rx
            const lv = chLvt[ri], ll = chLvtLlp[ri], rv = chRvt[ri], rl = chRvtLlp[ri], hv = chHvt[ri], hl = chHvtLlp[ri]
            const cls = lv + ll + rv + rl + hv + hl
            if (cls <= 1e-6) return
            const invC = 1 / cls
            pushOcc(byteOff, lv * invC, rv * invC, hv * invC, ll * invC, rl * invC, hl * invC, cellCov)
          },
        )
      }, pixelUm)
    }
  }

  // Path A: Exact spatial std-cell-only VT grids extracted from DEF/LEF, masked to high-res cell_pack footprint
  if (useDefPath) {
    const vtChannels = [rawLvt, rawRvt, rawHvt, rawLvtLlp, rawRvtLlp, rawHvtLlp] as const
    const coarseDensityRef = hasCoarseDensity ? scene.density_grid : null
    const sampleVtSixAtNorm = (nx: number, ny: number): [number, number, number, number, number, number] =>
      sampleCoarseBilinearChannels(vtChannels, g, nx, ny, coarseDensityRef, 100, [0, 0, 0, 0, 0, 0])

    const binUtil = cellPackRaster
      ? rasterToBins(cellPackRaster, scene.die_bbox, cols, rows)
      : sampleCoarseUtil(scene, cols, rows)

    for (let by = 0; by < rows; by++) {
      const ny = (by + 0.5) / rows
      const rowOff = by * cols
      for (let bx = 0; bx < cols; bx++) {
        const nx = (bx + 0.5) / cols
        const bi = rowOff + bx
        const util = binUtil ? binUtil[bi] : 1
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
        const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
        const nti = nearY * g + nearX
        const nearVtSum = (
          (Number(rawLvt?.[nti]) || 0)
          + (Number(rawRvt?.[nti]) || 0)
          + (Number(rawHvt?.[nti]) || 0)
          + (Number(rawLvtLlp?.[nti]) || 0)
          + (Number(rawRvtLlp?.[nti]) || 0)
          + (Number(rawHvtLlp?.[nti]) || 0)
        ) / 100
        if (binUtil && util < 0.03 && nearVtSum <= 0) continue
        const [lvR, rvR, hvR, lvL, rvL, hvL] = sampleVtSixAtNorm(nx, ny)
        const totSum = Math.min(1, lvR + lvL) + Math.min(1, rvR + rvL) + Math.min(1, hvR + hvL)
        recordBin(
          bi,
          lvR, rvR, hvR, lvL, rvL, hvL,
          util >= 0.04 || (!binUtil && totSum >= 0.01),
          Math.max(0.04, util),
        )
      }
    }

    if (cellPackRaster) {
      const { buf, rw, rh, x0: pDieX0, y0: pDieY0, w: pDieW, h: pDieH } = cellPackRaster
      const { outW, outH } = computeMaskedRasterDims(rw, rh)
      return commitVtOccField('def_vt_grid', hasDefLlpGrid, outW, outH, pushOcc => {
        forEachMaskedDieRasterPixel(
          { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: buf },
          (byteOff, _rx, _ry, nx, ny, _wx, _wy, _cov, cellCov) => {
            const [lvR, rvR, hvR, lvL, rvL, hvL] = sampleVtSixAtNorm(nx, ny)
            pushOcc(byteOff, lvR, rvR, hvR, lvL, rvL, hvL, cellCov)
          },
        )
      })
    }

    return commitVtOccField('def_vt_grid', hasDefLlpGrid, cols * 4, rows * 4, pushOcc => {
      forEachUpsampledCoarsePixel(cols, rows, (byteOff, nx, ny) => {
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
        const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
        const ti = nearY * g + nearX
        const nearDens = hasCoarseDensity ? (Number(scene.density_grid[ti]) || 0) / 100 : 1
        const nearVtSum = (
          (Number(rawLvt?.[ti]) || 0)
          + (Number(rawRvt?.[ti]) || 0)
          + (Number(rawHvt?.[ti]) || 0)
          + (Number(rawLvtLlp?.[ti]) || 0)
          + (Number(rawRvtLlp?.[ti]) || 0)
          + (Number(rawHvtLlp?.[ti]) || 0)
        ) / 100
        if (nearDens < 0.03 && nearVtSum < 0.01) return
        const [lvR, rvR, hvR, lvL, rvL, hvL] = sampleVtSixAtNorm(nx, ny)
        pushOcc(byteOff, lvR, rvR, hvR, lvL, rvL, hvL, 1.0)
      })
    })
  }

  // Path B: Fallback using linked Area/Power CSV hierarchy Vth (logic_area / std-cell-only basis, full 6-class incl. LLP)
  if (!csv.hasAny) return null

  if (cellPackStore && allCellNodeIds.length > 0) {
    const idx = cellPackStore.index
    const [rw, rh] = idx.coverage.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)

    const totBuf = new Float32Array(rw * rh)
    const lvtBuf = new Float32Array(rw * rh)
    const rvtBuf = new Float32Array(rw * rh)
    const hvtBuf = new Float32Array(rw * rh)
    const lvtLlpBuf = new Float32Array(rw * rh)
    const rvtLlpBuf = new Float32Array(rw * rh)
    const hvtLlpBuf = new Float32Array(rw * rh)
    let anyCov = false
    for (const nid of allCellNodeIds) {
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) continue
      const nodePath = cellPackStore.treeById.get(nid)?.node.path || ''
      const six = csv.lookup(nodePath)
      if (!six) continue
      anyCov = true
      const [lvF, rvF, hvF, llF, rlF, hlF] = six
      for (let py = 0; py < cov.bh; py++) {
        const gy = cov.by + py
        if (gy < 0 || gy >= rh) continue
        const srcRow = py * cov.bw
        const dstRow = gy * rw
        for (let px = 0; px < cov.bw; px++) {
          const gx = cov.bx + px
          if (gx < 0 || gx >= rw) continue
          const v = cov.data[srcRow + px]
          if (v > 0) {
            const c = v / 255
            const di = dstRow + gx
            totBuf[di] += c
            lvtBuf[di] += c * lvF
            rvtBuf[di] += c * rvF
            hvtBuf[di] += c * hvF
            lvtLlpBuf[di] += c * llF
            rvtLlpBuf[di] += c * rlF
            hvtLlpBuf[di] += c * hlF
          }
        }
      }
    }

    if (anyCov) {
      const binTot = new Float32Array(totalBins)
      const binL = new Float32Array(totalBins)
      const binR = new Float32Array(totalBins)
      const binH = new Float32Array(totalBins)
      const binLL = new Float32Array(totalBins)
      const binRL = new Float32Array(totalBins)
      const binHL = new Float32Array(totalBins)
      const binPx = new Uint32Array(totalBins)
      for (let ry = 0; ry < rh; ry++) {
        const wy = pDieY0 + ((ry + 0.5) / rh) * pDieH
        const by = Math.floor(((wy - y0) / dh) * rows)
        if (by < 0 || by >= rows) continue
        const rRow = ry * rw
        const bRow = by * cols
        for (let rx = 0; rx < rw; rx++) {
          const wx = pDieX0 + ((rx + 0.5) / rw) * pDieW
          const bx = Math.floor(((wx - x0) / dw) * cols)
          if (bx < 0 || bx >= cols) continue
          const bi = bRow + bx
          const ri = rRow + rx
          binTot[bi] += totBuf[ri]
          binL[bi] += lvtBuf[ri]
          binR[bi] += rvtBuf[ri]
          binH[bi] += hvtBuf[ri]
          binLL[bi] += lvtLlpBuf[ri]
          binRL[bi] += rvtLlpBuf[ri]
          binHL[bi] += hvtLlpBuf[ri]
          binPx[bi] += 1
        }
      }
      for (let i = 0; i < totalBins; i++) {
        if (binTot[i] <= 0 || binPx[i] === 0) continue
        const util = Math.min(1, binTot[i] / binPx[i])
        const invT = 1 / binTot[i]
        recordBin(
          i,
          Math.max(0, Math.min(1, binL[i] * invT)),
          Math.max(0, Math.min(1, binR[i] * invT)),
          Math.max(0, Math.min(1, binH[i] * invT)),
          Math.max(0, Math.min(1, binLL[i] * invT)),
          Math.max(0, Math.min(1, binRL[i] * invT)),
          Math.max(0, Math.min(1, binHL[i] * invT)),
          util >= 0.04,
          util,
        )
      }

      const satW = rw + 1
      const satTot = new Float64Array(satW * (rh + 1))
      const satL = new Float64Array(satW * (rh + 1))
      const satR = new Float64Array(satW * (rh + 1))
      const satH = new Float64Array(satW * (rh + 1))
      const satLL = new Float64Array(satW * (rh + 1))
      const satRL = new Float64Array(satW * (rh + 1))
      const satHL = new Float64Array(satW * (rh + 1))
      for (let ry = 0; ry < rh; ry++) {
        let accT = 0, accL = 0, accR = 0, accH = 0, accLL = 0, accRL = 0, accHL = 0
        const srcRow = ry * rw
        const curRow = (ry + 1) * satW
        const prevRow = ry * satW
        for (let rx = 0; rx < rw; rx++) {
          const ri = srcRow + rx
          accT += totBuf[ri]
          accL += lvtBuf[ri]
          accR += rvtBuf[ri]
          accH += hvtBuf[ri]
          accLL += lvtLlpBuf[ri]
          accRL += rvtLlpBuf[ri]
          accHL += hvtLlpBuf[ri]
          satTot[curRow + rx + 1] = satTot[prevRow + rx + 1] + accT
          satL[curRow + rx + 1] = satL[prevRow + rx + 1] + accL
          satR[curRow + rx + 1] = satR[prevRow + rx + 1] + accR
          satH[curRow + rx + 1] = satH[prevRow + rx + 1] + accH
          satLL[curRow + rx + 1] = satLL[prevRow + rx + 1] + accLL
          satRL[curRow + rx + 1] = satRL[prevRow + rx + 1] + accRL
          satHL[curRow + rx + 1] = satHL[prevRow + rx + 1] + accHL
        }
      }

      const satHalf = computePhysicalSatHalfPx(pDieW, pDieH, rw, rh, 24)
      const halfW = Math.min(2, satHalf.halfW)
      const halfH = Math.min(2, satHalf.halfH)
      const { outW, outH } = computeMaskedRasterDims(rw, rh)
      return commitVtOccField('csv_hierarchy', csv.hasLlp, outW, outH, pushOcc => {
        forEachMaskedDieRasterPixel(
          { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: totBuf },
          (byteOff, rx, ry, _nx, _ny, _wx, _wy, _cov, cellCov) => {
            const sy0 = Math.max(0, ry - halfH)
            const sy1 = Math.min(rh - 1, ry + halfH)
            const satRow0 = sy0 * satW
            const satRow1 = (sy1 + 1) * satW
            const sx0 = Math.max(0, rx - halfW)
            const sx1 = Math.min(rw - 1, rx + halfW)
            const c11 = satRow1 + sx1 + 1
            const c01 = satRow0 + sx1 + 1
            const c10 = satRow1 + sx0
            const c00 = satRow0 + sx0
            const sumT = satTot[c11] - satTot[c01] - satTot[c10] + satTot[c00]
            if (sumT <= 1e-6) return
            const invSumT = 1 / sumT
            const lvR = Math.max(0, Math.min(1, (satL[c11] - satL[c01] - satL[c10] + satL[c00]) * invSumT))
            const rvR = Math.max(0, Math.min(1, (satR[c11] - satR[c01] - satR[c10] + satR[c00]) * invSumT))
            const hvR = Math.max(0, Math.min(1, (satH[c11] - satH[c01] - satH[c10] + satH[c00]) * invSumT))
            const lvL = Math.max(0, Math.min(1, (satLL[c11] - satLL[c01] - satLL[c10] + satLL[c00]) * invSumT))
            const rvL = Math.max(0, Math.min(1, (satRL[c11] - satRL[c01] - satRL[c10] + satRL[c00]) * invSumT))
            const hvL = Math.max(0, Math.min(1, (satHL[c11] - satHL[c01] - satHL[c10] + satHL[c00]) * invSumT))
            pushOcc(byteOff, lvR, rvR, hvR, lvL, rvL, hvL, cellCov)
          },
        )
      })
    }
  }

  // Fallback without cell pack: project module_regions bins (or root CSV Vth) onto occupied coarse std-cell tiles
  const coarseUtil = sampleCoarseUtil(scene, cols, rows)
  const modLSum = new Float32Array(totalBins)
  const modRSum = new Float32Array(totalBins)
  const modHSum = new Float32Array(totalBins)
  const modLLSum = new Float32Array(totalBins)
  const modRLSum = new Float32Array(totalBins)
  const modHLSum = new Float32Array(totalBins)
  const modWSum = new Float32Array(totalBins)
  for (const mr of scene.module_regions || []) {
    const six = csv.lookup(mr.hier_path)
    if (!six || !mr.bins?.length) continue
    const [lvF, rvF, hvF, llF, rlF, hlF] = six
    const mg = Math.max(8, mr.bins_grid_size || 32)
    for (const [mx, my, occ] of mr.bins) {
      if (occ <= 0) continue
      const bx0 = Math.max(0, Math.min(cols - 1, Math.floor((mx / mg) * cols)))
      const bx1 = Math.max(bx0, Math.min(cols - 1, Math.ceil(((mx + 1) / mg) * cols) - 1))
      const by0 = Math.max(0, Math.min(rows - 1, Math.floor((my / mg) * rows)))
      const by1 = Math.max(by0, Math.min(rows - 1, Math.ceil(((my + 1) / mg) * rows) - 1))
      for (let by = by0; by <= by1; by++) {
        const rowOff = by * cols
        for (let bx = bx0; bx <= bx1; bx++) {
          const bi = rowOff + bx
          modLSum[bi] += lvF * occ
          modRSum[bi] += rvF * occ
          modHSum[bi] += hvF * occ
          modLLSum[bi] += llF * occ
          modRLSum[bi] += rlF * occ
          modHLSum[bi] += hlF * occ
          modWSum[bi] += occ
        }
      }
    }
  }

  let anyBin = false
  for (let i = 0; i < totalBins; i++) {
    const util = coarseUtil ? coarseUtil[i] : (modWSum[i] > 0 ? 0.5 : 0)
    if (util < 0.03 && modWSum[i] <= 0) continue
    const wMod = modWSum[i]
    recordBin(
      i,
      wMod > 0 ? Math.max(0, Math.min(1, modLSum[i] / wMod)) : (csv.rootSix?.[0] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modRSum[i] / wMod)) : (csv.rootSix?.[1] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modHSum[i] / wMod)) : (csv.rootSix?.[2] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modLLSum[i] / wMod)) : (csv.rootSix?.[3] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modRLSum[i] / wMod)) : (csv.rootSix?.[4] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modHLSum[i] / wMod)) : (csv.rootSix?.[5] ?? 0),
      util >= 0.04 || wMod > 0,
      Math.max(0.04, util),
    )
    anyBin = true
  }
  if (!anyBin) return null

  return commitVtOccField('csv_hierarchy', csv.hasLlp, cols * 4, rows * 4, pushOcc => {
    forEachUpsampledCoarsePixel(cols, rows, (byteOff, _nx, _ny, _bx, _by, bi) => {
      pushOcc(
        byteOff,
        lvtRegBins[bi],
        rvtRegBins[bi],
        hvtRegBins[bi],
        lvtLlpBins[bi],
        rvtLlpBins[bi],
        hvtLlpBins[bi],
        1.0,
      )
    })
  })
}

function computeUnifiedVtMap(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics?: FloorplanMetricsData | null,
  vtFilterMode: VtFilterMode = 'all',
  vtTargetLvtPct?: number | null,
  vtSplitLlp = false,
  vtFocusClass: VtFocusClass = 'all',
): ComputedDensityMap | null {
  if (typeof document === 'undefined') return null
  const splitLlp = Boolean(vtSplitLlp)
  const field = getOrPrepareVtSpatialField(scene, cellPackStore, allCellNodeIds, metrics, splitLlp)
  if (!field) return null

  const { targetPct, nearPct, hiPct, isCustomTarget } = computeVtTargetThresholds(vtTargetLvtPct)
  const targetFrac = targetPct / 100
  const nearFrac = nearPct / 100
  const hiFrac = hiPct / 100
  const filterMode: VtFilterMode = vtFilterMode === 'near' || vtFilterMode === 'over' ? vtFilterMode : 'all'
  const focusClass: VtFocusClass = splitLlp ? vtFocusClass : 'all'

  const {
    lvtRegBins,
    rvtRegBins,
    hvtRegBins,
    lvtLlpBins,
    rvtLlpBins,
    hvtLlpBins,
    lvtBins,
    rvtBins,
    hvtBins,
    statBinIndices,
  } = field

  let peakLvt = 0
  let focusPeak = 0
  let nearBins = 0
  let overBins = 0
  for (let i = 0; i < statBinIndices.length; i++) {
    const bi = statBinIndices[i]
    const lvR = lvtRegBins[bi]
    const lvL = lvtLlpBins[bi]
    const totLv = lvtBins[bi]
    const evalLv = focusClass === 'lvt' ? lvR : focusClass === 'lvt_llp' ? lvL : totLv
    const fVal =
      focusClass === 'lvt' ? lvR
        : focusClass === 'lvt_llp' ? lvL
          : focusClass === 'rvt' ? rvtRegBins[bi]
            : focusClass === 'rvt_llp' ? rvtLlpBins[bi]
              : focusClass === 'hvt' ? hvtRegBins[bi]
                : focusClass === 'hvt_llp' ? hvtLlpBins[bi]
                  : totLv
    if (evalLv > peakLvt) peakLvt = evalLv
    if (fVal > focusPeak) focusPeak = fVal
    if (evalLv + 1e-6 >= targetFrac) overBins += 1
    else if (evalLv + 1e-6 >= nearFrac) nearBins += 1
  }

  let effectiveHiPct = hiPct
  if (field.weightTotal > 0) {
    const meanEval =
      focusClass === 'lvt' ? field.sumLvtReg / field.weightTotal
        : focusClass === 'lvt_llp' ? field.sumLvtLlp / field.weightTotal
          : (field.sumLvtReg + field.sumLvtLlp) / field.weightTotal
    if (meanEval >= hiFrac * 0.85 && peakLvt > hiFrac + 0.05) {
      effectiveHiPct = Math.min(100, Math.max(hiPct, Math.ceil((peakLvt * 100) / 5) * 5))
    }
  }
  const effectiveHiFrac = effectiveHiPct / 100

  const surf = acquireVtScratchSurface(field.outW, field.outH)
  if (!surf) return null
  const { canvas, ctx, img } = surf
  const data = img.data
  const {
    occCount,
    occByteOff,
    occLvtReg,
    occRvtReg,
    occHvtReg,
    occLvtLlp,
    occRvtLlp,
    occHvtLlp,
    occCellCov,
  } = field

  for (let k = 0; k < occCount; k++) {
    writeVtSixToImageData(
      data,
      occByteOff[k],
      occLvtReg[k] * INV_U16,
      occRvtReg[k] * INV_U16,
      occHvtReg[k] * INV_U16,
      occLvtLlp[k] * INV_U16,
      occRvtLlp[k] * INV_U16,
      occHvtLlp[k] * INV_U16,
      occCellCov[k] * INV_U16,
      targetFrac,
      nearFrac,
      effectiveHiFrac,
      filterMode,
      splitLlp,
      focusClass,
    )
  }
  ctx.putImageData(img, 0, 0)
  const dataUrl = canvas.toDataURL('image/png')

  const focusGrid =
    focusClass === 'lvt' ? lvtRegBins
      : focusClass === 'lvt_llp' ? lvtLlpBins
        : focusClass === 'rvt' ? rvtRegBins
          : focusClass === 'rvt_llp' ? rvtLlpBins
            : focusClass === 'hvt' ? hvtRegBins
              : focusClass === 'hvt_llp' ? hvtLlpBins
                : lvtBins
  const focusMeanPct =
    focusClass === 'lvt' ? field.meanLvtRegPct
      : focusClass === 'lvt_llp' ? field.meanLvtLlpPct
        : focusClass === 'rvt' ? field.meanRvtRegPct
          : focusClass === 'rvt_llp' ? field.meanRvtLlpPct
            : focusClass === 'hvt' ? field.meanHvtRegPct
              : focusClass === 'hvt_llp' ? field.meanHvtLlpPct
                : field.meanLvtPct
  const focusPeakPct = Math.round(focusPeak * 100)

  return {
    mode: 'vt_ratio',
    dataUrl,
    cols: field.cols,
    rows: field.rows,
    grid: focusGrid,
    binUmW: field.binUmW,
    binUmH: field.binUmH,
    peakPct: Math.round(peakLvt * 100),
    meanPct: field.meanLvtPct,
    hotspotBins: overBins,
    source: field.source,
    vtBreakdown: {
      lvtGrid: lvtBins,
      rvtGrid: rvtBins,
      hvtGrid: hvtBins,
      lvtRegGrid: lvtRegBins,
      lvtLlpGrid: lvtLlpBins,
      rvtRegGrid: rvtRegBins,
      rvtLlpGrid: rvtLlpBins,
      hvtRegGrid: hvtRegBins,
      hvtLlpGrid: hvtLlpBins,
      meanLvtPct: field.meanLvtPct,
      meanRvtPct: field.meanRvtPct,
      meanHvtPct: field.meanHvtPct,
      meanLvtRegPct: field.meanLvtRegPct,
      meanLvtLlpPct: field.meanLvtLlpPct,
      meanRvtRegPct: field.meanRvtRegPct,
      meanRvtLlpPct: field.meanRvtLlpPct,
      meanHvtRegPct: field.meanHvtRegPct,
      meanHvtLlpPct: field.meanHvtLlpPct,
      targetLvtPct: targetPct,
      nearLvtPct: nearPct,
      hiLvtPct: effectiveHiPct,
      isCustomTarget,
      filterMode,
      splitLlp,
      focusClass,
      hasLlpData: field.hasLlp,
      focusPeakPct,
      focusMeanPct,
      nearBins,
      overBins,
      ...(field.vtRasterPixelUm !== undefined ? { vtRasterPixelUm: field.vtRasterPixelUm } : {}),
    },
  }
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

  // Build normalized path -> scalar value [0..1] lookup
  const exactMap = new Map<string, number>()
  const lowerMap = new Map<string, number>()
  const norm = (p: string) => p.replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
  const rootPrefix = norm(metrics?.root_path || ppaContext?.root_delta?.root_path || '')
  const stripRoot = (raw: string) => {
    const n = norm(raw)
    if (rootPrefix && n.startsWith(rootPrefix + '/')) return n.slice(rootPrefix.length + 1)
    return n
  }

  let peakRaw = 0
  if (mode === 'power_density') {
    const entries: Array<[string, number]> = []
    for (const inst of metrics?.instances || []) {
      const pwr = Number(inst.power?.total_mw)
      const area = Number(inst.area?.total_area || inst.area?.logic_area)
      if (!Number.isFinite(pwr) || pwr <= 0) continue
      // Normalize by area when available (power density), otherwise absolute mW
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
      // Diverging map: -20% -> 0.0, 0% -> 0.5, +20% -> 1.0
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

  // Optional high-res std-cell + macro raster buffers for crisp 1024px rendering (zero coarse-bin bleed on large chips)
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

  // 1. Project std-cell coverage rasters from cellPackStore (or scene.module_regions fallback)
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

  // 2. Also project SRAM / Hard Macros onto bins & high-res raster so SRAM power/area contributors stay razor-sharp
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
): ComputedDensityMap | null {
  if (mode === 'off' || typeof document === 'undefined') return null
  if (isVtDensityMapMode(mode)) {
    return computeUnifiedVtMap(scene, cellPackStore, allCellNodeIds, metrics, vtFilterMode, vtTargetLvtPct, vtSplitLlp, vtFocusClass)
  }
  if (isDriveDensityMapMode(mode)) {
    return computeDriveStrengthMapEngine(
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
  }
  if (isPowerDensityMapMode(mode) || isPpaDeltaMapMode(mode)) {
    return computePpaSpatialMap(mode, scene, cellPackStore, allCellNodeIds, metrics, ppaContext)
  }
  if (mode !== 'cell_fc') return null
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  // Aspect-ratio matched measurement windows adapted to die size (~40-62 µm on large dies, 60 bins on small blocks)
  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

  // 1. Build exact physical std-cell utilization grid [0..1] for KPIs & hover readout
  let cellUtil: Float32Array = new Float32Array(totalBins)
  let source: 'cell_pack' | 'density_grid' = 'density_grid'

  let rasterSum: Float32Array | null = null
  let rw = 0
  let rh = 0
  let pDieX0 = x0
  let pDieY0 = y0
  let pDieW = dw
  let pDieH = dh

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

  // Fallback to scene.density_grid when cell pack coverage is unavailable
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

  // 2. Compute real summary KPIs directly from per-window utilization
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

  // 3. Render smooth continuous thermal map strictly masked to real occupied cell footprint (zero blur spill)
  let dataUrl: string | null = null
  if (rasterSum && rw > 0 && rh > 0) {
    // High-res sliding-window integral image over exact std-cell coverage:
    // - smooth continuous thermal gradient (no blocky bin squares)
    // - strictly painted ONLY on pixels where std-cells actually exist (preserves true cell contour)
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
    // Fallback without cell pack: smooth thermal interpolation strictly gated to non-empty density_grid cells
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

export function sampleVtAtUm(
  map: ComputedDensityMap | null,
  dieBbox: [number, number, number, number],
  xUm: number,
  yUm: number,
): {
  lvt: number
  rvt: number
  hvt: number
  lvtReg: number
  lvtLlp: number
  rvtReg: number
  rvtLlp: number
  hvtReg: number
  hvtLlp: number
  status: 'safe' | 'near' | 'over'
  deltaPct: number
  focusValPct: number
} | null {
  const vb = map?.vtBreakdown
  if (!map || !vb) return null
  const [x0, y0, x1, y1] = dieBbox
  if (xUm < x0 || xUm > x1 || yUm < y0 || yUm > y1) return null
  const bx = Math.max(0, Math.min(map.cols - 1, Math.floor(((xUm - x0) / Math.max(1e-6, x1 - x0)) * map.cols)))
  const by = Math.max(0, Math.min(map.rows - 1, Math.floor(((yUm - y0) / Math.max(1e-6, y1 - y0)) * map.rows)))
  const bi = by * map.cols + bx
  const lv = vb.lvtGrid[bi]
  const rv = vb.rvtGrid[bi]
  const hv = vb.hvtGrid[bi]
  if (lv + rv + hv <= 0.005) return null
  const lvR = vb.lvtRegGrid[bi]
  const lvL = vb.lvtLlpGrid[bi]
  const rvR = vb.rvtRegGrid[bi]
  const rvL = vb.rvtLlpGrid[bi]
  const hvR = vb.hvtRegGrid[bi]
  const hvL = vb.hvtLlpGrid[bi]
  const evalFrac =
    vb.splitLlp && vb.focusClass === 'lvt' ? lvR
      : vb.splitLlp && vb.focusClass === 'lvt_llp' ? lvL
        : lv
  const focusFrac =
    vb.splitLlp && vb.focusClass === 'lvt' ? lvR
      : vb.splitLlp && vb.focusClass === 'lvt_llp' ? lvL
        : vb.splitLlp && vb.focusClass === 'rvt' ? rvR
          : vb.splitLlp && vb.focusClass === 'rvt_llp' ? rvL
            : vb.splitLlp && vb.focusClass === 'hvt' ? hvR
              : vb.splitLlp && vb.focusClass === 'hvt_llp' ? hvL
                : lv
  const targetFrac = vb.targetLvtPct / 100
  const nearFrac = vb.nearLvtPct / 100
  const status: 'safe' | 'near' | 'over' =
    evalFrac + 1e-6 >= targetFrac ? 'over' : evalFrac + 1e-6 >= nearFrac ? 'near' : 'safe'
  const lvtPct = Math.round(lv * 100)
  const evalPct = Math.round(evalFrac * 100)
  const deltaPct = Math.round((evalPct - vb.targetLvtPct) * 10) / 10
  return {
    lvt: lvtPct,
    rvt: Math.round(rv * 100),
    hvt: Math.round(hv * 100),
    lvtReg: Math.round(lvR * 100),
    lvtLlp: Math.round(lvL * 100),
    rvtReg: Math.round(rvR * 100),
    rvtLlp: Math.round(rvL * 100),
    hvtReg: Math.round(hvR * 100),
    hvtLlp: Math.round(hvL * 100),
    status,
    deltaPct,
    focusValPct: Math.round(focusFrac * 100),
  }
}

export const DENSITY_DELTA_GRADIENT_CSS =
  'linear-gradient(90deg, #1d4ed8 0%, #38bdf8 28%, #e2e8f0 50%, #fb923c 72%, #dc2626 100%)'
export const DENSITY_DELTA_TICKS = ['-30%p', '-15%p', '0', '+15%p', '+30%p']

export interface ComputedDensityDeltaMap {
  dataUrl: string
  cols: number
  rows: number
  deltaGrid: Float32Array
  binUmW: number
  binUmH: number
  maxIncPct: number
  maxDecPct: number
  meanDeltaPct: number
  incBins: number
  decBins: number
  source: 'cell_pack' | 'density_grid'
}

const DELTA_INC_STOPS: [number, number, number, number][] = [
  [0.0, 253, 224, 71],
  [0.45, 249, 115, 22],
  [1.0, 220, 38, 38],
]

const DELTA_DEC_STOPS: [number, number, number, number][] = [
  [0.0, 125, 211, 252],
  [0.45, 14, 165, 233],
  [1.0, 29, 78, 216],
]

function mapDeltaToRgba(deltaFrac: number): [number, number, number, number] {
  const abs = Math.abs(deltaFrac)
  if (abs < 0.025) return [0, 0, 0, 0]
  const norm = Math.min(1, (abs - 0.025) / 0.275)
  const [r, g, b] = sampleColorRamp(norm, deltaFrac >= 0 ? DELTA_INC_STOPS : DELTA_DEC_STOPS)
  const a = Math.round((0.36 + Math.pow(norm, 0.65) * 0.56) * 255)
  return [r, g, b, a]
}

interface CachedRasterSum {
  store: CellPackStore
  covRev: number
  vtLoadedCount: number
  drvLoadedCount: number
  nodeIdsRef: readonly number[]
  nodeIdsLen: number
  result: { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number } | null
}

const rasterSumCache: CachedRasterSum[] = []

function buildRasterSum(
  store: CellPackStore | null,
  nodeIds: number[],
): { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number } | null {
  if (!store || !nodeIds.length) return null
  const covRev = store.coverageRev
  const vtLoadedCount = store.loadedVtRasterCount
  const drvLoadedCount = store.loadedDriveRasterCount
  for (let i = 0; i < rasterSumCache.length; i++) {
    const entry = rasterSumCache[i]
    if (
      entry.store === store
      && entry.covRev === covRev
      && entry.vtLoadedCount === vtLoadedCount
      && entry.drvLoadedCount === drvLoadedCount
      && entry.nodeIdsRef === nodeIds
      && entry.nodeIdsLen === nodeIds.length
    ) {
      if (i > 0) {
        rasterSumCache.splice(i, 1)
        rasterSumCache.unshift(entry)
      }
      return entry.result
    }
  }
  const idx = store.index
  const [cw, ch] = idx.coverage.raster
  const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
  const invDbu = 1 / idx.dbu
  const covLong = Math.max(cw, ch)
  const isFullDieNodes = nodeIds.length >= store.coverageMetaByNode.size

  // Prefer higher-resolution full-die attribute raster (`vt_raster` / `drive_raster`, up to 2048px = 4.88 µm/px on 10mm die)
  // whenever available and strictly finer than `coverage.raster` (also doubles resolution on legacy DBs with 256px coverage / 512px vt_raster!).
  let result: { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number } | null = null
  if (isFullDieNodes) {
    const vtIdx = store.isVtRasterReady ? idx.vt_raster : null
    const drvIdx = store.isDriveRasterReady ? idx.drive_raster : null
    const vtLong = vtIdx ? Math.max(vtIdx.raster[0], vtIdx.raster[1]) : 0
    const drvLong = drvIdx ? Math.max(drvIdx.raster[0], drvIdx.raster[1]) : 0
    if (vtIdx && vtLong > covLong && vtLong >= drvLong) {
      const [rw, rh] = vtIdx.raster
      const buf = new Float32Array(rw * rh)
      let anyNonZero = false
      for (const chName of vtIdx.channels) {
        const blk = store.getVtRasterChannel(chName)
        if (!blk) continue
        for (let py = 0; py < blk.bh; py++) {
          const gy = blk.by + py
          if (gy < 0 || gy >= rh) continue
          const srcRow = py * blk.bw
          const dstRow = gy * rw
          for (let px = 0; px < blk.bw; px++) {
            const gx = blk.bx + px
            if (gx < 0 || gx >= rw) continue
            const v = blk.data[srcRow + px]
            if (v > 0) {
              anyNonZero = true
              buf[dstRow + gx] += v / 255
            }
          }
        }
      }
      if (anyNonZero) {
        result = {
          buf,
          rw,
          rh,
          x0: dx0 * invDbu,
          y0: dy0 * invDbu,
          w: Math.max(1e-6, (dx1 - dx0) * invDbu),
          h: Math.max(1e-6, (dy1 - dy0) * invDbu),
        }
      }
    } else if (drvIdx && drvLong > covLong) {
      const [rw, rh] = drvIdx.raster
      const buf = new Float32Array(rw * rh)
      let anyNonZero = false
      for (const chName of drvIdx.channels) {
        const blk = store.getDriveRasterChannel(chName)
        if (!blk) continue
        for (let py = 0; py < blk.bh; py++) {
          const gy = blk.by + py
          if (gy < 0 || gy >= rh) continue
          const srcRow = py * blk.bw
          const dstRow = gy * rw
          for (let px = 0; px < blk.bw; px++) {
            const gx = blk.bx + px
            if (gx < 0 || gx >= rw) continue
            const v = blk.data[srcRow + px]
            if (v > 0) {
              anyNonZero = true
              buf[dstRow + gx] += v / 255
            }
          }
        }
      }
      if (anyNonZero) {
        result = {
          buf,
          rw,
          rh,
          x0: dx0 * invDbu,
          y0: dy0 * invDbu,
          w: Math.max(1e-6, (dx1 - dx0) * invDbu),
          h: Math.max(1e-6, (dy1 - dy0) * invDbu),
        }
      }
    }
  }

  if (!result) {
    const rw = cw
    const rh = ch
    const buf = new Float32Array(rw * rh)
    let anyCov = false
    for (const nid of nodeIds) {
      const cov = store.getCoverage(nid)
      if (!cov) continue
      anyCov = true
      for (let py = 0; py < cov.bh; py++) {
        const gy = cov.by + py
        if (gy < 0 || gy >= rh) continue
        const srcRow = py * cov.bw
        const dstRow = gy * rw
        for (let px = 0; px < cov.bw; px++) {
          const gx = cov.bx + px
          if (gx < 0 || gx >= rw) continue
          const v = cov.data[srcRow + px]
          if (v > 0) buf[dstRow + gx] += v / 255
        }
      }
    }
    result = anyCov
      ? {
          buf,
          rw,
          rh,
          x0: dx0 * invDbu,
          y0: dy0 * invDbu,
          w: Math.max(1e-6, (dx1 - dx0) * invDbu),
          h: Math.max(1e-6, (dy1 - dy0) * invDbu),
        }
      : null
  }
  rasterSumCache.unshift({ store, covRev, vtLoadedCount, drvLoadedCount, nodeIdsRef: nodeIds, nodeIdsLen: nodeIds.length, result })
  if (rasterSumCache.length > 3) rasterSumCache.length = 3
  return result
}

function buildSat(buf: Float32Array, rw: number, rh: number): Float64Array {
  const satW = rw + 1
  const sat = new Float64Array(satW * (rh + 1))
  for (let ry = 0; ry < rh; ry++) {
    let rowAcc = 0
    const srcRow = ry * rw
    const curRow = (ry + 1) * satW
    const prevRow = ry * satW
    for (let rx = 0; rx < rw; rx++) {
      rowAcc += Math.min(1.0, buf[srcRow + rx])
      sat[curRow + rx + 1] = sat[prevRow + rx + 1] + rowAcc
    }
  }
  return sat
}

function sampleCoarseUtil(scene: FloorplanScene, cols: number, rows: number): Float32Array | null {
  const g = scene.density_grid_size
  if (!(g > 0 && scene.density_grid.length === g * g)) return null
  const out = new Float32Array(cols * rows)
  for (let by = 0; by < rows; by++) {
    const gy = Math.max(0, Math.min(g - 1, Math.floor(((by + 0.5) / rows) * g)))
    for (let bx = 0; bx < cols; bx++) {
      const gx = Math.max(0, Math.min(g - 1, Math.floor(((bx + 0.5) / cols) * g)))
      out[by * cols + bx] = Math.max(0, Math.min(1, (Number(scene.density_grid[gy * g + gx]) || 0) / 100))
    }
  }
  return out
}

function rasterToBins(
  r: { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number },
  dieBbox: [number, number, number, number],
  cols: number,
  rows: number,
): Float32Array {
  const [x0, y0, x1, y1] = dieBbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)
  const out = new Float32Array(cols * rows)
  const cnt = new Uint32Array(cols * rows)
  for (let ry = 0; ry < r.rh; ry++) {
    const wy = r.y0 + ((ry + 0.5) / r.rh) * r.h
    const by = Math.floor(((wy - y0) / dh) * rows)
    if (by < 0 || by >= rows) continue
    const rRow = ry * r.rw
    const bRow = by * cols
    for (let rx = 0; rx < r.rw; rx++) {
      const wx = r.x0 + ((rx + 0.5) / r.rw) * r.w
      const bx = Math.floor(((wx - x0) / dw) * cols)
      if (bx < 0 || bx >= cols) continue
      const bi = bRow + bx
      out[bi] += Math.min(1.15, r.buf[rRow + rx])
      cnt[bi] += 1
    }
  }
  for (let i = 0; i < out.length; i++) {
    if (cnt[i] > 0) out[i] = Math.min(1.0, out[i] / cnt[i])
  }
  return out
}

export function computeDensityDeltaMap(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  compareScene: FloorplanScene | null,
  compareCellPackStore: CellPackStore | null,
  compareAllCellNodeIds: number[],
): ComputedDensityDeltaMap | null {
  if (!compareScene || typeof document === 'undefined') return null
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

  const curR = buildRasterSum(cellPackStore, allCellNodeIds)
  const cmpR = buildRasterSum(compareCellPackStore, compareAllCellNodeIds)
  const usePack = Boolean(curR && cmpR)

  const curBins = usePack && curR ? rasterToBins(curR, scene.die_bbox, cols, rows) : sampleCoarseUtil(scene, cols, rows)
  const cmpBins = usePack && cmpR ? rasterToBins(cmpR, scene.die_bbox, cols, rows) : sampleCoarseUtil(compareScene, cols, rows)
  if (!curBins || !cmpBins) return null

  const deltaGrid = new Float32Array(totalBins)
  let maxInc = 0
  let maxDec = 0
  let sumDelta = 0
  let activeBins = 0
  let incBins = 0
  let decBins = 0
  for (let i = 0; i < totalBins; i++) {
    const d = (curBins[i] - cmpBins[i]) * 100
    deltaGrid[i] = d
    if (curBins[i] >= 0.04 || cmpBins[i] >= 0.04) {
      sumDelta += d
      activeBins += 1
      if (d > maxInc) maxInc = d
      if (d < maxDec) maxDec = d
      if (d >= 8) incBins += 1
      if (d <= -8) decBins += 1
    }
  }

  let dataUrl: string | null = null
  if (usePack && curR && cmpR) {
    const satCur = buildSat(curR.buf, curR.rw, curR.rh)
    const satCmp = buildSat(cmpR.buf, cmpR.rw, cmpR.rh)
    const { halfW: halfWCur, halfH: halfHCur } = computePhysicalSatHalfPx(curR.w, curR.h, curR.rw, curR.rh, 28)
    const { halfW: halfWCmp, halfH: halfHCmp } = computePhysicalSatHalfPx(cmpR.w, cmpR.h, cmpR.rw, cmpR.rh, 28)

    const { outW, outH } = computeMaskedRasterDims(curR.rw, curR.rh)
    const invOutW = dw / outW
    const invOutH = dh / outH
    const satWCur = curR.rw + 1
    const satWCmp = cmpR.rw + 1

    dataUrl = renderRgbaCanvasToDataUrl(outW, outH, data => {
      for (let oy = 0; oy < outH; oy++) {
        const wy = y0 + (outH - 0.5 - oy) * invOutH
        const ryA = Math.floor(((wy - curR.y0) / curR.h) * curR.rh)
        const ryB = Math.floor(((wy - cmpR.y0) / cmpR.h) * cmpR.rh)
        if (ryA < 0 || ryA >= curR.rh || ryB < 0 || ryB >= cmpR.rh) continue

        const sy0A = Math.max(0, ryA - halfHCur), sy1A = Math.min(curR.rh - 1, ryA + halfHCur)
        const sy0B = Math.max(0, ryB - halfHCmp), sy1B = Math.min(cmpR.rh - 1, ryB + halfHCmp)
        const rRowA = ryA * curR.rw
        const rRowB = ryB * cmpR.rw
        const dstRow = oy * outW

        for (let ox = 0; ox < outW; ox++) {
          const wx = x0 + (ox + 0.5) * invOutW
          const rxA = Math.floor(((wx - curR.x0) / curR.w) * curR.rw)
          const rxB = Math.floor(((wx - cmpR.x0) / cmpR.w) * cmpR.rw)
          if (rxA < 0 || rxA >= curR.rw || rxB < 0 || rxB >= cmpR.rw) continue
          const covA = curR.buf[rRowA + rxA]
          const covB = cmpR.buf[rRowB + rxB]
          const maxCov = Math.max(covA, covB)
          if (maxCov <= 0.015) continue

          const sx0A = Math.max(0, rxA - halfWCur), sx1A = Math.min(curR.rw - 1, rxA + halfWCur)
          const sumA = satCur[(sy1A + 1) * satWCur + sx1A + 1] - satCur[sy0A * satWCur + sx1A + 1] - satCur[(sy1A + 1) * satWCur + sx0A] + satCur[sy0A * satWCur + sx0A]
          const uA = Math.min(1.0, sumA / ((sx1A - sx0A + 1) * (sy1A - sy0A + 1)))

          const sx0B = Math.max(0, rxB - halfWCmp), sx1B = Math.min(cmpR.rw - 1, rxB + halfWCmp)
          const sumB = satCmp[(sy1B + 1) * satWCmp + sx1B + 1] - satCmp[sy0B * satWCmp + sx1B + 1] - satCmp[(sy1B + 1) * satWCmp + sx0B] + satCmp[sy0B * satWCmp + sx0B]
          const uB = Math.min(1.0, sumB / ((sx1B - sx0B + 1) * (sy1B - sy0B + 1)))

          const [r, gCol, b, baseA] = mapDeltaToRgba(uA - uB)
          if (baseA <= 0) continue
          const alpha = Math.round(Math.min(1, Math.pow(Math.min(1, maxCov), 0.35)) * baseA)
          const o = (dstRow + ox) * 4
          data[o] = r
          data[o + 1] = gCol
          data[o + 2] = b
          data[o + 3] = alpha
        }
      }
    })
  } else {
    dataUrl = rasterizeUpsampledCoarseToDataUrl(cols, rows, (nx, ny, _bx, _by, bi) => {
      if (curBins[bi] < 0.03 && cmpBins[bi] < 0.03) return null
      const fx = nx * cols - 0.5
      const fy = ny * rows - 0.5
      const xA = Math.max(0, Math.min(cols - 1, Math.floor(fx)))
      const xB = Math.max(0, Math.min(cols - 1, xA + 1))
      const yA = Math.max(0, Math.min(rows - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(rows - 1, yA + 1))
      const tx = Math.max(0, Math.min(1, fx - xA))
      const ty = Math.max(0, Math.min(1, fy - yA))

      const d00 = curBins[yA * cols + xA] - cmpBins[yA * cols + xA]
      const d10 = curBins[yA * cols + xB] - cmpBins[yA * cols + xB]
      const d01 = curBins[yB * cols + xA] - cmpBins[yB * cols + xA]
      const d11 = curBins[yB * cols + xB] - cmpBins[yB * cols + xB]
      const delta = d00 * (1 - tx) * (1 - ty) + d10 * tx * (1 - ty) + d01 * (1 - tx) * ty + d11 * tx * ty
      return mapDeltaToRgba(delta)
    })
  }
  if (!dataUrl) return null

  return {
    dataUrl,
    cols,
    rows,
    deltaGrid,
    binUmW,
    binUmH,
    maxIncPct: Math.round(maxInc),
    maxDecPct: Math.round(maxDec),
    meanDeltaPct: activeBins > 0 ? Math.round((sumDelta / activeBins) * 10) / 10 : 0,
    incBins,
    decBins,
    source: usePack ? 'cell_pack' : 'density_grid',
  }
}

export function sampleDensityDeltaAtUm(
  map: ComputedDensityDeltaMap | null,
  dieBbox: [number, number, number, number],
  xUm: number,
  yUm: number,
): number | null {
  if (!map) return null
  const [x0, y0, x1, y1] = dieBbox
  if (xUm < x0 || xUm > x1 || yUm < y0 || yUm > y1) return null
  const bx = Math.max(0, Math.min(map.cols - 1, Math.floor(((xUm - x0) / Math.max(1e-6, x1 - x0)) * map.cols)))
  const by = Math.max(0, Math.min(map.rows - 1, Math.floor(((yUm - y0) / Math.max(1e-6, y1 - y0)) * map.rows)))
  return Math.round(map.deltaGrid[by * map.cols + bx])
}
