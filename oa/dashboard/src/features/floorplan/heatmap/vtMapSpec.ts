/**
 * Vth (Threshold Voltage) Target Specification, Color Ramps, Legend Builder,
 * 6-Class Pixel Shader (`writeVtSixToImageData`), and Cursor Readout (`sampleVtAtUm`).
 */

import type { CellPackStore } from '../cellPack'
import type { ComputedDensityMap } from '../densityMap'
import type { FloorplanMetricsData, FloorplanScene } from '../floorplanApi'
import { pickVthDetailPct, sampleColorRampInto } from '../heatmapRasterCommon'
import i18n from '@/lib/i18n'

export type VtDensityKey = 'lvt' | 'rvt' | 'hvt'
export type VtDetailKey = 'lvt' | 'lvt_llp' | 'rvt' | 'rvt_llp' | 'hvt' | 'hvt_llp'
export type VtFocusClass = 'all' | VtDetailKey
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

const ALL_VT_DETAIL_KEYS: readonly VtDetailKey[] = ['lvt', 'lvt_llp', 'rvt', 'rvt_llp', 'hvt', 'hvt_llp']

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
      [0.0, 219, 234, 254],
      [0.35, 96, 165, 250],
      [0.7, 37, 99, 235],
      [1.0, 30, 58, 138],
    ],
    gradientCss: 'linear-gradient(90deg, #dbeafe 0%, #60a5fa 35%, #2563eb 70%, #1e3a8a 100%)',
  },
  rvt_llp: {
    stops: [
      [0.0, 207, 250, 254],
      [0.35, 34, 211, 238],
      [0.7, 6, 182, 212],
      [1.0, 21, 94, 117],
    ],
    gradientCss: 'linear-gradient(90deg, #cffafe 0%, #22d3ee 35%, #06b6d4 70%, #155e75 100%)',
  },
  hvt: {
    stops: [
      [0.0, 220, 252, 231],
      [0.35, 74, 222, 128],
      [0.7, 21, 128, 61],
      [1.0, 20, 83, 45],
    ],
    gradientCss: 'linear-gradient(90deg, #dcfce7 0%, #4ade80 35%, #15803d 70%, #14532d 100%)',
  },
  hvt_llp: {
    stops: [
      [0.0, 236, 252, 203],
      [0.35, 163, 230, 53],
      [0.7, 101, 163, 13],
      [1.0, 54, 83, 20],
    ],
    gradientCss: 'linear-gradient(90deg, #ecfccb 0%, #a3e635 35%, #65a30d 70%, #365314 100%)',
  },
}

/** Cool HVT (green) -> RVT (blue) spectrum for safe below-target std-cell regions. */
export const VT_COOL_STOPS: [number, number, number, number][] = [
  [0.0, 22, 163, 74],
  [0.5, 8, 145, 178],
  [1.0, 37, 99, 235],
]

/** Near-target LVT ramp (yellow -> amber) emphasizing regions approaching the block's Target LVT. */
export const VT_LVT_NEAR_STOPS: [number, number, number, number][] = [
  [0.0, 253, 224, 71],
  [0.5, 250, 204, 21],
  [1.0, 245, 158, 11],
]

/** Over-target LVT ramp (vivid orange -> red -> crimson) emphasizing regions meeting/exceeding Target LVT. */
export const VT_LVT_OVER_STOPS: [number, number, number, number][] = [
  [0.0, 249, 115, 22],
  [0.45, 239, 68, 68],
  [1.0, 185, 28, 28],
]

export const VT_LVT_LLP_OVER_STOPS: [number, number, number, number][] = [
  [0.0, 250, 204, 21],
  [0.45, 245, 158, 11],
  [1.0, 180, 83, 9],
]

/** Unified Vth legend ramp (cool HVT/RVT context -> near-target yellow/amber -> over-target orange/red/crimson). */
export const VT_UNIFIED_LEGEND_STOPS: [number, number, number, number][] = [
  [0.0, 22, 163, 74],
  [0.14, 8, 145, 178],
  [0.28, 37, 99, 235],
  [0.42, 253, 224, 71],
  [0.58, 245, 158, 11],
  [0.64, 249, 115, 22],
  [0.82, 239, 68, 68],
  [1.0, 185, 28, 28],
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
          { label: i18n.t('근접 {{nearPct}}%', { nearPct: formatVtPct(nearPct) }) },
          { label: i18n.t('목표 {{targetPct}}%', { targetPct: formatVtPct(targetPct) }), isTarget: true },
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
          { label: i18n.t('근접 {{nearPct}}%', { nearPct: formatVtPct(nearPct) }) },
          { label: i18n.t('목표 {{targetPct}}%', { targetPct: formatVtPct(targetPct) }), isTarget: true },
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
      { label: i18n.t('근접 {{nearPct}}%', { nearPct: formatVtPct(nearPct) }) },
      { label: i18n.t('목표 {{targetPct}}%', { targetPct: formatVtPct(targetPct) }), isTarget: true },
      { label: hiLabel },
    ],
  }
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

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

const _vtRampRgbA: [number, number, number] = [0, 0, 0]
const _vtRampRgbB: [number, number, number] = [0, 0, 0]

/**
 * Zero-allocation 3-class or 6-class (LLP-separated) Vth pixel shader anchored to the block's Target LVT ratio.
 * Writes directly into an ImageData RGBA buffer at `byteOff` so real-time target LVT sliding runs smoothly.
 */
export function writeVtSixToImageData(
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
