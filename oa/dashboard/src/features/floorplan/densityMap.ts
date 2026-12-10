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

export type VtDensityKey = 'lvt' | 'rvt' | 'hvt'
export type VtDetailKey = 'lvt' | 'lvt_llp' | 'rvt' | 'rvt_llp' | 'hvt' | 'hvt_llp'
export type VtFocusClass = 'all' | VtDetailKey
export type DriveBucketKey = 'sub1x' | 'd1_d3' | 'd4_plus'
export type DriveFocusBucket = 'all' | DriveBucketKey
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

export interface DriveFocusMeta {
  bucket: DriveFocusBucket
  label: string
  shortLabel: string
  filterLabel: string
  ticks: string[]
  gradientCss: string
  stops: [number, number, number, number][]
  thresholds: readonly number[]
  defaultHotspotPct: number
  hotspotPrefix: string
  peakLabel: string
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

/** Cool Sub-1x (emerald) -> D1~D3 (blue) spectrum for low-D4+ regions in unified Drive view. */
const DRIVE_COOL_STOPS: [number, number, number, number][] = [
  [0.0, 16, 185, 129],  // Sub-1x emerald (#10b981)
  [0.5, 6, 182, 212],   // cyan (#06b6d4)
  [1.0, 37, 99, 235],   // D1~D3 blue (#2563eb)
]

/** Hot D4+ high-drive ramp (yellow -> amber -> orange -> red -> crimson). */
const DRIVE_HIGH_STOPS: [number, number, number, number][] = [
  [0.0, 253, 224, 71],  // yellow-300 (#fde047)
  [0.20, 250, 204, 21], // yellow-400 (#facc15)
  [0.44, 245, 158, 11], // amber-500 (#f59e0b)
  [0.66, 249, 115, 22], // orange-500 (#f97316)
  [0.85, 239, 68, 68],  // red-500 (#ef4444)
  [1.0, 185, 28, 28],   // red-700 (#b91c1c)
]

/** Unified Drive legend ramp (cool Sub-1x/D1~D3 context -> hot D4+ emphasis). */
const DRIVE_UNIFIED_LEGEND_STOPS: [number, number, number, number][] = [
  [0.0, 16, 185, 129],  // Sub-1x emerald
  [0.14, 6, 182, 212],  // cyan
  [0.28, 37, 99, 235],  // D1~D3 blue
  [0.44, 250, 204, 21], // D4+ yellow
  [0.60, 245, 158, 11], // D4+ amber
  [0.74, 249, 115, 22], // D4+ orange
  [0.88, 239, 68, 68],  // D4+ red
  [1.0, 185, 28, 28],   // D4+ deep crimson
]

/** Focused Sub-1x (<D1) emerald-teal ramp. */
const DRIVE_SUB1X_FOCUS_STOPS: [number, number, number, number][] = [
  [0.0, 167, 243, 208], // emerald-200 (#a7f3d0)
  [0.28, 52, 211, 153], // emerald-400 (#34d399)
  [0.55, 16, 185, 129], // emerald-500 (#10b981)
  [0.80, 5, 150, 105],  // emerald-600 (#059669)
  [1.0, 4, 120, 87],    // emerald-700 (#047857)
]

/** Focused D1~D3 standard-drive sky-blue-indigo ramp. */
const DRIVE_D1_D3_FOCUS_STOPS: [number, number, number, number][] = [
  [0.0, 186, 230, 253], // sky-200 (#bae6fd)
  [0.28, 56, 189, 248], // sky-400 (#38bdf8)
  [0.58, 59, 130, 246], // blue-500 (#3b82f6)
  [0.80, 37, 99, 235],  // blue-600 (#2563eb)
  [1.0, 29, 78, 216],   // blue-700 (#1d4ed8)
]

export const DRIVE_FOCUS_ORDER: readonly DriveFocusBucket[] = ['all', 'sub1x', 'd1_d3', 'd4_plus']

export const DRIVE_FOCUS_META: Record<DriveFocusBucket, DriveFocusMeta> = {
  all: {
    bucket: 'all',
    label: '통합',
    shortLabel: 'Drive Strength',
    filterLabel: 'D4+ 강조',
    ticks: ['Sub-1x', 'D1~D3', 'D4+ 15%', '30%', '55%+'],
    gradientCss: 'linear-gradient(90deg, #10b981 0%, #06b6d4 14%, #2563eb 28%, #facc15 44%, #f59e0b 60%, #f97316 74%, #ef4444 88%, #b91c1c 100%)',
    stops: DRIVE_UNIFIED_LEGEND_STOPS,
    thresholds: [0, 15, 25, 40],
    defaultHotspotPct: 25,
    hotspotPrefix: 'D4+',
    peakLabel: 'D4+ 최대',
  },
  sub1x: {
    bucket: 'sub1x',
    label: 'Sub-1x',
    shortLabel: 'Drive · Sub-1x',
    filterLabel: 'Sub-1x 필터',
    ticks: ['0%', '10%', '20%', '30%', '45%+'],
    gradientCss: 'linear-gradient(90deg, #a7f3d0 0%, #34d399 28%, #10b981 55%, #059669 80%, #047857 100%)',
    stops: DRIVE_SUB1X_FOCUS_STOPS,
    thresholds: [0, 10, 20, 35],
    defaultHotspotPct: 20,
    hotspotPrefix: 'Sub-1x',
    peakLabel: 'Sub-1x 최대',
  },
  d1_d3: {
    bucket: 'd1_d3',
    label: 'D1~D3',
    shortLabel: 'Drive · D1~D3',
    filterLabel: 'D1~D3 필터',
    ticks: ['20%', '40%', '60%', '80%', '95%+'],
    gradientCss: 'linear-gradient(90deg, #bae6fd 0%, #38bdf8 28%, #3b82f6 58%, #2563eb 80%, #1d4ed8 100%)',
    stops: DRIVE_D1_D3_FOCUS_STOPS,
    thresholds: [0, 50, 70, 85],
    defaultHotspotPct: 70,
    hotspotPrefix: 'D1~D3',
    peakLabel: 'D1~D3 최대',
  },
  d4_plus: {
    bucket: 'd4_plus',
    label: 'D4+',
    shortLabel: 'Drive · D4+',
    filterLabel: 'D4+ 필터',
    ticks: ['0%', '15%', '25%', '40%', '55%+'],
    gradientCss: 'linear-gradient(90deg, #fde047 0%, #facc15 20%, #f59e0b 44%, #f97316 66%, #ef4444 85%, #b91c1c 100%)',
    stops: DRIVE_HIGH_STOPS,
    thresholds: [0, 15, 25, 40],
    defaultHotspotPct: 25,
    hotspotPrefix: 'D4+',
    peakLabel: 'D4+ 최대',
  },
}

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
    label: 'Drive Strength (Sub-1x · D1~D3 · D4+)',
    shortLabel: 'Drive Strength',
    ticks: DRIVE_FOCUS_META.all.ticks,
    gradientCss: DRIVE_FOCUS_META.all.gradientCss,
    stops: DRIVE_FOCUS_META.all.stops,
    hotspotThresholdPct: DRIVE_FOCUS_META.all.defaultHotspotPct,
    hotspotLabel: 'D4+ ≥25%',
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
}

export interface DriveBreakdownSummary {
  /** Per-bin Sub-1x (<D1) / D1~D3 / D4+ (>=D4) area fractions [0, 1] on a strict std-cell-only area basis. */
  sub1xGrid: Float32Array
  d1d3Grid: Float32Array
  d4PlusGrid: Float32Array
  meanSub1xPct: number
  meanD1d3Pct: number
  meanD4PlusPct: number
  peakSub1xPct: number
  peakD1d3Pct: number
  peakD4PlusPct: number
  focusBucket: DriveFocusBucket
  minPct: number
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
  source: 'cell_pack' | 'density_grid' | 'def_vt_grid' | 'def_drive_grid' | 'csv_hierarchy'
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
const LLP_VT_DETAIL_KEYS: readonly ('lvt_llp' | 'rvt_llp' | 'hvt_llp')[] = ['lvt_llp', 'rvt_llp', 'hvt_llp']

export function hasVtHeatmapData(
  scene: FloorplanScene | null | undefined,
  metrics?: FloorplanMetricsData | null,
): boolean {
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

export function hasVtLlpData(
  scene: FloorplanScene | null | undefined,
  metrics?: FloorplanMetricsData | null,
): boolean {
  if (scene) {
    const g = scene.density_grid_size
    const grids = scene.vt_density_grids
    if (g > 0 && grids) {
      const expected = g * g
      for (const k of LLP_VT_DETAIL_KEYS) {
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
    for (const k of LLP_VT_DETAIL_KEYS) {
      const rootV = pickVthDetailPct(metrics.root?.vth, k)
      if (rootV !== null && rootV > 0) return true
      for (const inst of metrics.instances || []) {
        const v = pickVthDetailPct(inst.vth, k)
        if (v !== null && v > 0) return true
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
): boolean {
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
): { lookup: (rawPath: string) => T | null; hasAny: boolean; mapSize: number } {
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
  const lookup = (rawPath: string): T | null => lookupInMaps(rawPath, activePrefix) ?? rootValue
  return { lookup, hasAny, mapSize: exactMap.size }
}

function buildCsvDriveTripletLookup(
  metrics: FloorplanMetricsData | null | undefined,
  samplePaths?: readonly string[],
  designName?: string,
): { lookup: (rawPath: string) => DriveTriplet | null; rootTriplet: DriveTriplet | null; hasAny: boolean } {
  const rootTriplet = pickDriveTriplet(metrics?.root?.drive)
  const idx = buildCsvHierarchyIndex(metrics, inst => pickDriveTriplet(inst.drive), rootTriplet, samplePaths, designName)
  return { lookup: idx.lookup, rootTriplet, hasAny: idx.hasAny }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function sampleRamp(t: number, stops: [number, number, number, number][]): [number, number, number] {
  const c = Math.max(0, Math.min(1, t))
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, r0, g0, b0] = stops[i]
    const [t1, r1, g1, b1] = stops[i + 1]
    if (c <= t1 || i === stops.length - 2) {
      const f = t1 > t0 ? Math.max(0, Math.min(1, (c - t0) / (t1 - t0))) : 0
      return [Math.round(lerp(r0, r1, f)), Math.round(lerp(g0, g1, f)), Math.round(lerp(b0, b1, f))]
    }
  }
  const last = stops[stops.length - 1]
  return [last[1], last[2], last[3]]
}

function mapGridValueToRgba(v: number): [number, number, number, number] {
  if (v < 0.03) return [0, 0, 0, 0]
  const [r, g, b] = sampleRamp(v, CELL_DENSITY_STOPS)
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

function sampleRampInto(t: number, stops: [number, number, number, number][], out: [number, number, number]): void {
  const c = Math.max(0, Math.min(1, t))
  for (let i = 0; i < stops.length - 1; i++) {
    const s0 = stops[i]
    const s1 = stops[i + 1]
    if (c <= s1[0] || i === stops.length - 2) {
      const span = s1[0] - s0[0]
      const f = span > 0 ? Math.max(0, Math.min(1, (c - s0[0]) / span)) : 0
      out[0] = Math.round(s0[1] + (s1[1] - s0[1]) * f)
      out[1] = Math.round(s0[2] + (s1[2] - s0[2]) * f)
      out[2] = Math.round(s0[3] + (s1[3] - s0[3]) * f)
      return
    }
  }
  const last = stops[stops.length - 1]
  out[0] = last[1]
  out[1] = last[2]
  out[2] = last[3]
}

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
        sampleRampInto(overT, overStops, _vtRampRgbA)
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
        sampleRampInto(nearT, VT_LVT_NEAR_STOPS, _vtRampRgbA)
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
    sampleRampInto(intensity, SINGLE_VT_RAMPS[focusClass].stops, _vtRampRgbA)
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
      sampleRampInto(overT, VT_LVT_OVER_STOPS, _vtRampRgbA)
      sampleRampInto(overT, VT_LVT_LLP_OVER_STOPS, _vtRampRgbB)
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
    sampleRampInto(overT, VT_LVT_OVER_STOPS, _vtRampRgbA)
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
    sampleRampInto(nearT, VT_LVT_NEAR_STOPS, _vtRampRgbA)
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
  sampleRampInto(rvtShare, VT_COOL_STOPS, _vtRampRgbA)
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
  loadedCovCount: number
  metrics: FloorplanMetricsData | null | undefined
  splitLlpMatters: boolean
  splitLlpPref: boolean
  source: 'def_vt_grid' | 'csv_hierarchy'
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

function countLoadedCoverages(cellPackStore: CellPackStore | null, allCellNodeIds: number[]): number {
  if (!cellPackStore || allCellNodeIds.length === 0) return 0
  let loaded = 0
  for (let i = 0; i < allCellNodeIds.length; i++) {
    if (cellPackStore.getCoverage(allCellNodeIds[i])) loaded += 1
  }
  return loaded
}

function getOrPrepareVtSpatialField(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics: FloorplanMetricsData | null | undefined,
  splitLlp: boolean,
): PreparedVtSpatialField | null {
  const loadedCovCount = countLoadedCoverages(cellPackStore, allCellNodeIds)
  for (let i = 0; i < vtSpatialFieldCache.length; i++) {
    const entry = vtSpatialFieldCache[i]
    if (
      entry.scene === scene
      && entry.cellPackStore === cellPackStore
      && entry.allCellNodeIds === allCellNodeIds
      && entry.allCellNodeIdsLen === allCellNodeIds.length
      && entry.loadedCovCount === loadedCovCount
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

  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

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
    source: 'def_vt_grid' | 'csv_hierarchy',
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
      loadedCovCount,
      metrics,
      splitLlpMatters,
      splitLlpPref: splitLlp,
      source,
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

  // Path A: Exact spatial std-cell-only VT grids extracted from DEF/LEF, masked to high-res cell_pack footprint
  if (useDefPath) {
    const sampleVtSixAtNorm = (nx: number, ny: number): [number, number, number, number, number, number] => {
      const fx = nx * g - 0.5
      const fy = ny * g - 0.5
      const xA = Math.max(0, Math.min(g - 1, Math.floor(fx)))
      const xB = Math.max(0, Math.min(g - 1, xA + 1))
      const yA = Math.max(0, Math.min(g - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(g - 1, yA + 1))
      const tx = Math.max(0, Math.min(1, fx - xA))
      const ty = Math.max(0, Math.min(1, fy - yA))
      const corners: [number, number][] = [
        [yA * g + xA, (1 - tx) * (1 - ty)],
        [yA * g + xB, tx * (1 - ty)],
        [yB * g + xA, (1 - tx) * ty],
        [yB * g + xB, tx * ty],
      ]
      let wSum = 0
      let lSum = 0
      let rSum = 0
      let hSum = 0
      let llSum = 0
      let rlSum = 0
      let hlSum = 0
      for (const [ti, bw] of corners) {
        const lv = rawLvt ? Math.max(0, Math.min(1, (Number(rawLvt[ti]) || 0) / 100)) : 0
        const rv = rawRvt ? Math.max(0, Math.min(1, (Number(rawRvt[ti]) || 0) / 100)) : 0
        const hv = rawHvt ? Math.max(0, Math.min(1, (Number(rawHvt[ti]) || 0) / 100)) : 0
        const llv = rawLvtLlp ? Math.max(0, Math.min(1, (Number(rawLvtLlp[ti]) || 0) / 100)) : 0
        const rlv = rawRvtLlp ? Math.max(0, Math.min(1, (Number(rawRvtLlp[ti]) || 0) / 100)) : 0
        const hlv = rawHvtLlp ? Math.max(0, Math.min(1, (Number(rawHvtLlp[ti]) || 0) / 100)) : 0
        const vtSum = lv + rv + hv + llv + rlv + hlv
        const dens = hasCoarseDensity ? Math.max(0, Math.min(1, (Number(scene.density_grid[ti]) || 0) / 100)) : (vtSum > 0 ? 1 : 0)
        // Skip empty / macro-only tiles so they never dilute neighboring std-cell ratios
        if (dens <= 0 && vtSum <= 0) continue
        const w = bw * Math.max(0.02, dens)
        lSum += lv * w
        rSum += rv * w
        hSum += hv * w
        llSum += llv * w
        rlSum += rlv * w
        hlSum += hlv * w
        wSum += w
      }
      if (wSum <= 0) return [0, 0, 0, 0, 0, 0]
      const invW = 1 / wSum
      return [
        Math.max(0, Math.min(1, lSum * invW)),
        Math.max(0, Math.min(1, rSum * invW)),
        Math.max(0, Math.min(1, hSum * invW)),
        Math.max(0, Math.min(1, llSum * invW)),
        Math.max(0, Math.min(1, rlSum * invW)),
        Math.max(0, Math.min(1, hlSum * invW)),
      ]
    }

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
      const maxOutLong = 1024
      const scale = Math.max(rw, rh) > maxOutLong ? maxOutLong / Math.max(rw, rh) : 1
      const outW = Math.max(1, Math.round(rw * scale))
      const outH = Math.max(1, Math.round(rh * scale))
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
      const invOutW = dw / outW
      const invOutH = dh / outH
      const invPDieW = rw / pDieW
      const invPDieH = rh / pDieH

      for (let oy = 0; oy < outH; oy++) {
        const wy = y0 + (outH - 0.5 - oy) * invOutH
        const ry = Math.floor((wy - pDieY0) * invPDieH)
        if (ry < 0 || ry >= rh) continue
        const ny = (wy - y0) / dh
        const rRow = ry * rw
        const dstRow = oy * outW
        for (let ox = 0; ox < outW; ox++) {
          const wx = x0 + (ox + 0.5) * invOutW
          const rx = Math.floor((wx - pDieX0) * invPDieW)
          if (rx < 0 || rx >= rw) continue
          const cov = buf[rRow + rx]
          if (cov <= 0.015) continue
          const [lvR, rvR, hvR, lvL, rvL, hvL] = sampleVtSixAtNorm((wx - x0) / dw, ny)
          if (Math.min(1, lvR + lvL) + Math.min(1, rvR + rvL) + Math.min(1, hvR + hvL) < 0.01) continue
          const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
          occByteOff[occCount] = (dstRow + ox) * 4
          occLvtReg[occCount] = Math.round(lvR * 65535)
          occRvtReg[occCount] = Math.round(rvR * 65535)
          occHvtReg[occCount] = Math.round(hvR * 65535)
          occLvtLlp[occCount] = Math.round(lvL * 65535)
          occRvtLlp[occCount] = Math.round(rvL * 65535)
          occHvtLlp[occCount] = Math.round(hvL * 65535)
          occCellCov[occCount] = Math.round(cellCov * 65535)
          occCount += 1
        }
      }
      return commitField('def_vt_grid', hasDefLlpGrid, outW, outH, occCount, occByteOff, occLvtReg, occRvtReg, occHvtReg, occLvtLlp, occRvtLlp, occHvtLlp, occCellCov)
    }

    const outW = cols * 4
    const outH = rows * 4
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
    for (let oy = 0; oy < outH; oy++) {
      const ny = (outH - 0.5 - oy) / outH
      const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
      const dstRow = oy * outW
      for (let ox = 0; ox < outW; ox++) {
        const nx = (ox + 0.5) / outW
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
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
        if (nearDens < 0.03 && nearVtSum < 0.01) continue
        const [lvR, rvR, hvR, lvL, rvL, hvL] = sampleVtSixAtNorm(nx, ny)
        if (Math.min(1, lvR + lvL) + Math.min(1, rvR + rvL) + Math.min(1, hvR + hvL) < 0.01) continue
        occByteOff[occCount] = (dstRow + ox) * 4
        occLvtReg[occCount] = Math.round(lvR * 65535)
        occRvtReg[occCount] = Math.round(rvR * 65535)
        occHvtReg[occCount] = Math.round(hvR * 65535)
        occLvtLlp[occCount] = Math.round(lvL * 65535)
        occRvtLlp[occCount] = Math.round(rvL * 65535)
        occHvtLlp[occCount] = Math.round(hvL * 65535)
        occCellCov[occCount] = 65535
        occCount += 1
      }
    }
    return commitField('def_vt_grid', hasDefLlpGrid, outW, outH, occCount, occByteOff, occLvtReg, occRvtReg, occHvtReg, occLvtLlp, occRvtLlp, occHvtLlp, occCellCov)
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

      const halfW = Math.max(1, Math.floor(((binUmW / pDieW) * rw) / 4))
      const halfH = Math.max(1, Math.floor(((binUmH / pDieH) * rh) / 4))
      const maxOutLong = 1024
      const scale = Math.max(rw, rh) > maxOutLong ? maxOutLong / Math.max(rw, rh) : 1
      const outW = Math.max(1, Math.round(rw * scale))
      const outH = Math.max(1, Math.round(rh * scale))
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
      const invOutW = dw / outW
      const invOutH = dh / outH
      const invPDieW = rw / pDieW
      const invPDieH = rh / pDieH

      for (let oy = 0; oy < outH; oy++) {
        const wy = y0 + (outH - 0.5 - oy) * invOutH
        const ry = Math.floor((wy - pDieY0) * invPDieH)
        if (ry < 0 || ry >= rh) continue
        const rRow = ry * rw
        const sy0 = Math.max(0, ry - halfH)
        const sy1 = Math.min(rh - 1, ry + halfH)
        const satRow0 = sy0 * satW
        const satRow1 = (sy1 + 1) * satW
        const dstRow = oy * outW
        for (let ox = 0; ox < outW; ox++) {
          const wx = x0 + (ox + 0.5) * invOutW
          const rx = Math.floor((wx - pDieX0) * invPDieW)
          if (rx < 0 || rx >= rw) continue
          const cov = totBuf[rRow + rx]
          if (cov <= 0.015) continue
          const sx0 = Math.max(0, rx - halfW)
          const sx1 = Math.min(rw - 1, rx + halfW)
          const c11 = satRow1 + sx1 + 1
          const c01 = satRow0 + sx1 + 1
          const c10 = satRow1 + sx0
          const c00 = satRow0 + sx0
          const sumT = satTot[c11] - satTot[c01] - satTot[c10] + satTot[c00]
          if (sumT <= 1e-6) continue
          const invSumT = 1 / sumT
          const lvR = Math.max(0, Math.min(1, (satL[c11] - satL[c01] - satL[c10] + satL[c00]) * invSumT))
          const rvR = Math.max(0, Math.min(1, (satR[c11] - satR[c01] - satR[c10] + satR[c00]) * invSumT))
          const hvR = Math.max(0, Math.min(1, (satH[c11] - satH[c01] - satH[c10] + satH[c00]) * invSumT))
          const lvL = Math.max(0, Math.min(1, (satLL[c11] - satLL[c01] - satLL[c10] + satLL[c00]) * invSumT))
          const rvL = Math.max(0, Math.min(1, (satRL[c11] - satRL[c01] - satRL[c10] + satRL[c00]) * invSumT))
          const hvL = Math.max(0, Math.min(1, (satHL[c11] - satHL[c01] - satHL[c10] + satHL[c00]) * invSumT))
          if (Math.min(1, lvR + lvL) + Math.min(1, rvR + rvL) + Math.min(1, hvR + hvL) < 0.01) continue
          const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
          occByteOff[occCount] = (dstRow + ox) * 4
          occLvtReg[occCount] = Math.round(lvR * 65535)
          occRvtReg[occCount] = Math.round(rvR * 65535)
          occHvtReg[occCount] = Math.round(hvR * 65535)
          occLvtLlp[occCount] = Math.round(lvL * 65535)
          occRvtLlp[occCount] = Math.round(rvL * 65535)
          occHvtLlp[occCount] = Math.round(hvL * 65535)
          occCellCov[occCount] = Math.round(cellCov * 65535)
          occCount += 1
        }
      }
      return commitField('csv_hierarchy', csv.hasLlp, outW, outH, occCount, occByteOff, occLvtReg, occRvtReg, occHvtReg, occLvtLlp, occRvtLlp, occHvtLlp, occCellCov)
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

  const outW = cols * 4
  const outH = rows * 4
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
  for (let oy = 0; oy < outH; oy++) {
    const ny = (outH - 0.5 - oy) / outH
    const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
    const dstRow = oy * outW
    for (let ox = 0; ox < outW; ox++) {
      const nx = (ox + 0.5) / outW
      const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
      const bi = by * cols + bx
      const lvR = lvtRegBins[bi]
      const rvR = rvtRegBins[bi]
      const hvR = hvtRegBins[bi]
      const lvL = lvtLlpBins[bi]
      const rvL = rvtLlpBins[bi]
      const hvL = hvtLlpBins[bi]
      if (Math.min(1, lvR + lvL) + Math.min(1, rvR + rvL) + Math.min(1, hvR + hvL) < 0.01) continue
      occByteOff[occCount] = (dstRow + ox) * 4
      occLvtReg[occCount] = Math.round(lvR * 65535)
      occRvtReg[occCount] = Math.round(rvR * 65535)
      occHvtReg[occCount] = Math.round(hvR * 65535)
      occLvtLlp[occCount] = Math.round(lvL * 65535)
      occRvtLlp[occCount] = Math.round(rvL * 65535)
      occHvtLlp[occCount] = Math.round(hvL * 65535)
      occCellCov[occCount] = 65535
      occCount += 1
    }
  }
  return commitField('csv_hierarchy', csv.hasLlp, outW, outH, occCount, occByteOff, occLvtReg, occRvtReg, occHvtReg, occLvtLlp, occRvtLlp, occHvtLlp, occCellCov)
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
    },
  }
}

/**
 * Drive Strength pixel shader (Sub-1x <D1 / D1~D3 / D4+ >=D4, std-cell-only area basis):
 * - `all`: renders Sub-1x (emerald) <-> D1~D3 (blue) calm context in low-D4+ zones (<12% D4+)
 *   while highlighting elevated D4+ high-drive zones (>=12% D4+) in vivid yellow -> orange -> crimson.
 *   When `minFrac > 0`, hides regions below `minFrac` D4+ to isolate high-drive hotspots.
 * - `sub1x` / `d1_d3` / `d4_plus`: isolates a single drive bucket with a dedicated perceptual ramp
 *   and optional minimum-percentage threshold filter.
 */
function mapDriveToRgba(
  sub1x: number,
  d1d3: number,
  d4Plus: number,
  cellCov: number,
  focusBucket: DriveFocusBucket,
  minFrac: number,
): [number, number, number, number] {
  const total = sub1x + d1d3 + d4Plus
  if (total < 0.01) return [0, 0, 0, 0]

  if (focusBucket === 'sub1x') {
    if (sub1x <= 0.005 || (minFrac > 0 && sub1x + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const t = Math.max(0, Math.min(1, sub1x / 0.45))
    const [r, g, b] = sampleRamp(t, DRIVE_SUB1X_FOCUS_STOPS)
    const alpha = Math.round(cellCov * (0.38 + 0.56 * Math.pow(t, 0.55)) * 255)
    return [r, g, b, alpha]
  }
  if (focusBucket === 'd1_d3') {
    if (d1d3 <= 0.005 || (minFrac > 0 && d1d3 + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const t = Math.max(0, Math.min(1, (d1d3 - 0.20) / 0.75))
    const [r, g, b] = sampleRamp(t, DRIVE_D1_D3_FOCUS_STOPS)
    const alpha = Math.round(cellCov * (0.36 + 0.58 * Math.pow(t, 0.55)) * 255)
    return [r, g, b, alpha]
  }
  if (focusBucket === 'd4_plus') {
    if (d4Plus <= 0.005 || (minFrac > 0 && d4Plus + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const t = Math.max(0, Math.min(1, (d4Plus - 0.04) / 0.51))
    const [r, g, b] = sampleRamp(t, DRIVE_HIGH_STOPS)
    const alpha = Math.round(cellCov * (0.44 + 0.52 * Math.pow(t, 0.55)) * 255)
    return [r, g, b, alpha]
  }

  // Unified mode (`all`): Sub-1x / D1~D3 context + D4+ high-drive hotspot emphasis
  if (minFrac > 0) {
    if (d4Plus + 1e-6 < minFrac) return [0, 0, 0, 0]
    const hotT = Math.max(0, Math.min(1, (d4Plus - 0.10) / 0.45))
    const [r, g, b] = sampleRamp(hotT, DRIVE_HIGH_STOPS)
    const alpha = Math.round(cellCov * (0.62 + 0.34 * Math.pow(Math.max(0, Math.min(1, d4Plus / 0.55)), 0.52)) * 255)
    return [r, g, b, alpha]
  }
  if (d4Plus < 0.12) {
    const nonHigh = sub1x + d1d3
    // Map Sub-1x share directly against D1~D3 so Sub-1x heavy zones read vividly emerald while D1~D3 reads blue
    const subShare = nonHigh > 1e-4 ? Math.max(0, Math.min(1, sub1x / nonHigh)) : 0
    // Boost visual separation of Sub-1x (typical SoC Sub-1x share is 0..45%)
    const coolPos = 1 - Math.max(0, Math.min(1, subShare / 0.42))
    const [r, g, b] = sampleRamp(coolPos, DRIVE_COOL_STOPS)
    const coolFade = d4Plus <= 0.09 ? 1 : Math.max(0.65, 1 - ((d4Plus - 0.09) / 0.03) * 0.35)
    const alpha = Math.round(cellCov * 0.36 * coolFade * 255)
    return [r, g, b, alpha]
  }
  const hotT = Math.max(0, Math.min(1, (d4Plus - 0.12) / 0.43))
  const [r, g, b] = sampleRamp(hotT, DRIVE_HIGH_STOPS)
  const alpha = Math.round(cellCov * (0.46 + 0.50 * Math.pow(hotT, 0.56)) * 255)
  return [r, g, b, alpha]
}

function selectDriveMetricValue(sub1x: number, d1d3: number, d4Plus: number, focusBucket: DriveFocusBucket): number {
  if (focusBucket === 'sub1x') return sub1x
  if (focusBucket === 'd1_d3') return d1d3
  return d4Plus
}

function computeDriveStrengthMap(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics?: FloorplanMetricsData | null,
  focusBucket: DriveFocusBucket = 'all',
  driveMinPct = 0,
): ComputedDensityMap | null {
  if (typeof document === 'undefined') return null
  const minPct = Math.max(0, Math.min(100, Math.round(driveMinPct || 0)))
  const minFrac = minPct / 100
  const focusMeta = DRIVE_FOCUS_META[focusBucket]
  const hotspotCut = (minPct > 0 ? minPct : focusMeta.defaultHotspotPct) / 100

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

  const g = scene.density_grid_size
  const expected = g > 0 ? g * g : 0
  const rawSub1x = g > 0 && Array.isArray(scene.drive_density_grids?.sub1x) && scene.drive_density_grids!.sub1x!.length === expected
    ? scene.drive_density_grids!.sub1x!
    : null
  const rawD1d3 = g > 0 && Array.isArray(scene.drive_density_grids?.d1_d3) && scene.drive_density_grids!.d1_d3!.length === expected
    ? scene.drive_density_grids!.d1_d3!
    : null
  const rawD4Plus = g > 0 && Array.isArray(scene.drive_density_grids?.d4_plus) && scene.drive_density_grids!.d4_plus!.length === expected
    ? scene.drive_density_grids!.d4_plus!
    : null
  const hasDefDriveGrid = Boolean(
    expected > 0
    && (rawSub1x || rawD1d3 || rawD4Plus)
    && Array.from({ length: expected }, (_, i) => (rawSub1x?.[i] || 0) + (rawD1d3?.[i] || 0) + (rawD4Plus?.[i] || 0)).some(v => v > 0),
  )
  const hasCoarseDensity = expected > 0 && scene.density_grid.length === expected
  const cellPackRaster = buildRasterSum(cellPackStore, allCellNodeIds)

  const buildResult = (
    dataUrl: string,
    sub1xBins: Float32Array,
    d1d3Bins: Float32Array,
    d4PlusBins: Float32Array,
    peakSub1x: number,
    peakD1d3: number,
    peakD4Plus: number,
    sumSub1x: number,
    sumD1d3: number,
    sumD4Plus: number,
    weightTotal: number,
    hotspotBins: number,
    source: 'def_drive_grid' | 'csv_hierarchy',
  ): ComputedDensityMap => {
    const meanSub1xPct = weightTotal > 0 ? Math.round((sumSub1x / weightTotal) * 100) : 0
    const meanD1d3Pct = weightTotal > 0 ? Math.round((sumD1d3 / weightTotal) * 100) : 0
    const meanD4PlusPct = weightTotal > 0 ? Math.round((sumD4Plus / weightTotal) * 100) : 0
    const peakSub1xPct = Math.round(peakSub1x * 100)
    const peakD1d3Pct = Math.round(peakD1d3 * 100)
    const peakD4PlusPct = Math.round(peakD4Plus * 100)
    const activeGrid = focusBucket === 'sub1x' ? sub1xBins : focusBucket === 'd1_d3' ? d1d3Bins : d4PlusBins
    const activePeakPct = focusBucket === 'sub1x' ? peakSub1xPct : focusBucket === 'd1_d3' ? peakD1d3Pct : peakD4PlusPct
    const activeMeanPct = focusBucket === 'sub1x' ? meanSub1xPct : focusBucket === 'd1_d3' ? meanD1d3Pct : meanD4PlusPct
    return {
      mode: 'drive_strength',
      dataUrl,
      cols,
      rows,
      grid: activeGrid,
      binUmW,
      binUmH,
      peakPct: activePeakPct,
      meanPct: activeMeanPct,
      hotspotBins,
      source,
      driveBreakdown: {
        sub1xGrid: sub1xBins,
        d1d3Grid: d1d3Bins,
        d4PlusGrid: d4PlusBins,
        meanSub1xPct,
        meanD1d3Pct,
        meanD4PlusPct,
        peakSub1xPct,
        peakD1d3Pct,
        peakD4PlusPct,
        focusBucket,
        minPct,
      },
    }
  }

  // Path A: Exact spatial std-cell-only Drive grids extracted from DEF/LEF, masked to high-res cell_pack footprint
  if (hasDefDriveGrid) {
    const sampleDriveTripletAtNorm = (nx: number, ny: number): [number, number, number] => {
      const fx = nx * g - 0.5
      const fy = ny * g - 0.5
      const xA = Math.max(0, Math.min(g - 1, Math.floor(fx)))
      const xB = Math.max(0, Math.min(g - 1, xA + 1))
      const yA = Math.max(0, Math.min(g - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(g - 1, yA + 1))
      const tx = Math.max(0, Math.min(1, fx - xA))
      const ty = Math.max(0, Math.min(1, fy - yA))
      const corners: [number, number][] = [
        [yA * g + xA, (1 - tx) * (1 - ty)],
        [yA * g + xB, tx * (1 - ty)],
        [yB * g + xA, (1 - tx) * ty],
        [yB * g + xB, tx * ty],
      ]
      let wSum = 0
      let sSum = 0
      let mSum = 0
      let hSum = 0
      for (const [ti, bw] of corners) {
        const sv = rawSub1x ? Math.max(0, Math.min(1, (Number(rawSub1x[ti]) || 0) / 100)) : 0
        const mv = rawD1d3 ? Math.max(0, Math.min(1, (Number(rawD1d3[ti]) || 0) / 100)) : 0
        const hv = rawD4Plus ? Math.max(0, Math.min(1, (Number(rawD4Plus[ti]) || 0) / 100)) : 0
        const drvSum = sv + mv + hv
        const dens = hasCoarseDensity ? Math.max(0, Math.min(1, (Number(scene.density_grid[ti]) || 0) / 100)) : (drvSum > 0 ? 1 : 0)
        if (dens <= 0 && drvSum <= 0) continue
        const w = bw * Math.max(0.02, dens)
        sSum += sv * w
        mSum += mv * w
        hSum += hv * w
        wSum += w
      }
      if (wSum <= 0) return [0, 0, 0]
      return [
        Math.max(0, Math.min(1, sSum / wSum)),
        Math.max(0, Math.min(1, mSum / wSum)),
        Math.max(0, Math.min(1, hSum / wSum)),
      ]
    }

    const binUtil = cellPackRaster
      ? rasterToBins(cellPackRaster, scene.die_bbox, cols, rows)
      : sampleCoarseUtil(scene, cols, rows)
    const sub1xBins = new Float32Array(totalBins)
    const d1d3Bins = new Float32Array(totalBins)
    const d4PlusBins = new Float32Array(totalBins)
    let peakSub1x = 0
    let peakD1d3 = 0
    let peakD4Plus = 0
    let sumSub1x = 0
    let sumD1d3 = 0
    let sumD4Plus = 0
    let weightTotal = 0
    let hotspotBins = 0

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
        const nearDrvSum = ((Number(rawSub1x?.[nti]) || 0) + (Number(rawD1d3?.[nti]) || 0) + (Number(rawD4Plus?.[nti]) || 0)) / 100
        if (binUtil && util < 0.03 && nearDrvSum <= 0) continue
        const [sv, mv, hv] = sampleDriveTripletAtNorm(nx, ny)
        sub1xBins[bi] = sv
        d1d3Bins[bi] = mv
        d4PlusBins[bi] = hv
        if (util >= 0.04 || (!binUtil && (sv + mv + hv) >= 0.01)) {
          if (sv > peakSub1x) peakSub1x = sv
          if (mv > peakD1d3) peakD1d3 = mv
          if (hv > peakD4Plus) peakD4Plus = hv
          const w = Math.max(0.04, util)
          sumSub1x += sv * w
          sumD1d3 += mv * w
          sumD4Plus += hv * w
          weightTotal += w
          if (selectDriveMetricValue(sv, mv, hv, focusBucket) + 1e-6 >= hotspotCut) hotspotBins += 1
        }
      }
    }

    const canvas = document.createElement('canvas')
    if (cellPackRaster) {
      const { buf, rw, rh, x0: pDieX0, y0: pDieY0, w: pDieW, h: pDieH } = cellPackRaster
      const maxOutLong = 1024
      const scale = Math.max(rw, rh) > maxOutLong ? maxOutLong / Math.max(rw, rh) : 1
      const outW = Math.max(1, Math.round(rw * scale))
      const outH = Math.max(1, Math.round(rh * scale))
      canvas.width = outW
      canvas.height = outH
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      const img = ctx.createImageData(outW, outH)
      const data = img.data
      const invOutW = dw / outW
      const invOutH = dh / outH
      const invPDieW = rw / pDieW
      const invPDieH = rh / pDieH

      for (let oy = 0; oy < outH; oy++) {
        const wy = y0 + (outH - 0.5 - oy) * invOutH
        const ry = Math.floor((wy - pDieY0) * invPDieH)
        if (ry < 0 || ry >= rh) continue
        const ny = (wy - y0) / dh
        const rRow = ry * rw
        const dstRow = oy * outW
        for (let ox = 0; ox < outW; ox++) {
          const wx = x0 + (ox + 0.5) * invOutW
          const rx = Math.floor((wx - pDieX0) * invPDieW)
          if (rx < 0 || rx >= rw) continue
          const cov = buf[rRow + rx]
          if (cov <= 0.015) continue
          const [sv, mv, hv] = sampleDriveTripletAtNorm((wx - x0) / dw, ny)
          const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
          const [r, gCol, b, alpha] = mapDriveToRgba(sv, mv, hv, cellCov, focusBucket, minFrac)
          if (alpha <= 0) continue
          const o = (dstRow + ox) * 4
          data[o] = r
          data[o + 1] = gCol
          data[o + 2] = b
          data[o + 3] = alpha
        }
      }
      ctx.putImageData(img, 0, 0)
    } else {
      const outW = cols * 4
      const outH = rows * 4
      canvas.width = outW
      canvas.height = outH
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      const img = ctx.createImageData(outW, outH)
      const data = img.data
      for (let oy = 0; oy < outH; oy++) {
        const ny = (outH - 0.5 - oy) / outH
        const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
        const dstRow = oy * outW
        for (let ox = 0; ox < outW; ox++) {
          const nx = (ox + 0.5) / outW
          const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
          const ti = nearY * g + nearX
          const nearDens = hasCoarseDensity ? (Number(scene.density_grid[ti]) || 0) / 100 : 1
          const nearDrvSum = ((Number(rawSub1x?.[ti]) || 0) + (Number(rawD1d3?.[ti]) || 0) + (Number(rawD4Plus?.[ti]) || 0)) / 100
          if (nearDens < 0.03 && nearDrvSum < 0.01) continue
          const [sv, mv, hv] = sampleDriveTripletAtNorm(nx, ny)
          const [r, gCol, b, alpha] = mapDriveToRgba(sv, mv, hv, 1.0, focusBucket, minFrac)
          if (alpha <= 0) continue
          const o = (dstRow + ox) * 4
          data[o] = r
          data[o + 1] = gCol
          data[o + 2] = b
          data[o + 3] = alpha
        }
      }
      ctx.putImageData(img, 0, 0)
    }

    return buildResult(
      canvas.toDataURL('image/png'),
      sub1xBins,
      d1d3Bins,
      d4PlusBins,
      peakSub1x,
      peakD1d3,
      peakD4Plus,
      sumSub1x,
      sumD1d3,
      sumD4Plus,
      weightTotal,
      hotspotBins,
      'def_drive_grid',
    )
  }

  // Path B: Fallback using linked Area/Power CSV hierarchy Drive Strength (std-cell logic_area basis)
  const driveSamplePaths: string[] = []
  if (cellPackStore && allCellNodeIds.length > 0) {
    for (const nid of allCellNodeIds) {
      const p = cellPackStore.treeById.get(nid)?.node.path
      if (p) driveSamplePaths.push(p)
    }
  }
  if (driveSamplePaths.length === 0) {
    for (const mr of scene.module_regions || []) {
      if (mr.hier_path) driveSamplePaths.push(mr.hier_path)
    }
  }
  const csv = buildCsvDriveTripletLookup(metrics, driveSamplePaths, scene.design_name)
  if (!csv.hasAny) return null

  const sub1xBins = new Float32Array(totalBins)
  const d1d3Bins = new Float32Array(totalBins)
  const d4PlusBins = new Float32Array(totalBins)
  let peakSub1x = 0
  let peakD1d3 = 0
  let peakD4Plus = 0
  let sumSub1x = 0
  let sumD1d3 = 0
  let sumD4Plus = 0
  let weightTotal = 0
  let hotspotBins = 0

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
    const subBuf = new Float32Array(rw * rh)
    const midBuf = new Float32Array(rw * rh)
    const hiBuf = new Float32Array(rw * rh)
    let anyCov = false
    for (const nid of allCellNodeIds) {
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) continue
      const nodePath = cellPackStore.treeById.get(nid)?.node.path || ''
      const tri = csv.lookup(nodePath)
      if (!tri) continue
      anyCov = true
      const [sF, mF, hF] = tri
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
            subBuf[di] += c * sF
            midBuf[di] += c * mF
            hiBuf[di] += c * hF
          }
        }
      }
    }

    if (anyCov) {
      const binTot = new Float32Array(totalBins)
      const binS = new Float32Array(totalBins)
      const binM = new Float32Array(totalBins)
      const binH = new Float32Array(totalBins)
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
          binS[bi] += subBuf[ri]
          binM[bi] += midBuf[ri]
          binH[bi] += hiBuf[ri]
          binPx[bi] += 1
        }
      }
      for (let i = 0; i < totalBins; i++) {
        if (binTot[i] <= 0 || binPx[i] === 0) continue
        const util = Math.min(1, binTot[i] / binPx[i])
        const sv = Math.max(0, Math.min(1, binS[i] / binTot[i]))
        const mv = Math.max(0, Math.min(1, binM[i] / binTot[i]))
        const hv = Math.max(0, Math.min(1, binH[i] / binTot[i]))
        sub1xBins[i] = sv
        d1d3Bins[i] = mv
        d4PlusBins[i] = hv
        if (util >= 0.04) {
          if (sv > peakSub1x) peakSub1x = sv
          if (mv > peakD1d3) peakD1d3 = mv
          if (hv > peakD4Plus) peakD4Plus = hv
          sumSub1x += sv * util
          sumD1d3 += mv * util
          sumD4Plus += hv * util
          weightTotal += util
          if (selectDriveMetricValue(sv, mv, hv, focusBucket) + 1e-6 >= hotspotCut) hotspotBins += 1
        }
      }

      const satW = rw + 1
      const satTot = new Float64Array(satW * (rh + 1))
      const satS = new Float64Array(satW * (rh + 1))
      const satM = new Float64Array(satW * (rh + 1))
      const satH = new Float64Array(satW * (rh + 1))
      for (let ry = 0; ry < rh; ry++) {
        let accT = 0
        let accS = 0
        let accM = 0
        let accH = 0
        const srcRow = ry * rw
        const curRow = (ry + 1) * satW
        const prevRow = ry * satW
        for (let rx = 0; rx < rw; rx++) {
          const ri = srcRow + rx
          accT += totBuf[ri]
          accS += subBuf[ri]
          accM += midBuf[ri]
          accH += hiBuf[ri]
          satTot[curRow + rx + 1] = satTot[prevRow + rx + 1] + accT
          satS[curRow + rx + 1] = satS[prevRow + rx + 1] + accS
          satM[curRow + rx + 1] = satM[prevRow + rx + 1] + accM
          satH[curRow + rx + 1] = satH[prevRow + rx + 1] + accH
        }
      }

      const halfW = Math.max(1, Math.floor(((binUmW / pDieW) * rw) / 4))
      const halfH = Math.max(1, Math.floor(((binUmH / pDieH) * rh) / 4))
      const maxOutLong = 1024
      const scale = Math.max(rw, rh) > maxOutLong ? maxOutLong / Math.max(rw, rh) : 1
      const outW = Math.max(1, Math.round(rw * scale))
      const outH = Math.max(1, Math.round(rh * scale))
      const canvas = document.createElement('canvas')
      canvas.width = outW
      canvas.height = outH
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      const img = ctx.createImageData(outW, outH)
      const data = img.data
      const invOutW = dw / outW
      const invOutH = dh / outH
      const invPDieW = rw / pDieW
      const invPDieH = rh / pDieH

      for (let oy = 0; oy < outH; oy++) {
        const wy = y0 + (outH - 0.5 - oy) * invOutH
        const ry = Math.floor((wy - pDieY0) * invPDieH)
        if (ry < 0 || ry >= rh) continue
        const rRow = ry * rw
        const sy0 = Math.max(0, ry - halfH)
        const sy1 = Math.min(rh - 1, ry + halfH)
        const satRow0 = sy0 * satW
        const satRow1 = (sy1 + 1) * satW
        const dstRow = oy * outW
        for (let ox = 0; ox < outW; ox++) {
          const wx = x0 + (ox + 0.5) * invOutW
          const rx = Math.floor((wx - pDieX0) * invPDieW)
          if (rx < 0 || rx >= rw) continue
          const cov = totBuf[rRow + rx]
          if (cov <= 0.015) continue
          const sx0 = Math.max(0, rx - halfW)
          const sx1 = Math.min(rw - 1, rx + halfW)
          const sumT = satTot[satRow1 + sx1 + 1] - satTot[satRow0 + sx1 + 1] - satTot[satRow1 + sx0] + satTot[satRow0 + sx0]
          if (sumT <= 1e-6) continue
          const invSumT = 1 / sumT
          const sv = Math.max(0, Math.min(1, (satS[satRow1 + sx1 + 1] - satS[satRow0 + sx1 + 1] - satS[satRow1 + sx0] + satS[satRow0 + sx0]) * invSumT))
          const mv = Math.max(0, Math.min(1, (satM[satRow1 + sx1 + 1] - satM[satRow0 + sx1 + 1] - satM[satRow1 + sx0] + satM[satRow0 + sx0]) * invSumT))
          const hv = Math.max(0, Math.min(1, (satH[satRow1 + sx1 + 1] - satH[satRow0 + sx1 + 1] - satH[satRow1 + sx0] + satH[satRow0 + sx0]) * invSumT))
          const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
          const [r, gCol, b, alpha] = mapDriveToRgba(sv, mv, hv, cellCov, focusBucket, minFrac)
          if (alpha <= 0) continue
          const o = (dstRow + ox) * 4
          data[o] = r
          data[o + 1] = gCol
          data[o + 2] = b
          data[o + 3] = alpha
        }
      }
      ctx.putImageData(img, 0, 0)
      return buildResult(
        canvas.toDataURL('image/png'),
        sub1xBins,
        d1d3Bins,
        d4PlusBins,
        peakSub1x,
        peakD1d3,
        peakD4Plus,
        sumSub1x,
        sumD1d3,
        sumD4Plus,
        weightTotal,
        hotspotBins,
        'csv_hierarchy',
      )
    }
  }

  // Fallback without cell pack: project module_regions bins (or root CSV Drive) onto occupied coarse std-cell tiles
  const coarseUtil = sampleCoarseUtil(scene, cols, rows)
  const modSSum = new Float32Array(totalBins)
  const modMSum = new Float32Array(totalBins)
  const modHSum = new Float32Array(totalBins)
  const modWSum = new Float32Array(totalBins)
  for (const mr of scene.module_regions || []) {
    const tri = csv.lookup(mr.hier_path)
    if (!tri || !mr.bins?.length) continue
    const [sF, mF, hF] = tri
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
          modSSum[bi] += sF * occ
          modMSum[bi] += mF * occ
          modHSum[bi] += hF * occ
          modWSum[bi] += occ
        }
      }
    }
  }

  let anyBin = false
  for (let i = 0; i < totalBins; i++) {
    const util = coarseUtil ? coarseUtil[i] : (modWSum[i] > 0 ? 0.5 : 0)
    if (util < 0.03 && modWSum[i] <= 0) continue
    const sv = modWSum[i] > 0 ? Math.max(0, Math.min(1, modSSum[i] / modWSum[i])) : (csv.rootTriplet?.[0] ?? 0)
    const mv = modWSum[i] > 0 ? Math.max(0, Math.min(1, modMSum[i] / modWSum[i])) : (csv.rootTriplet?.[1] ?? 0)
    const hv = modWSum[i] > 0 ? Math.max(0, Math.min(1, modHSum[i] / modWSum[i])) : (csv.rootTriplet?.[2] ?? 0)
    sub1xBins[i] = sv
    d1d3Bins[i] = mv
    d4PlusBins[i] = hv
    anyBin = true
    if (util >= 0.04 || modWSum[i] > 0) {
      if (sv > peakSub1x) peakSub1x = sv
      if (mv > peakD1d3) peakD1d3 = mv
      if (hv > peakD4Plus) peakD4Plus = hv
      const w = Math.max(0.04, util)
      sumSub1x += sv * w
      sumD1d3 += mv * w
      sumD4Plus += hv * w
      weightTotal += w
      if (selectDriveMetricValue(sv, mv, hv, focusBucket) + 1e-6 >= hotspotCut) hotspotBins += 1
    }
  }
  if (!anyBin) return null

  const outW = cols * 4
  const outH = rows * 4
  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const img = ctx.createImageData(outW, outH)
  const data = img.data
  for (let oy = 0; oy < outH; oy++) {
    const ny = (outH - 0.5 - oy) / outH
    const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
    const dstRow = oy * outW
    for (let ox = 0; ox < outW; ox++) {
      const nx = (ox + 0.5) / outW
      const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
      const bi = by * cols + bx
      const [r, gCol, b, alpha] = mapDriveToRgba(sub1xBins[bi], d1d3Bins[bi], d4PlusBins[bi], 1.0, focusBucket, minFrac)
      if (alpha <= 0) continue
      const o = (dstRow + ox) * 4
      data[o] = r
      data[o + 1] = gCol
      data[o + 2] = b
      data[o + 3] = alpha
    }
  }
  ctx.putImageData(img, 0, 0)
  return buildResult(
    canvas.toDataURL('image/png'),
    sub1xBins,
    d1d3Bins,
    d4PlusBins,
    peakSub1x,
    peakD1d3,
    peakD4Plus,
    sumSub1x,
    sumD1d3,
    sumD4Plus,
    weightTotal,
    hotspotBins,
    'csv_hierarchy',
  )
}

function sampleRampRgb(stops: [number, number, number, number][], t: number): [number, number, number] {
  const clamped = Math.max(0, Math.min(1, t))
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, r0, g0, b0] = stops[i]
    const [t1, r1, g1, b1] = stops[i + 1]
    if (clamped >= t0 && clamped <= t1) {
      const f = t1 > t0 ? (clamped - t0) / (t1 - t0) : 0
      return [
        Math.round(r0 + (r1 - r0) * f),
        Math.round(g0 + (g1 - g0) * f),
        Math.round(b0 + (b1 - b0) * f),
      ]
    }
  }
  const last = stops[stops.length - 1]
  return [last[1], last[2], last[3]]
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
  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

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
    for (const nid of allCellNodeIds) {
      const entry = cellPackStore.treeById.get(nid)
      if (!entry) continue
      const score = lookup(entry.node.path)
      if (score === null) continue
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) continue
      for (let py = 0; py < cov.bh; py++) {
        const gy = cov.by + py
        if (gy < 0 || gy >= rh) continue
        const wy = pDieY0 + ((gy + 0.5) / rh) * pDieH
        const by = Math.max(0, Math.min(rows - 1, Math.floor(((wy - y0) / dh) * rows)))
        const srcRow = py * cov.bw
        const dstRow = by * cols
        for (let px = 0; px < cov.bw; px++) {
          const v = cov.data[srcRow + px]
          if (v <= 0) continue
          const gx = cov.bx + px
          if (gx < 0 || gx >= rw) continue
          const wx = pDieX0 + ((gx + 0.5) / rw) * pDieW
          const bx = Math.max(0, Math.min(cols - 1, Math.floor(((wx - x0) / dw) * cols)))
          const w = v / 255
          valSum[dstRow + bx] += score * w
          wSum[dstRow + bx] += w
        }
      }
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

  // 2. Also project SRAM / Hard Macros onto bins so SRAM power/area contributors show up spatially!
  for (const m of scene.macros || []) {
    const score = lookup(m.inst_name) ?? lookup(m.hier_prefix || '')
    if (score === null) continue
    const bx0 = Math.max(0, Math.min(cols - 1, Math.floor(((m.llx - x0) / dw) * cols)))
    const bx1 = Math.max(bx0, Math.min(cols - 1, Math.floor(((m.llx + m.width - x0) / dw) * cols)))
    const by0 = Math.max(0, Math.min(rows - 1, Math.floor(((m.lly - y0) / dh) * rows)))
    const by1 = Math.max(by0, Math.min(rows - 1, Math.floor(((m.lly + m.height - y0) / dh) * rows)))
    for (let by = by0; by <= by1; by++) {
      const rOff = by * cols
      for (let bx = bx0; bx <= bx1; bx++) {
        valSum[rOff + bx] += score * 1.0
        wSum[rOff + bx] += 1.0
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

  const outW = cols * 4
  const outH = rows * 4
  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const img = ctx.createImageData(outW, outH)
  const data = img.data
  for (let oy = 0; oy < outH; oy++) {
    const ny = (outH - 0.5 - oy) / outH
    const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
    const dstRow = oy * outW
    for (let ox = 0; ox < outW; ox++) {
      const nx = (ox + 0.5) / outW
      const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
      const bi = by * cols + bx
      if (wSum[bi] <= 0) continue
      const v = grid[bi]
      const [r, g, b] = sampleRampRgb(meta.stops, v)
      const alpha = mode === 'power_density'
        ? Math.round(90 + v * 145)
        : Math.round(70 + Math.abs(v - 0.5) * 2 * 165)
      const o = (dstRow + ox) * 4
      data[o] = r
      data[o + 1] = g
      data[o + 2] = b
      data[o + 3] = alpha
    }
  }
  ctx.putImageData(img, 0, 0)
  return {
    mode,
    dataUrl: canvas.toDataURL('image/png'),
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
): ComputedDensityMap | null {
  if (mode === 'off' || typeof document === 'undefined') return null
  if (isVtDensityMapMode(mode)) {
    return computeUnifiedVtMap(scene, cellPackStore, allCellNodeIds, metrics, vtFilterMode, vtTargetLvtPct, vtSplitLlp, vtFocusClass)
  }
  if (isDriveDensityMapMode(mode)) {
    return computeDriveStrengthMap(scene, cellPackStore, allCellNodeIds, metrics, driveFocusBucket, driveMinPct)
  }
  if (isPowerDensityMapMode(mode) || isPpaDeltaMapMode(mode)) {
    return computePpaSpatialMap(mode, scene, cellPackStore, allCellNodeIds, metrics, ppaContext)
  }
  if (mode !== 'cell_fc') return null
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  // Aspect-ratio matched square measurement windows (~60 windows on longer axis, ~15-25µm)
  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

  // 1. Build exact physical std-cell utilization grid [0..1] for KPIs & hover readout
  const cellUtil = new Float32Array(totalBins)
  let source: 'cell_pack' | 'density_grid' = 'density_grid'

  let rasterSum: Float32Array | null = null
  let rw = 0
  let rh = 0
  let pDieX0 = x0
  let pDieY0 = y0
  let pDieW = dw
  let pDieH = dh

  if (cellPackStore && allCellNodeIds.length > 0) {
    const idx = cellPackStore.index
    ;[rw, rh] = idx.coverage.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    pDieX0 = dx0 * invDbu
    pDieY0 = dy0 * invDbu
    pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)

    // Sum all disjoint node coverage rasters directly into a full-raster Float32 buffer (exact physical footprint!)
    const buf = new Float32Array(rw * rh)
    let anyCov = false
    for (const nid of allCellNodeIds) {
      const cov = cellPackStore.getCoverage(nid)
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

    if (anyCov) {
      source = 'cell_pack'
      rasterSum = buf
      const binCounts = new Uint32Array(totalBins)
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
          cellUtil[bi] += Math.min(1.15, buf[rRow + rx])
          binCounts[bi] += 1
        }
      }
      for (let i = 0; i < totalBins; i++) {
        if (binCounts[i] > 0) cellUtil[i] = Math.min(1.0, cellUtil[i] / binCounts[i])
      }
    }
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
  const canvas = document.createElement('canvas')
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

    const winPxW = Math.max(3, Math.round((binUmW / pDieW) * rw))
    const winPxH = Math.max(3, Math.round((binUmH / pDieH) * rh))
    const halfW = Math.floor(winPxW / 2)
    const halfH = Math.floor(winPxH / 2)

    const maxOutLong = 1024
    const scale = Math.max(rw, rh) > maxOutLong ? maxOutLong / Math.max(rw, rh) : 1
    const outW = Math.max(1, Math.round(rw * scale))
    const outH = Math.max(1, Math.round(rh * scale))
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(outW, outH)
    const data = img.data

    const invOutW = dw / outW
    const invOutH = dh / outH
    const invPDieW = rw / pDieW
    const invPDieH = rh / pDieH

    for (let oy = 0; oy < outH; oy++) {
      const wy = y0 + (outH - 0.5 - oy) * invOutH
      const ry = Math.floor((wy - pDieY0) * invPDieH)
      if (ry < 0 || ry >= rh) continue
      const rRow = ry * rw
      const sy0 = Math.max(0, ry - halfH)
      const sy1 = Math.min(rh - 1, ry + halfH)
      const satRow0 = sy0 * satW
      const satRow1 = (sy1 + 1) * satW
      const winH = sy1 - sy0 + 1
      const dstRow = oy * outW

      for (let ox = 0; ox < outW; ox++) {
        const wx = x0 + (ox + 0.5) * invOutW
        const rx = Math.floor((wx - pDieX0) * invPDieW)
        if (rx < 0 || rx >= rw) continue
        const cov = rasterSum[rRow + rx]
        if (cov <= 0.015) continue

        const sx0 = Math.max(0, rx - halfW)
        const sx1 = Math.min(rw - 1, rx + halfW)
        const area = (sx1 - sx0 + 1) * winH
        const sum = sat[satRow1 + sx1 + 1] - sat[satRow0 + sx1 + 1] - sat[satRow1 + sx0] + sat[satRow0 + sx0]
        const localUtil = Math.min(1.0, sum / area)

        const [r, g, b] = sampleRamp(localUtil, CELL_DENSITY_STOPS)
        const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
        const alpha = Math.round(cellCov * (0.76 + 0.22 * Math.pow(localUtil, 0.55)) * 255)
        const o = (dstRow + ox) * 4
        data[o] = r
        data[o + 1] = g
        data[o + 2] = b
        data[o + 3] = alpha
      }
    }
    ctx.putImageData(img, 0, 0)
  } else if (hasCoarseGrid) {
    // Fallback without cell pack: smooth thermal interpolation strictly gated to non-empty density_grid cells
    const g = scene.density_grid_size
    const outW = cols * 4
    const outH = rows * 4
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(outW, outH)
    const data = img.data

    for (let oy = 0; oy < outH; oy++) {
      const fy = ((outH - 0.5 - oy) / outH) * g - 0.5
      const nearY = Math.max(0, Math.min(g - 1, Math.floor(((outH - 0.5 - oy) / outH) * g)))
      const yA = Math.max(0, Math.min(g - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(g - 1, yA + 1))
      const ty = Math.max(0, Math.min(1, fy - yA))
      const dstRow = oy * outW

      for (let ox = 0; ox < outW; ox++) {
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(((ox + 0.5) / outW) * g)))
        const nearVal = (Number(scene.density_grid[nearY * g + nearX]) || 0) / 100
        if (nearVal < 0.03) continue

        const fx = ((ox + 0.5) / outW) * g - 0.5
        const xA = Math.max(0, Math.min(g - 1, Math.floor(fx)))
        const xB = Math.max(0, Math.min(g - 1, xA + 1))
        const tx = Math.max(0, Math.min(1, fx - xA))

        const samples: [number, number][] = [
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
        const [r, gCol, b, a] = mapGridValueToRgba(v)
        if (a <= 0) continue
        const o = (dstRow + ox) * 4
        data[o] = r
        data[o + 1] = gCol
        data[o + 2] = b
        data[o + 3] = a
      }
    }
    ctx.putImageData(img, 0, 0)
  } else {
    return null
  }

  return {
    mode,
    dataUrl: canvas.toDataURL('image/png'),
    cols,
    rows,
    grid: cellUtil,
    binUmW,
    binUmH,
    peakPct: Math.round(peak * 100),
    meanPct: activeCount > 0 ? Math.round((sumActive / activeCount) * 100) : 0,
    hotspotBins,
    source,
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

export function sampleDriveAtUm(
  map: ComputedDensityMap | null,
  dieBbox: [number, number, number, number],
  xUm: number,
  yUm: number,
): { sub1x: number; d1d3: number; d4Plus: number } | null {
  if (!map?.driveBreakdown) return null
  const [x0, y0, x1, y1] = dieBbox
  if (xUm < x0 || xUm > x1 || yUm < y0 || yUm > y1) return null
  const bx = Math.max(0, Math.min(map.cols - 1, Math.floor(((xUm - x0) / Math.max(1e-6, x1 - x0)) * map.cols)))
  const by = Math.max(0, Math.min(map.rows - 1, Math.floor(((yUm - y0) / Math.max(1e-6, y1 - y0)) * map.rows)))
  const bi = by * map.cols + bx
  const sv = map.driveBreakdown.sub1xGrid[bi]
  const mv = map.driveBreakdown.d1d3Grid[bi]
  const hv = map.driveBreakdown.d4PlusGrid[bi]
  if (sv + mv + hv <= 0.005) return null
  return {
    sub1x: Math.round(sv * 100),
    d1d3: Math.round(mv * 100),
    d4Plus: Math.round(hv * 100),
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
  const [r, g, b] = sampleRamp(norm, deltaFrac >= 0 ? DELTA_INC_STOPS : DELTA_DEC_STOPS)
  const a = Math.round((0.36 + Math.pow(norm, 0.65) * 0.56) * 255)
  return [r, g, b, a]
}

function buildRasterSum(
  store: CellPackStore | null,
  nodeIds: number[],
): { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number } | null {
  if (!store || !nodeIds.length) return null
  const idx = store.index
  const [rw, rh] = idx.coverage.raster
  const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
  const invDbu = 1 / idx.dbu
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
  if (!anyCov) return null
  return {
    buf,
    rw,
    rh,
    x0: dx0 * invDbu,
    y0: dy0 * invDbu,
    w: Math.max(1e-6, (dx1 - dx0) * invDbu),
    h: Math.max(1e-6, (dy1 - dy0) * invDbu),
  }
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

  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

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

  const canvas = document.createElement('canvas')
  if (usePack && curR && cmpR) {
    const satCur = buildSat(curR.buf, curR.rw, curR.rh)
    const satCmp = buildSat(cmpR.buf, cmpR.rw, cmpR.rh)
    const winWCur = Math.max(3, Math.round((binUmW / curR.w) * curR.rw))
    const winHCur = Math.max(3, Math.round((binUmH / curR.h) * curR.rh))
    const halfWCur = Math.floor(winWCur / 2)
    const halfHCur = Math.floor(winHCur / 2)
    const winWCmp = Math.max(3, Math.round((binUmW / cmpR.w) * cmpR.rw))
    const winHCmp = Math.max(3, Math.round((binUmH / cmpR.h) * cmpR.rh))
    const halfWCmp = Math.floor(winWCmp / 2)
    const halfHCmp = Math.floor(winHCmp / 2)

    const maxOutLong = 1024
    const scale = Math.max(curR.rw, curR.rh) > maxOutLong ? maxOutLong / Math.max(curR.rw, curR.rh) : 1
    const outW = Math.max(1, Math.round(curR.rw * scale))
    const outH = Math.max(1, Math.round(curR.rh * scale))
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(outW, outH)
    const data = img.data

    const invOutW = dw / outW
    const invOutH = dh / outH
    const satWCur = curR.rw + 1
    const satWCmp = cmpR.rw + 1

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
    ctx.putImageData(img, 0, 0)
  } else {
    const outW = cols * 4
    const outH = rows * 4
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(outW, outH)
    const data = img.data

    for (let oy = 0; oy < outH; oy++) {
      const fy = ((outH - 0.5 - oy) / outH) * rows - 0.5
      const nearY = Math.max(0, Math.min(rows - 1, Math.floor(((outH - 0.5 - oy) / outH) * rows)))
      const yA = Math.max(0, Math.min(rows - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(rows - 1, yA + 1))
      const ty = Math.max(0, Math.min(1, fy - yA))
      const dstRow = oy * outW

      for (let ox = 0; ox < outW; ox++) {
        const nearX = Math.max(0, Math.min(cols - 1, Math.floor(((ox + 0.5) / outW) * cols)))
        const nearIdx = nearY * cols + nearX
        if (curBins[nearIdx] < 0.03 && cmpBins[nearIdx] < 0.03) continue

        const fx = ((ox + 0.5) / outW) * cols - 0.5
        const xA = Math.max(0, Math.min(cols - 1, Math.floor(fx)))
        const xB = Math.max(0, Math.min(cols - 1, xA + 1))
        const tx = Math.max(0, Math.min(1, fx - xA))

        const d00 = curBins[yA * cols + xA] - cmpBins[yA * cols + xA]
        const d10 = curBins[yA * cols + xB] - cmpBins[yA * cols + xB]
        const d01 = curBins[yB * cols + xA] - cmpBins[yB * cols + xA]
        const d11 = curBins[yB * cols + xB] - cmpBins[yB * cols + xB]
        const delta = d00 * (1 - tx) * (1 - ty) + d10 * tx * (1 - ty) + d01 * (1 - tx) * ty + d11 * tx * ty
        const [r, gCol, b, a] = mapDeltaToRgba(delta)
        if (a <= 0) continue
        const o = (dstRow + ox) * 4
        data[o] = r
        data[o + 1] = gCol
        data[o + 2] = b
        data[o + 3] = a
      }
    }
    ctx.putImageData(img, 0, 0)
  }

  return {
    dataUrl: canvas.toDataURL('image/png'),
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
