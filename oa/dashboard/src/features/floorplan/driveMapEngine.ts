/**
 * Power-Oriented Drive Strength Triage & Spatial Heatmap Engine for Floorplan Review.
 *
 * Core engineering principle: High Drive Strength (D4+ / D8+) is a physical proxy for
 * dynamic/IR power load ONLY when combined with local cell density, Clock-vs-Logic split,
 * module silicon area impact, LVT leakage overlap, and actual Power CSV (when attached).
 *
 * Provides:
 * - Default `'all'` Power-Load Thermal view (`Cell Util × (D4~D7 + 1.85×D8+)`): low-drive
 *   regions stay transparent so the floorplan stays legible and sparse empty channels never
 *   create false red hotspots.
 * - Focused views: `d4_plus` (pure ratio %), `d8_plus` (ultra-high EM/IR), `lvt_x_drive`
 *   (2×2 Leakage × Dynamic stress), `delta` (step/version upsizing %p), plus legacy/AI
 *   views (`mean`, `sub1x`, `d1_d3`).
 * - Exact Clock vs Logic D4+ split quantification (`meanAllD4PlusPct` vs `meanLogicD4PlusPct`).
 * - Impact-weighted per-module Drive × Power × LVT triage rankings (eliminating tiny
 *   wrapper noise and exposing `고전력·고구동` vs `저토글(여유)` vs `토글·누설` vs `이중병목`).
 * - Real-density spatial Top-5 hotspot clustering with actionable floorplan hints.
 * - O(1) cursor hover detail sampling (`sampleDriveDetailAtUm`).
 */

import type { FloorplanMetricsData, FloorplanPpaContext, FloorplanScene } from './floorplanApi'
import type { CellPackDriveChannelName, CellPackStore } from './cellPack'
import type { ComputedDensityMap } from './densityMap'
import {
  computeHeatmapGridDims,
  computePhysicalSatHalfPx,
  rasterizeMaskedDieToDataUrl,
  rasterizeUpsampledCoarseToDataUrl,
  sampleCoarseBilinear,
  sampleColorRamp,
} from './heatmapRasterCommon'

export type DriveFocusBucket =
  | 'all'
  | 'mean'
  | 'sub1x'
  | 'd1_d3'
  | 'd4_plus'
  | 'd8_plus'
  | 'lvt_x_drive'
  | 'delta'

export type DriveModuleSortMode = 'impact' | 'power' | 'ratio'

export type DrivePowerVerdict =
  | 'hotspot'
  | 'bottleneck'
  | 'em_ir'
  | 'regression'
  | 'buffer_clock'
  | 'low_toggle'
  | 'leak_or_toggle'
  | 'normal'

export const DRIVE_POWER_VERDICT_META: Record<
  DrivePowerVerdict,
  { label: string; shortLabel: string; desc: string; tone: 'hot' | 'warn' | 'info' | 'muted' }
> = {
  hotspot: {
    label: '고전력·고구동',
    shortLabel: '전력집중',
    desc: '실제 Power와 고구동(D4+)이 동시 집중 — 다운사이징·배치 단축 최우선 대상',
    tone: 'hot',
  },
  bottleneck: {
    label: '이중병목',
    shortLabel: '이중병목',
    desc: '고LVT(누설) + 고Drive(동적) 중복 — 타이밍 경로 단축·셀 분산 검토',
    tone: 'hot',
  },
  em_ir: {
    label: 'IR·D8+주의',
    shortLabel: 'IR·D8+',
    desc: '초고구동(≥8x) 밀집 — 피크 전류·IR-drop·고팬아웃 버퍼 점검',
    tone: 'hot',
  },
  regression: {
    label: '업사이즈↑',
    shortLabel: '급증↑',
    desc: '기준 대비 전력·고구동 급증 — 이전 단계 대비 타이밍/배치 변화 점검',
    tone: 'hot',
  },
  buffer_clock: {
    label: '버퍼·클럭',
    shortLabel: '버퍼·클럭',
    desc: '저LVT + 고Drive — 장거리 배선 버퍼 또는 클럭 스파인 가능성 (Clock 제외로 확인)',
    tone: 'warn',
  },
  low_toggle: {
    label: '저토글(여유)',
    shortLabel: '저토글',
    desc: '고구동 셀은 많으나 실제 Power 비중 낮음 — 스위칭 적어 최적화 후순위',
    tone: 'info',
  },
  leak_or_toggle: {
    label: '토글·누설',
    shortLabel: '토글·누설',
    desc: 'Drive 비중은 낮으나 실제 Power 높음 — 클럭/토글율·LVT 누설 쪽 점검',
    tone: 'warn',
  },
  normal: {
    label: '정상',
    shortLabel: '정상',
    desc: '특이 과구동·전력 이상 없음',
    tone: 'muted',
  },
}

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
  cellUtilPct: number
  d4AreaDensityPct: number
  powerLoadPct: number
  meanX: number
  lvtPct: number | null
  deltaD4Pct: number | null
  modulePowerMw: number | null
  ratioToMean: number
  scoreLabel: string
  modulePath: string | null
  moduleTopBins: [string, number][]
  reasonTag: string
  actionHint: string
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
  d4AreaUm2: number
  d4SharePct: number
  lvtPct: number | null
  powerMw: number | null
  powerSharePct: number | null
  powerDeltaMw: number | null
  powerDeltaPct: number | null
  verdict: DrivePowerVerdict
  verdictLabel: string
  actionHint: string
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
  /** Per-bin std-cell utilization [0, 1] and physical D4+ die-area density (util × d4Plus). */
  utilGrid: Float32Array
  d4AreaDensityGrid: Float32Array
  powerLoadGrid: Float32Array
  meanXGrid: Float32Array
  lvtGrid?: Float32Array
  deltaD4Grid?: Float32Array
  /** 0=empty, 1=normal, 2=high-LVT+low-Drive, 3=low-LVT+high-Drive, 4=high-LVT+high-Drive (bottleneck). */
  crossQuadGrid?: Uint8Array
  meanSub1xPct: number
  meanD1d3Pct: number
  meanD4PlusPct: number
  meanD8PlusPct: number | null
  /** Block-wide All-cells D4+% vs Logic-only (Clock excluded) D4+% when clock split data exists. */
  meanAllD4PlusPct: number | null
  meanLogicD4PlusPct: number | null
  clockD4ImpactPct: number | null
  meanPowerLoadPct: number
  peakPowerLoadPct: number
  meanD4AreaDensityPct: number
  peakD4AreaDensityPct: number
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
  totalPowerMw: number | null
  dynamicPowerMw: number | null
  leakagePowerMw: number | null
  top3D4SharePct: number | null
  summaryLine: string
  focusBucket: DriveFocusBucket
  minPct: number
  relativeScale: boolean
  excludeClock: boolean
  hasD8Data: boolean
  hasExactMeanX: boolean
  hasClockSplit: boolean
  hasLvtData: boolean
  hasDeltaData: boolean
  hasPowerData: boolean
  sourceDetail: 'cell_pack_drive_raster' | 'def_drive_grid' | 'csv_hierarchy' | 'csv_root_uniform'
  /** Square physical pixel size in µm when sourced from `DAFPCELL` v3 `drive_raster`. */
  driveRasterPixelUm?: number
  /** Active color-ramp scale lower/upper bounds for 1:1 WebGL2 GPU live-heatmap handoff. */
  activeScaleLo?: number
  activeScaleHi?: number
  dynamicTicks: string[]
  meanMarkerPct: number | null
  hotspots: DriveHotspotCluster[]
  moduleRankings: DriveModuleRanking[]
  moduleIndexGrid: Int16Array
  modulePaths: string[]
  moduleBinsByPath: Record<string, [string, number][]>
  modulePowerByPath: Record<string, { mw: number; sharePct: number | null }>
}

export interface DriveHoverDetail {
  sub1x: number
  d1d3: number
  d4Plus: number
  d4ToD7: number
  d8Plus: number | null
  cellUtilPct: number
  d4AreaDensityPct: number
  powerLoadPct: number
  meanX: number
  deltaFromMeanPct: number
  ratioToMean: number
  lvtPct: number | null
  crossQuadrant: 0 | 1 | 2 | 3 | 4
  deltaD4Pct: number | null
  modulePath: string | null
  modulePowerMw: number | null
  modulePowerSharePct: number | null
  moduleTopBins: [string, number][]
  reasonLabel: string
  actionHint: string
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
  compareCellPackStore?: CellPackStore | null
  vtTargetLvtPct?: number | null
  ppaContext?: FloorplanPpaContext | null
}

/** Thermal infrared ramp for default High-Drive Power-Load view (transparent low-drive -> warm amber -> hot crimson). */
const DRIVE_POWER_THERMAL_STOPS: [number, number, number, number][] = [
  [0.0, 254, 240, 138], // pale amber-yellow (#fef08a)
  [0.24, 250, 204, 21], // amber-yellow (#facc15)
  [0.50, 249, 115, 22], // vivid orange (#f97316)
  [0.76, 220, 38, 38],  // hot red (#dc2626)
  [1.0, 136, 19, 55],   // deep crimson (#881337)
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
    short: '이중병목',
    label: '고LVT + 고Drive',
    desc: '동적+누설 전력 · 타이밍 병목',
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
    desc: '누설 우세 · Upsize 여지',
    color: '#7c3aed',
    rgb: [124, 58, 237] as const,
  },
  {
    id: 1 as const,
    short: '정상',
    label: '저LVT + 저Drive',
    desc: '여유 구역 (배경 투명)',
    color: '#0d9488',
    rgb: [13, 148, 136] as const,
  },
] as const

/** Power-focused primary modes shown as pills in the Drive HUD (legacy buckets remain supported via AI/presets). */
export const DRIVE_FOCUS_ORDER: readonly DriveFocusBucket[] = [
  'all',
  'd4_plus',
  'd8_plus',
  'lvt_x_drive',
  'delta',
]

export const DRIVE_FOCUS_META: Record<DriveFocusBucket, DriveFocusMeta> = {
  all: {
    bucket: 'all',
    label: '전력밀도',
    shortLabel: '고구동 전력밀도',
    filterLabel: '밀도 필터',
    ticks: ['저구동(투명)', '6%', '14%', '22%', '32%+'],
    gradientCss: 'linear-gradient(90deg, rgba(254,240,138,0.18) 0%, #fef08a 14%, #facc15 34%, #f97316 58%, #dc2626 80%, #881337 100%)',
    stops: DRIVE_POWER_THERMAL_STOPS,
    thresholds: [0, 10, 18, 28],
    defaultHotspotPct: 16,
    hotspotPrefix: '고밀도',
    peakLabel: 'D4+ 밀도 최대',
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
    label: 'D4+비율',
    shortLabel: 'Drive · D4+ 비율',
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
    label: 'D8+초고',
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
  cellPackStore?: CellPackStore | null,
): boolean {
  if (cellPackStore?.index.drive_raster) {
    const chs = cellPackStore.index.drive_raster.channels
    if (chs.includes('d8_plus') || chs.includes('clk_d8_plus')) return true
  }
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

export function hasDriveClockSplitData(
  scene: FloorplanScene | null | undefined,
  cellPackStore?: CellPackStore | null,
): boolean {
  if (cellPackStore?.index.drive_raster) {
    const chs = cellPackStore.index.drive_raster.channels
    if (chs.includes('clk_d4_d7') || chs.includes('clk_d8_plus') || chs.includes('clk_other')) return true
  }
  if (!scene) return false
  const g = scene.density_grid_size
  const arr = scene.drive_density_grids?.logic_d4_plus
  return Boolean(g > 0 && Array.isArray(arr) && arr.length === g * g && arr.some(v => v > 0))
}

export function hasDriveDeltaData(
  scene: FloorplanScene | null | undefined,
  compareScene: FloorplanScene | null | undefined,
  cellPackStore?: CellPackStore | null,
  compareCellPackStore?: CellPackStore | null,
): boolean {
  if (cellPackStore?.hasDriveRaster && compareCellPackStore?.hasDriveRaster) return true
  if (!scene || !compareScene) return false
  const g1 = scene.density_grid_size
  const g2 = compareScene.density_grid_size
  const a1 = scene.drive_density_grids?.d4_plus
  const a2 = compareScene.drive_density_grids?.d4_plus
  return Boolean(
    (cellPackStore?.hasDriveRaster || (g1 > 0 && Array.isArray(a1) && a1.length === g1 * g1 && a1.some(v => v > 0)))
    && (compareCellPackStore?.hasDriveRaster || (g2 > 0 && Array.isArray(a2) && a2.length === g2 * g2 && a2.some(v => v > 0))),
  )
}

interface ScaleParams {
  hotStart: number
  hotCeiling: number
  powerFloor: number
  powerCeiling: number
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
  meanPowerLoad: number,
  p95D4: number,
  p95D8: number,
  p95Sub1x: number,
  p95D1d3: number,
  p95MeanX: number,
  p95PowerLoad: number,
  vtTargetLvtPct?: number | null,
): ScaleParams {
  const lvtCut = (typeof vtTargetLvtPct === 'number' && Number.isFinite(vtTargetLvtPct) && vtTargetLvtPct >= 1)
    ? vtTargetLvtPct / 100
    : Math.max(0.18, Math.min(0.50, meanLvt * 1.15))
  const driveCut = relativeScale
    ? Math.max(0.12, Math.min(0.42, meanD4 * 1.25))
    : 0.20

  if (!relativeScale) {
    return {
      hotStart: 0.12,
      hotCeiling: 0.55,
      powerFloor: 0.06,
      powerCeiling: 0.36,
      meanLowX: 0.8,
      meanHighX: 5.0,
      singleLow: focusBucket === 'd1_d3' ? 0.20 : 0.0,
      singleHigh: focusBucket === 'sub1x' ? 0.45 : focusBucket === 'd1_d3' ? 0.95 : focusBucket === 'd8_plus' ? 0.25 : 0.55,
      lvtCut,
      driveCut,
    }
  }

  // Hybrid adaptive scaling with physical floors so clean low-power blocks stay calm instead of hallucinating red fires
  const hotStart = Math.max(0.08, Math.min(0.32, meanD4 * 1.12))
  const hotCeiling = Math.max(hotStart + 0.16, Math.min(0.75, Math.max(0.26, p95D4 * 1.08, meanD4 * 2.4)))
  const powerFloor = Math.max(0.05, Math.min(0.16, meanPowerLoad * 0.95))
  const powerCeiling = Math.max(powerFloor + 0.14, Math.min(0.65, Math.max(0.24, p95PowerLoad * 1.10, meanPowerLoad * 2.4)))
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
    singleHigh = Math.max(0.10, Math.min(0.45, Math.max(p95D8 * 1.12, meanD8 * 2.6)))
  } else {
    singleHigh = Math.max(0.22, Math.min(0.75, Math.max(p95D4 * 1.1, meanD4 * 2.4)))
  }

  return {
    hotStart,
    hotCeiling,
    powerFloor,
    powerCeiling,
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

function computeBinPowerLoad(util: number, d4Plus: number, d8Plus: number): number {
  const u = Math.max(0, Math.min(1, util))
  return Math.max(0, Math.min(1, u * (Math.max(0, d4Plus) + Math.max(0, d8Plus) * 0.85)))
}

function mapDrivePixelToRgba(
  sub1x: number,
  d1d3: number,
  d4Plus: number,
  d8Plus: number,
  meanX: number,
  lvt: number | null,
  deltaD4Pct: number | null,
  localUtil: number,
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
    const [r, g, b] = sampleColorRamp(t, DRIVE_MEAN_X_STOPS)
    const alpha = Math.round(cellCov * (0.48 + 0.48 * Math.pow(t, 0.52)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'd8_plus') {
    if (d8Plus <= 0.005 || (minFrac > 0 && d8Plus + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const floor = Math.min(0.015, scale.singleHigh * 0.08)
    if (minFrac <= 0 && d8Plus < floor) return [0, 0, 0, 0]
    const t = Math.max(0, Math.min(1, (d8Plus - floor) / Math.max(0.05, scale.singleHigh - floor)))
    const [r, g, b] = sampleColorRamp(t, DRIVE_D8_STOPS)
    const alpha = Math.round(cellCov * (0.36 + 0.60 * Math.pow(t, 0.55)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'sub1x') {
    if (sub1x <= 0.005 || (minFrac > 0 && sub1x + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const t = Math.max(0, Math.min(1, sub1x / Math.max(0.10, scale.singleHigh)))
    const [r, g, b] = sampleColorRamp(t, DRIVE_SUB1X_FOCUS_STOPS)
    const alpha = Math.round(cellCov * (0.44 + 0.52 * Math.pow(t, 0.55)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'd1_d3') {
    if (d1d3 <= 0.005 || (minFrac > 0 && d1d3 + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const span = Math.max(0.20, scale.singleHigh - scale.singleLow)
    const t = Math.max(0, Math.min(1, (d1d3 - scale.singleLow) / span))
    const [r, g, b] = sampleColorRamp(t, DRIVE_D1_D3_FOCUS_STOPS)
    const alpha = Math.round(cellCov * (0.42 + 0.54 * Math.pow(t, 0.55)) * 255)
    return [r, g, b, alpha]
  }

  if (focusBucket === 'd4_plus') {
    if (d4Plus <= 0.01 || (minFrac > 0 && d4Plus + 1e-6 < minFrac)) return [0, 0, 0, 0]
    const floor = Math.max(0.04, Math.min(0.08, scale.singleHigh * 0.14))
    if (minFrac <= 0 && d4Plus < floor) return [0, 0, 0, 0]
    const t = Math.max(0, Math.min(1, (d4Plus - floor) / Math.max(0.08, scale.singleHigh - floor)))
    const [r, g, b] = sampleColorRamp(t, DRIVE_HIGH_STOPS)
    const alpha = Math.round(cellCov * (0.34 + 0.60 * Math.pow(t, 0.56)) * 255)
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
      return [r, g, b, Math.round(cellCov * (0.64 + 0.24 * intensity) * 255)]
    }
    if (quad === 2) {
      const intensity = Math.max(0, Math.min(1, (lvt - scale.lvtCut) / 0.25))
      const r = Math.round(lerpNum(139, 109, intensity))
      const g = Math.round(lerpNum(92, 40, intensity))
      const b = Math.round(lerpNum(246, 217, intensity))
      return [r, g, b, Math.round(cellCov * (0.46 + 0.24 * intensity) * 255)]
    }
    // Keep normal quadrant whisper-faint so only real stress zones stand out on the die
    return [13, 148, 136, Math.round(cellCov * 0.06 * 255)]
  }

  if (focusBucket === 'delta') {
    if (deltaD4Pct === null) return [0, 0, 0, 0]
    const absD = Math.abs(deltaD4Pct)
    const cut = minPct > 0 ? minPct : 2
    if (absD < cut) return [0, 0, 0, 0]
    const clamped = Math.max(-20, Math.min(20, deltaD4Pct))
    const t = (clamped + 20) / 40
    const [r, g, b] = sampleColorRamp(t, DRIVE_DELTA_STOPS)
    const alpha = Math.round(cellCov * (0.48 + 0.46 * Math.min(1, absD / 16)) * 255)
    return [r, g, b, alpha]
  }

  // Default power-load thermal mode (`all`): transparent low-drive background + crisp thermal glow ONLY where
  // high-drive cells are physically dense (`util × (D4~D7 + 1.85×D8+)`)
  const load = computeBinPowerLoad(localUtil, d4Plus, d8Plus)
  const floor = minFrac > 0 ? minFrac : scale.powerFloor
  if (load + 1e-6 < floor) return [0, 0, 0, 0]
  const span = Math.max(0.10, scale.powerCeiling - scale.powerFloor)
  const t = Math.max(0, Math.min(1, (load - scale.powerFloor) / span))
  const [r, g, b] = sampleColorRamp(t, DRIVE_POWER_THERMAL_STOPS)
  const alpha = Math.round(cellCov * (0.28 + 0.66 * Math.pow(t, 0.62)) * 255)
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

function buildMacroBinMask(
  scene: FloorplanScene,
  dieBbox: [number, number, number, number],
  cols: number,
  rows: number,
  binUmW: number,
  binUmH: number,
): Uint8Array {
  const mask = new Uint8Array(cols * rows)
  const [x0, y0] = dieBbox
  const invBinW = 1 / Math.max(1e-6, binUmW)
  const invBinH = 1 / Math.max(1e-6, binUmH)
  for (const m of scene.macros || []) {
    const w = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW' ? m.height : m.width
    const h = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW' ? m.width : m.height
    const bx0 = Math.max(0, Math.min(cols - 1, Math.floor((m.llx - x0) * invBinW)))
    const bx1 = Math.max(bx0, Math.min(cols - 1, Math.floor((m.llx + w - x0) * invBinW)))
    const by0 = Math.max(0, Math.min(rows - 1, Math.floor((m.lly - y0) * invBinH)))
    const by1 = Math.max(by0, Math.min(rows - 1, Math.floor((m.lly + h - y0) * invBinH)))
    const hasPoly = Boolean(m.polygon && m.polygon.length >= 3)
    for (let by = by0; by <= by1; by++) {
      const cy = y0 + (by + 0.5) * binUmH
      if (cy < m.lly || cy > m.lly + h) continue
      const rowOff = by * cols
      for (let bx = bx0; bx <= bx1; bx++) {
        if (mask[rowOff + bx]) continue
        const cx = x0 + (bx + 0.5) * binUmW
        if (cx < m.llx || cx > m.llx + w) continue
        if (!hasPoly) {
          mask[rowOff + bx] = 1
          continue
        }
        const poly = m.polygon!
        const lx = cx - m.llx
        const ly = cy - m.lly
        let inside = false
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
          const xi = poly[i][0], yi = poly[i][1]
          const xj = poly[j][0], yj = poly[j][1]
          if (((yi > ly) !== (yj > ly)) && (lx < ((xj - xi) * (ly - yi)) / (yj - yi + 1e-12) + xi)) {
            inside = !inside
          }
        }
        if (inside) mask[rowOff + bx] = 1
      }
    }
  }
  return mask
}

function parsePositiveNum(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

function parseFiniteNum(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function extractCsvLvtPct(
  vth: Record<string, string | number | null | undefined> | null | undefined,
  parseFinitePct: (raw: unknown) => number | null,
): number | null {
  if (!vth) return null
  const reg = parseFinitePct(vth.vt_lvt_pct)
  const llp = parseFinitePct(vth.vt_lvt_llp_pct)
  if (reg === null && llp === null) return null
  return Math.round(Math.min(100, (reg ?? 0) + (llp ?? 0)) * 10) / 10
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
  d4AreaDensityBins: Float32Array
  powerLoadBins: Float32Array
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
  meanPowerLoad: number
  scale: ScaleParams
  moduleIndexGrid: Int16Array
  modulePaths: string[]
  moduleBinsByPath: Record<string, [string, number][]>
  modulePowerByPath: Record<string, { mw: number; sharePct: number | null }>
}): DriveHotspotCluster[] {
  const {
    scene, cols, rows, dieBbox, binUmW, binUmH, focusBucket,
    sub1xBins, d1d3Bins, d4PlusBins, d8PlusBins, d4AreaDensityBins, powerLoadBins,
    meanXBins, lvtBins, deltaD4Bins, crossQuadBins, utilBins,
    meanD4Plus, meanD8Plus, meanSub1x, meanD1d3, meanDriveX, meanPowerLoad, scale,
    moduleIndexGrid, modulePaths, moduleBinsByPath, modulePowerByPath,
  } = params
  const [x0, y0] = dieBbox
  const macroMask = buildMacroBinMask(scene, dieBbox, cols, rows, binUmW, binUmH)
  const candidates: { bi: number; bx: number; by: number; score: number }[] = []

  for (let by = 0; by < rows; by++) {
    const rowOff = by * cols
    for (let bx = 0; bx < cols; bx++) {
      const bi = rowOff + bx
      if (macroMask[bi]) continue
      const util = utilBins ? utilBins[bi] : 1
      // In default power-load mode, ignore sparse empty channels so 2 stray buffers never trigger false alarms
      if (focusBucket === 'all' && utilBins && util < 0.14) continue
      if (util < 0.05) continue
      const sv = sub1xBins[bi]
      const mv = d1d3Bins[bi]
      const hv = d4PlusBins[bi]
      if (sv + mv + hv < 0.02) continue

      let score = 0
      if (focusBucket === 'all') {
        const load = powerLoadBins[bi]
        const minLoad = Math.max(0.08, meanPowerLoad * 1.32)
        if (load < minLoad) continue
        const lvtBoost = lvtBins && lvtBins[bi] >= scale.lvtCut ? 1.15 : 1.0
        score = load * lvtBoost
      } else if (focusBucket === 'mean') {
        score = meanXBins[bi]
        if (score < Math.max(1.8, meanDriveX * 1.18)) continue
      } else if (focusBucket === 'd8_plus') {
        score = d8PlusBins ? d8PlusBins[bi] : 0
        if (score < Math.max(0.04, meanD8Plus * 1.25)) continue
      } else if (focusBucket === 'sub1x') {
        score = sv
        if (score < Math.max(0.12, meanSub1x * 1.2)) continue
      } else if (focusBucket === 'd1_d3') {
        score = mv
        if (score < Math.max(0.45, meanD1d3 * 1.05)) continue
      } else if (focusBucket === 'lvt_x_drive') {
        const q = crossQuadBins ? crossQuadBins[bi] : 0
        if (q < 3) continue
        const lv = lvtBins ? lvtBins[bi] : 0
        score = (q === 4 ? 2.0 : 1.0) + hv * Math.max(0.35, util) + lv * 0.8
      } else if (focusBucket === 'delta') {
        const d = deltaD4Bins ? deltaD4Bins[bi] : 0
        if (d < 4) continue
        score = d
      } else {
        score = hv
        if (score < Math.max(0.12, meanD4Plus * 1.2)) continue
      }
      candidates.push({ bi, bx, by, score })
    }
  }
  candidates.sort((a, b) => b.score - a.score)

  // Connected-component clustering so one contiguous hot plateau becomes ONE clean box & pin (no duplicate overlapping pins)
  const scoreGrid = new Float32Array(cols * rows)
  for (const c of candidates) {
    scoreGrid[c.bi] = c.score
  }
  const visited = new Uint8Array(cols * rows)
  const minSep = Math.max(4, Math.round(Math.min(cols, rows) * 0.14))
  const picked: DriveHotspotCluster[] = []
  for (const c of candidates) {
    if (picked.length >= 5) break
    if (visited[c.bi]) continue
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

    // Flood-fill contiguous hot plateau around peak (>= 72% of peak score)
    const cutScore = c.score * 0.72
    const queue: number[] = [c.bi]
    visited[c.bi] = 1
    let minBx = c.bx
    let maxBx = c.bx
    let minBy = c.by
    let maxBy = c.by
    let sumX = 0
    let sumY = 0
    let sumW = 0
    const maxClusterBins = Math.max(64, Math.round(cols * rows * 0.18))
    let head = 0
    while (head < queue.length && queue.length < maxClusterBins) {
      const cur = queue[head++]
      const cyi = Math.floor(cur / cols)
      const cxi = cur - cyi * cols
      const w = Math.max(0.01, scoreGrid[cur])
      sumX += (cxi + 0.5) * w
      sumY += (cyi + 0.5) * w
      sumW += w
      if (cxi < minBx) minBx = cxi
      if (cxi > maxBx) maxBx = cxi
      if (cyi < minBy) minBy = cyi
      if (cyi > maxBy) maxBy = cyi
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cyi + dy
        if (ny < 0 || ny >= rows) continue
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue
          const nx = cxi + dx
          if (nx < 0 || nx >= cols) continue
          const nbi = ny * cols + nx
          if (visited[nbi]) continue
          if (scoreGrid[nbi] >= cutScore) {
            visited[nbi] = 1
            queue.push(nbi)
          }
        }
      }
    }
    // Also mark a small halo around the cluster bbox so secondary edge pixels don't spawn a duplicate pin
    for (let ny = Math.max(0, minBy - 2); ny <= Math.min(rows - 1, maxBy + 2); ny++) {
      for (let nx = Math.max(0, minBx - 2); nx <= Math.min(cols - 1, maxBx + 2); nx++) {
        visited[ny * cols + nx] = 1
      }
    }
    const centerBx = sumW > 0 ? sumX / sumW : (c.bx + 0.5)
    const centerBy = sumW > 0 ? sumY / sumW : (c.by + 0.5)

    const bi = c.bi
    const sub1xPct = Math.round(sub1xBins[bi] * 100)
    const d1d3Pct = Math.round(d1d3Bins[bi] * 100)
    const d4PlusPct = Math.round(d4PlusBins[bi] * 100)
    const d8PlusPct = d8PlusBins ? Math.round(d8PlusBins[bi] * 100) : null
    const cellUtilPct = Math.round((utilBins ? utilBins[bi] : 1) * 100)
    const d4AreaDensityPct = Math.round(d4AreaDensityBins[bi] * 100)
    const powerLoadPct = Math.round(powerLoadBins[bi] * 100)
    const meanX = Math.round(meanXBins[bi] * 10) / 10
    const lvtPct = lvtBins ? Math.round(lvtBins[bi] * 100) : null
    const deltaD4Pct = deltaD4Bins ? Math.round(deltaD4Bins[bi]) : null
    const baseMean = focusBucket === 'all'
      ? Math.max(0.02, meanPowerLoad)
      : focusBucket === 'mean'
        ? Math.max(0.5, meanDriveX)
        : focusBucket === 'd8_plus'
          ? Math.max(0.01, meanD8Plus)
          : focusBucket === 'sub1x'
            ? Math.max(0.02, meanSub1x)
            : Math.max(0.02, meanD4Plus)
    const activeVal = focusBucket === 'all'
      ? powerLoadBins[bi]
      : focusBucket === 'mean'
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
    const modulePowerMw = modulePath && modulePowerByPath[modulePath] ? modulePowerByPath[modulePath].mw : null

    let scoreLabel = `밀도 ${d4AreaDensityPct}%`
    if (focusBucket === 'd4_plus') scoreLabel = `D4+ ${d4PlusPct}%`
    else if (focusBucket === 'mean') scoreLabel = `${meanX.toFixed(1)}x`
    else if (focusBucket === 'd8_plus') scoreLabel = `D8+ ${d8PlusPct ?? 0}%`
    else if (focusBucket === 'sub1x') scoreLabel = `Sub-1x ${sub1xPct}%`
    else if (focusBucket === 'd1_d3') scoreLabel = `D1~3 ${d1d3Pct}%`
    else if (focusBucket === 'delta') scoreLabel = `${(deltaD4Pct ?? 0) >= 0 ? '+' : ''}${deltaD4Pct ?? 0}%p`
    else if (focusBucket === 'lvt_x_drive') scoreLabel = `L${lvtPct ?? 0}% · D4+ ${d4PlusPct}%`

    let reasonTag = `고구동 밀집 (셀 ${cellUtilPct}% × D4+ ${d4PlusPct}%)`
    let actionHint = '고구동 집중 구역 — 다운사이징·경로 길이 점검'
    let severity: 'high' | 'warn' | 'info' = 'warn'
    if (focusBucket === 'delta' && deltaD4Pct !== null && deltaD4Pct >= 5) {
      reasonTag = `이전 단계 대비 D4+ +${deltaD4Pct}%p 급증`
      actionHint = '단계 전환 시 upsize 급증 — 타이밍/배치 회귀 확인'
      severity = deltaD4Pct >= 10 ? 'high' : 'warn'
    } else if (lvtPct !== null && lvtPct >= Math.round(scale.lvtCut * 100) && d4PlusPct >= Math.round(scale.driveCut * 100)) {
      reasonTag = `이중병목 (LVT ${lvtPct}% + D4+ ${d4PlusPct}%)`
      actionHint = '동적+누설 이중 부담 — 경로 단축·셀 분산 검토'
      severity = 'high'
    } else if (d8PlusPct !== null && d8PlusPct >= 8) {
      reasonTag = `초고구동 IR 주의 (D8+ ${d8PlusPct}% · 셀 ${cellUtilPct}%)`
      actionHint = '피크 전류/IR-drop 위험 — PG·고팬아웃 버퍼링 점검'
      severity = 'high'
    } else if (d4AreaDensityPct >= 20 && cellUtilPct >= 60) {
      reasonTag = `고밀도 동적전력 집중 (셀 ${cellUtilPct}% × D4+ ${d4PlusPct}%)`
      actionHint = '단위 면적당 고구동 셀 밀집 — 다운사이징·전력망 우선 점검'
      severity = 'high'
    } else if (lvtPct !== null && lvtPct < Math.round(scale.lvtCut * 100) && d4PlusPct >= Math.round(scale.driveCut * 100)) {
      reasonTag = `장거리 버퍼 · 클럭 스파인 (셀 ${cellUtilPct}%)`
      actionHint = 'Clock 제외 토글로 로직 버퍼 여부 확인 · 매크로 우회 점검'
      severity = 'warn'
    } else if (focusBucket === 'sub1x') {
      reasonTag = `저구동 집중 (Sub-1x ${sub1xPct}% · 평균 ${ratioToMean.toFixed(1)}×)`
      actionHint = '저전력 소구동 밀집 구역 — Slew/Transition 여유만 확인'
      severity = 'info'
    } else if (d4AreaDensityPct >= 16 || ratioToMean >= 1.8) {
      reasonTag = `고밀도 전력 집중 (셀 ${cellUtilPct}% × D4+ ${d4PlusPct}%)`
      actionHint = '실제 고구동 실면적 밀집 — 전력/IR 우선 점검 구역'
      severity = 'high'
    }

    picked.push({
      rank: picked.length + 1,
      xUm: Math.round((x0 + centerBx * binUmW) * 10) / 10,
      yUm: Math.round((y0 + centerBy * binUmH) * 10) / 10,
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
      cellUtilPct,
      d4AreaDensityPct,
      powerLoadPct,
      meanX,
      lvtPct,
      deltaD4Pct,
      modulePowerMw,
      ratioToMean,
      scoreLabel,
      modulePath,
      moduleTopBins,
      reasonTag,
      actionHint,
      severity,
    })
  }

  return picked
}

export function sortDriveModuleRankings(
  rankings: readonly DriveModuleRanking[],
  sortMode: DriveModuleSortMode,
): DriveModuleRanking[] {
  const copy = [...rankings]
  if (sortMode === 'power') {
    copy.sort((a, b) =>
      (b.powerMw ?? -1) - (a.powerMw ?? -1)
      || b.d4AreaUm2 - a.d4AreaUm2
      || b.d4PlusPct - a.d4PlusPct,
    )
  } else if (sortMode === 'ratio') {
    copy.sort((a, b) =>
      b.d4PlusPct - a.d4PlusPct
      || (b.d8PlusPct ?? -1) - (a.d8PlusPct ?? -1)
      || b.d4AreaUm2 - a.d4AreaUm2,
    )
  } else {
    // 'impact' (default): actual high-drive silicon area contribution, avoiding tiny glue-cell wrappers
    copy.sort((a, b) =>
      b.d4AreaUm2 - a.d4AreaUm2
      || (b.powerMw ?? -1) - (a.powerMw ?? -1)
      || b.d4PlusPct - a.d4PlusPct,
    )
  }
  return copy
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
  extra?: {
    lvtBins?: Float32Array | null
    ppaContext?: FloorplanPpaContext | null
    vtTargetLvtPct?: number | null
  },
): DriveModuleRanking[] {
  const regionByPath = new Map<string, FloorplanScene['module_regions'][number]>()
  const regionByLower = new Map<string, FloorplanScene['module_regions'][number]>()
  for (const mr of scene.module_regions || []) {
    const clean = (mr.hier_path || '').replace(/^\/+|\/+$/g, '')
    if (!clean || clean === '(top)') continue
    regionByPath.set(clean, mr)
    regionByLower.set(clean.toLowerCase(), mr)
  }

  const rootPrefix = (metrics?.root_path || '').replace(/^\/+|\/+$/g, '')
  const stripRoot = (rawPath: string) => {
    const clean = rawPath.replace(/^\/+|\/+$/g, '')
    if (rootPrefix && clean.startsWith(`${rootPrefix}/`)) {
      return clean.slice(rootPrefix.length + 1)
    }
    return clean
  }

  const findRegion = (rawPath: string) => {
    const clean = rawPath.replace(/^\/+|\/+$/g, '')
    if (regionByPath.has(clean)) return regionByPath.get(clean)!
    if (regionByLower.has(clean.toLowerCase())) return regionByLower.get(clean.toLowerCase())!
    const stripped = stripRoot(clean)
    if (stripped !== clean) {
      if (regionByPath.has(stripped)) return regionByPath.get(stripped)!
      if (regionByLower.has(stripped.toLowerCase())) return regionByLower.get(stripped.toLowerCase())!
    }
    return null
  }

  // Optional PPA power-delta lookup by normalized path
  const deltaByLower = new Map<string, { mw: number | null; pct: number | null }>()
  for (const d of extra?.ppaContext?.per_hier_deltas || []) {
    const k = stripRoot(d.path || '').toLowerCase()
    if (!k) continue
    deltaByLower.set(k, {
      mw: parseFiniteNum(d.power_delta_mw),
      pct: parseFiniteNum(d.power_delta_pct),
    })
  }

  const rootRich = extractCsvDriveRich(metrics?.root?.drive, parseFinitePct)
  const rootLogicArea = parsePositiveNum(metrics?.root?.area?.logic_area)
    ?? parsePositiveNum(metrics?.root?.area?.total_area)
    ?? parsePositiveNum(scene.stats?.std_cell_area_um2)
    ?? 0
  const rootPowerMw = parsePositiveNum(metrics?.root?.power?.total_mw)
    ?? parsePositiveNum(metrics?.root?.power?.logic_mw)
    ?? 0
  const rootLvtPct = extractCsvLvtPct(metrics?.root?.vth, parseFinitePct)
  const lvtCutPct = (typeof extra?.vtTargetLvtPct === 'number' && Number.isFinite(extra.vtTargetLvtPct) && extra.vtTargetLvtPct >= 1)
    ? extra.vtTargetLvtPct
    : Math.max(20, Math.min(50, (rootLvtPct ?? 25) * 1.15))

  interface RawModuleRow {
    path: string
    shortName: string
    sub1xPct: number
    d1d3Pct: number
    d4PlusPct: number
    d8PlusPct: number | null
    meanX: number
    logicArea: number
    d4AreaUm2: number
    lvtPct: number | null
    powerMw: number | null
    powerDeltaMw: number | null
    powerDeltaPct: number | null
    topBins: [string, number][]
    cxUm: number | null
    cyUm: number | null
    bboxUm: [number, number, number, number] | null
    source: 'csv' | 'def_spatial'
  }

  const rawRows: RawModuleRow[] = []

  // Path 1: Area/Power CSV instances (exact per-hierarchy Drive + Power + LVT metrics)
  const instances = metrics?.instances || []
  for (const inst of instances) {
    if (inst.depth === 0) continue
    const rich = extractCsvDriveRich(inst.drive, parseFinitePct)
    if (!rich) continue
    const mr = findRegion(inst.path)
    const logicArea = parsePositiveNum(inst.area?.logic_area)
      ?? parsePositiveNum(inst.area?.total_area)
      ?? (mr && mr.area_um2 > 0 ? mr.area_um2 : 0)
    const d4AreaUm2 = logicArea * rich.d4Plus
    const powerMw = parsePositiveNum(inst.power?.total_mw)
      ?? parsePositiveNum(inst.power?.logic_mw)
    const lvtPct = extractCsvLvtPct(inst.vth, parseFinitePct)
    const cleanPath = (mr?.hier_path || stripRoot(inst.path)).replace(/^\/+|\/+$/g, '')
    const deltaRec = deltaByLower.get(cleanPath.toLowerCase()) ?? deltaByLower.get(stripRoot(inst.path).toLowerCase())
    const bboxUm: [number, number, number, number] | null = mr && mr.p90_x > mr.p10_x && mr.p90_y > mr.p10_y
      ? [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y]
      : null
    rawRows.push({
      path: cleanPath,
      shortName: shortModuleName(cleanPath),
      sub1xPct: Math.round(rich.sub1x * 1000) / 10,
      d1d3Pct: Math.round(rich.d1d3 * 1000) / 10,
      d4PlusPct: Math.round(rich.d4Plus * 1000) / 10,
      d8PlusPct: rich.d8Plus !== null ? Math.round(rich.d8Plus * 1000) / 10 : null,
      meanX: Math.round(rich.meanX * 100) / 100,
      logicArea,
      d4AreaUm2,
      lvtPct,
      powerMw: powerMw !== null ? Math.round(powerMw * 100) / 100 : null,
      powerDeltaMw: deltaRec?.mw !== null && deltaRec?.mw !== undefined ? Math.round(deltaRec.mw * 100) / 100 : null,
      powerDeltaPct: deltaRec?.pct !== null && deltaRec?.pct !== undefined ? Math.round(deltaRec.pct * 10) / 10 : null,
      topBins: rich.topBins,
      cxUm: mr ? mr.cx : null,
      cyUm: mr ? mr.cy : null,
      bboxUm,
      source: 'csv',
    })
  }

  // Path 2: No CSV instances -> sample DEF spatial Drive & LVT grids over scene.module_regions
  const lvtBins = extra?.lvtBins ?? null
  if (rawRows.length === 0 && sub1xBins && d1d3Bins && d4PlusBins && meanXBins && cols > 0 && rows > 0) {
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
      let lSum = 0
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
          if (lvtBins) lSum += lvtBins[bi] * occ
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
          if (lvtBins) lSum = lvtBins[bi]
          wSum = 1
        }
      }
      if (wSum <= 0) continue
      const hFrac = hSum / wSum
      const modArea = mr.area_um2 > 0 ? mr.area_um2 : Math.max(1, mr.cell_count || 1)
      const deltaRec = deltaByLower.get(clean.toLowerCase())
      const bboxUm: [number, number, number, number] | null = mr.p90_x > mr.p10_x && mr.p90_y > mr.p10_y
        ? [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y]
        : null
      rawRows.push({
        path: clean,
        shortName: shortModuleName(clean),
        sub1xPct: Math.round((sSum / wSum) * 1000) / 10,
        d1d3Pct: Math.round((mSum / wSum) * 1000) / 10,
        d4PlusPct: Math.round(hFrac * 1000) / 10,
        d8PlusPct: d8PlusBins ? Math.round((d8Sum / wSum) * 1000) / 10 : null,
        meanX: Math.round((xSum / wSum) * 100) / 100,
        logicArea: modArea,
        d4AreaUm2: modArea * hFrac,
        lvtPct: lvtBins ? Math.round((lSum / wSum) * 1000) / 10 : null,
        powerMw: null,
        powerDeltaMw: deltaRec?.mw !== null && deltaRec?.mw !== undefined ? Math.round(deltaRec.mw * 100) / 100 : null,
        powerDeltaPct: deltaRec?.pct !== null && deltaRec?.pct !== undefined ? Math.round(deltaRec.pct * 10) / 10 : null,
        topBins: [],
        cxUm: mr.cx,
        cyUm: mr.cy,
        bboxUm,
        source: 'def_spatial',
      })
    }
  }

  if (rawRows.length === 0) return []

  // Remove pass-through single-child wrapper duplicates (parent has >=94% identical area to a direct child)
  const filteredRows = rawRows.filter(parent => {
    if (parent.logicArea <= 0) return true
    const prefix = `${parent.path}/`
    return !rawRows.some(
      child => child.path.startsWith(prefix) && child.logicArea >= parent.logicArea * 0.94,
    )
  })
  const workingRows = filteredRows.length > 0 ? filteredRows : rawRows

  // Compute block-level reference denominators without parent+child double-counting
  const topDepthRows = workingRows.filter(r => !workingRows.some(other => r.path.startsWith(`${other.path}/`)))
  const sumTopD4Area = topDepthRows.reduce((acc, r) => acc + r.d4AreaUm2, 0)
  const sumTopArea = topDepthRows.reduce((acc, r) => acc + r.logicArea, 0)
  const sumTopPower = topDepthRows.reduce((acc, r) => acc + (r.powerMw ?? 0), 0)

  const blockTotalD4Area = (rootLogicArea > 0 && rootRich && rootRich.d4Plus > 0)
    ? rootLogicArea * rootRich.d4Plus
    : (sumTopD4Area > 0 ? sumTopD4Area : workingRows.reduce((m, r) => Math.max(m, r.d4AreaUm2), 1))
  const blockTotalArea = rootLogicArea > 0 ? rootLogicArea : (sumTopArea > 0 ? sumTopArea : 1)
  const blockTotalPower = rootPowerMw > 0 ? rootPowerMw : sumTopPower
  const blockPowerDensity = blockTotalPower > 0 && blockTotalArea > 0 ? blockTotalPower / blockTotalArea : 0
  const blockMeanD4Pct = rootRich
    ? rootRich.d4Plus * 100
    : (sumTopArea > 0 ? (sumTopD4Area / sumTopArea) * 100 : 18)

  const enriched: DriveModuleRanking[] = workingRows.map(r => {
    const d4SharePct = blockTotalD4Area > 0
      ? Math.max(0, Math.min(100, Math.round((r.d4AreaUm2 / blockTotalD4Area) * 1000) / 10))
      : 0
    const powerSharePct = r.powerMw !== null && blockTotalPower > 0
      ? Math.max(0, Math.min(100, Math.round((r.powerMw / blockTotalPower) * 1000) / 10))
      : null
    const modPowerDensity = r.powerMw !== null && r.logicArea > 0 ? r.powerMw / r.logicArea : 0

    const isTinyImpact = d4SharePct < 2.0 && (powerSharePct === null || powerSharePct < 1.5)
    const isHighDrive = r.d4PlusPct >= Math.max(15, blockMeanD4Pct * 1.15) || d4SharePct >= 14
    const isUltraDrive = (r.d8PlusPct ?? 0) >= 6
    const isHighLvt = r.lvtPct !== null && r.lvtPct >= lvtCutPct
    const isHighPower = r.powerMw !== null && !isTinyImpact && (
      (powerSharePct !== null && powerSharePct >= 8)
      || (blockPowerDensity > 0 && modPowerDensity >= blockPowerDensity * 1.25)
    )
    const isLowPower = r.powerMw !== null && (
      (powerSharePct !== null && powerSharePct < 3)
      && (isTinyImpact || (blockPowerDensity > 0 && modPowerDensity < blockPowerDensity * 0.75))
    )
    const isRegression = !isTinyImpact && (
      (r.powerDeltaPct !== null && r.powerDeltaPct >= 8)
      || (r.powerDeltaMw !== null && blockTotalPower > 0 && (r.powerDeltaMw / blockTotalPower) >= 0.03)
    )

    let verdict: DrivePowerVerdict = 'normal'
    if (isRegression && isHighDrive) verdict = 'regression'
    else if (isTinyImpact && isHighDrive) verdict = isLowPower ? 'low_toggle' : 'buffer_clock'
    else if (isHighDrive && isHighLvt && !isLowPower) verdict = 'bottleneck'
    else if (isHighDrive && isHighPower) verdict = 'hotspot'
    else if (isUltraDrive && !isLowPower) verdict = 'em_ir'
    else if (isHighDrive && isLowPower) verdict = 'low_toggle'
    else if (!isHighDrive && isHighPower) verdict = 'leak_or_toggle'
    else if (isHighDrive) verdict = 'buffer_clock'

    const meta = DRIVE_POWER_VERDICT_META[verdict]
    return {
      path: r.path,
      shortName: r.shortName,
      sub1xPct: r.sub1xPct,
      d1d3Pct: r.d1d3Pct,
      d4PlusPct: r.d4PlusPct,
      d8PlusPct: r.d8PlusPct,
      meanX: r.meanX,
      logicArea: r.logicArea > 0 ? Math.round(r.logicArea * 10) / 10 : undefined,
      d4AreaUm2: Math.round(r.d4AreaUm2 * 10) / 10,
      d4SharePct,
      lvtPct: r.lvtPct,
      powerMw: r.powerMw,
      powerSharePct,
      powerDeltaMw: r.powerDeltaMw,
      powerDeltaPct: r.powerDeltaPct,
      verdict,
      verdictLabel: meta.shortLabel,
      actionHint: meta.desc,
      topBins: r.topBins,
      cxUm: r.cxUm,
      cyUm: r.cyUm,
      bboxUm: r.bboxUm,
      source: r.source,
    }
  })

  // Build candidate union of top Impact + top Power + top Ratio modules so UI sort switcher never loses real culprits
  const picked = new Map<string, DriveModuleRanking>()
  const addTop = (list: DriveModuleRanking[], n: number) => {
    for (const item of list.slice(0, n)) {
      if (!picked.has(item.path)) picked.set(item.path, item)
    }
  }
  addTop(sortDriveModuleRankings(enriched, 'impact'), 10)
  if (blockTotalPower > 0) addTop(sortDriveModuleRankings(enriched, 'power'), 8)
  addTop(sortDriveModuleRankings(enriched, 'ratio'), 6)

  const defaultSort: DriveModuleSortMode =
    focusBucket === 'd8_plus' || focusBucket === 'sub1x' || focusBucket === 'mean'
      ? 'ratio'
      : 'impact'
  return sortDriveModuleRankings(Array.from(picked.values()), defaultSort).slice(0, 14)
}

function buildDynamicTicksAndMeanMarker(
  focusBucket: DriveFocusBucket,
  scale: ScaleParams,
  meanSub1x: number,
  meanD1d3: number,
  meanD4: number,
  meanD8: number,
  meanX: number,
  meanPowerLoad: number,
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
    const fl = Math.round(scale.powerFloor * 100)
    const span = Math.max(0.10, scale.powerCeiling - scale.powerFloor)
    const t2 = Math.round((scale.powerFloor + span * 0.35) * 100)
    const t3 = Math.round((scale.powerFloor + span * 0.70) * 100)
    const hi = Math.round(scale.powerCeiling * 100)
    const ticks = ['저구동', `${fl}%`, `${t2}%`, `${t3}%`, `${hi}%+`]
    const marker = meanPowerLoad <= scale.powerFloor
      ? Math.max(2, Math.round((meanPowerLoad / Math.max(0.01, scale.powerFloor)) * 14))
      : Math.max(14, Math.min(98, Math.round(14 + ((meanPowerLoad - scale.powerFloor) / span) * 86)))
    return { dynamicTicks: ticks, meanMarkerPct: marker }
  }
  const lo = scale.singleLow
  const hi = scale.singleHigh
  const span = hi - lo
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f, i) => `${Math.round((lo + span * f) * 100)}%${i === 4 ? '+' : ''}`)
  const meanVal = focusBucket === 'sub1x' ? meanSub1x : focusBucket === 'd1_d3' ? meanD1d3 : focusBucket === 'd8_plus' ? meanD8 : meanD4
  const marker = span > 0 ? Math.max(2, Math.min(98, Math.round(((meanVal - lo) / span) * 100))) : null
  return { dynamicTicks: ticks, meanMarkerPct: marker }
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
  const compareCellPackStore = opts.compareCellPackStore ?? null

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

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

  const driveRasterIndex = cellPackStore?.isDriveRasterReady ? (cellPackStore.index.drive_raster ?? null) : null
  const hasDriveRasterClock = Boolean(
    driveRasterIndex && (
      driveRasterIndex.channels.includes('clk_d4_d7')
      || driveRasterIndex.channels.includes('clk_d8_plus')
      || driveRasterIndex.channels.includes('clk_other')
    ),
  )
  let hasClockSplit = Boolean(hasDriveRasterClock || rawLogicD4)
  let useLogicOnly = excludeClock && hasClockSplit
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

  // Optional compareScene / compareCellPackStore Drive data for Step/Version Drive Delta view
  const cmpDriveRasterIndex = compareCellPackStore?.isDriveRasterReady ? (compareCellPackStore.index.drive_raster ?? null) : null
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
  let hasDeltaData = Boolean((Boolean(driveRasterIndex) || hasDefDriveGrid) && (Boolean(cmpDriveRasterIndex) || (cmpRawD4 && cmpRawD4.some(v => v > 0))))

  const cellPackRaster = helpers.buildRasterSum(cellPackStore, allCellNodeIds)
  let binUtil = cellPackRaster
    ? helpers.rasterToBins(cellPackRaster, scene.die_bbox, cols, rows)
    : helpers.sampleCoarseUtil(scene, cols, rows)

  const { moduleIndexGrid, modulePaths } = buildModuleIndexGrid(scene, cols, rows)
  const moduleBinsByPath = buildModuleTopBinsMap(metrics, modulePaths, helpers)

  const sub1xBins = new Float32Array(totalBins)
  const d1d3Bins = new Float32Array(totalBins)
  const d4PlusBins = new Float32Array(totalBins)
  const d8PlusBins = new Float32Array(totalBins)
  const meanXBins = new Float32Array(totalBins)
  let rasterAllD4Bins: Float32Array | null = null
  let rasterLogicD4Bins: Float32Array | null = null
  let hasD8Data = false
  let hasExactMeanX = false
  let source: 'cell_pack_drive_raster' | 'def_drive_grid' | 'csv_hierarchy' = 'def_drive_grid'
  let sourceDetail: 'cell_pack_drive_raster' | 'def_drive_grid' | 'csv_hierarchy' | 'csv_root_uniform' = 'def_drive_grid'
  let driveRasterPixelUm: number | undefined

  // Optional Path 0 high-res native drive_raster buffers (up to 2048px = 4.88 µm/px on 10mm die)
  let driveRasterField: {
    rw: number; rh: number; pDieX0: number; pDieY0: number; pDieW: number; pDieH: number
    totOcc: Float32Array
    effDenom: Float32Array
    sub1x: Float32Array
    d1d3: Float32Array
    d4Plus: Float32Array
    d8Plus: Float32Array
    lvtNum: Float32Array | null
    lvtDen: Float32Array | null
    cmpD4Frac: Float32Array | null
    cmpRw: number
    cmpRh: number
    cmpX0: number
    cmpY0: number
    cmpW: number
    cmpH: number
    pixelUm: number
  } | null = null

  // Optional high-res CSV raster buffers (when falling back to CSV hierarchy)
  let csvHighRes: {
    rw: number; rh: number; pDieX0: number; pDieY0: number; pDieW: number; pDieH: number
    totBuf: Float32Array
    satW: number; satTot: Float64Array; satS: Float64Array; satM: Float64Array; satH: Float64Array; satD8: Float64Array; satX: Float64Array
    halfW: number; halfH: number
  } | null = null

  // Path 0 (v3 priority): Native square-physical-pixel Drive-Strength raster from `DAFPCELL` v3 (`index.drive_raster`).
  if (cellPackStore?.isDriveRasterReady && driveRasterIndex) {
    const idx = cellPackStore.index
    const [drw, drh] = driveRasterIndex.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)
    const nPix = drw * drh

    const chSub1x = new Float32Array(nPix)
    const chD1d3 = new Float32Array(nPix)
    const chD4d7 = new Float32Array(nPix)
    const chD8 = new Float32Array(nPix)
    const chClkD4d7 = new Float32Array(nPix)
    const chClkD8 = new Float32Array(nPix)
    const chClkOther = new Float32Array(nPix)
    const chOther = new Float32Array(nPix)

    const splatDrv = (chName: CellPackDriveChannelName, dst: Float32Array): boolean => {
      const blk = cellPackStore.getDriveRasterChannel(chName)
      if (!blk) return false
      let anyNz = false
      for (let py = 0; py < blk.bh; py++) {
        const gy = blk.by + py
        if (gy < 0 || gy >= drh) continue
        const srcRow = py * blk.bw
        const dstRow = gy * drw
        for (let px = 0; px < blk.bw; px++) {
          const gx = blk.bx + px
          if (gx < 0 || gx >= drw) continue
          const v = blk.data[srcRow + px]
          if (v > 0) {
            anyNz = true
            dst[dstRow + gx] += v / 255
          }
        }
      }
      return anyNz
    }

    const hasSub = splatDrv('sub1x', chSub1x)
    const hasMid = splatDrv('d1_d3', chD1d3)
    const hasD47 = splatDrv('d4_d7', chD4d7)
    const hasD8L = splatDrv('d8_plus', chD8)
    const hasClkD47 = splatDrv('clk_d4_d7', chClkD4d7)
    const hasClkD8 = splatDrv('clk_d8_plus', chClkD8)
    const hasClkOth = splatDrv('clk_other', chClkOther)
    splatDrv('other', chOther)

    const anyDrv = hasSub || hasMid || hasD47 || hasD8L || hasClkD47 || hasClkD8 || hasClkOth
    if (anyDrv) {
      source = 'cell_pack_drive_raster'
      sourceDetail = 'cell_pack_drive_raster'
      hasClockSplit = hasClkD47 || hasClkD8 || hasClkOth
      useLogicOnly = excludeClock && hasClockSplit
      hasD8Data = useLogicOnly ? hasD8L : (hasD8L || hasClkD8)
      hasExactMeanX = false
      driveRasterPixelUm = driveRasterIndex.pixel_um > 0
        ? driveRasterIndex.pixel_um
        : Math.max(pDieW, pDieH) / Math.max(drw, drh)

      const totOcc = new Float32Array(nPix)
      const effDenom = new Float32Array(nPix)
      const effD1d3 = new Float32Array(nPix)
      const effD4Plus = new Float32Array(nPix)
      const effD8Plus = new Float32Array(nPix)

      const binOcc = new Float32Array(totalBins)
      const binDen = new Float32Array(totalBins)
      const binSub = new Float32Array(totalBins)
      const binMid = new Float32Array(totalBins)
      const binD4 = new Float32Array(totalBins)
      const binD8 = new Float32Array(totalBins)
      const binAllD4 = hasClockSplit ? new Float32Array(totalBins) : null
      const binAllDen = hasClockSplit ? new Float32Array(totalBins) : null
      const binLogD4 = hasClockSplit ? new Float32Array(totalBins) : null
      const binLogDen = hasClockSplit ? new Float32Array(totalBins) : null
      const binPx = new Uint32Array(totalBins)

      for (let ry = 0; ry < drh; ry++) {
        const wy = pDieY0 + ((ry + 0.5) / drh) * pDieH
        const by = Math.floor(((wy - y0) / dh) * rows)
        const inY = by >= 0 && by < rows
        const rRow = ry * drw
        const bRow = inY ? by * cols : 0
        for (let rx = 0; rx < drw; rx++) {
          const ri = rRow + rx
          const s = chSub1x[ri]
          const m = chD1d3[ri]
          const h4 = chD4d7[ri]
          const h8 = chD8[ri]
          const c4 = chClkD4d7[ri]
          const c8 = chClkD8[ri]
          const co = chClkOther[ri]
          const o = chOther[ri]
          const tot = s + m + h4 + h8 + c4 + c8 + co + o
          const logTot = s + m + h4 + h8 + o
          totOcc[ri] = tot

          const d4All = h4 + h8 + c4 + c8
          const d4Log = h4 + h8
          const den = useLogicOnly ? logTot : tot
          const mEff = useLogicOnly ? m : (m + co)
          const d4Eff = useLogicOnly ? d4Log : d4All
          const d8Eff = useLogicOnly ? h8 : (h8 + c8)
          effDenom[ri] = den
          effD1d3[ri] = mEff
          effD4Plus[ri] = d4Eff
          effD8Plus[ri] = d8Eff

          if (!inY) continue
          const wx = pDieX0 + ((rx + 0.5) / drw) * pDieW
          const bx = Math.floor(((wx - x0) / dw) * cols)
          if (bx < 0 || bx >= cols) continue
          const bi = bRow + bx
          binPx[bi] += 1
          if (tot <= 0) continue
          binOcc[bi] += Math.min(1, tot)
          if (den > 0) {
            binDen[bi] += den
            binSub[bi] += s
            binMid[bi] += mEff
            binD4[bi] += d4Eff
            binD8[bi] += d8Eff
          }
          if (binAllD4 && binAllDen && binLogD4 && binLogDen) {
            binAllDen[bi] += tot
            binAllD4[bi] += d4All
            if (logTot > 0) {
              binLogDen[bi] += logTot
              binLogD4[bi] += d4Log
            }
          }
        }
      }

      const rasterUtilBins = new Float32Array(totalBins)
      if (hasClockSplit) {
        rasterAllD4Bins = new Float32Array(totalBins)
        rasterLogicD4Bins = new Float32Array(totalBins)
      }
      for (let i = 0; i < totalBins; i++) {
        if (binPx[i] > 0) {
          rasterUtilBins[i] = Math.min(1, binOcc[i] / binPx[i])
        }
        if (binDen[i] > 1e-6) {
          const inv = 1 / binDen[i]
          const sv = Math.max(0, Math.min(1, binSub[i] * inv))
          const mv = Math.max(0, Math.min(1, binMid[i] * inv))
          const hv = Math.max(0, Math.min(1, binD4[i] * inv))
          const d8v = hasD8Data ? Math.max(0, Math.min(hv, binD8[i] * inv)) : 0
          sub1xBins[i] = sv
          d1d3Bins[i] = mv
          d4PlusBins[i] = hv
          d8PlusBins[i] = d8v
          meanXBins[i] = estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)
        }
        if (rasterAllD4Bins && rasterLogicD4Bins && binAllD4 && binAllDen && binLogD4 && binLogDen) {
          rasterAllD4Bins[i] = binAllDen[i] > 1e-6 ? Math.min(1, binAllD4[i] / binAllDen[i]) : 0
          rasterLogicD4Bins[i] = binLogDen[i] > 1e-6 ? Math.min(1, binLogD4[i] / binLogDen[i]) : 0
        }
      }
      binUtil = rasterUtilBins

      // Optional high-res LVT numerator/denominator from matching `vt_raster` for crisp `lvt_x_drive`
      let lvtNum: Float32Array | null = null
      let lvtDen: Float32Array | null = null
      const vtIdx = cellPackStore.isVtRasterReady ? cellPackStore.index.vt_raster : null
      if (vtIdx && vtIdx.raster[0] === drw && vtIdx.raster[1] === drh) {
        const ln = new Float32Array(nPix)
        const ld = new Float32Array(nPix)
        let anyVt = false
        for (const chName of vtIdx.channels) {
          const blk = cellPackStore.getVtRasterChannel(chName)
          if (!blk) continue
          const isLvt = chName === 'lvt' || chName === 'lvt_llp' || chName === 'slvt' || chName === 'slvt_llp'
          for (let py = 0; py < blk.bh; py++) {
            const gy = blk.by + py
            if (gy < 0 || gy >= drh) continue
            const srcRow = py * blk.bw
            const dstRow = gy * drw
            for (let px = 0; px < blk.bw; px++) {
              const gx = blk.bx + px
              if (gx < 0 || gx >= drw) continue
              const v = blk.data[srcRow + px]
              if (v > 0) {
                anyVt = true
                const f = v / 255
                const di = dstRow + gx
                ld[di] += f
                if (isLvt) ln[di] += f
              }
            }
          }
        }
        if (anyVt) {
          lvtNum = ln
          lvtDen = ld
        }
      }

      // Optional high-res compare `drive_raster` for crisp `delta` view
      let cmpD4Frac: Float32Array | null = null
      let cmpRw = 0, cmpRh = 0, cmpX0 = 0, cmpY0 = 0, cmpW = 1, cmpH = 1
      if (compareCellPackStore?.isDriveRasterReady && cmpDriveRasterIndex) {
        const cIdx = compareCellPackStore.index
        ;[cmpRw, cmpRh] = cmpDriveRasterIndex.raster
        const [cdx0, cdy0, cdx1, cdy1] = cIdx.die_bbox_dbu
        const cInvDbu = 1 / cIdx.dbu
        cmpX0 = cdx0 * cInvDbu
        cmpY0 = cdy0 * cInvDbu
        cmpW = Math.max(1e-6, (cdx1 - cdx0) * cInvDbu)
        cmpH = Math.max(1e-6, (cdy1 - cdy0) * cInvDbu)
        const cnPix = cmpRw * cmpRh
        const cDen = new Float32Array(cnPix)
        const cD4 = new Float32Array(cnPix)
        let anyCmp = false
        for (const chName of cmpDriveRasterIndex.channels) {
          const isClk = chName === 'clk_d4_d7' || chName === 'clk_d8_plus' || chName === 'clk_other'
          if (useLogicOnly && isClk) continue
          const blk = compareCellPackStore.getDriveRasterChannel(chName)
          if (!blk) continue
          const isD4 = chName === 'd4_d7' || chName === 'd8_plus' || chName === 'clk_d4_d7' || chName === 'clk_d8_plus'
          for (let py = 0; py < blk.bh; py++) {
            const gy = blk.by + py
            if (gy < 0 || gy >= cmpRh) continue
            const srcRow = py * blk.bw
            const dstRow = gy * cmpRw
            for (let px = 0; px < blk.bw; px++) {
              const gx = blk.bx + px
              if (gx < 0 || gx >= cmpRw) continue
              const v = blk.data[srcRow + px]
              if (v > 0) {
                anyCmp = true
                const f = v / 255
                const di = dstRow + gx
                cDen[di] += f
                if (isD4) cD4[di] += f
              }
            }
          }
        }
        if (anyCmp) {
          cmpD4Frac = new Float32Array(cnPix)
          for (let i = 0; i < cnPix; i++) {
            cmpD4Frac[i] = cDen[i] > 1e-6 ? Math.min(1, cD4[i] / cDen[i]) : 0
          }
          hasDeltaData = true
        }
      }

      driveRasterField = {
        rw: drw,
        rh: drh,
        pDieX0,
        pDieY0,
        pDieW,
        pDieH,
        totOcc,
        effDenom,
        sub1x: chSub1x,
        d1d3: effD1d3,
        d4Plus: effD4Plus,
        d8Plus: effD8Plus,
        lvtNum,
        lvtDen,
        cmpD4Frac,
        cmpRw,
        cmpRh,
        cmpX0,
        cmpY0,
        cmpW,
        cmpH,
        pixelUm: driveRasterPixelUm,
      }
    }
  }

  // Step 1: Populate bin-level Drive metrics (Path A: DEF spatial grid, Path B: CSV hierarchy projection)
  if (driveRasterField) {
    // Already populated at full native pixel resolution in Path 0 above
  } else if (hasDefDriveGrid) {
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
        const satHalf = computePhysicalSatHalfPx(pDieW, pDieH, rw, rh, 24)
        csvHighRes = {
          rw, rh, pDieX0, pDieY0, pDieW, pDieH,
          totBuf, satW, satTot, satS, satM, satH, satD8, satX,
          halfW: Math.min(2, satHalf.halfW),
          halfH: Math.min(2, satHalf.halfH),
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
  if (driveRasterField?.lvtNum && driveRasterField.lvtDen) {
    lvtBins = new Float32Array(totalBins)
    hasLvtData = true
    const { rw: drw, rh: drh, pDieX0, pDieY0, pDieW, pDieH, lvtNum, lvtDen } = driveRasterField
    const bNum = new Float32Array(totalBins)
    const bDen = new Float32Array(totalBins)
    for (let ry = 0; ry < drh; ry++) {
      const wy = pDieY0 + ((ry + 0.5) / drh) * pDieH
      const by = Math.floor(((wy - y0) / dh) * rows)
      if (by < 0 || by >= rows) continue
      const rRow = ry * drw
      const bRow = by * cols
      for (let rx = 0; rx < drw; rx++) {
        const d = lvtDen[rRow + rx]
        if (d <= 0) continue
        const wx = pDieX0 + ((rx + 0.5) / drw) * pDieW
        const bx = Math.floor(((wx - x0) / dw) * cols)
        if (bx < 0 || bx >= cols) continue
        const bi = bRow + bx
        bNum[bi] += lvtNum[rRow + rx]
        bDen[bi] += d
      }
    }
    for (let i = 0; i < totalBins; i++) {
      lvtBins[i] = bDen[i] > 1e-6 ? Math.max(0, Math.min(1, bNum[i] / bDen[i])) : 0
    }
  } else if (hasDefLvt) {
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
  if (hasDeltaData && driveRasterField?.cmpD4Frac) {
    deltaD4Bins = new Float32Array(totalBins)
    const { cmpD4Frac, cmpRw, cmpRh, cmpX0, cmpY0, cmpW, cmpH } = driveRasterField
    const cSum = new Float32Array(totalBins)
    const cCnt = new Uint32Array(totalBins)
    for (let ry = 0; ry < cmpRh; ry++) {
      const wy = cmpY0 + ((ry + 0.5) / cmpRh) * cmpH
      const by = Math.floor(((wy - y0) / dh) * rows)
      if (by < 0 || by >= rows) continue
      const rRow = ry * cmpRw
      const bRow = by * cols
      for (let rx = 0; rx < cmpRw; rx++) {
        const wx = cmpX0 + ((rx + 0.5) / cmpRw) * cmpW
        const bx = Math.floor(((wx - x0) / dw) * cols)
        if (bx < 0 || bx >= cols) continue
        const bi = bRow + bx
        cSum[bi] += cmpD4Frac[rRow + rx]
        cCnt[bi] += 1
      }
    }
    for (let i = 0; i < totalBins; i++) {
      const cmpD4 = cCnt[i] > 0 ? cSum[i] / cCnt[i] : 0
      deltaD4Bins[i] = (d4PlusBins[i] - cmpD4) * 100
    }
  } else if (hasDeltaData && cmpRawD4) {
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

  // Step 3: Aggregate block statistics + Power Load Density + Clock-vs-Logic split + P95 percentiles
  const utilGrid = new Float32Array(totalBins)
  const d4AreaDensityBins = new Float32Array(totalBins)
  const powerLoadBins = new Float32Array(totalBins)

  let peakSub1x = 0, peakD1d3 = 0, peakD4Plus = 0, peakD8Plus = 0, peakMeanX = 0
  let peakD4AreaDensity = 0, peakPowerLoad = 0
  let sumSub1x = 0, sumD1d3 = 0, sumD4Plus = 0, sumD8Plus = 0, sumMeanX = 0, sumLvt = 0
  let sumD4AreaDensity = 0, sumPowerLoad = 0, occupiedBins = 0
  let sumAllD4Raw = 0, sumLogicD4Raw = 0, clockSplitWeight = 0
  let weightTotal = 0
  let sumDeltaD4 = 0, maxIncDelta = 0, maxDecDelta = 0, deltaWeight = 0
  const arrD4: number[] = []
  const arrD8: number[] = []
  const arrSub1x: number[] = []
  const arrD1d3: number[] = []
  const arrMeanX: number[] = []
  const arrPowerLoad: number[] = []

  for (let by = 0; by < rows; by++) {
    const ny = (by + 0.5) / rows
    const rowOff = by * cols
    for (let bx = 0; bx < cols; bx++) {
      const nx = (bx + 0.5) / cols
      const i = rowOff + bx
      const sv = sub1xBins[i]
      const mv = d1d3Bins[i]
      const hv = d4PlusBins[i]
      const d8v = d8PlusBins[i]
      const mx = meanXBins[i]
      const util = binUtil ? Math.max(0, Math.min(1, binUtil[i])) : 1
      utilGrid[i] = util
      if (sv + mv + hv < 0.01) continue
      if (binUtil && util < 0.04) continue

      const d4Dens = util * hv
      const pLoad = computeBinPowerLoad(util, hv, hasD8Data ? d8v : 0)
      d4AreaDensityBins[i] = d4Dens
      powerLoadBins[i] = pLoad

      const w = Math.max(0.04, util)
      if (sv > peakSub1x) peakSub1x = sv
      if (mv > peakD1d3) peakD1d3 = mv
      if (hv > peakD4Plus) peakD4Plus = hv
      if (d8v > peakD8Plus) peakD8Plus = d8v
      if (mx > peakMeanX) peakMeanX = mx
      if (d4Dens > peakD4AreaDensity) peakD4AreaDensity = d4Dens
      if (pLoad > peakPowerLoad) peakPowerLoad = pLoad

      sumSub1x += sv * w
      sumD1d3 += mv * w
      sumD4Plus += hv * w
      sumD8Plus += d8v * w
      sumMeanX += mx * w
      sumD4AreaDensity += d4Dens
      sumPowerLoad += pLoad
      occupiedBins += 1
      if (lvtBins) sumLvt += lvtBins[i] * w
      weightTotal += w
      arrD4.push(hv)
      arrD8.push(d8v)
      arrSub1x.push(sv)
      arrD1d3.push(mv)
      arrMeanX.push(mx)
      arrPowerLoad.push(pLoad)

      if (hasClockSplit && rasterAllD4Bins && rasterLogicD4Bins) {
        sumAllD4Raw += rasterAllD4Bins[i] * w
        sumLogicD4Raw += rasterLogicD4Bins[i] * w
        clockSplitWeight += w
      } else if (hasClockSplit && hasDefDriveGrid && rawD4All && rawLogicD4) {
        const allD4Val = Math.max(0, Math.min(1, sampleCoarseBilinear(rawD4All, g, nx, ny, coarseDensityRef, 100)))
        const logicD4Val = Math.max(0, Math.min(1, sampleCoarseBilinear(rawLogicD4, g, nx, ny, coarseDensityRef, 100)))
        sumAllD4Raw += allD4Val * w
        sumLogicD4Raw += logicD4Val * w
        clockSplitWeight += w
      }

      if (deltaD4Bins) {
        const dd = deltaD4Bins[i]
        sumDeltaD4 += dd * w
        deltaWeight += w
        if (dd > maxIncDelta) maxIncDelta = dd
        if (dd < maxDecDelta) maxDecDelta = dd
      }
    }
  }

  const meanSub1x = weightTotal > 0 ? sumSub1x / weightTotal : 0
  const meanD1d3 = weightTotal > 0 ? sumD1d3 / weightTotal : 0
  const meanD4Plus = weightTotal > 0 ? sumD4Plus / weightTotal : 0
  const meanD8Plus = weightTotal > 0 ? sumD8Plus / weightTotal : 0
  const meanDriveX = weightTotal > 0 ? sumMeanX / weightTotal : 0
  const meanLvt = weightTotal > 0 && lvtBins ? sumLvt / weightTotal : 0
  const meanD4AreaDensity = occupiedBins > 0 ? sumD4AreaDensity / occupiedBins : 0
  const meanPowerLoad = occupiedBins > 0 ? sumPowerLoad / occupiedBins : 0
  const meanAllD4PlusPct = clockSplitWeight > 0 ? Math.round((sumAllD4Raw / clockSplitWeight) * 1000) / 10 : null
  const meanLogicD4PlusPct = clockSplitWeight > 0 ? Math.round((sumLogicD4Raw / clockSplitWeight) * 1000) / 10 : null
  const clockD4ImpactPct = meanAllD4PlusPct !== null && meanLogicD4PlusPct !== null
    ? Math.max(0, Math.round((meanAllD4PlusPct - meanLogicD4PlusPct) * 10) / 10)
    : null

  const scale = buildDynamicScaleParams(
    focusBucket,
    relativeScale,
    meanSub1x,
    meanD1d3,
    meanD4Plus,
    meanD8Plus,
    meanDriveX,
    meanLvt,
    meanPowerLoad,
    computePercentile(arrD4, 0.95),
    computePercentile(arrD8, 0.95),
    computePercentile(arrSub1x, 0.95),
    computePercentile(arrD1d3, 0.95),
    computePercentile(arrMeanX, 0.95),
    computePercentile(arrPowerLoad, 0.95),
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
    const util = utilGrid[i]
    if (sv + mv + hv < 0.01 || (binUtil && util < 0.04)) continue

    if (crossQuadGrid && lvtBins) {
      const q = classifyCrossQuadrant(lvtBins[i], hv, scale.lvtCut, scale.driveCut)
      crossQuadGrid[i] = q
      if (q === 4) crossCounts.bottleneck += 1
      else if (q === 3) crossCounts.bufferClock += 1
      else if (q === 2) crossCounts.lvtOnly += 1
      else crossCounts.normal += 1
    }

    if (focusBucket === 'all') {
      if (powerLoadBins[i] + 1e-6 >= hotspotCut) hotspotBins += 1
    } else if (focusBucket === 'lvt_x_drive') {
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

  // Step 5: Render high-res masked PNG overlay (up to 2048px native!)
  let dataUrl: string | null = null
  if (driveRasterField) {
    const {
      rw: drw, rh: drh, pDieX0, pDieY0, pDieW, pDieH,
      totOcc, effDenom, sub1x: chSub, d1d3: chMid, d4Plus: chD4, d8Plus: chD8,
      lvtNum, lvtDen, cmpD4Frac, cmpRw, cmpRh, cmpX0, cmpY0, cmpW, cmpH, pixelUm,
    } = driveRasterField
    const satW = drw + 1
    const buildFloatSat = (src: Float32Array, clampOne: boolean): Float64Array => {
      const sat = new Float64Array(satW * (drh + 1))
      for (let ry = 0; ry < drh; ry++) {
        let acc = 0
        const srcRow = ry * drw
        const curRow = (ry + 1) * satW
        const prevRow = ry * satW
        for (let rx = 0; rx < drw; rx++) {
          const v = src[srcRow + rx]
          acc += clampOne ? (v > 1 ? 1 : v) : v
          sat[curRow + rx + 1] = sat[prevRow + rx + 1] + acc
        }
      }
      return sat
    }
    const satOcc = buildFloatSat(totOcc, true)
    const { halfW: occHalfW, halfH: occHalfH } = computePhysicalSatHalfPx(pDieW, pDieH, drw, drh, 24)
    const ratioHalfPx = pixelUm < 8.0 ? Math.min(3, Math.max(1, Math.floor(4.5 / Math.max(0.25, pixelUm)))) : 0
    const satDen = ratioHalfPx > 0 ? buildFloatSat(effDenom, false) : null
    const satSub = ratioHalfPx > 0 ? buildFloatSat(chSub, false) : null
    const satMid = ratioHalfPx > 0 ? buildFloatSat(chMid, false) : null
    const satD4 = ratioHalfPx > 0 ? buildFloatSat(chD4, false) : null
    const satD8 = (ratioHalfPx > 0 && hasD8Data) ? buildFloatSat(chD8, false) : null
    const satLvtN = (ratioHalfPx > 0 && lvtNum) ? buildFloatSat(lvtNum, false) : null
    const satLvtD = (ratioHalfPx > 0 && lvtDen) ? buildFloatSat(lvtDen, false) : null

    dataUrl = rasterizeMaskedDieToDataUrl(
      { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw: drw, rh: drh, maskBuf: totOcc },
      (rx, ry, nx, ny, wx, wy, cov, cellCov) => {
        let localUtil: number
        if (occHalfW === 0 && occHalfH === 0) {
          localUtil = Math.min(1, cov)
        } else {
          const oy0 = Math.max(0, ry - occHalfH)
          const oy1 = Math.min(drh - 1, ry + occHalfH)
          const ox0 = Math.max(0, rx - occHalfW)
          const ox1 = Math.min(drw - 1, rx + occHalfW)
          const sumO = satOcc[(oy1 + 1) * satW + ox1 + 1] - satOcc[oy0 * satW + ox1 + 1] - satOcc[(oy1 + 1) * satW + ox0] + satOcc[oy0 * satW + ox0]
          localUtil = Math.min(1, sumO / ((ox1 - ox0 + 1) * (oy1 - oy0 + 1)))
        }

        let sv = 0, mv = 0, hv = 0, d8v = 0
        let lv: number | null = null
        if (ratioHalfPx > 0 && satDen && satSub && satMid && satD4) {
          const sy0 = Math.max(0, ry - ratioHalfPx)
          const sy1 = Math.min(drh - 1, ry + ratioHalfPx)
          const sx0 = Math.max(0, rx - ratioHalfPx)
          const sx1 = Math.min(drw - 1, rx + ratioHalfPx)
          const c11 = (sy1 + 1) * satW + sx1 + 1
          const c01 = sy0 * satW + sx1 + 1
          const c10 = (sy1 + 1) * satW + sx0
          const c00 = sy0 * satW + sx0
          const den = satDen[c11] - satDen[c01] - satDen[c10] + satDen[c00]
          if (den <= 1e-6) return null
          const inv = 1 / den
          sv = Math.max(0, Math.min(1, (satSub[c11] - satSub[c01] - satSub[c10] + satSub[c00]) * inv))
          mv = Math.max(0, Math.min(1, (satMid[c11] - satMid[c01] - satMid[c10] + satMid[c00]) * inv))
          hv = Math.max(0, Math.min(1, (satD4[c11] - satD4[c01] - satD4[c10] + satD4[c00]) * inv))
          d8v = satD8 ? Math.max(0, Math.min(hv, (satD8[c11] - satD8[c01] - satD8[c10] + satD8[c00]) * inv)) : 0
          if (satLvtN && satLvtD) {
            const ld = satLvtD[c11] - satLvtD[c01] - satLvtD[c10] + satLvtD[c00]
            lv = ld > 1e-6 ? Math.max(0, Math.min(1, (satLvtN[c11] - satLvtN[c01] - satLvtN[c10] + satLvtN[c00]) / ld)) : 0
          }
        } else {
          const ri = ry * drw + rx
          const den = effDenom[ri]
          if (den <= 1e-6) return null
          const inv = 1 / den
          sv = Math.max(0, Math.min(1, chSub[ri] * inv))
          mv = Math.max(0, Math.min(1, chMid[ri] * inv))
          hv = Math.max(0, Math.min(1, chD4[ri] * inv))
          d8v = hasD8Data ? Math.max(0, Math.min(hv, chD8[ri] * inv)) : 0
          if (lvtNum && lvtDen) {
            lv = lvtDen[ri] > 1e-6 ? Math.max(0, Math.min(1, lvtNum[ri] / lvtDen[ri])) : 0
          }
        }
        if (lv === null) {
          const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
          const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
          lv = hasDefLvt
            ? Math.min(1, sampleCoarseBilinear(rawVtLvt, g, nx, ny, coarseDensityRef, 100) + sampleCoarseBilinear(rawVtLvtLlp, g, nx, ny, coarseDensityRef, 100))
            : (lvtBins ? lvtBins[by * cols + bx] : null)
        }
        let dd: number | null = null
        if (hasDeltaData) {
          if (cmpD4Frac) {
            const crx = Math.max(0, Math.min(cmpRw - 1, Math.floor(((wx - cmpX0) / cmpW) * cmpRw)))
            const cry = Math.max(0, Math.min(cmpRh - 1, Math.floor(((wy - cmpY0) / cmpH) * cmpRh)))
            dd = (hv - cmpD4Frac[cry * cmpRw + crx]) * 100
          } else if (cmpRawD4) {
            dd = (hv - sampleCoarseBilinear(cmpRawD4, cg, nx, ny, cmpDensityRef, 100)) * 100
          }
        }
        const mx = estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)
        return mapDrivePixelToRgba(sv, mv, hv, d8v, mx, lv, dd, localUtil, cellCov, focusBucket, minPct, scale)
      },
    )
  } else if (hasDefDriveGrid && cellPackRaster) {
    const { buf, rw, rh, x0: pDieX0, y0: pDieY0, w: pDieW, h: pDieH } = cellPackRaster
    // Compute pixel-level localUtil via physical SAT instead of coarse 50 µm utilGrid[bi]!
    const satW = rw + 1
    const satOcc = new Float64Array(satW * (rh + 1))
    for (let ry = 0; ry < rh; ry++) {
      let acc = 0
      const srcRow = ry * rw
      const curRow = (ry + 1) * satW
      const prevRow = ry * satW
      for (let rx = 0; rx < rw; rx++) {
        const v = buf[srcRow + rx]
        acc += v > 1 ? 1 : v
        satOcc[curRow + rx + 1] = satOcc[prevRow + rx + 1] + acc
      }
    }
    const { halfW: occHalfW, halfH: occHalfH } = computePhysicalSatHalfPx(pDieW, pDieH, rw, rh, 24)
    dataUrl = rasterizeMaskedDieToDataUrl(
      { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: buf },
      (rx, ry, nx, ny, _wx, _wy, cov, cellCov) => {
        let sv = sampleCoarseBilinear(rawSub1x, g, nx, ny, coarseDensityRef, 100)
        let mv = sampleCoarseBilinear(rawD1d3, g, nx, ny, coarseDensityRef, 100)
        const hv = Math.max(0, Math.min(1, sampleCoarseBilinear(rawD4Plus, g, nx, ny, coarseDensityRef, 100)))
        if (useLogicOnly && rawD4All) {
          const nonH = sv + mv
          const rem = Math.max(0, 1 - hv)
          if (nonH > 1e-4) {
            const k = rem / nonH
            sv *= k
            mv *= k
          }
        }
        const d8v = hasD8Data ? Math.min(hv, Math.max(0, sampleCoarseBilinear(rawD8Plus, g, nx, ny, coarseDensityRef, 100))) : 0
        const rawMx = hasExactMeanX ? sampleCoarseBilinear(rawMeanX10, g, nx, ny, coarseDensityRef, 10) : 0
        const mx = rawMx > 0.1 ? rawMx : estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)
        let localUtil: number
        if (occHalfW === 0 && occHalfH === 0) {
          localUtil = Math.min(1, cov)
        } else {
          const oy0 = Math.max(0, ry - occHalfH)
          const oy1 = Math.min(rh - 1, ry + occHalfH)
          const ox0 = Math.max(0, rx - occHalfW)
          const ox1 = Math.min(rw - 1, rx + occHalfW)
          const sumO = satOcc[(oy1 + 1) * satW + ox1 + 1] - satOcc[oy0 * satW + ox1 + 1] - satOcc[(oy1 + 1) * satW + ox0] + satOcc[oy0 * satW + ox0]
          localUtil = Math.min(1, sumO / ((ox1 - ox0 + 1) * (oy1 - oy0 + 1)))
        }
        const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
        const bi = by * cols + bx
        const lv = hasDefLvt
          ? Math.min(1, sampleCoarseBilinear(rawVtLvt, g, nx, ny, coarseDensityRef, 100) + sampleCoarseBilinear(rawVtLvtLlp, g, nx, ny, coarseDensityRef, 100))
          : (lvtBins ? lvtBins[bi] : null)
        const dd = hasDeltaData && cmpRawD4
          ? (hv - sampleCoarseBilinear(cmpRawD4, cg, nx, ny, cmpDensityRef, 100)) * 100
          : null
        return mapDrivePixelToRgba(sv, mv, hv, d8v, mx, lv, dd, localUtil, cellCov, focusBucket, minPct, scale)
      },
    )
  } else if (csvHighRes) {
    const { rw, rh, pDieX0, pDieY0, pDieW, pDieH, totBuf, satW, satTot, satS, satM, satH, satD8, satX, halfW, halfH } = csvHighRes
    dataUrl = rasterizeMaskedDieToDataUrl(
      { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: totBuf },
      (rx, ry, nx, ny, _wx, _wy, _cov, cellCov) => {
        const sy0 = Math.max(0, ry - halfH)
        const sy1 = Math.min(rh - 1, ry + halfH)
        const satRow0 = sy0 * satW
        const satRow1 = (sy1 + 1) * satW
        const sx0 = Math.max(0, rx - halfW)
        const sx1 = Math.min(rw - 1, rx + halfW)
        const sumT = satTot[satRow1 + sx1 + 1] - satTot[satRow0 + sx1 + 1] - satTot[satRow1 + sx0] + satTot[satRow0 + sx0]
        if (sumT <= 1e-6) return null
        const invT = 1 / sumT
        const sv = Math.max(0, Math.min(1, (satS[satRow1 + sx1 + 1] - satS[satRow0 + sx1 + 1] - satS[satRow1 + sx0] + satS[satRow0 + sx0]) * invT))
        const mv = Math.max(0, Math.min(1, (satM[satRow1 + sx1 + 1] - satM[satRow0 + sx1 + 1] - satM[satRow1 + sx0] + satM[satRow0 + sx0]) * invT))
        const hv = Math.max(0, Math.min(1, (satH[satRow1 + sx1 + 1] - satH[satRow0 + sx1 + 1] - satH[satRow1 + sx0] + satH[satRow0 + sx0]) * invT))
        const d8v = Math.max(0, Math.min(hv, (satD8[satRow1 + sx1 + 1] - satD8[satRow0 + sx1 + 1] - satD8[satRow1 + sx0] + satD8[satRow0 + sx0]) * invT))
        const mx = Math.max(0.5, Math.min(32, (satX[satRow1 + sx1 + 1] - satX[satRow0 + sx1 + 1] - satX[satRow1 + sx0] + satX[satRow0 + sx0]) * invT))
        const localUtil = Math.min(1, sumT / ((sx1 - sx0 + 1) * (sy1 - sy0 + 1)))
        const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
        const bi = by * cols + bx
        const lv = lvtBins ? lvtBins[bi] : null
        return mapDrivePixelToRgba(sv, mv, hv, d8v, mx, lv, null, localUtil, cellCov, focusBucket, minPct, scale)
      },
    )
  } else {
    dataUrl = rasterizeUpsampledCoarseToDataUrl(cols, rows, (nx, ny, _bx, _by, bi) => {
      if (hasDefDriveGrid) {
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
        const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
        const ti = nearY * g + nearX
        const nearDens = hasCoarseDensity ? (Number(scene.density_grid[ti]) || 0) / 100 : 1
        const nearSum = ((Number(rawSub1x?.[ti]) || 0) + (Number(rawD1d3?.[ti]) || 0) + (Number(rawD4Plus?.[ti]) || 0)) / 100
        if (nearDens < 0.03 && nearSum < 0.01) return null
      }
      return mapDrivePixelToRgba(
        sub1xBins[bi],
        d1d3Bins[bi],
        d4PlusBins[bi],
        d8PlusBins[bi],
        meanXBins[bi],
        lvtBins ? lvtBins[bi] : null,
        deltaD4Bins ? deltaD4Bins[bi] : null,
        utilGrid[bi],
        1.0,
        focusBucket,
        minPct,
        scale,
      )
    })
  }
  if (!dataUrl) return null

  // Step 6: Per-module Drive × Power × LVT rankings & module Power lookup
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
    {
      lvtBins,
      ppaContext: opts.ppaContext ?? null,
      vtTargetLvtPct: opts.vtTargetLvtPct,
    },
  )

  const totalPowerMw = parsePositiveNum(metrics?.root?.power?.total_mw)
  const internalMw = parsePositiveNum(metrics?.root?.power?.internal_mw) ?? 0
  const switchingMw = parsePositiveNum(metrics?.root?.power?.switching_mw) ?? 0
  const leakagePowerMw = parsePositiveNum(metrics?.root?.power?.leakage_mw)
  const dynamicPowerMw = (internalMw + switchingMw) > 0
    ? Math.round((internalMw + switchingMw) * 100) / 100
    : (totalPowerMw !== null && leakagePowerMw !== null ? Math.max(0, Math.round((totalPowerMw - leakagePowerMw) * 100) / 100) : null)
  const hasPowerData = Boolean(totalPowerMw !== null || moduleRankings.some(m => m.powerMw !== null))

  const modulePowerByPath: Record<string, { mw: number; sharePct: number | null }> = {}
  if (metrics?.instances?.length) {
    const pwrIdx = helpers.buildCsvHierarchyIndex(
      metrics,
      inst => {
        const mw = parsePositiveNum(inst.power?.total_mw) ?? parsePositiveNum(inst.power?.logic_mw)
        return mw !== null ? Math.round(mw * 100) / 100 : null
      },
      null,
      modulePaths,
      scene.design_name,
    )
    for (const p of modulePaths) {
      const mw = pwrIdx.lookupStrict(p)
      if (mw !== null) {
        modulePowerByPath[p] = {
          mw,
          sharePct: totalPowerMw ? Math.round((mw / totalPowerMw) * 1000) / 10 : null,
        }
      }
    }
  }
  for (const m of moduleRankings) {
    if (m.powerMw !== null && !modulePowerByPath[m.path]) {
      modulePowerByPath[m.path] = { mw: m.powerMw, sharePct: m.powerSharePct }
    }
  }

  // Step 7: Extract real-density spatial hotspots Top-5
  const hotspots = sourceDetail === 'csv_root_uniform'
    ? []
    : extractDriveHotspots({
        scene, cols, rows, dieBbox: scene.die_bbox, binUmW, binUmH, focusBucket,
        sub1xBins, d1d3Bins, d4PlusBins,
        d8PlusBins: hasD8Data ? d8PlusBins : null,
        d4AreaDensityBins,
        powerLoadBins,
        meanXBins,
        lvtBins,
        deltaD4Bins,
        crossQuadBins: crossQuadGrid ?? null,
        utilBins: binUtil,
        meanD4Plus, meanD8Plus, meanSub1x, meanD1d3, meanDriveX, meanPowerLoad, scale,
        moduleIndexGrid, modulePaths, moduleBinsByPath, modulePowerByPath,
      })

  const meanSub1xPct = Math.round(meanSub1x * 100)
  const meanD1d3Pct = Math.round(meanD1d3 * 100)
  const meanD4PlusPct = Math.round(meanD4Plus * 100)
  const meanD8PlusPct = hasD8Data ? Math.round(meanD8Plus * 1000) / 10 : null
  const peakSub1xPct = Math.round(peakSub1x * 100)
  const peakD1d3Pct = Math.round(peakD1d3 * 100)
  const peakD4PlusPct = Math.round(peakD4Plus * 100)
  const peakD8PlusPct = hasD8Data ? Math.round(peakD8Plus * 100) : null
  const meanD4AreaDensityPct = Math.round(meanD4AreaDensity * 1000) / 10
  const peakD4AreaDensityPct = Math.round(peakD4AreaDensity * 100)
  const meanPowerLoadPct = Math.round(meanPowerLoad * 1000) / 10
  const peakPowerLoadPct = Math.round(peakPowerLoad * 100)
  const meanDriveXRounded = Math.round(meanDriveX * 100) / 100
  const peakDriveXRounded = Math.round(peakMeanX * 10) / 10
  const meanLvtPct = hasLvtData ? Math.round(meanLvt * 100) : null
  const meanDeltaD4Pct = deltaWeight > 0 ? Math.round((sumDeltaD4 / deltaWeight) * 10) / 10 : null
  const maxIncDeltaD4Pct = deltaWeight > 0 ? Math.round(maxIncDelta) : null
  const maxDecDeltaD4Pct = deltaWeight > 0 ? Math.round(maxDecDelta) : null

  const impactSorted = sortDriveModuleRankings(moduleRankings, 'impact')
  const top3NonOverlapping: DriveModuleRanking[] = []
  for (const m of impactSorted) {
    if (top3NonOverlapping.length >= 3) break
    if (top3NonOverlapping.some(prev => m.path.startsWith(`${prev.path}/`) || prev.path.startsWith(`${m.path}/`))) continue
    top3NonOverlapping.push(m)
  }
  const top3D4SharePct = top3NonOverlapping.length > 0
    ? Math.min(100, Math.round(top3NonOverlapping.reduce((acc, m) => acc + m.d4SharePct, 0)))
    : null

  let summaryLine = '뚜렷한 고구동 전력 밀집 구역 없음 (블록 전반 양호)'
  if (sourceDetail === 'csv_root_uniform') {
    summaryLine = '공간 분포 없음 — 블록 전체 평균만 표시 중'
  } else if (focusBucket === 'delta') {
    summaryLine = (maxIncDeltaD4Pct ?? 0) >= 5
      ? `이전 대비 D4+ 최대 +${maxIncDeltaD4Pct}%p 증가 · 핫스팟 ${hotspots.length}곳`
      : '이전 대비 뚜렷한 고구동 급증 구역 없음'
  } else if (focusBucket === 'lvt_x_drive') {
    summaryLine = crossCounts.bottleneck > 0
      ? `동적+누설 이중병목 ${crossCounts.bottleneck} bin · 버퍼/클럭 ${crossCounts.bufferClock} bin`
      : '고LVT + 고Drive 이중병목 구역 없음'
  } else if (hasClockSplit && !useLogicOnly && clockD4ImpactPct !== null && clockD4ImpactPct >= 4) {
    summaryLine = `전체 D4+ ${meanAllD4PlusPct}% 중 Clock 영향 ~${clockD4ImpactPct}%p (Logic ${meanLogicD4PlusPct}%)`
  } else if (top3D4SharePct !== null && top3D4SharePct >= 35 && top3NonOverlapping[0]) {
    summaryLine = `고구동 실면적의 ${top3D4SharePct}%가 상위 ${top3NonOverlapping.length}개 모듈에 집중 (1위 ${top3NonOverlapping[0].shortName})`
  } else if (hotspots.length > 0) {
    const h0 = hotspots[0]
    summaryLine = `1위 ${h0.modulePath ? shortModuleName(h0.modulePath) : '구역'} · ${h0.scoreLabel} (셀 ${h0.cellUtilPct}% × D4+ ${h0.d4PlusPct}%)`
  }

  const { dynamicTicks, meanMarkerPct } = buildDynamicTicksAndMeanMarker(
    focusBucket,
    scale,
    meanSub1x,
    meanD1d3,
    meanD4Plus,
    meanD8Plus,
    meanDriveX,
    meanPowerLoad,
  )

  const activeGrid = focusBucket === 'all'
    ? powerLoadBins
    : focusBucket === 'sub1x'
      ? sub1xBins
      : focusBucket === 'd1_d3'
        ? d1d3Bins
        : focusBucket === 'd8_plus'
          ? d8PlusBins
          : d4PlusBins
  const activePeakPct = focusBucket === 'all'
    ? peakD4AreaDensityPct
    : focusBucket === 'sub1x'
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
  const activeMeanPct = focusBucket === 'all'
    ? Math.round(meanD4AreaDensityPct)
    : focusBucket === 'sub1x'
      ? meanSub1xPct
      : focusBucket === 'd1_d3'
        ? meanD1d3Pct
        : focusBucket === 'd8_plus'
          ? Math.round(meanD8Plus * 100)
          : meanD4PlusPct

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
      ...(hasD8Data ? { d8PlusGrid: d8PlusBins } : {}),
      utilGrid,
      d4AreaDensityGrid: d4AreaDensityBins,
      powerLoadGrid: powerLoadBins,
      meanXGrid: meanXBins,
      ...(lvtBins ? { lvtGrid: lvtBins } : {}),
      ...(deltaD4Bins ? { deltaD4Grid: deltaD4Bins } : {}),
      ...(crossQuadGrid ? { crossQuadGrid } : {}),
      meanSub1xPct,
      meanD1d3Pct,
      meanD4PlusPct,
      meanD8PlusPct,
      meanAllD4PlusPct,
      meanLogicD4PlusPct,
      clockD4ImpactPct,
      meanPowerLoadPct,
      peakPowerLoadPct,
      meanD4AreaDensityPct,
      peakD4AreaDensityPct,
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
      totalPowerMw: totalPowerMw !== null ? Math.round(totalPowerMw * 100) / 100 : null,
      dynamicPowerMw,
      leakagePowerMw: leakagePowerMw !== null ? Math.round(leakagePowerMw * 100) / 100 : null,
      top3D4SharePct,
      summaryLine,
      focusBucket,
      minPct,
      relativeScale,
      excludeClock: useLogicOnly,
      hasD8Data,
      hasExactMeanX,
      hasClockSplit,
      hasLvtData,
      hasDeltaData,
      hasPowerData,
      sourceDetail,
      ...(driveRasterPixelUm !== undefined ? { driveRasterPixelUm } : {}),
      activeScaleLo: focusBucket === 'all' ? scale.powerFloor : focusBucket === 'mean' ? scale.meanLowX : scale.singleLow,
      activeScaleHi: focusBucket === 'all' ? scale.powerCeiling : focusBucket === 'mean' ? scale.meanHighX : scale.singleHigh,
      dynamicTicks,
      meanMarkerPct,
      hotspots,
      moduleRankings,
      moduleIndexGrid,
      modulePaths,
      moduleBinsByPath,
      modulePowerByPath,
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
  const cellUtilPct = Math.round((drv.utilGrid?.[bi] ?? 1) * 100)
  const d4AreaDensityPct = Math.round((drv.d4AreaDensityGrid?.[bi] ?? hv) * 100)
  const powerLoadPct = Math.round((drv.powerLoadGrid?.[bi] ?? hv) * 100)
  const meanX = Math.round(drv.meanXGrid[bi] * 10) / 10
  const deltaFromMeanPct = d4Plus - drv.meanD4PlusPct
  const ratioToMean = Math.round((d4Plus / Math.max(1, drv.meanD4PlusPct)) * 10) / 10
  const lvtPct = drv.lvtGrid ? Math.round(drv.lvtGrid[bi] * 100) : null
  const crossQuadrant = (drv.crossQuadGrid ? drv.crossQuadGrid[bi] : 0) as 0 | 1 | 2 | 3 | 4
  const deltaD4Pct = drv.deltaD4Grid ? Math.round(drv.deltaD4Grid[bi]) : null
  const mIdx = drv.moduleIndexGrid[bi]
  const modulePath = mIdx >= 0 ? drv.modulePaths[mIdx] : null
  const moduleTopBins = modulePath ? (drv.moduleBinsByPath[modulePath] || []) : []
  const modPwr = modulePath ? drv.modulePowerByPath[modulePath] : undefined
  const modulePowerMw = modPwr ? modPwr.mw : null
  const modulePowerSharePct = modPwr ? modPwr.sharePct : null

  let reasonLabel = '표준 저전력 구동 구간'
  let actionHint = '특이 고구동 밀집 없음'
  if (drv.sourceDetail === 'csv_root_uniform') {
    reasonLabel = '블록 전체 평균 표시 중 (공간 분포 없음)'
    actionHint = 'DEF Drive 재추출 또는 계층 CSV 연결 시 구역별 전력 밀도 표시'
  } else if (cellUtilPct < 15 && d4Plus >= 20) {
    reasonLabel = `저밀도 채널 (셀 ${cellUtilPct}% · D4+ 비율만 높음)`
    actionHint = '실제 고구동 실면적은 작음 — 장거리 버퍼 통과 구간 추정'
  } else if (crossQuadrant === 4) {
    reasonLabel = '동적+누설 이중병목 (고LVT + 고Drive)'
    actionHint = '타이밍·전력 동시 집중 — 배치 거리 단축 및 셀 분산 검토'
  } else if (d8Plus !== null && d8Plus >= 8 && cellUtilPct >= 20) {
    reasonLabel = `초고구동 IR·전력 집중 (D8+ ${d8Plus}% · 셀 ${cellUtilPct}%)`
    actionHint = '피크 전류 집중 구역 — PG/IR 및 고팬아웃 버퍼링 점검'
  } else if (d4AreaDensityPct >= 18) {
    reasonLabel = `고구동 전력 밀집 (실밀도 ${d4AreaDensityPct}% = 셀 ${cellUtilPct}% × D4+ ${d4Plus}%)`
    actionHint = '단위 면적당 고구동 셀 밀집 — 다운사이징·전력망 최우선 점검'
  } else if (crossQuadrant === 3) {
    reasonLabel = '장거리 버퍼 · 클럭 스파인 (저LVT + 고Drive)'
    actionHint = 'Clock 제외 토글로 순수 로직 버퍼 여부 확인'
  } else if (crossQuadrant === 2) {
    reasonLabel = 'LVT 누설 우세 (고LVT + 저Drive)'
    actionHint = 'Drive보다 누설(LVT) 비중이 큰 구역'
  } else if (sub1x >= 20) {
    reasonLabel = '저구동(Sub-1x) 저전력 구간'
    actionHint = '전력 부담 낮음 — Slew/Transition 여유만 확인'
  }

  return {
    sub1x,
    d1d3,
    d4Plus,
    d4ToD7,
    d8Plus,
    cellUtilPct,
    d4AreaDensityPct,
    powerLoadPct,
    meanX,
    deltaFromMeanPct,
    ratioToMean,
    lvtPct,
    crossQuadrant,
    deltaD4Pct,
    modulePath,
    modulePowerMw,
    modulePowerSharePct,
    moduleTopBins,
    reasonLabel,
    actionHint,
    xUm,
    yUm,
  }
}
