/**
 * Drive-Strength Heatmap Types, Color Ramps, Legend Metadata, Dynamic Scaling,
 * and Pixel-to-RGBA Shading Specification.
 */

import type { CellPackStore } from '../cellPack'
import type { HeatmapCellScope } from '../densityMap'
import type { FloorplanMetricsData, FloorplanPpaContext, FloorplanScene } from '../floorplanApi'
import {
  DRIVE_BIN_WEIGHTS,
  DRIVE_D1_D3_BIN_KEYS,
  DRIVE_D4_PLUS_BIN_KEYS,
  DRIVE_D8_PLUS_BIN_KEYS,
  DRIVE_SUB1X_BIN_KEYS,
  normalizeHierPath,
  sampleColorRamp,
  sumDriveBinsPct,
} from '../heatmapRasterCommon'
import i18n from '@/lib/i18n'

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
    get label() { return i18n.t('고전력·고구동') },
    get shortLabel() { return i18n.t('전력집중') },
    get desc() { return i18n.t('실제 Power와 고구동(D4+)이 동시 집중 — 다운사이징·배치 단축 최우선 대상') },
    tone: 'hot',
  },
  bottleneck: {
    get label() { return i18n.t('이중병목') },
    get shortLabel() { return i18n.t('이중병목') },
    get desc() { return i18n.t('고LVT(누설) + 고Drive(동적) 중복 — 타이밍 경로 단축·셀 분산 검토') },
    tone: 'hot',
  },
  em_ir: {
    get label() { return i18n.t('IR·D8+주의') },
    shortLabel: 'IR·D8+',
    get desc() { return i18n.t('초고구동(≥8x) 밀집 — 피크 전류·IR-drop·고팬아웃 버퍼 점검') },
    tone: 'hot',
  },
  regression: {
    get label() { return i18n.t('업사이즈↑') },
    get shortLabel() { return i18n.t('급증↑') },
    get desc() { return i18n.t('기준 대비 전력·고구동 급증 — 이전 단계 대비 타이밍/배치 변화 점검') },
    tone: 'hot',
  },
  buffer_clock: {
    get label() { return i18n.t('버퍼·클럭') },
    get shortLabel() { return i18n.t('버퍼·클럭') },
    get desc() { return i18n.t('저LVT + 고Drive — 장거리 배선 버퍼 또는 클럭 스파인 가능성 (Clock 제외로 확인)') },
    tone: 'warn',
  },
  low_toggle: {
    get label() { return i18n.t('저토글(여유)') },
    get shortLabel() { return i18n.t('저토글') },
    get desc() { return i18n.t('고구동 셀은 많으나 실제 Power 비중 낮음 — 스위칭 적어 최적화 후순위') },
    tone: 'info',
  },
  leak_or_toggle: {
    get label() { return i18n.t('토글·누설') },
    get shortLabel() { return i18n.t('토글·누설') },
    get desc() { return i18n.t('Drive 비중은 낮으나 실제 Power 높음 — 클럭/토글율·LVT 누설 쪽 점검') },
    tone: 'warn',
  },
  normal: {
    get label() { return i18n.t('정상') },
    get shortLabel() { return i18n.t('정상') },
    get desc() { return i18n.t('특이 과구동·전력 이상 없음') },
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
  cellScope?: HeatmapCellScope
}

/** Thermal infrared ramp for default High-Drive Power-Load view (transparent low-drive -> warm amber -> hot crimson). */
export const DRIVE_POWER_THERMAL_STOPS: [number, number, number, number][] = [
  [0.0, 254, 240, 138],
  [0.24, 250, 204, 21],
  [0.50, 249, 115, 22],
  [0.76, 220, 38, 38],
  [1.0, 136, 19, 55],
]

/** Hot D4+ high-drive ramp (yellow -> amber -> orange -> red -> crimson). */
export const DRIVE_HIGH_STOPS: [number, number, number, number][] = [
  [0.0, 253, 224, 71],
  [0.20, 250, 204, 21],
  [0.44, 245, 158, 11],
  [0.66, 249, 115, 22],
  [0.85, 239, 68, 68],
  [1.0, 185, 28, 28],
]

/** Ultra-high D8+ crimson-magenta ramp for EM/IR/power hotspots. */
export const DRIVE_D8_STOPS: [number, number, number, number][] = [
  [0.0, 253, 186, 116],
  [0.28, 249, 115, 22],
  [0.56, 239, 68, 68],
  [0.80, 190, 18, 60],
  [1.0, 134, 25, 143],
]

/** Weighted Mean Drive X perceptual ramp (Sub-1x cool teal -> 1.8x sky -> 2.8x yellow -> 4x+ crimson). */
export const DRIVE_MEAN_X_STOPS: [number, number, number, number][] = [
  [0.0, 13, 148, 136],
  [0.22, 56, 189, 248],
  [0.44, 250, 204, 21],
  [0.68, 249, 115, 22],
  [0.86, 239, 68, 68],
  [1.0, 153, 27, 27],
]

/** Focused Sub-1x (<D1) emerald-teal ramp. */
export const DRIVE_SUB1X_FOCUS_STOPS: [number, number, number, number][] = [
  [0.0, 167, 243, 208],
  [0.28, 52, 211, 153],
  [0.55, 16, 185, 129],
  [0.80, 5, 150, 105],
  [1.0, 4, 120, 87],
]

/** Focused D1~D3 standard-drive sky-blue-indigo ramp. */
export const DRIVE_D1_D3_FOCUS_STOPS: [number, number, number, number][] = [
  [0.0, 186, 230, 253],
  [0.28, 56, 189, 248],
  [0.58, 59, 130, 246],
  [0.80, 37, 99, 235],
  [1.0, 29, 78, 216],
]

/** Diverging Step/Version Drive Delta ramp (-20%p blue -> 0 neutral -> +20%p red). */
export const DRIVE_DELTA_STOPS: [number, number, number, number][] = [
  [0.0, 29, 78, 216],
  [0.28, 56, 189, 248],
  [0.50, 226, 232, 240],
  [0.72, 251, 146, 60],
  [1.0, 220, 38, 38],
]

/** 2x2 Timing Stress (LVT x Drive) Quadrant Palette. */
export const DRIVE_CROSS_QUADRANTS = [
  {
    id: 4 as const,
    get short() { return i18n.t('이중병목') },
    get label() { return i18n.t('고LVT + 고Drive') },
    get desc() { return i18n.t('동적+누설 전력 · 타이밍 병목') },
    color: '#e11d48',
    rgb: [225, 29, 72] as const,
  },
  {
    id: 3 as const,
    get short() { return i18n.t('버퍼·클럭') },
    get label() { return i18n.t('저LVT + 고Drive') },
    get desc() { return i18n.t('장거리 배선 버퍼 · 클럭 스파인') },
    color: '#f59e0b',
    rgb: [245, 158, 11] as const,
  },
  {
    id: 2 as const,
    get short() { return i18n.t('LVT 의존') },
    get label() { return i18n.t('고LVT + 저Drive') },
    get desc() { return i18n.t('누설 우세 · Upsize 여지') },
    color: '#7c3aed',
    rgb: [124, 58, 237] as const,
  },
  {
    id: 1 as const,
    get short() { return i18n.t('정상') },
    get label() { return i18n.t('저LVT + 저Drive') },
    get desc() { return i18n.t('여유 구역 (배경 투명)') },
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
    get label() { return i18n.t('전력밀도') },
    get shortLabel() { return i18n.t('고구동 전력밀도') },
    get filterLabel() { return i18n.t('밀도 필터') },
    get ticks() { return [i18n.t('저구동(투명)'), '6%', '14%', '22%', '32%+'] },
    gradientCss: 'linear-gradient(90deg, rgba(254,240,138,0.18) 0%, #fef08a 14%, #facc15 34%, #f97316 58%, #dc2626 80%, #881337 100%)',
    stops: DRIVE_POWER_THERMAL_STOPS,
    thresholds: [0, 10, 18, 28],
    defaultHotspotPct: 16,
    get hotspotPrefix() { return i18n.t('고밀도') },
    get peakLabel() { return i18n.t('D4+ 밀도 최대') },
    unit: '%',
  },
  mean: {
    bucket: 'mean',
    get label() { return i18n.t('평균 X') },
    get shortLabel() { return i18n.t('Drive · 평균 X') },
    get filterLabel() { return i18n.t('최소 구동력') },
    ticks: ['0.8x', '1.8x', '2.8x', '3.8x', '5.0x+'],
    gradientCss: 'linear-gradient(90deg, #0d9488 0%, #38bdf8 22%, #facc15 44%, #f97316 68%, #ef4444 86%, #991b1b 100%)',
    stops: DRIVE_MEAN_X_STOPS,
    thresholds: [0, 20, 30, 40],
    defaultHotspotPct: 30,
    get hotspotPrefix() { return i18n.t('평균') },
    get peakLabel() { return i18n.t('최대 구동력') },
    unit: 'x',
  },
  sub1x: {
    bucket: 'sub1x',
    label: 'Sub-1x',
    shortLabel: 'Drive · Sub-1x',
    get filterLabel() { return i18n.t('Sub-1x 필터') },
    ticks: ['0%', '10%', '20%', '30%', '45%+'],
    gradientCss: 'linear-gradient(90deg, #a7f3d0 0%, #34d399 28%, #10b981 55%, #059669 80%, #047857 100%)',
    stops: DRIVE_SUB1X_FOCUS_STOPS,
    thresholds: [0, 10, 20, 35],
    defaultHotspotPct: 20,
    hotspotPrefix: 'Sub-1x',
    get peakLabel() { return i18n.t('Sub-1x 최대') },
    unit: '%',
  },
  d1_d3: {
    bucket: 'd1_d3',
    label: 'D1~D3',
    shortLabel: 'Drive · D1~D3',
    get filterLabel() { return i18n.t('D1~D3 필터') },
    ticks: ['20%', '40%', '60%', '80%', '95%+'],
    gradientCss: 'linear-gradient(90deg, #bae6fd 0%, #38bdf8 28%, #3b82f6 58%, #2563eb 80%, #1d4ed8 100%)',
    stops: DRIVE_D1_D3_FOCUS_STOPS,
    thresholds: [0, 50, 70, 85],
    defaultHotspotPct: 70,
    hotspotPrefix: 'D1~D3',
    get peakLabel() { return i18n.t('D1~D3 최대') },
    unit: '%',
  },
  d4_plus: {
    bucket: 'd4_plus',
    get label() { return i18n.t('D4+비율') },
    get shortLabel() { return i18n.t('Drive · D4+ 비율') },
    get filterLabel() { return i18n.t('D4+ 필터') },
    ticks: ['0%', '15%', '25%', '40%', '55%+'],
    gradientCss: 'linear-gradient(90deg, #fde047 0%, #facc15 20%, #f59e0b 44%, #f97316 66%, #ef4444 85%, #b91c1c 100%)',
    stops: DRIVE_HIGH_STOPS,
    thresholds: [0, 15, 25, 40],
    defaultHotspotPct: 25,
    hotspotPrefix: 'D4+',
    get peakLabel() { return i18n.t('D4+ 최대') },
    unit: '%',
  },
  d8_plus: {
    bucket: 'd8_plus',
    get label() { return i18n.t('D8+초고') },
    get shortLabel() { return i18n.t('Drive · D8+ 초고구동') },
    get filterLabel() { return i18n.t('D8+ 필터') },
    ticks: ['0%', '5%', '10%', '18%', '25%+'],
    gradientCss: 'linear-gradient(90deg, #fdba74 0%, #f97316 28%, #ef4444 56%, #be123c 80%, #86198f 100%)',
    stops: DRIVE_D8_STOPS,
    thresholds: [0, 5, 10, 20],
    defaultHotspotPct: 10,
    hotspotPrefix: 'D8+',
    get peakLabel() { return i18n.t('D8+ 최대') },
    unit: '%',
  },
  lvt_x_drive: {
    bucket: 'lvt_x_drive',
    label: 'LVT×Drv',
    get shortLabel() { return i18n.t('LVT × Drive 스트레스') },
    get filterLabel() { return i18n.t('구간 필터') },
    get ticks() { return [i18n.t('정상'), 'LVT↑', 'Drive↑', i18n.t('병목(둘다↑)')] },
    gradientCss: 'linear-gradient(90deg, #0d9488 0%, #7c3aed 33%, #f59e0b 66%, #e11d48 100%)',
    stops: DRIVE_D8_STOPS,
    thresholds: [0, 1, 2],
    defaultHotspotPct: 1,
    get hotspotPrefix() { return i18n.t('병목') },
    get peakLabel() { return i18n.t('병목 bin') },
    unit: 'quad',
  },
  delta: {
    bucket: 'delta',
    get label() { return i18n.t('Δ 비교') },
    get shortLabel() { return i18n.t('Drive Δ (D4+ 변화)') },
    get filterLabel() { return i18n.t('변화 필터') },
    ticks: ['-20%p', '-10%p', '0', '+10%p', '+20%p'],
    gradientCss: 'linear-gradient(90deg, #1d4ed8 0%, #38bdf8 28%, #e2e8f0 50%, #fb923c 72%, #dc2626 100%)',
    stops: DRIVE_DELTA_STOPS,
    thresholds: [0, 5, 10, 15],
    defaultHotspotPct: 8,
    get hotspotPrefix() { return i18n.t('급증') },
    get peakLabel() { return i18n.t('최대 증가') },
    unit: '%p',
  },
}

export interface CsvDriveRichEntry {
  sub1x: number
  d1d3: number
  d4Plus: number
  d8Plus: number | null
  meanX: number
  topBins: [string, number][]
}

export interface DriveScaleParams {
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

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

export function shortModuleName(path: string): string {
  const clean = normalizeHierPath(path)
  const parts = clean.split('/')
  if (parts.length <= 2) return clean
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

export function parsePositiveNum(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

export function parseFiniteNum(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

export function extractCsvLvtPct(
  vth: Record<string, string | number | null | undefined> | null | undefined,
  parseFinitePctFn: (raw: unknown) => number | null,
): number | null {
  if (!vth) return null
  const reg = parseFinitePctFn(vth.vt_lvt_pct)
  const llp = parseFinitePctFn(vth.vt_lvt_llp_pct)
  if (reg === null && llp === null) return null
  return Math.round(Math.min(100, (reg ?? 0) + (llp ?? 0)) * 10) / 10
}

export function estimateMeanXFromFractions(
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

export function extractCsvDriveRich(
  drive: FloorplanMetricsData['root']['drive'] | null | undefined,
  parseFinitePctFn: (raw: unknown) => number | null,
): CsvDriveRichEntry | null {
  if (!drive) return null
  const s = parseFinitePctFn(drive.drv_sub1x_pct) ?? sumDriveBinsPct(drive.bins, DRIVE_SUB1X_BIN_KEYS, parseFinitePctFn)
  const m = parseFinitePctFn(drive.drv_d1_d3_pct) ?? sumDriveBinsPct(drive.bins, DRIVE_D1_D3_BIN_KEYS, parseFinitePctFn)
  const h = parseFinitePctFn(drive.drv_d4_plus_pct) ?? sumDriveBinsPct(drive.bins, DRIVE_D4_PLUS_BIN_KEYS, parseFinitePctFn)
  if (s === null && m === null && h === null) return null

  const sub1x = (s ?? 0) / 100
  const d1d3 = (m ?? 0) / 100
  const d4Plus = (h ?? 0) / 100
  const d8Pct = sumDriveBinsPct(drive.bins, DRIVE_D8_PLUS_BIN_KEYS, parseFinitePctFn)
  const d8Plus = d8Pct !== null ? Math.min(d4Plus, d8Pct / 100) : null

  const topBins: [string, number][] = []
  let binWeightSum = 0
  let binPctSum = 0
  if (drive.bins) {
    for (const [k, rawV] of Object.entries(drive.bins)) {
      const v = parseFinitePctFn(rawV)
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

export function computePercentile(values: number[], q: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))))
  return sorted[idx]
}

export function buildDynamicScaleParams(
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
): DriveScaleParams {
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

export function classifyCrossQuadrant(lvt: number, d4: number, lvtCut: number, driveCut: number): 1 | 2 | 3 | 4 {
  const highLvt = lvt >= lvtCut
  const highDrv = d4 >= driveCut
  if (highLvt && highDrv) return 4
  if (!highLvt && highDrv) return 3
  if (highLvt && !highDrv) return 2
  return 1
}

export function computeBinPowerLoad(util: number, d4Plus: number, d8Plus: number): number {
  const u = Math.max(0, Math.min(1, util))
  return Math.max(0, Math.min(1, u * (Math.max(0, d4Plus) + Math.max(0, d8Plus) * 0.85)))
}

export function mapDrivePixelToRgba(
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
  scale: DriveScaleParams,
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

  const load = computeBinPowerLoad(localUtil, d4Plus, d8Plus)
  const floor = minFrac > 0 ? minFrac : scale.powerFloor
  if (load + 1e-6 < floor) return [0, 0, 0, 0]
  const span = Math.max(0.10, scale.powerCeiling - scale.powerFloor)
  const t = Math.max(0, Math.min(1, (load - scale.powerFloor) / span))
  const [r, g, b] = sampleColorRamp(t, DRIVE_POWER_THERMAL_STOPS)
  const alpha = Math.round(cellCov * (0.28 + 0.66 * Math.pow(t, 0.62)) * 255)
  return [r, g, b, alpha]
}

export function buildDynamicTicksAndMeanMarker(
  focusBucket: DriveFocusBucket,
  scale: DriveScaleParams,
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
    const ticks = [i18n.t('저구동'), `${fl}%`, `${t2}%`, `${t3}%`, `${hi}%+`]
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
