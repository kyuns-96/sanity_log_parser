/**
 * Enhanced Drive Strength Map engine for Floorplan Review.
 *
 * Provides:
 * - Multiple perceptual views (`all`, `mean` (weighted average Drive X), `d4_plus`,
 *   `d8_plus` (ultra-high drive >=8x), `sub1x`, `d1_d3`, `lvt_x_drive` (2x2 Timing Stress),
 *   `delta` (step/version D4+ delta %p))
 * - Block-mean relative contrast scaling (`relativeScale`) so sparse blocks don't wash out
 * - Optional Clock-cell exclusion (`excludeClock`) when DEF `logic_d4_plus` / `logic_d8_plus` grids exist
 * - Automatic spatial Top-5 hotspot clustering with module matching & diagnostic tags
 * - Per-module Drive Strength ranking (from Area CSV or spatial DEF grid sampling)
 * - O(1) cursor hover detail sampling (`sampleDriveDetailAtUm`)
 */

import type { FloorplanMetricsData, FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'
import type { ComputedDensityMap } from './densityMap'

export type DriveBucketKey = 'sub1x' | 'd1_d3' | 'd4_plus'
export type DriveFocusBucket =
  | 'all'
  | 'mean'
  | 'sub1x'
  | 'd1_d3'
  | 'd4_plus'
  | 'd8_plus'
  | 'lvt_x_drive'
  | 'delta'

export interface DriveFocusMeta {
  bucket: DriveFocusBucket
  label: string
  shortLabel: string
  filterLabel: string
  ticks: string[]
  gradientCss: string
  stops: [number, number, number, number][]
  thresholds: number[]
  defaultHotspotPct: number
  hotspotPrefix: string
  peakLabel: string
  unit: '%' | 'x' | '%p' | 'quad'
}

export interface DriveHotspotCluster {
  rank: number
  xUm: number
  yUm: number
  bboxUm: [number, number, number, number]
  sub1xPct: number
  d1d3Pct: number
  d4PlusPct: number
  d8PlusPct: number | null
  meanX: number
  lvtPct: number | null
  deltaD4Pct: number | null
  ratioToMean: number
  scoreLabel: string
  modulePath: string | null
  moduleTopBins: [string, number][]
  reasonTag: string
  severity: 'high' | 'warn' | 'info'
}

export interface DriveModuleRanking {
  path: string
  shortName: string
  sub1xPct: number
  d1d3Pct: number
  d4PlusPct: number
  d8PlusPct: number | null
  meanX: number
  logicArea?: number
  topBins: [string, number][]
  cxUm: number | null
  cyUm: number | null
  bboxUm: [number, number, number, number] | null
  source: 'csv' | 'def_spatial'
}

export interface DriveBreakdownSummary {
  /** Per-bin Sub-1x (<D1) / D1~D3 / D4+ (>=D4) area fractions [0, 1] on a strict std-cell-only area basis. */
  sub1xGrid: Float32Array
  d1d3Grid: Float32Array
  d4PlusGrid: Float32Array
  d8PlusGrid?: Float32Array
  meanXGrid: Float32Array
  lvtGrid?: Float32Array
  deltaD4Grid?: Float32Array
  /** 0=empty, 1=normal, 2=high-LVT+low-Drive, 3=low-LVT+high-Drive, 4=high-LVT+high-Drive (bottleneck). */
  crossQuadGrid?: Uint8Array
  meanSub1xPct: number
  meanD1d3Pct: number
  meanD4PlusPct: number
  meanD8PlusPct: number | null
  peakSub1xPct: number
  peakD1d3Pct: number
  peakD4PlusPct: number
  peakD8PlusPct: number | null
  meanDriveX: number
  peakDriveX: number
  meanLvtPct: number | null
  lvtCrossCutPct: number | null
  driveCrossCutPct: number
  crossCounts: { bottleneck: number; bufferClock: number; lvtOnly: number; normal: number }
  meanDeltaD4Pct: number | null
  maxIncDeltaD4Pct: number | null
  maxDecDeltaD4Pct: number | null
  focusBucket: DriveFocusBucket
  minPct: number
  relativeScale: boolean
  excludeClock: boolean
  hasD8Data: boolean
  hasExactMeanX: boolean
  hasClockSplit: boolean
  hasLvtData: boolean
  hasDeltaData: boolean
  sourceDetail: 'def_drive_grid' | 'csv_hierarchy' | 'csv_root_uniform'
  dynamicTicks: string[]
  meanMarkerPct: number | null
  hotspots: DriveHotspotCluster[]
  moduleRankings: DriveModuleRanking[]
  moduleIndexGrid: Int16Array
  modulePaths: string[]
  moduleBinsByPath: Record<string, [string, number][]>
}

export interface DriveHoverDetail {
  sub1x: number
  d1d3: number
  d4Plus: number
  d4ToD7: number
  d8Plus: number | null
  meanX: number
  deltaFromMeanPct: number
  ratioToMean: number
  lvtPct: number | null
  crossQuadrant: 0 | 1 | 2 | 3 | 4
  deltaD4Pct: number | null
  modulePath: string | null
  moduleTopBins: [string, number][]
  reasonLabel: string
  xUm: number
  yUm: number
}

export interface DriveMapComputeHelpers {
  parseFinitePct: (raw: unknown) => number | null
  buildRasterSum: (
    cellPackStore: CellPackStore | null,
    allCellNodeIds: number[],
  ) => { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number } | null
  rasterToBins: (
    raster: { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number },
    dieBbox: [number, number, number, number],
    cols: number,
    rows: number,
  ) => Float32Array
  sampleCoarseUtil: (scene: FloorplanScene, cols: number, rows: number) => Float32Array | null
  buildCsvHierarchyIndex: <T>(
    metrics: FloorplanMetricsData | null | undefined,
    extractValue: (inst: FloorplanMetricsData['instances'][number]) => T | null,
    rootValue: T | null,
    samplePaths?: readonly string[],
    designName?: string,
  ) => { lookup: (rawPath: string) => T | null; lookupStrict: (rawPath: string) => T | null; hasAny: boolean; mapSize: number }
  buildCsvVtSixLookup: (
    metrics: FloorplanMetricsData | null | undefined,
    samplePaths?: readonly string[],
    designName?: string,
  ) => { lookup: (rawPath: string) => readonly [number, number, number, number, number, number] | null; rootSix: readonly [number, number, number, number, number, number] | null; hasAny: boolean; hasLlp: boolean }
}

export interface DriveComputeOptions {
  focusBucket?: DriveFocusBucket
  driveMinPct?: number
  relativeScale?: boolean
  excludeClock?: boolean
  compareScene?: FloorplanScene | null
  vtTargetLvtPct?: number | null
}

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

/** Ultra-high D8+ crimson-magenta ramp for EM/IR/power hotspots. */
const DRIVE_D8_STOPS: [number, number, number, number][] = [
  [0.0, 253, 186, 116], // orange-300 (#fdba74)
  [0.28, 249, 115, 22], // orange-500 (#f97316)
  [0.56, 239, 68, 68],  // red-500 (#ef4444)
  [0.80, 190, 18, 60],  // rose-700 (#be123c)
  [1.0, 134, 25, 143],  // fuchsia-800 (#86198f)
]

/** Weighted Mean Drive X perceptual ramp (Sub-1x cool teal -> 1.8x sky -> 2.8x yellow -> 4x+ crimson). */
const DRIVE_MEAN_X_STOPS: [number, number, number, number][] = [
  [0.0, 13, 148, 136],  // teal-600 (#0d9488)
  [0.22, 56, 189, 248], // sky-400 (#38bdf8)
  [0.44, 250, 204, 21], // yellow-400 (#facc15)
  [0.68, 249, 115, 22], // orange-500 (#f97316)
  [0.86, 239, 68, 68],  // red-500 (#ef4444)
  [1.0, 153, 27, 27],   // red-800 (#991b1b)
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

/** Diverging Step/Version Drive Delta ramp (-20%p blue -> 0 neutral -> +20%p red). */
const DRIVE_DELTA_STOPS: [number, number, number, number][] = [
  [0.0, 29, 78, 216],   // -20%p deep blue (#1d4ed8)
  [0.28, 56, 189, 248], // -8%p sky (#38bdf8)
  [0.50, 226, 232, 240], // 0%p neutral (#e2e8f0)
  [0.72, 251, 146, 60], // +8%p orange (#fb923c)
  [1.0, 220, 38, 38],   // +20%p red (#dc2626)
]

/** 2x2 Timing Stress (LVT x Drive) Quadrant Palette. */
export const DRIVE_CROSS_QUADRANTS = [
  {
    id: 4 as const,
    short: '병목',
    label: '고LVT + 고Drive',
    desc: '타이밍 병목 · 전력/IR 집중',
    color: '#e11d48',
    rgb: [225, 29, 72] as const,
  },
  {
    id: 3 as const,
    short: '버퍼·클럭',
    label: '저LVT + 고Drive',
    desc: '장거리 배선 버퍼 · 클럭 스파인',
    color: '#f59e0b',
    rgb: [245, 158, 11] as const,
  },
  {
    id: 2 as const,
    short: 'LVT 의존',
    label: '고LVT + 저Drive',
    desc: 'Upsize 여지 또는 밀도 제약',
    color: '#7c3aed',
    rgb: [124, 58, 237] as const,
  },
  {
    id: 1 as const,
    short: '정상',
    label: '저LVT + 저Drive',
    desc: '여유 구역',
    color: '#0d9488',
    rgb: [13, 148, 136] as const,
  },
] as const

/** Primary modes shown as pills in the Drive HUD. */
export const DRIVE_FOCUS_ORDER: readonly DriveFocusBucket[] = [
  'all',
  'mean',
  'd4_plus',
  'd8_plus',
  'sub1x',
  'lvt_x_drive',
  'delta',
]

export const ALL_DRIVE_FOCUS_BUCKETS: readonly DriveFocusBucket[] = [
  'all',
  'mean',
  'sub1x',
  'd1_d3',
  'd4_plus',
  'd8_plus',
  'lvt_x_drive',
  'delta',
]

export const DRIVE_FOCUS_META: Record<DriveFocusBucket, DriveFocusMeta> = {
  all: {
    bucket: 'all',
    label: '통합',
    shortLabel: 'Drive Strength',
    filterLabel: 'D4+ 필터',
    ticks: ['Sub-1x', 'D1~D3', 'D4+ 15%', '30%', '55%+'],
    gradientCss: 'linear-gradient(90deg, #10b981 0%, #06b6d4 14%, #2563eb 28%, #facc15 44%, #f59e0b 60%, #f97316 74%, #ef4444 88%, #b91c1c 100%)',
    stops: DRIVE_UNIFIED_LEGEND_STOPS,
    thresholds: [0, 15, 25, 40],
    defaultHotspotPct: 25,
    hotspotPrefix: 'D4+',
    peakLabel: 'D4+ 최대',
    unit: '%',
  },
  mean: {
    bucket: 'mean',
    label: '평균 X',
    shortLabel: 'Drive · 평균 X',
    filterLabel: '최소 구동력',
    ticks: ['0.8x', '1.8x', '2.8x', '3.8x', '5.0x+'],
    gradientCss: 'linear-gradient(90deg, #0d9488 0%, #38bdf8 22%, #facc15 44%, #f97316 68%, #ef4444 86%, #991b1b 100%)',
    stops: DRIVE_MEAN_X_STOPS,
    thresholds: [0, 20, 30, 40], // x10 scale (2.0x, 3.0x, 4.0x)
    defaultHotspotPct: 30, // 3.0x
    hotspotPrefix: '평균',
    peakLabel: '최대 구동력',
    unit: 'x',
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
    unit: '%',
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
    unit: '%',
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
    unit: '%',
  },
  d8_plus: {
    bucket: 'd8_plus',
    label: 'D8+',
    shortLabel: 'Drive · D8+ 초고구동',
    filterLabel: 'D8+ 필터',
    ticks: ['0%', '5%', '10%', '18%', '25%+'],
    gradientCss: 'linear-gradient(90deg, #fdba74 0%, #f97316 28%, #ef4444 56%, #be123c 80%, #86198f 100%)',
    stops: DRIVE_D8_STOPS,
    thresholds: [0, 5, 10, 20],
    defaultHotspotPct: 10,
    hotspotPrefix: 'D8+',
    peakLabel: 'D8+ 최대',
    unit: '%',
  },
  lvt_x_drive: {
    bucket: 'lvt_x_drive',
    label: 'LVT×Drv',
    shortLabel: 'LVT × Drive 스트레스',
    filterLabel: '구간 필터',
    ticks: ['정상', 'LVT↑', 'Drive↑', '병목(둘다↑)'],
    gradientCss: 'linear-gradient(90deg, #0d9488 0%, #7c3aed 33%, #f59e0b 66%, #e11d48 100%)',
    stops: DRIVE_D8_STOPS,
    thresholds: [0, 1, 2], // 0=전체, 1=고구동(병목+버퍼), 2=병목만(고LVT+고Drive)
    defaultHotspotPct: 1,
    hotspotPrefix: '병목',
    peakLabel: '병목 bin',
    unit: 'quad',
  },
  delta: {
    bucket: 'delta',
    label: 'Δ 비교',
    shortLabel: 'Drive Δ (D4+ 변화)',
    filterLabel: '변화 필터',
    ticks: ['-20%p', '-10%p', '0', '+10%p', '+20%p'],
    gradientCss: 'linear-gradient(90deg, #1d4ed8 0%, #38bdf8 28%, #e2e8f0 50%, #fb923c 72%, #dc2626 100%)',
    stops: DRIVE_DELTA_STOPS,
    thresholds: [0, 5, 10, 15],
    defaultHotspotPct: 8,
    hotspotPrefix: '급증',
    peakLabel: '최대 증가',
    unit: '%p',
  },
}

const DRIVE_SUB1X_BIN_KEYS = ['D0P5', 'D0P7'] as const
const DRIVE_D1_D3_BIN_KEYS = ['D1', 'D2', 'D3'] as const
const DRIVE_D4_PLUS_BIN_KEYS = ['D4', 'D5', 'D6', 'D7', 'D8', 'D10', 'D12', 'D14', 'D16'] as const
const DRIVE_D8_PLUS_BIN_KEYS = ['D8', 'D10', 'D12', 'D14', 'D16'] as const

const DRIVE_BIN_WEIGHTS: Record<string, number> = {
  D0P5: 0.5,
  D0P7: 0.7,
  D1: 1.0,
  D2: 2.0,
  D3: 3.0,
  D4: 4.0,
  D5: 5.0,
  D6: 6.0,
  D7: 7.0,
  D8: 8.0,
  D10: 10.0,
  D12: 12.0,
  D14: 14.0,
  D16: 16.0,
}

interface CsvDriveRichEntry {
  sub1x: number // [0..1]
  d1d3: number // [0..1]
  d4Plus: number // [0..1]
  d8Plus: number | null // [0..1] or null if no fine bins
  meanX: number // weighted drive strength multiplier
  topBins: [string, number][]
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function sampleDriveRamp(t: number, stops: [number, number, number, number][]): [number, number, number] {
  const c = Math.max(0, Math.min(1, t))
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, r0, g0, b0] = stops[i]
    const [t1, r1, g1, b1] = stops[i + 1]
    if (c <= t1 || i === stops.length - 2) {
      const f = t1 > t0 ? Math.max(0, Math.min(1, (c - t0) / (t1 - t0))) : 0
      return [Math.round(lerpNum(r0, r1, f)), Math.round(lerpNum(g0, g1, f)), Math.round(lerpNum(b0, b1, f))]
    }
  }
  const last = stops[stops.length - 1]
  return [last[1], last[2], last[3]]
}

function estimateMeanXFromFractions(
  sub1x: number,
  d1d3: number,
  d4Plus: number,
  d8Plus: number | null,
): number {
  const total = sub1x + d1d3 + d4Plus
  if (total <= 1e-4) return 0
  const d8 = d8Plus !== null ? Math.min(d4Plus, Math.max(0, d8Plus)) : 0
  const d4To7 = Math.max(0, d4Plus - d8)
  const wSum = d8Plus !== null
    ? sub1x * 0.65 + d1d3 * 1.75 + d4To7 * 4.8 + d8 * 10.6
    : sub1x * 0.65 + d1d3 * 1.75 + d4Plus * 5.2
  return Math.max(0.5, Math.min(32, wSum / total))
}

function extractCsvDriveRich(
  drive: FloorplanMetricsData['root']['drive'] | null | undefined,
  parseFinitePct: (raw: unknown) => number | null,
): CsvDriveRichEntry | null {
  if (!drive) return null
  const sumKeys = (keys: readonly string[]): number | null => {
    if (!drive.bins) return null
    let tot = 0
    let found = false
    for (const k of keys) {
      const v = parseFinitePct(drive.bins[k])
      if (v !== null) {
        tot += v
        found = true
      }
    }
    return found ? Math.max(0, Math.min(100, tot)) : null
  }
  const s = parseFinitePct(drive.drv_sub1x_pct) ?? sumKeys(DRIVE_SUB1X_BIN_KEYS)
  const m = parseFinitePct(drive.drv_d1_d3_pct) ?? sumKeys(DRIVE_D1_D3_BIN_KEYS)
  const h = parseFinitePct(drive.drv_d4_plus_pct) ?? sumKeys(DRIVE_D4_PLUS_BIN_KEYS)
  if (s === null && m === null && h === null) return null

  const sub1x = (s ?? 0) / 100
  const d1d3 = (m ?? 0) / 100
  const d4Plus = (h ?? 0) / 100
  const d8Pct = sumKeys(DRIVE_D8_PLUS_BIN_KEYS)
  const d8Plus = d8Pct !== null ? Math.min(d4Plus, d8Pct / 100) : null

  const topBins: [string, number][] = []
  let binWeightSum = 0
  let binPctSum = 0
  if (drive.bins) {
    for (const [k, rawV] of Object.entries(drive.bins)) {
      const v = parseFinitePct(rawV)
      if (v === null || v <= 0.05) continue
      const key = k.toUpperCase()
      const wt = DRIVE_BIN_WEIGHTS[key]
      if (wt !== undefined) {
        binWeightSum += v * wt
        binPctSum += v
      }
      topBins.push([key, Math.round(v * 10) / 10])
    }
    topBins.sort((a, b) => {
      const wa = DRIVE_BIN_WEIGHTS[a[0]] ?? 0
      const wb = DRIVE_BIN_WEIGHTS[b[0]] ?? 0
      if (wb >= 4 && wa < 4) return 1
      if (wa >= 4 && wb < 4) return -1
      return b[1] - a[1]
    })
  }
  const meanX = binPctSum >= 35
    ? Math.max(0.5, Math.min(32, binWeightSum / binPctSum))
    : estimateMeanXFromFractions(sub1x, d1d3, d4Plus, d8Plus)

  return {
    sub1x,
    d1d3,
    d4Plus,
    d8Plus,
    meanX,
    topBins: topBins.slice(0, 5),
  }
}

export function hasDriveD8Data(
  scene: FloorplanScene | null | undefined,
  metrics?: FloorplanMetricsData | null,
): boolean {
  if (scene) {
    const g = scene.density_grid_size
    const arr = scene.drive_density_grids?.d8_plus
    if (g > 0 && Array.isArray(arr) && arr.length === g * g && arr.some(v => v > 0)) return true
  }
  if (metrics) {
    const checkBins = (bins: Record<string, string | number> | null | undefined) => {
      if (!bins) return false
      return DRIVE_D8_PLUS_BIN_KEYS.some(k => Number(bins[k]) > 0)
    }
    if (checkBins(metrics.root?.drive?.bins)) return true
    for (const inst of metrics.instances || []) {
      if (checkBins(inst.drive?.bins)) return true
    }
  }
  return false
}

export function hasDriveClockSplitData(scene: FloorplanScene | null | undefined): boolean {
  if (!scene) return false
  const g = scene.density_grid_size
  const arr = scene.drive_density_grids?.logic_d4_plus
  return Boolean(g > 0 && Array.isArray(arr) && arr.length === g * g && arr.some(v => v > 0))
}

export function hasDriveDeltaData(
  scene: FloorplanScene | null | undefined,
  compareScene: FloorplanScene | null | undefined,
): boolean {
  if (!scene || !compareScene) return false
  const g1 = scene.density_grid_size
  const g2 = compareScene.density_grid_size
  const a1 = scene.drive_density_grids?.d4_plus
  const a2 = compareScene.drive_density_grids?.d4_plus
  return Boolean(
    g1 > 0 && g2 > 0
    && Array.isArray(a1) && a1.length === g1 * g1 && a1.some(v => v > 0)
    && Array.isArray(a2) && a2.length === g2 * g2 && a2.some(v => v > 0),
  )
}

interface ScaleParams {
  hotStart: number
  hotCeiling: number
  meanLowX: number
  meanHighX: number
  singleLow: number
  singleHigh: number
  lvtCut: number
  driveCut: number
}

function computePercentile(values: number[], q: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))))
  return sorted[idx]
}

function buildDynamicScaleParams(
  focusBucket: DriveFocusBucket,
  relativeScale: boolean,
  meanSub1x: number,
  meanD1d3: number,
  meanD4: number,
  meanD8: number,
  meanX: number,
  meanLvt: number,
  p95D4: number,
  p95D8: number,
  p95Sub1x: number,
  p95D1d3: number,
  p95MeanX: number,
  vtTargetLvtPct?: number | null,
): ScaleParams {
  const lvtCut = (typeof vtTargetLvtPct === 'number' && Number.isFinite(vtTargetLvtPct) && vtTargetLvtPct >= 1)
    ? vtTargetLvtPct / 100
    : Math.max(0.18, Math.min(0.50, meanLvt * 1.15))
  const driveCut = relativeScale
    ? Math.max(0.10, Math.min(0.42, meanD4 * 1.25))
    : 0.20

  if (!relativeScale) {
    return {
      hotStart: 0.12,
      hotCeiling: 0.55,
      meanLowX: 0.8,
      meanHighX: 5.0,
      singleLow: focusBucket === 'd1_d3' ? 0.20 : 0.0,
      singleHigh: focusBucket === 'sub1x' ? 0.45 : focusBucket === 'd1_d3' ? 0.95 : focusBucket === 'd8_plus' ? 0.25 : 0.55,
      lvtCut,
      driveCut,
    }
  }

  // Relative (block-mean / P95 adaptive) scaling so sparse blocks pop with clear visual contrast
  const hotStart = Math.max(0.05, Math.min(0.32, meanD4 * 1.12))
  const hotCeiling = Math.max(hotStart + 0.12, Math.min(0.75, Math.max(p95D4 * 1.08, meanD4 * 2.4)))
  const meanLowX = Math.max(0.5, Math.min(meanX * 0.65, 1.4))
  const meanHighX = Math.max(meanLowX + 1.2, Math.min(10.0, Math.max(p95MeanX * 1.08, meanX * 1.95)))

  let singleLow = 0
  let singleHigh = 0.55
  if (focusBucket === 'sub1x') {
    singleHigh = Math.max(0.18, Math.min(0.65, Math.max(p95Sub1x * 1.1, meanSub1x * 2.2)))
  } else if (focusBucket === 'd1_d3') {
    singleLow = Math.max(0.10, Math.min(0.55, meanD1d3 * 0.55))
    singleHigh = Math.max(singleLow + 0.25, Math.min(0.98, p95D1d3 * 1.04))
  } else if (focusBucket === 'd8_plus') {
    singleHigh = Math.max(0.08, Math.min(0.45, Math.max(p95D8 * 1.12, meanD8 * 2.6)))
  } else {
    singleHigh = Math.max(0.18, Math.min(0.75, Math.max(p95D4 * 1.1, meanD4 * 2.4)))
  }

  return {
    hotStart,
    hotCeiling,
    meanLowX,
    meanHighX,
    singleLow,
    singleHigh,
    lvtCut,
    driveCut,
  }
}

function classifyCrossQuadrant(lvt: number, d4: number, lvtCut: number, driveCut: number): 1 | 2 | 3 | 4 {
  const highLvt = lvt >= lvtCut
  const highDrv = d4 >= driveCut
  if (highLvt && highDrv) return 4
  if (!highLvt && highDrv) return 3
  if (highLvt && !highDrv) return 2
  return 1
}

function mapDrivePixelToRgba(
  sub1x: number,
  d1d3: number,
  d4Plus: number,
  d8Plus: number,
  meanX: number,
  lvt: number | null,
  deltaD4Pct: number | null,
  cellCov: number,
  focusBucket: DriveFocusBucket,
  minPct: number,
  scale: ScaleParams,
): [number, number, number, number] {
  const total = sub1x + d1d3 + d4Plus
  if (total < 0.01 && meanX <= 0.01) return [0, 0, 0, 0]
  const minFrac = minPct / 100

  if (focusBucket === 'mean') {
    const minX = minPct > 0 ? minPct / 10 : 0
    if (meanX <= 0.05 || (minX > 0 && meanX + 1e-4 < minX)) return [0, 0, 0, 0]
    const span = Math.max(0.4, scale.meanHighX - scale.meanLowX)
    const t = Math.max(0, Math.min(1, (meanX - scale.meanLowX) / span))
    const [r, g, b] = sampleDriveRamp(t, DRIVE_MEAN_X_STOPS)
    const alpha = Math.round(cellCov * (0.48 + 0.48 * Math.pow(t, 0.52)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'd8_plus') {
    if (d8Plus <= 0.002 || (minFrac > 0 && d8Plus + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const t = Math.max(0, Math.min(1, d8Plus / Math.max(0.05, scale.singleHigh)))
    const [r, g, b] = sampleDriveRamp(t, DRIVE_D8_STOPS)
    const alpha = Math.round(cellCov * (0.48 + 0.48 * Math.pow(t, 0.50)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'sub1x') {
    if (sub1x <= 0.005 || (minFrac > 0 && sub1x + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const t = Math.max(0, Math.min(1, sub1x / Math.max(0.10, scale.singleHigh)))
    const [r, g, b] = sampleDriveRamp(t, DRIVE_SUB1X_FOCUS_STOPS)
    const alpha = Math.round(cellCov * (0.44 + 0.52 * Math.pow(t, 0.55)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'd1_d3') {
    if (d1d3 <= 0.005 || (minFrac > 0 && d1d3 + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const span = Math.max(0.20, scale.singleHigh - scale.singleLow)
    const t = Math.max(0, Math.min(1, (d1d3 - scale.singleLow) / span))
    const [r, g, b] = sampleDriveRamp(t, DRIVE_D1_D3_FOCUS_STOPS)
    const alpha = Math.round(cellCov * (0.42 + 0.54 * Math.pow(t, 0.55)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'd4_plus') {
    if (d4Plus <= 0.005 || (minFrac > 0 && d4Plus + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const floor = Math.min(0.03, scale.singleHigh * 0.08)
    const t = Math.max(0, Math.min(1, (d4Plus - floor) / Math.max(0.08, scale.singleHigh - floor)))
    const [r, g, b] = sampleDriveRamp(t, DRIVE_HIGH_STOPS)
    const alpha = Math.round(cellCov * (0.48 + 0.48 * Math.pow(t, 0.52)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'lvt_x_drive') {
    if (lvt === null) return [0, 0, 0, 0]
    const quad = classifyCrossQuadrant(lvt, d4Plus, scale.lvtCut, scale.driveCut)
    if (minPct >= 2 && quad !== 4) return [0, 0, 0, 0]
    if (minPct === 1 && quad !== 4 && quad !== 3) return [0, 0, 0, 0]
    if (quad === 4) {
      const intensity = Math.max(
        0,
        Math.min(1, ((d4Plus - scale.driveCut) / 0.22 + (lvt - scale.lvtCut) / 0.25) * 0.5),
      )
      const r = Math.round(lerpNum(239, 190, intensity))
      const g = Math.round(lerpNum(68, 18, intensity))
      const b = Math.round(lerpNum(110, 60, intensity))
      return [r, g, b, Math.round(cellCov * (0.76 + 0.20 * intensity) * 255)]
    }
    if (quad === 3) {
      const intensity = Math.max(0, Math.min(1, (d4Plus - scale.driveCut) / 0.25))
      const r = Math.round(lerpNum(250, 234, intensity))
      const g = Math.round(lerpNum(180, 88, intensity))
      const b = Math.round(lerpNum(21, 12, intensity))
      return [r, g, b, Math.round(cellCov * (0.68 + 0.22 * intensity) * 255)]
    }
    if (quad === 2) {
      const intensity = Math.max(0, Math.min(1, (lvt - scale.lvtCut) / 0.25))
      const r = Math.round(lerpNum(139, 109, intensity))
      const g = Math.round(lerpNum(92, 40, intensity))
      const b = Math.round(lerpNum(246, 217, intensity))
      return [r, g, b, Math.round(cellCov * (0.56 + 0.22 * intensity) * 255)]
    }
    return [13, 148, 136, Math.round(cellCov * 0.26 * 255)]
  }

  if (focusBucket === 'delta') {
    if (deltaD4Pct === null) return [0, 0, 0, 0]
    const absD = Math.abs(deltaD4Pct)
    const cut = minPct > 0 ? minPct : 2
    if (absD < cut) return [0, 0, 0, 0]
    const clamped = Math.max(-20, Math.min(20, deltaD4Pct))
    const t = (clamped + 20) / 40
    const [r, g, b] = sampleDriveRamp(t, DRIVE_DELTA_STOPS)
    const alpha = Math.round(cellCov * (0.48 + 0.46 * Math.min(1, absD / 16)) * 255)
    return [r, g, b, alpha]
  }

  // Unified mode (`all`): crisp Sub-1x / D1~D3 context + adaptive D4+ hotspot emphasis
  if (minFrac > 0) {
    if (d4Plus + 1e-6 < minFrac) return [0, 0, 0, 0]
    const hotT = Math.max(0, Math.min(1, (d4Plus - Math.min(minFrac, scale.hotStart)) / Math.max(0.10, scale.hotCeiling - Math.min(minFrac, scale.hotStart))))
    const [r, g, b] = sampleDriveRamp(hotT, DRIVE_HIGH_STOPS)
    const alpha = Math.round(cellCov * (0.64 + 0.32 * Math.pow(hotT, 0.50)) * 255)
    return [r, g, b, alpha]
  }
  if (d4Plus < scale.hotStart) {
    const nonHigh = sub1x + d1d3
    const subShare = nonHigh > 1e-4 ? Math.max(0, Math.min(1, sub1x / nonHigh)) : 0
    const coolPos = 1 - Math.max(0, Math.min(1, subShare / 0.38))
    const [r, g, b] = sampleDriveRamp(coolPos, DRIVE_COOL_STOPS)
    const fadeStart = scale.hotStart * 0.78
    const coolFade = d4Plus <= fadeStart ? 1 : Math.max(0.72, 1 - ((d4Plus - fadeStart) / Math.max(0.01, scale.hotStart - fadeStart)) * 0.28)
    const alpha = Math.round(cellCov * 0.48 * coolFade * 255)
    return [r, g, b, alpha]
  }
  const hotT = Math.max(0, Math.min(1, (d4Plus - scale.hotStart) / Math.max(0.08, scale.hotCeiling - scale.hotStart)))
  const [r, g, b] = sampleDriveRamp(hotT, DRIVE_HIGH_STOPS)
  const alpha = Math.round(cellCov * (0.56 + 0.42 * Math.pow(hotT, 0.52)) * 255)
  return [r, g, b, alpha]
}

function buildModuleIndexGrid(
  scene: FloorplanScene,
  cols: number,
  rows: number,
): { moduleIndexGrid: Int16Array; modulePaths: string[] } {
  const totalBins = cols * rows
  const moduleIndexGrid = new Int16Array(totalBins)
  moduleIndexGrid.fill(-1)
  const bestOcc = new Float32Array(totalBins)
  const modulePaths: string[] = []
  const regions = scene.module_regions || []
  if (regions.length === 0) return { moduleIndexGrid, modulePaths }

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1e-6, x1 - x0)
  const dh = Math.max(1e-6, y1 - y0)

  for (const mr of regions) {
    const path = (mr.hier_path || '').trim()
    if (!path || path === '(top)') continue
    const mIdx = modulePaths.length
    modulePaths.push(path)
    if (mr.bins && mr.bins.length > 0) {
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
            if (occ > bestOcc[bi]) {
              bestOcc[bi] = occ
              moduleIndexGrid[bi] = mIdx
            }
          }
        }
      }
    } else if (mr.p90_x > mr.p10_x && mr.p90_y > mr.p10_y) {
      const bx0 = Math.max(0, Math.min(cols - 1, Math.floor(((mr.p10_x - x0) / dw) * cols)))
      const bx1 = Math.max(bx0, Math.min(cols - 1, Math.floor(((mr.p90_x - x0) / dw) * cols)))
      const by0 = Math.max(0, Math.min(rows - 1, Math.floor(((mr.p10_y - y0) / dh) * rows)))
      const by1 = Math.max(by0, Math.min(rows - 1, Math.floor(((mr.p90_y - y0) / dh) * rows)))
      const w = Math.max(1, mr.cell_count || 1) * 0.001
      for (let by = by0; by <= by1; by++) {
        const rowOff = by * cols
        for (let bx = bx0; bx <= bx1; bx++) {
          const bi = rowOff + bx
          if (w > bestOcc[bi]) {
            bestOcc[bi] = w
            moduleIndexGrid[bi] = mIdx
          }
        }
      }
    }
  }
  return { moduleIndexGrid, modulePaths }
}

function buildModuleTopBinsMap(
  metrics: FloorplanMetricsData | null | undefined,
  modulePaths: string[],
  helpers: DriveMapComputeHelpers,
): Record<string, [string, number][]> {
  const out: Record<string, [string, number][]> = {}
  if (!metrics) return out
  const richIdx = helpers.buildCsvHierarchyIndex(
    metrics,
    inst => extractCsvDriveRich(inst.drive, helpers.parseFinitePct),
    extractCsvDriveRich(metrics.root?.drive, helpers.parseFinitePct),
    modulePaths,
  )
  for (const p of modulePaths) {
    const entry = richIdx.lookupStrict(p)
    if (entry && entry.topBins.length > 0) {
      out[p] = entry.topBins
    }
  }
  return out
}

function shortModuleName(path: string): string {
  const clean = path.replace(/^\/+|\/+$/g, '')
  const parts = clean.split('/')
  if (parts.length <= 2) return clean
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

function isPointInsideAnyMacro(scene: FloorplanScene, xUm: number, yUm: number): boolean {
  for (const m of scene.macros || []) {
    const w = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW' ? m.height : m.width
    const h = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW' ? m.width : m.height
    if (xUm >= m.llx && xUm <= m.llx + w && yUm >= m.lly && yUm <= m.lly + h) {
      if (m.polygon && m.polygon.length >= 3) {
        // Ray-casting point-in-polygon in local macro coordinates
        const lx = xUm - m.llx
        const ly = yUm - m.lly
        let inside = false
        for (let i = 0, j = m.polygon.length - 1; i < m.polygon.length; j = i++) {
          const xi = m.polygon[i][0], yi = m.polygon[i][1]
          const xj = m.polygon[j][0], yj = m.polygon[j][1]
          if (((yi > ly) !== (yj > ly)) && (lx < ((xj - xi) * (ly - yi)) / (yj - yi + 1e-12) + xi)) {
            inside = !inside
          }
        }
        if (inside) return true
      } else {
        return true
      }
    }
  }
  return false
}

function extractDriveHotspots(params: {
  scene: FloorplanScene
  cols: number
  rows: number
  dieBbox: [number, number, number, number]
  binUmW: number
  binUmH: number
  focusBucket: DriveFocusBucket
  sub1xBins: Float32Array
  d1d3Bins: Float32Array
  d4PlusBins: Float32Array
  d8PlusBins: Float32Array | null
  meanXBins: Float32Array
  lvtBins: Float32Array | null
  deltaD4Bins: Float32Array | null
  crossQuadBins: Uint8Array | null
  utilBins: Float32Array | null
  meanD4Plus: number
  meanD8Plus: number
  meanSub1x: number
  meanD1d3: number
  meanDriveX: number
  scale: ScaleParams
  moduleIndexGrid: Int16Array
  modulePaths: string[]
  moduleBinsByPath: Record<string, [string, number][]>
}): DriveHotspotCluster[] {
  const {
    scene, cols, rows, dieBbox, binUmW, binUmH, focusBucket,
    sub1xBins, d1d3Bins, d4PlusBins, d8PlusBins, meanXBins, lvtBins, deltaD4Bins, crossQuadBins, utilBins,
    meanD4Plus, meanD8Plus, meanSub1x, meanD1d3, meanDriveX, scale,
    moduleIndexGrid, modulePaths, moduleBinsByPath,
  } = params
  const [x0, y0] = dieBbox
  const candidates: { bi: number; bx: number; by: number; score: number }[] = []

  for (let by = 0; by < rows; by++) {
    const rowOff = by * cols
    const cy = y0 + (by + 0.5) * binUmH
    for (let bx = 0; bx < cols; bx++) {
      const bi = rowOff + bx
      const util = utilBins ? utilBins[bi] : 1
      if (util < 0.05) continue
      const sv = sub1xBins[bi]
      const mv = d1d3Bins[bi]
      const hv = d4PlusBins[bi]
      if (sv + mv + hv < 0.02) continue
      const cx = x0 + (bx + 0.5) * binUmW
      if (isPointInsideAnyMacro(scene, cx, cy)) continue

      let score = 0
      if (focusBucket === 'mean') {
        score = meanXBins[bi]
        if (score < Math.max(1.5, meanDriveX * 1.15)) continue
      } else if (focusBucket === 'd8_plus') {
        score = d8PlusBins ? d8PlusBins[bi] : 0
        if (score < Math.max(0.03, meanD8Plus * 1.2)) continue
      } else if (focusBucket === 'sub1x') {
        score = sv
        if (score < Math.max(0.10, meanSub1x * 1.2)) continue
      } else if (focusBucket === 'd1_d3') {
        score = mv
        if (score < Math.max(0.40, meanD1d3 * 1.05)) continue
      } else if (focusBucket === 'lvt_x_drive') {
        const q = crossQuadBins ? crossQuadBins[bi] : 0
        if (q < 3) continue
        const lv = lvtBins ? lvtBins[bi] : 0
        score = (q === 4 ? 2.0 : 1.0) + hv + lv * 0.8
      } else if (focusBucket === 'delta') {
        const d = deltaD4Bins ? deltaD4Bins[bi] : 0
        if (d < 4) continue
        score = d
      } else {
        score = hv
        if (score < Math.max(0.08, meanD4Plus * 1.15)) continue
      }
      candidates.push({ bi, bx, by, score })
    }
  }
  candidates.sort((a, b) => b.score - a.score)

  const minSep = Math.max(4, Math.round(Math.min(cols, rows) * 0.16))
  const picked: DriveHotspotCluster[] = []
  for (const c of candidates) {
    if (picked.length >= 5) break
    let tooClose = false
    for (const p of picked) {
      const pbx = (p.xUm - x0) / binUmW
      const pby = (p.yUm - y0) / binUmH
      if (Math.hypot(c.bx - pbx, c.by - pby) < minSep) {
        tooClose = true
        break
      }
    }
    if (tooClose) continue

    // Compute compact local neighborhood bbox around peak
    let minBx = c.bx
    let maxBx = c.bx
    let minBy = c.by
    let maxBy = c.by
    const cutScore = c.score * 0.72
    for (let dy = -2; dy <= 2; dy++) {
      const ny = c.by + dy
      if (ny < 0 || ny >= rows) continue
      for (let dx = -2; dx <= 2; dx++) {
        const nx = c.bx + dx
        if (nx < 0 || nx >= cols) continue
        const nbi = ny * cols + nx
        const ns = focusBucket === 'mean'
          ? meanXBins[nbi]
          : focusBucket === 'd8_plus'
            ? (d8PlusBins ? d8PlusBins[nbi] : 0)
            : focusBucket === 'sub1x'
              ? sub1xBins[nbi]
              : focusBucket === 'd1_d3'
                ? d1d3Bins[nbi]
                : focusBucket === 'delta'
                  ? (deltaD4Bins ? deltaD4Bins[nbi] : 0)
                  : d4PlusBins[nbi]
        if (ns >= cutScore || (dx === 0 && dy === 0)) {
          if (nx < minBx) minBx = nx
          if (nx > maxBx) maxBx = nx
          if (ny < minBy) minBy = ny
          if (ny > maxBy) maxBy = ny
        }
      }
    }

    const bi = c.bi
    const sub1xPct = Math.round(sub1xBins[bi] * 100)
    const d1d3Pct = Math.round(d1d3Bins[bi] * 100)
    const d4PlusPct = Math.round(d4PlusBins[bi] * 100)
    const d8PlusPct = d8PlusBins ? Math.round(d8PlusBins[bi] * 100) : null
    const meanX = Math.round(meanXBins[bi] * 10) / 10
    const lvtPct = lvtBins ? Math.round(lvtBins[bi] * 100) : null
    const deltaD4Pct = deltaD4Bins ? Math.round(deltaD4Bins[bi]) : null
    const baseMean = focusBucket === 'mean'
      ? Math.max(0.5, meanDriveX)
      : focusBucket === 'd8_plus'
        ? Math.max(0.01, meanD8Plus)
        : focusBucket === 'sub1x'
          ? Math.max(0.02, meanSub1x)
          : Math.max(0.02, meanD4Plus)
    const activeVal = focusBucket === 'mean'
      ? meanXBins[bi]
      : focusBucket === 'd8_plus'
        ? (d8PlusBins ? d8PlusBins[bi] : 0)
        : focusBucket === 'sub1x'
          ? sub1xBins[bi]
          : d4PlusBins[bi]
    const ratioToMean = Math.round((activeVal / baseMean) * 10) / 10

    const mIdx = moduleIndexGrid[bi]
    const modulePath = mIdx >= 0 ? modulePaths[mIdx] : null
    const moduleTopBins = modulePath ? (moduleBinsByPath[modulePath] || []) : []

    let scoreLabel = `D4+ ${d4PlusPct}%`
    if (focusBucket === 'mean') scoreLabel = `${meanX.toFixed(1)}x`
    else if (focusBucket === 'd8_plus') scoreLabel = `D8+ ${d8PlusPct ?? 0}%`
    else if (focusBucket === 'sub1x') scoreLabel = `Sub-1x ${sub1xPct}%`
    else if (focusBucket === 'd1_d3') scoreLabel = `D1~3 ${d1d3Pct}%`
    else if (focusBucket === 'delta') scoreLabel = `${(deltaD4Pct ?? 0) >= 0 ? '+' : ''}${deltaD4Pct ?? 0}%p`
    else if (focusBucket === 'lvt_x_drive') scoreLabel = `L${lvtPct ?? 0}% · D4+ ${d4PlusPct}%`

    let reasonTag = `평균 대비 ${ratioToMean.toFixed(1)}×`
    let severity: 'high' | 'warn' | 'info' = 'warn'
    if (focusBucket === 'delta' && deltaD4Pct !== null && deltaD4Pct >= 5) {
      reasonTag = `이전 단계 대비 D4+ +${deltaD4Pct}%p 급증`
      severity = deltaD4Pct >= 10 ? 'high' : 'warn'
    } else if (lvtPct !== null && lvtPct >= Math.round(scale.lvtCut * 100) && d4PlusPct >= Math.round(scale.driveCut * 100)) {
      reasonTag = `타이밍 병목 의심 (LVT ${lvtPct}% + D4+ ${d4PlusPct}%)`
      severity = 'high'
    } else if (d8PlusPct !== null && d8PlusPct >= 8) {
      reasonTag = `초고구동 밀집 (D8+ ${d8PlusPct}% · 평균 ${meanX.toFixed(1)}x)`
      severity = 'high'
    } else if (lvtPct !== null && lvtPct < Math.round(scale.lvtCut * 100) && d4PlusPct >= Math.round(scale.driveCut * 100)) {
      reasonTag = `장거리 버퍼링 · 클럭 스파인 의심`
      severity = 'warn'
    } else if (focusBucket === 'sub1x') {
      reasonTag = `저구동 집중 (Sub-1x ${sub1xPct}% · 평균 ${ratioToMean.toFixed(1)}×)`
      severity = 'info'
    } else if (ratioToMean >= 1.8) {
      reasonTag = `고구동 집중 (평균의 ${ratioToMean.toFixed(1)}× · ${meanX.toFixed(1)}x)`
      severity = 'high'
    }

    picked.push({
      rank: picked.length + 1,
      xUm: Math.round((x0 + (c.bx + 0.5) * binUmW) * 10) / 10,
      yUm: Math.round((y0 + (c.by + 0.5) * binUmH) * 10) / 10,
      bboxUm: [
        Math.round((x0 + minBx * binUmW) * 10) / 10,
        Math.round((y0 + minBy * binUmH) * 10) / 10,
        Math.round((x0 + (maxBx + 1) * binUmW) * 10) / 10,
        Math.round((y0 + (maxBy + 1) * binUmH) * 10) / 10,
      ],
      sub1xPct,
      d1d3Pct,
      d4PlusPct,
      d8PlusPct,
      meanX,
      lvtPct,
      deltaD4Pct,
      ratioToMean,
      scoreLabel,
      modulePath,
      moduleTopBins,
      reasonTag,
      severity,
    })
  }

  return picked
}

export function computeDriveModuleRankings(
  scene: FloorplanScene,
  metrics: FloorplanMetricsData | null | undefined,
  focusBucket: DriveFocusBucket,
  sub1xBins: Float32Array | null,
  d1d3Bins: Float32Array | null,
  d4PlusBins: Float32Array | null,
  d8PlusBins: Float32Array | null,
  meanXBins: Float32Array | null,
  cols: number,
  rows: number,
  parseFinitePct: (raw: unknown) => number | null,
): DriveModuleRanking[] {
  const regionByPath = new Map<string, FloorplanScene['module_regions'][number]>()
  const regionByLower = new Map<string, FloorplanScene['module_regions'][number]>()
  for (const mr of scene.module_regions || []) {
    const clean = (mr.hier_path || '').replace(/^\/+|\/+$/g, '')
    if (!clean || clean === '(top)') continue
    regionByPath.set(clean, mr)
    regionByLower.set(clean.toLowerCase(), mr)
  }

  const findRegion = (rawPath: string) => {
    const clean = rawPath.replace(/^\/+|\/+$/g, '')
    if (regionByPath.has(clean)) return regionByPath.get(clean)!
    if (regionByLower.has(clean.toLowerCase())) return regionByLower.get(clean.toLowerCase())!
    const rootPrefix = (metrics?.root_path || '').replace(/^\/+|\/+$/g, '')
    if (rootPrefix && clean.startsWith(`${rootPrefix}/`)) {
      const stripped = clean.slice(rootPrefix.length + 1)
      if (regionByPath.has(stripped)) return regionByPath.get(stripped)!
      if (regionByLower.has(stripped.toLowerCase())) return regionByLower.get(stripped.toLowerCase())!
    }
    return null
  }

  const rowsOut: DriveModuleRanking[] = []

  // Path 1: Area/Power CSV instances (exact per-hierarchy Drive metrics + fine bins)
  const instances = metrics?.instances || []
  for (const inst of instances) {
    if (inst.depth === 0) continue
    const rich = extractCsvDriveRich(inst.drive, parseFinitePct)
    if (!rich) continue
    const logicArea = Number(inst.area?.logic_area ?? inst.area?.total_area ?? 0)
    const mr = findRegion(inst.path)
    const bboxUm: [number, number, number, number] | null = mr && mr.p90_x > mr.p10_x && mr.p90_y > mr.p10_y
      ? [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y]
      : null
    const cleanPath = (mr?.hier_path || inst.path).replace(/^\/+|\/+$/g, '')
    rowsOut.push({
      path: cleanPath,
      shortName: shortModuleName(cleanPath),
      sub1xPct: Math.round(rich.sub1x * 1000) / 10,
      d1d3Pct: Math.round(rich.d1d3 * 1000) / 10,
      d4PlusPct: Math.round(rich.d4Plus * 1000) / 10,
      d8PlusPct: rich.d8Plus !== null ? Math.round(rich.d8Plus * 1000) / 10 : null,
      meanX: Math.round(rich.meanX * 100) / 100,
      logicArea: Number.isFinite(logicArea) && logicArea > 0 ? logicArea : undefined,
      topBins: rich.topBins,
      cxUm: mr ? mr.cx : null,
      cyUm: mr ? mr.cy : null,
      bboxUm,
      source: 'csv',
    })
  }

  // Path 2: No CSV instances -> sample DEF spatial Drive grids over scene.module_regions
  if (rowsOut.length === 0 && sub1xBins && d1d3Bins && d4PlusBins && meanXBins && cols > 0 && rows > 0) {
    const [x0, y0, x1, y1] = scene.die_bbox
    const dw = Math.max(1e-6, x1 - x0)
    const dh = Math.max(1e-6, y1 - y0)
    for (const mr of scene.module_regions || []) {
      const clean = (mr.hier_path || '').replace(/^\/+|\/+$/g, '')
      if (!clean || clean === '(top)') continue
      let wSum = 0
      let sSum = 0
      let mSum = 0
      let hSum = 0
      let d8Sum = 0
      let xSum = 0
      if (mr.bins && mr.bins.length > 0) {
        const mg = Math.max(8, mr.bins_grid_size || 32)
        for (const [mx, my, occ] of mr.bins) {
          if (occ <= 0) continue
          const bx = Math.max(0, Math.min(cols - 1, Math.floor(((mx + 0.5) / mg) * cols)))
          const by = Math.max(0, Math.min(rows - 1, Math.floor(((my + 0.5) / mg) * rows)))
          const bi = by * cols + bx
          if (sub1xBins[bi] + d1d3Bins[bi] + d4PlusBins[bi] < 0.01) continue
          sSum += sub1xBins[bi] * occ
          mSum += d1d3Bins[bi] * occ
          hSum += d4PlusBins[bi] * occ
          if (d8PlusBins) d8Sum += d8PlusBins[bi] * occ
          xSum += meanXBins[bi] * occ
          wSum += occ
        }
      } else {
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(((mr.cx - x0) / dw) * cols)))
        const by = Math.max(0, Math.min(rows - 1, Math.floor(((mr.cy - y0) / dh) * rows)))
        const bi = by * cols + bx
        if (sub1xBins[bi] + d1d3Bins[bi] + d4PlusBins[bi] >= 0.01) {
          sSum = sub1xBins[bi]
          mSum = d1d3Bins[bi]
          hSum = d4PlusBins[bi]
          if (d8PlusBins) d8Sum = d8PlusBins[bi]
          xSum = meanXBins[bi]
          wSum = 1
        }
      }
      if (wSum <= 0) continue
      const bboxUm: [number, number, number, number] | null = mr.p90_x > mr.p10_x && mr.p90_y > mr.p10_y
        ? [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y]
        : null
      rowsOut.push({
        path: clean,
        shortName: shortModuleName(clean),
        sub1xPct: Math.round((sSum / wSum) * 1000) / 10,
        d1d3Pct: Math.round((mSum / wSum) * 1000) / 10,
        d4PlusPct: Math.round((hSum / wSum) * 1000) / 10,
        d8PlusPct: d8PlusBins ? Math.round((d8Sum / wSum) * 1000) / 10 : null,
        meanX: Math.round((xSum / wSum) * 100) / 100,
        logicArea: mr.area_um2 > 0 ? mr.area_um2 : undefined,
        topBins: [],
        cxUm: mr.cx,
        cyUm: mr.cy,
        bboxUm,
        source: 'def_spatial',
      })
    }
  }

  // Sort by the active metric descending
  rowsOut.sort((a, b) => {
    if (focusBucket === 'd8_plus') return (b.d8PlusPct ?? -1) - (a.d8PlusPct ?? -1) || b.d4PlusPct - a.d4PlusPct
    if (focusBucket === 'sub1x') return b.sub1xPct - a.sub1xPct
    if (focusBucket === 'mean') return b.meanX - a.meanX || b.d4PlusPct - a.d4PlusPct
    return b.d4PlusPct - a.d4PlusPct || b.meanX - a.meanX
  })

  return rowsOut.slice(0, 8)
}

function buildDynamicTicksAndMeanMarker(
  focusBucket: DriveFocusBucket,
  scale: ScaleParams,
  meanSub1x: number,
  meanD1d3: number,
  meanD4: number,
  meanD8: number,
  meanX: number,
): { dynamicTicks: string[]; meanMarkerPct: number | null } {
  if (focusBucket === 'lvt_x_drive') {
    return { dynamicTicks: DRIVE_FOCUS_META.lvt_x_drive.ticks, meanMarkerPct: null }
  }
  if (focusBucket === 'delta') {
    return { dynamicTicks: ['-20%p', '-10%p', '0', '+10%p', '+20%p'], meanMarkerPct: 50 }
  }
  if (focusBucket === 'mean') {
    const lo = scale.meanLowX
    const hi = scale.meanHighX
    const span = hi - lo
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f, i) => `${(lo + span * f).toFixed(1)}x${i === 4 ? '+' : ''}`)
    const marker = span > 0 ? Math.max(0, Math.min(100, Math.round(((meanX - lo) / span) * 100))) : null
    return { dynamicTicks: ticks, meanMarkerPct: marker }
  }
  if (focusBucket === 'all') {
    const hs = Math.round(scale.hotStart * 100)
    const mid = Math.round(((scale.hotStart + scale.hotCeiling) * 0.5) * 100)
    const hi = Math.round(scale.hotCeiling * 100)
    const ticks = ['Sub-1x', 'D1~D3', `D4+ ${hs}%`, `${mid}%`, `${hi}%+`]
    // Map meanD4 onto unified ramp (cool portion 0..38%, hot portion 38..100%)
    let marker: number
    if (meanD4 < scale.hotStart) {
      marker = Math.round((meanD4 / Math.max(0.01, scale.hotStart)) * 38)
    } else {
      marker = Math.round(38 + Math.min(1, (meanD4 - scale.hotStart) / Math.max(0.05, scale.hotCeiling - scale.hotStart)) * 62)
    }
    return { dynamicTicks: ticks, meanMarkerPct: Math.max(2, Math.min(98, marker)) }
  }
  const lo = scale.singleLow
  const hi = scale.singleHigh
  const span = hi - lo
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f, i) => `${Math.round((lo + span * f) * 100)}%${i === 4 ? '+' : ''}`)
  const meanVal = focusBucket === 'sub1x' ? meanSub1x : focusBucket === 'd1_d3' ? meanD1d3 : focusBucket === 'd8_plus' ? meanD8 : meanD4
  const marker = span > 0 ? Math.max(2, Math.min(98, Math.round(((meanVal - lo) / span) * 100))) : null
  return { dynamicTicks: ticks, meanMarkerPct: marker }
}

/**
 * Sample bilinear normalized grid value from a coarse `g x g` array (optional density weighting).
 */
function sampleCoarseBilinear(
  arr: readonly number[] | null | undefined,
  g: number,
  nx: number,
  ny: number,
  densityGrid: readonly number[] | null,
  denom: number,
): number {
  if (!arr || arr.length !== g * g || g <= 0) return 0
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
  let vSum = 0
  for (const [ti, bw] of corners) {
    const val = (Number(arr[ti]) || 0) / denom
    const dens = densityGrid ? Math.max(0, Math.min(1, (Number(densityGrid[ti]) || 0) / 100)) : (val > 0 ? 1 : 0)
    if (dens <= 0 && val <= 0) continue
    const w = bw * Math.max(0.02, dens)
    vSum += val * w
    wSum += w
  }
  return wSum > 0 ? vSum / wSum : 0
}

export function computeDriveStrengthMap(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics: FloorplanMetricsData | null | undefined,
  opts: DriveComputeOptions,
  helpers: DriveMapComputeHelpers,
): ComputedDensityMap | null {
  if (typeof document === 'undefined') return null
  const requestedBucket: DriveFocusBucket = opts.focusBucket ?? 'all'
  const minPct = Math.max(0, Math.min(100, Math.round(opts.driveMinPct || 0)))
  const relativeScale = opts.relativeScale ?? true
  const excludeClock = Boolean(opts.excludeClock)
  const compareScene = opts.compareScene ?? null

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
  const dGrids = scene.drive_density_grids
  const rawSub1x = expected > 0 && Array.isArray(dGrids?.sub1x) && dGrids!.sub1x!.length === expected ? dGrids!.sub1x! : null
  const rawD1d3 = expected > 0 && Array.isArray(dGrids?.d1_d3) && dGrids!.d1_d3!.length === expected ? dGrids!.d1_d3! : null
  const rawD4All = expected > 0 && Array.isArray(dGrids?.d4_plus) && dGrids!.d4_plus!.length === expected ? dGrids!.d4_plus! : null
  const rawD8All = expected > 0 && Array.isArray(dGrids?.d8_plus) && dGrids!.d8_plus!.length === expected ? dGrids!.d8_plus! : null
  const rawMeanX10 = expected > 0 && Array.isArray(dGrids?.mean_x10) && dGrids!.mean_x10!.length === expected ? dGrids!.mean_x10! : null
  const rawLogicD4 = expected > 0 && Array.isArray(dGrids?.logic_d4_plus) && dGrids!.logic_d4_plus!.length === expected && dGrids!.logic_d4_plus!.some(v => v > 0)
    ? dGrids!.logic_d4_plus!
    : null
  const rawLogicD8 = expected > 0 && Array.isArray(dGrids?.logic_d8_plus) && dGrids!.logic_d8_plus!.length === expected && dGrids!.logic_d8_plus!.some(v => v > 0)
    ? dGrids!.logic_d8_plus!
    : null

  const hasClockSplit = Boolean(rawLogicD4)
  const useLogicOnly = excludeClock && hasClockSplit
  const rawD4Plus = useLogicOnly && rawLogicD4 ? rawLogicD4 : rawD4All
  const rawD8Plus = useLogicOnly && rawLogicD8 ? rawLogicD8 : rawD8All

  const hasDefDriveGrid = Boolean(
    expected > 0
    && (rawSub1x || rawD1d3 || rawD4Plus)
    && Array.from({ length: expected }, (_, i) => (rawSub1x?.[i] || 0) + (rawD1d3?.[i] || 0) + (rawD4Plus?.[i] || 0)).some(v => v > 0),
  )
  const hasCoarseDensity = expected > 0 && scene.density_grid.length === expected
  const coarseDensityRef = hasCoarseDensity ? scene.density_grid : null

  // Optional LVT spatial grid for LVT x Drive cross view & cursor diagnostics
  const rawVtLvt = expected > 0 && Array.isArray(scene.vt_density_grids?.lvt) && scene.vt_density_grids!.lvt!.length === expected
    ? scene.vt_density_grids!.lvt!
    : null
  const rawVtLvtLlp = expected > 0 && Array.isArray(scene.vt_density_grids?.lvt_llp) && scene.vt_density_grids!.lvt_llp!.length === expected
    ? scene.vt_density_grids!.lvt_llp!
    : null
  const hasDefLvt = Boolean(
    (rawVtLvt && rawVtLvt.some(v => v > 0)) || (rawVtLvtLlp && rawVtLvtLlp.some(v => v > 0)),
  )

  // Optional compareScene Drive grid for Step/Version Drive Delta view
  const cg = compareScene?.density_grid_size ?? 0
  const cExpected = cg > 0 ? cg * cg : 0
  const cmpRawD4 = compareScene && cExpected > 0
    ? (useLogicOnly && Array.isArray(compareScene.drive_density_grids?.logic_d4_plus) && compareScene.drive_density_grids!.logic_d4_plus!.length === cExpected
        ? compareScene.drive_density_grids!.logic_d4_plus!
        : (Array.isArray(compareScene.drive_density_grids?.d4_plus) && compareScene.drive_density_grids!.d4_plus!.length === cExpected
            ? compareScene.drive_density_grids!.d4_plus!
            : null))
    : null
  const cmpDensityRef = compareScene && cExpected > 0 && compareScene.density_grid.length === cExpected
    ? compareScene.density_grid
    : null
  const hasDeltaData = Boolean(hasDefDriveGrid && cmpRawD4 && cmpRawD4.some(v => v > 0))

  const cellPackRaster = helpers.buildRasterSum(cellPackStore, allCellNodeIds)
  const binUtil = cellPackRaster
    ? helpers.rasterToBins(cellPackRaster, scene.die_bbox, cols, rows)
    : helpers.sampleCoarseUtil(scene, cols, rows)

  const { moduleIndexGrid, modulePaths } = buildModuleIndexGrid(scene, cols, rows)
  const moduleBinsByPath = buildModuleTopBinsMap(metrics, modulePaths, helpers)

  const sub1xBins = new Float32Array(totalBins)
  const d1d3Bins = new Float32Array(totalBins)
  const d4PlusBins = new Float32Array(totalBins)
  const d8PlusBins = new Float32Array(totalBins)
  const meanXBins = new Float32Array(totalBins)
  let hasD8Data = false
  let hasExactMeanX = false
  let source: 'def_drive_grid' | 'csv_hierarchy' = 'def_drive_grid'
  let sourceDetail: 'def_drive_grid' | 'csv_hierarchy' | 'csv_root_uniform' = 'def_drive_grid'

  // Optional high-res CSV raster buffers (when falling back to CSV hierarchy)
  let csvHighRes: {
    rw: number; rh: number; pDieX0: number; pDieY0: number; pDieW: number; pDieH: number
    totBuf: Float32Array
    satW: number; satTot: Float64Array; satS: Float64Array; satM: Float64Array; satH: Float64Array; satD8: Float64Array; satX: Float64Array
    halfW: number; halfH: number
  } | null = null

  // Step 1: Populate bin-level Drive metrics (Path A: DEF spatial grid, Path B: CSV hierarchy projection)
  if (hasDefDriveGrid) {
    source = 'def_drive_grid'
    sourceDetail = 'def_drive_grid'
    hasD8Data = Boolean(rawD8Plus && rawD8Plus.some(v => v > 0))
    hasExactMeanX = Boolean(rawMeanX10 && rawMeanX10.some(v => v > 0) && !useLogicOnly)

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

        let sv = sampleCoarseBilinear(rawSub1x, g, nx, ny, coarseDensityRef, 100)
        let mv = sampleCoarseBilinear(rawD1d3, g, nx, ny, coarseDensityRef, 100)
        const hv = Math.max(0, Math.min(1, sampleCoarseBilinear(rawD4Plus, g, nx, ny, coarseDensityRef, 100)))
        // When excluding clock cells, rebalance non-D4 share cleanly
        if (useLogicOnly && rawD4All) {
          const nonH = sv + mv
          const rem = Math.max(0, 1 - hv)
          if (nonH > 1e-4) {
            const k = rem / nonH
            sv = Math.max(0, Math.min(1, sv * k))
            mv = Math.max(0, Math.min(1, mv * k))
          }
        }
        const d8v = hasD8Data ? Math.min(hv, Math.max(0, sampleCoarseBilinear(rawD8Plus, g, nx, ny, coarseDensityRef, 100))) : 0
        const rawMx = hasExactMeanX ? sampleCoarseBilinear(rawMeanX10, g, nx, ny, coarseDensityRef, 10) : 0
        const mx = rawMx > 0.1
          ? rawMx
          : estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)

        sub1xBins[bi] = sv
        d1d3Bins[bi] = mv
        d4PlusBins[bi] = hv
        d8PlusBins[bi] = d8v
        meanXBins[bi] = mx
      }
    }
  } else {
    // Path B: Area/Power CSV hierarchy fallback
    source = 'csv_hierarchy'
    const samplePaths: string[] = []
    if (cellPackStore && allCellNodeIds.length > 0) {
      for (const nid of allCellNodeIds) {
        const p = cellPackStore.treeById.get(nid)?.node.path
        if (p) samplePaths.push(p)
      }
    }
    if (samplePaths.length === 0) {
      for (const mr of scene.module_regions || []) {
        if (mr.hier_path) samplePaths.push(mr.hier_path)
      }
    }
    const rootRich = extractCsvDriveRich(metrics?.root?.drive, helpers.parseFinitePct)
    const csvIdx = helpers.buildCsvHierarchyIndex(
      metrics,
      inst => extractCsvDriveRich(inst.drive, helpers.parseFinitePct),
      rootRich,
      samplePaths,
      scene.design_name,
    )
    if (!csvIdx.hasAny) return null

    let strictHierHits = 0
    const distinctD4Keys = new Set<number>()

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
      const d8Buf = new Float32Array(rw * rh)
      const xBuf = new Float32Array(rw * rh)
      let anyCov = false

      for (const nid of allCellNodeIds) {
        const cov = cellPackStore.getCoverage(nid)
        if (!cov) continue
        const nodePath = cellPackStore.treeById.get(nid)?.node.path || ''
        const strictHit = csvIdx.lookupStrict(nodePath)
        const entry = strictHit ?? csvIdx.lookup(nodePath)
        if (!entry) continue
        if (strictHit) {
          strictHierHits += 1
          distinctD4Keys.add(Math.round(strictHit.d4Plus * 1000))
        }
        if (entry.d8Plus !== null && entry.d8Plus > 0) hasD8Data = true
        anyCov = true
        const d8v = entry.d8Plus ?? 0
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
              subBuf[di] += c * entry.sub1x
              midBuf[di] += c * entry.d1d3
              hiBuf[di] += c * entry.d4Plus
              d8Buf[di] += c * d8v
              xBuf[di] += c * entry.meanX
            }
          }
        }
      }

      if (anyCov) {
        const binTot = new Float32Array(totalBins)
        const binS = new Float32Array(totalBins)
        const binM = new Float32Array(totalBins)
        const binH = new Float32Array(totalBins)
        const binD8 = new Float32Array(totalBins)
        const binX = new Float32Array(totalBins)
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
            binD8[bi] += d8Buf[ri]
            binX[bi] += xBuf[ri]
          }
        }
        for (let i = 0; i < totalBins; i++) {
          if (binTot[i] <= 0) continue
          const inv = 1 / binTot[i]
          sub1xBins[i] = Math.max(0, Math.min(1, binS[i] * inv))
          d1d3Bins[i] = Math.max(0, Math.min(1, binM[i] * inv))
          d4PlusBins[i] = Math.max(0, Math.min(1, binH[i] * inv))
          d8PlusBins[i] = Math.max(0, Math.min(1, binD8[i] * inv))
          meanXBins[i] = Math.max(0.5, Math.min(32, binX[i] * inv))
        }

        // Build integral images for smooth masked rendering
        const satW = rw + 1
        const satTot = new Float64Array(satW * (rh + 1))
        const satS = new Float64Array(satW * (rh + 1))
        const satM = new Float64Array(satW * (rh + 1))
        const satH = new Float64Array(satW * (rh + 1))
        const satD8 = new Float64Array(satW * (rh + 1))
        const satX = new Float64Array(satW * (rh + 1))
        for (let ry = 0; ry < rh; ry++) {
          let aT = 0, aS = 0, aM = 0, aH = 0, a8 = 0, aX = 0
          const srcRow = ry * rw
          const curRow = (ry + 1) * satW
          const prevRow = ry * satW
          for (let rx = 0; rx < rw; rx++) {
            const ri = srcRow + rx
            aT += totBuf[ri]; aS += subBuf[ri]; aM += midBuf[ri]; aH += hiBuf[ri]; a8 += d8Buf[ri]; aX += xBuf[ri]
            satTot[curRow + rx + 1] = satTot[prevRow + rx + 1] + aT
            satS[curRow + rx + 1] = satS[prevRow + rx + 1] + aS
            satM[curRow + rx + 1] = satM[prevRow + rx + 1] + aM
            satH[curRow + rx + 1] = satH[prevRow + rx + 1] + aH
            satD8[curRow + rx + 1] = satD8[prevRow + rx + 1] + a8
            satX[curRow + rx + 1] = satX[prevRow + rx + 1] + aX
          }
        }
        csvHighRes = {
          rw, rh, pDieX0, pDieY0, pDieW, pDieH,
          totBuf, satW, satTot, satS, satM, satH, satD8, satX,
          halfW: Math.max(1, Math.floor(((binUmW / pDieW) * rw) / 4)),
          halfH: Math.max(1, Math.floor(((binUmH / pDieH) * rh) / 4)),
        }
      }
    }

    if (!csvHighRes) {
      const modSSum = new Float32Array(totalBins)
      const modMSum = new Float32Array(totalBins)
      const modHSum = new Float32Array(totalBins)
      const modD8Sum = new Float32Array(totalBins)
      const modXSum = new Float32Array(totalBins)
      const modWSum = new Float32Array(totalBins)
      for (const mr of scene.module_regions || []) {
        const strictHit = csvIdx.lookupStrict(mr.hier_path)
        const entry = strictHit ?? csvIdx.lookup(mr.hier_path)
        if (!entry || !mr.bins?.length) continue
        if (strictHit) {
          strictHierHits += 1
          distinctD4Keys.add(Math.round(strictHit.d4Plus * 1000))
        }
        if (entry.d8Plus !== null && entry.d8Plus > 0) hasD8Data = true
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
              modSSum[bi] += entry.sub1x * occ
              modMSum[bi] += entry.d1d3 * occ
              modHSum[bi] += entry.d4Plus * occ
              modD8Sum[bi] += (entry.d8Plus ?? 0) * occ
              modXSum[bi] += entry.meanX * occ
              modWSum[bi] += occ
            }
          }
        }
      }
      let anyBin = false
      for (let i = 0; i < totalBins; i++) {
        const util = binUtil ? binUtil[i] : (modWSum[i] > 0 ? 0.5 : 0)
        if (util < 0.03 && modWSum[i] <= 0) continue
        const sv = modWSum[i] > 0 ? modSSum[i] / modWSum[i] : (rootRich?.sub1x ?? 0)
        const mv = modWSum[i] > 0 ? modMSum[i] / modWSum[i] : (rootRich?.d1d3 ?? 0)
        const hv = modWSum[i] > 0 ? modHSum[i] / modWSum[i] : (rootRich?.d4Plus ?? 0)
        const d8v = modWSum[i] > 0 ? modD8Sum[i] / modWSum[i] : (rootRich?.d8Plus ?? 0)
        const mx = modWSum[i] > 0 ? modXSum[i] / modWSum[i] : (rootRich?.meanX ?? estimateMeanXFromFractions(sv, mv, hv, null))
        if (d8v > 0) hasD8Data = true
        sub1xBins[i] = sv
        d1d3Bins[i] = mv
        d4PlusBins[i] = hv
        d8PlusBins[i] = d8v
        meanXBins[i] = mx
        anyBin = true
      }
      if (!anyBin) return null
    }

    sourceDetail = (strictHierHits >= 2 && distinctD4Keys.size >= 2) ? 'csv_hierarchy' : 'csv_root_uniform'
  }

  // Step 2: Optional LVT grid & Delta D4 grid across bins
  let lvtBins: Float32Array | null = null
  let hasLvtData = false
  if (hasDefLvt) {
    lvtBins = new Float32Array(totalBins)
    hasLvtData = true
    for (let by = 0; by < rows; by++) {
      const ny = (by + 0.5) / rows
      const rowOff = by * cols
      for (let bx = 0; bx < cols; bx++) {
        const nx = (bx + 0.5) / cols
        const bi = rowOff + bx
        const lv = sampleCoarseBilinear(rawVtLvt, g, nx, ny, coarseDensityRef, 100)
          + sampleCoarseBilinear(rawVtLvtLlp, g, nx, ny, coarseDensityRef, 100)
        lvtBins[bi] = Math.max(0, Math.min(1, lv))
      }
    }
  } else if (metrics) {
    const csvVt = helpers.buildCsvVtSixLookup(metrics, modulePaths, scene.design_name)
    if (csvVt.hasAny) {
      lvtBins = new Float32Array(totalBins)
      hasLvtData = true
      const rootLvt = csvVt.rootSix ? Math.min(1, csvVt.rootSix[0] + csvVt.rootSix[3]) : 0
      for (let i = 0; i < totalBins; i++) {
        const mIdx = moduleIndexGrid[i]
        const six = mIdx >= 0 ? csvVt.lookup(modulePaths[mIdx]) : null
        lvtBins[i] = six ? Math.min(1, six[0] + six[3]) : rootLvt
      }
    }
  }

  let deltaD4Bins: Float32Array | null = null
  if (hasDeltaData && cmpRawD4) {
    deltaD4Bins = new Float32Array(totalBins)
    for (let by = 0; by < rows; by++) {
      const ny = (by + 0.5) / rows
      const rowOff = by * cols
      for (let bx = 0; bx < cols; bx++) {
        const nx = (bx + 0.5) / cols
        const bi = rowOff + bx
        const curD4 = d4PlusBins[bi]
        const cmpD4 = sampleCoarseBilinear(cmpRawD4, cg, nx, ny, cmpDensityRef, 100)
        deltaD4Bins[bi] = (curD4 - cmpD4) * 100
      }
    }
  }

  // Resolve effective focusBucket cleanly if requested mode lacks backing data
  let focusBucket: DriveFocusBucket = requestedBucket
  if (focusBucket === 'd8_plus' && !hasD8Data) focusBucket = 'd4_plus'
  if (focusBucket === 'lvt_x_drive' && !hasLvtData) focusBucket = 'all'
  if (focusBucket === 'delta' && !hasDeltaData) focusBucket = 'all'

  // Step 3: Aggregate block statistics + P95 percentiles for adaptive contrast scaling
  let peakSub1x = 0, peakD1d3 = 0, peakD4Plus = 0, peakD8Plus = 0, peakMeanX = 0
  let sumSub1x = 0, sumD1d3 = 0, sumD4Plus = 0, sumD8Plus = 0, sumMeanX = 0, sumLvt = 0
  let weightTotal = 0
  let sumDeltaD4 = 0, maxIncDelta = 0, maxDecDelta = 0, deltaWeight = 0
  const arrD4: number[] = []
  const arrD8: number[] = []
  const arrSub1x: number[] = []
  const arrD1d3: number[] = []
  const arrMeanX: number[] = []

  for (let i = 0; i < totalBins; i++) {
    const sv = sub1xBins[i]
    const mv = d1d3Bins[i]
    const hv = d4PlusBins[i]
    const d8v = d8PlusBins[i]
    const mx = meanXBins[i]
    const util = binUtil ? binUtil[i] : 1
    if (sv + mv + hv < 0.01) continue
    if (binUtil && util < 0.04) continue
    const w = Math.max(0.04, util)
    if (sv > peakSub1x) peakSub1x = sv
    if (mv > peakD1d3) peakD1d3 = mv
    if (hv > peakD4Plus) peakD4Plus = hv
    if (d8v > peakD8Plus) peakD8Plus = d8v
    if (mx > peakMeanX) peakMeanX = mx
    sumSub1x += sv * w
    sumD1d3 += mv * w
    sumD4Plus += hv * w
    sumD8Plus += d8v * w
    sumMeanX += mx * w
    if (lvtBins) sumLvt += lvtBins[i] * w
    weightTotal += w
    arrD4.push(hv)
    arrD8.push(d8v)
    arrSub1x.push(sv)
    arrD1d3.push(mv)
    arrMeanX.push(mx)
    if (deltaD4Bins) {
      const dd = deltaD4Bins[i]
      sumDeltaD4 += dd * w
      deltaWeight += w
      if (dd > maxIncDelta) maxIncDelta = dd
      if (dd < maxDecDelta) maxDecDelta = dd
    }
  }

  const meanSub1x = weightTotal > 0 ? sumSub1x / weightTotal : 0
  const meanD1d3 = weightTotal > 0 ? sumD1d3 / weightTotal : 0
  const meanD4Plus = weightTotal > 0 ? sumD4Plus / weightTotal : 0
  const meanD8Plus = weightTotal > 0 ? sumD8Plus / weightTotal : 0
  const meanDriveX = weightTotal > 0 ? sumMeanX / weightTotal : 0
  const meanLvt = weightTotal > 0 && lvtBins ? sumLvt / weightTotal : 0

  const scale = buildDynamicScaleParams(
    focusBucket,
    relativeScale,
    meanSub1x,
    meanD1d3,
    meanD4Plus,
    meanD8Plus,
    meanDriveX,
    meanLvt,
    computePercentile(arrD4, 0.95),
    computePercentile(arrD8, 0.95),
    computePercentile(arrSub1x, 0.95),
    computePercentile(arrD1d3, 0.95),
    computePercentile(arrMeanX, 0.95),
    opts.vtTargetLvtPct,
  )

  // Step 4: Cross-quadrant counts & hotspot bin count
  const crossQuadGrid = hasLvtData ? new Uint8Array(totalBins) : undefined
  const crossCounts = { bottleneck: 0, bufferClock: 0, lvtOnly: 0, normal: 0 }
  const focusMeta = DRIVE_FOCUS_META[focusBucket]
  const hotspotCut = (minPct > 0 ? minPct : focusMeta.defaultHotspotPct) / 100
  let hotspotBins = 0

  for (let i = 0; i < totalBins; i++) {
    const sv = sub1xBins[i]
    const mv = d1d3Bins[i]
    const hv = d4PlusBins[i]
    const util = binUtil ? binUtil[i] : 1
    if (sv + mv + hv < 0.01 || (binUtil && util < 0.04)) continue

    if (crossQuadGrid && lvtBins) {
      const q = classifyCrossQuadrant(lvtBins[i], hv, scale.lvtCut, scale.driveCut)
      crossQuadGrid[i] = q
      if (q === 4) crossCounts.bottleneck += 1
      else if (q === 3) crossCounts.bufferClock += 1
      else if (q === 2) crossCounts.lvtOnly += 1
      else crossCounts.normal += 1
    }

    if (focusBucket === 'lvt_x_drive') {
      if (crossQuadGrid && crossQuadGrid[i] === 4) hotspotBins += 1
    } else if (focusBucket === 'delta') {
      const cutD = minPct > 0 ? minPct : focusMeta.defaultHotspotPct
      if (deltaD4Bins && deltaD4Bins[i] >= cutD) hotspotBins += 1
    } else if (focusBucket === 'mean') {
      const cutX = (minPct > 0 ? minPct : focusMeta.defaultHotspotPct) / 10
      if (meanXBins[i] + 1e-4 >= cutX) hotspotBins += 1
    } else {
      const val = focusBucket === 'sub1x' ? sv : focusBucket === 'd1_d3' ? mv : focusBucket === 'd8_plus' ? d8PlusBins[i] : hv
      if (val + 1e-6 >= hotspotCut) hotspotBins += 1
    }
  }

  // Step 5: Render high-res masked PNG overlay
  const canvas = document.createElement('canvas')
  if (hasDefDriveGrid && cellPackRaster) {
    const { buf, rw, rh, x0: pDieX0, y0: pDieY0, w: pDieW, h: pDieH } = cellPackRaster
    const maxOutLong = 1024
    const sc = Math.max(rw, rh) > maxOutLong ? maxOutLong / Math.max(rw, rh) : 1
    const outW = Math.max(1, Math.round(rw * sc))
    const outH = Math.max(1, Math.round(rh * sc))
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
      const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
      const rRow = ry * rw
      const dstRow = oy * outW
      for (let ox = 0; ox < outW; ox++) {
        const wx = x0 + (ox + 0.5) * invOutW
        const rx = Math.floor((wx - pDieX0) * invPDieW)
        if (rx < 0 || rx >= rw) continue
        const cov = buf[rRow + rx]
        if (cov <= 0.015) continue
        const nx = (wx - x0) / dw
        let sv = sampleCoarseBilinear(rawSub1x, g, nx, ny, coarseDensityRef, 100)
        let mv = sampleCoarseBilinear(rawD1d3, g, nx, ny, coarseDensityRef, 100)
        const hv = Math.max(0, Math.min(1, sampleCoarseBilinear(rawD4Plus, g, nx, ny, coarseDensityRef, 100)))
        if (useLogicOnly && rawD4All) {
          const nonH = sv + mv
          const rem = Math.max(0, 1 - hv)
          if (nonH > 1e-4) {
            const k = rem / nonH
            sv *= k; mv *= k
          }
        }
        const d8v = hasD8Data ? Math.min(hv, Math.max(0, sampleCoarseBilinear(rawD8Plus, g, nx, ny, coarseDensityRef, 100))) : 0
        const rawMx = hasExactMeanX ? sampleCoarseBilinear(rawMeanX10, g, nx, ny, coarseDensityRef, 10) : 0
        const mx = rawMx > 0.1 ? rawMx : estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
        const bi = by * cols + bx
        const lv = hasDefLvt
          ? Math.min(1, sampleCoarseBilinear(rawVtLvt, g, nx, ny, coarseDensityRef, 100) + sampleCoarseBilinear(rawVtLvtLlp, g, nx, ny, coarseDensityRef, 100))
          : (lvtBins ? lvtBins[bi] : null)
        const dd = hasDeltaData && cmpRawD4
          ? (hv - sampleCoarseBilinear(cmpRawD4, cg, nx, ny, cmpDensityRef, 100)) * 100
          : null
        const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
        const [r, gCol, b, alpha] = mapDrivePixelToRgba(sv, mv, hv, d8v, mx, lv, dd, cellCov, focusBucket, minPct, scale)
        if (alpha <= 0) continue
        const o = (dstRow + ox) * 4
        data[o] = r; data[o + 1] = gCol; data[o + 2] = b; data[o + 3] = alpha
      }
    }
    ctx.putImageData(img, 0, 0)
  } else if (csvHighRes) {
    const { rw, rh, pDieX0, pDieY0, pDieW, pDieH, totBuf, satW, satTot, satS, satM, satH, satD8, satX, halfW, halfH } = csvHighRes
    const maxOutLong = 1024
    const sc = Math.max(rw, rh) > maxOutLong ? maxOutLong / Math.max(rw, rh) : 1
    const outW = Math.max(1, Math.round(rw * sc))
    const outH = Math.max(1, Math.round(rh * sc))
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
      const by = Math.max(0, Math.min(rows - 1, Math.floor(((wy - y0) / dh) * rows)))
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
        const invT = 1 / sumT
        const sv = Math.max(0, Math.min(1, (satS[satRow1 + sx1 + 1] - satS[satRow0 + sx1 + 1] - satS[satRow1 + sx0] + satS[satRow0 + sx0]) * invT))
        const mv = Math.max(0, Math.min(1, (satM[satRow1 + sx1 + 1] - satM[satRow0 + sx1 + 1] - satM[satRow1 + sx0] + satM[satRow0 + sx0]) * invT))
        const hv = Math.max(0, Math.min(1, (satH[satRow1 + sx1 + 1] - satH[satRow0 + sx1 + 1] - satH[satRow1 + sx0] + satH[satRow0 + sx0]) * invT))
        const d8v = Math.max(0, Math.min(hv, (satD8[satRow1 + sx1 + 1] - satD8[satRow0 + sx1 + 1] - satD8[satRow1 + sx0] + satD8[satRow0 + sx0]) * invT))
        const mx = Math.max(0.5, Math.min(32, (satX[satRow1 + sx1 + 1] - satX[satRow0 + sx1 + 1] - satX[satRow1 + sx0] + satX[satRow0 + sx0]) * invT))
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(((wx - x0) / dw) * cols)))
        const lv = lvtBins ? lvtBins[by * cols + bx] : null
        const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
        const [r, gCol, b, alpha] = mapDrivePixelToRgba(sv, mv, hv, d8v, mx, lv, null, cellCov, focusBucket, minPct, scale)
        if (alpha <= 0) continue
        const o = (dstRow + ox) * 4
        data[o] = r; data[o + 1] = gCol; data[o + 2] = b; data[o + 3] = alpha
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
      const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
      const dstRow = oy * outW
      for (let ox = 0; ox < outW; ox++) {
        const nx = (ox + 0.5) / outW
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
        const bi = by * cols + bx
        if (hasDefDriveGrid) {
          const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
          const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
          const ti = nearY * g + nearX
          const nearDens = hasCoarseDensity ? (Number(scene.density_grid[ti]) || 0) / 100 : 1
          const nearSum = ((Number(rawSub1x?.[ti]) || 0) + (Number(rawD1d3?.[ti]) || 0) + (Number(rawD4Plus?.[ti]) || 0)) / 100
          if (nearDens < 0.03 && nearSum < 0.01) continue
        }
        const [r, gCol, b, alpha] = mapDrivePixelToRgba(
          sub1xBins[bi],
          d1d3Bins[bi],
          d4PlusBins[bi],
          d8PlusBins[bi],
          meanXBins[bi],
          lvtBins ? lvtBins[bi] : null,
          deltaD4Bins ? deltaD4Bins[bi] : null,
          1.0,
          focusBucket,
          minPct,
          scale,
        )
        if (alpha <= 0) continue
        const o = (dstRow + ox) * 4
        data[o] = r; data[o + 1] = gCol; data[o + 2] = b; data[o + 3] = alpha
      }
    }
    ctx.putImageData(img, 0, 0)
  }

  // Step 6: Extract spatial hotspots Top-5 & per-module rankings
  const hotspots = sourceDetail === 'csv_root_uniform'
    ? []
    : extractDriveHotspots({
        scene, cols, rows, dieBbox: scene.die_bbox, binUmW, binUmH, focusBucket,
        sub1xBins, d1d3Bins, d4PlusBins,
        d8PlusBins: hasD8Data ? d8PlusBins : null,
        meanXBins,
        lvtBins,
        deltaD4Bins,
        crossQuadBins: crossQuadGrid ?? null,
        utilBins: binUtil,
        meanD4Plus, meanD8Plus, meanSub1x, meanD1d3, meanDriveX, scale,
        moduleIndexGrid, modulePaths, moduleBinsByPath,
      })

  const moduleRankings = computeDriveModuleRankings(
    scene,
    metrics,
    focusBucket,
    sub1xBins,
    d1d3Bins,
    d4PlusBins,
    hasD8Data ? d8PlusBins : null,
    meanXBins,
    cols,
    rows,
    helpers.parseFinitePct,
  )

  const meanSub1xPct = Math.round(meanSub1x * 100)
  const meanD1d3Pct = Math.round(meanD1d3 * 100)
  const meanD4PlusPct = Math.round(meanD4Plus * 100)
  const meanD8PlusPct = hasD8Data ? Math.round(meanD8Plus * 1000) / 10 : null
  const peakSub1xPct = Math.round(peakSub1x * 100)
  const peakD1d3Pct = Math.round(peakD1d3 * 100)
  const peakD4PlusPct = Math.round(peakD4Plus * 100)
  const peakD8PlusPct = hasD8Data ? Math.round(peakD8Plus * 100) : null
  const meanDriveXRounded = Math.round(meanDriveX * 100) / 100
  const peakDriveXRounded = Math.round(peakMeanX * 10) / 10
  const meanLvtPct = hasLvtData ? Math.round(meanLvt * 100) : null
  const meanDeltaD4Pct = deltaWeight > 0 ? Math.round((sumDeltaD4 / deltaWeight) * 10) / 10 : null
  const maxIncDeltaD4Pct = deltaWeight > 0 ? Math.round(maxIncDelta) : null
  const maxDecDeltaD4Pct = deltaWeight > 0 ? Math.round(maxDecDelta) : null

  const { dynamicTicks, meanMarkerPct } = buildDynamicTicksAndMeanMarker(
    focusBucket,
    scale,
    meanSub1x,
    meanD1d3,
    meanD4Plus,
    meanD8Plus,
    meanDriveX,
  )

  const activeGrid = focusBucket === 'sub1x'
    ? sub1xBins
    : focusBucket === 'd1_d3'
      ? d1d3Bins
      : focusBucket === 'd8_plus'
        ? d8PlusBins
        : d4PlusBins
  const activePeakPct = focusBucket === 'sub1x'
    ? peakSub1xPct
    : focusBucket === 'd1_d3'
      ? peakD1d3Pct
      : focusBucket === 'd8_plus'
        ? (peakD8PlusPct ?? 0)
        : focusBucket === 'delta'
          ? (maxIncDeltaD4Pct ?? 0)
          : focusBucket === 'lvt_x_drive'
            ? crossCounts.bottleneck
            : peakD4PlusPct
  const activeMeanPct = focusBucket === 'sub1x'
    ? meanSub1xPct
    : focusBucket === 'd1_d3'
      ? meanD1d3Pct
      : focusBucket === 'd8_plus'
        ? Math.round(meanD8Plus * 100)
        : meanD4PlusPct

  return {
    mode: 'drive_strength',
    dataUrl: canvas.toDataURL('image/png'),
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
      ...(hasD8Data ? { d8PlusGrid: d8PlusBins } : {}),
      meanXGrid: meanXBins,
      ...(lvtBins ? { lvtGrid: lvtBins } : {}),
      ...(deltaD4Bins ? { deltaD4Grid: deltaD4Bins } : {}),
      ...(crossQuadGrid ? { crossQuadGrid } : {}),
      meanSub1xPct,
      meanD1d3Pct,
      meanD4PlusPct,
      meanD8PlusPct,
      peakSub1xPct,
      peakD1d3Pct,
      peakD4PlusPct,
      peakD8PlusPct,
      meanDriveX: meanDriveXRounded,
      peakDriveX: peakDriveXRounded,
      meanLvtPct,
      lvtCrossCutPct: hasLvtData ? Math.round(scale.lvtCut * 100) : null,
      driveCrossCutPct: Math.round(scale.driveCut * 100),
      crossCounts,
      meanDeltaD4Pct,
      maxIncDeltaD4Pct,
      maxDecDeltaD4Pct,
      focusBucket,
      minPct,
      relativeScale,
      excludeClock: useLogicOnly,
      hasD8Data,
      hasExactMeanX,
      hasClockSplit,
      hasLvtData,
      hasDeltaData,
      sourceDetail,
      dynamicTicks,
      meanMarkerPct,
      hotspots,
      moduleRankings,
      moduleIndexGrid,
      modulePaths,
      moduleBinsByPath,
    },
  }
}

export function sampleDriveDetailAtUm(
  map: ComputedDensityMap | null,
  dieBbox: [number, number, number, number],
  xUm: number,
  yUm: number,
): DriveHoverDetail | null {
  const drv = map?.driveBreakdown
  if (!map || !drv) return null
  const [x0, y0, x1, y1] = dieBbox
  if (xUm < x0 || xUm > x1 || yUm < y0 || yUm > y1) return null
  const bx = Math.max(0, Math.min(map.cols - 1, Math.floor(((xUm - x0) / Math.max(1e-6, x1 - x0)) * map.cols)))
  const by = Math.max(0, Math.min(map.rows - 1, Math.floor(((yUm - y0) / Math.max(1e-6, y1 - y0)) * map.rows)))
  const bi = by * map.cols + bx
  const sv = drv.sub1xGrid[bi]
  const mv = drv.d1d3Grid[bi]
  const hv = drv.d4PlusGrid[bi]
  if (sv + mv + hv <= 0.005) return null

  const sub1x = Math.round(sv * 100)
  const d1d3 = Math.round(mv * 100)
  const d4Plus = Math.round(hv * 100)
  const d8Plus = drv.d8PlusGrid ? Math.min(d4Plus, Math.round(drv.d8PlusGrid[bi] * 100)) : null
  const d4ToD7 = d8Plus !== null ? Math.max(0, d4Plus - d8Plus) : d4Plus
  const meanX = Math.round(drv.meanXGrid[bi] * 10) / 10
  const deltaFromMeanPct = d4Plus - drv.meanD4PlusPct
  const ratioToMean = Math.round((d4Plus / Math.max(1, drv.meanD4PlusPct)) * 10) / 10
  const lvtPct = drv.lvtGrid ? Math.round(drv.lvtGrid[bi] * 100) : null
  const crossQuadrant = (drv.crossQuadGrid ? drv.crossQuadGrid[bi] : 0) as 0 | 1 | 2 | 3 | 4
  const deltaD4Pct = drv.deltaD4Grid ? Math.round(drv.deltaD4Grid[bi]) : null
  const mIdx = drv.moduleIndexGrid[bi]
  const modulePath = mIdx >= 0 ? drv.modulePaths[mIdx] : null
  const moduleTopBins = modulePath ? (drv.moduleBinsByPath[modulePath] || []) : []

  let reasonLabel = '표준 구동 구간'
  if (drv.sourceDetail === 'csv_root_uniform') {
    reasonLabel = '블록 전체 평균 표시 중 (공간 분포 없음)'
  } else if (crossQuadrant === 4) {
    reasonLabel = '타이밍 병목 · 전력 집중 (고LVT + 고Drive)'
  } else if (crossQuadrant === 3) {
    reasonLabel = '장거리 버퍼링 · 클럭 스파인 (저LVT + 고Drive)'
  } else if (crossQuadrant === 2) {
    reasonLabel = 'LVT 의존 구간 (Upsize 여지 / 밀도 제약)'
  } else if (d8Plus !== null && d8Plus >= 8) {
    reasonLabel = `초고구동 밀집 (D8+ ${d8Plus}%)`
  } else if (ratioToMean >= 1.5 && d4Plus >= 12) {
    reasonLabel = `고구동 집중 (평균의 ${ratioToMean.toFixed(1)}×)`
  } else if (sub1x >= 20) {
    reasonLabel = '저구동(Sub-1x) 밀집 구역'
  }

  return {
    sub1x,
    d1d3,
    d4Plus,
    d4ToD7,
    d8Plus,
    meanX,
    deltaFromMeanPct,
    ratioToMean,
    lvtPct,
    crossQuadrant,
    deltaD4Pct,
    modulePath,
    moduleTopBins,
    reasonLabel,
    xUm,
    yUm,
  }
}
