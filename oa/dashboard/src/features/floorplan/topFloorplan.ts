import {
  DEF_TO_ICC2,
  macroWorldPolygon,
  offsetPolygonHalo,
  orientedSize,
  pointInPolygon,
  polygonArea,
  polygonsOverlap,
  type FloorplanScene,
  type MacroBox,
  type Orient,
  type PinMarker,
} from './floorplanApi'

export const TOP_IO_INST = '__TOP_IO__'

export type TopBusProtocol = 'AHB' | 'AXI' | 'APB' | 'CLK' | 'IRQ' | 'DATA' | 'CTRL' | 'OTHER'

export const TOP_BUS_PROTOCOLS: TopBusProtocol[] = ['AHB', 'AXI', 'APB', 'DATA', 'CLK', 'IRQ', 'CTRL', 'OTHER']

export const TOP_BUS_PROTOCOL_COLORS: Record<TopBusProtocol, string> = {
  AHB: '#2563eb',
  AXI: '#9333ea',
  APB: '#0891b2',
  DATA: '#16a34a',
  CLK: '#d97706',
  IRQ: '#dc2626',
  CTRL: '#4f46e5',
  OTHER: '#64748b',
}

/**
 * Per-bus review colours. Buses are coloured individually (not by protocol) so every run stays
 * distinguishable; see `assignDistinctTopBusColors`. Eight hues in a fixed order, validated for
 * colour-vision deficiency and contrast on the light canvas (blue, orange, aqua, yellow, magenta,
 * green, violet, red). The second eight are the same hues a clear step deeper, used only where
 * one block already carries all eight.
 */
export const TOP_BUS_PALETTE = [
  '#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647',
  '#034c95', '#ae4708', '#077d64', '#ad770a', '#b14e78', '#03520b', '#400ca3', '#a9021b',
]
const TOP_BUS_BASE_HUES = 8

/** Dark-canvas steps of the same slots (the deeper second eight turn lighter there). */
const TOP_BUS_DARK_PALETTE = [
  '#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263',
  '#86bdff', '#ffa985', '#5ed7b7', '#fec068', '#fe96ba', '#5fdc61', '#c6bffe', '#feaaa6',
]
const TOP_BUS_DARK_OF = new Map(TOP_BUS_PALETTE.map((c, i) => [c, TOP_BUS_DARK_PALETTE[i]] as const))

/** Colour a bus is drawn in: its palette colour, stepped for the dark canvas. */
export function topBusDisplayColor(color: string, isDark: boolean): string {
  return isDark ? TOP_BUS_DARK_OF.get(color.toLowerCase()) ?? color : color
}

/** Readable gap between neighbouring bus tracks (µm), shared by the router and port spreading. */
export function topBusTrackGapUm(dieW: number, dieH: number): number {
  return Math.max(8, Math.max(100, Math.min(dieW, dieH)) * 0.01)
}

/** Colour for palette slot `idx` (slots repeat past the sixteen). */
export function topBusColorAt(idx: number): string {
  return TOP_BUS_PALETTE[((idx % TOP_BUS_PALETTE.length) + TOP_BUS_PALETTE.length) % TOP_BUS_PALETTE.length]
}

/**
 * Greedy per-bus colouring: buses sharing an endpoint block (TOP IO included) never share a
 * colour while the block has at most sixteen buses (the deeper second eight only once a block
 * holds all eight hues); otherwise the least-used colour is taken, so small designs get one
 * colour per bus in palette order. Widest buses pick first.
 */
export function assignDistinctTopBusColors(
  links: Pick<TopBusLink, 'id' | 'src_inst' | 'dst_inst' | 'bit_width'>[],
): Map<string, string> {
  const order = links.map((l, i) => ({ l, i }))
  order.sort((a, b) => (b.l.bit_width || 0) - (a.l.bit_width || 0) || a.i - b.i)
  const slotByInst = new Map<string, Set<number>>()
  const usage = new Array<number>(TOP_BUS_PALETTE.length).fill(0)
  const out = new Map<string, string>()
  const leastUsed = (from: number, to: number, forbidden: Set<number>) => {
    let chosen = -1
    for (let s = from; s < to; s++) {
      if (forbidden.has(s)) continue
      if (chosen < 0 || usage[s] < usage[chosen]) chosen = s
    }
    return chosen
  }
  for (const { l } of order) {
    const forbidden = new Set<number>([
      ...(slotByInst.get(l.src_inst) ?? []),
      ...(slotByInst.get(l.dst_inst) ?? []),
    ])
    let chosen = leastUsed(0, TOP_BUS_BASE_HUES, forbidden)
    if (chosen < 0) chosen = leastUsed(TOP_BUS_BASE_HUES, TOP_BUS_PALETTE.length, forbidden)
    if (chosen < 0) chosen = leastUsed(0, TOP_BUS_PALETTE.length, new Set())
    usage[chosen]++
    for (const inst of [l.src_inst, l.dst_inst]) {
      const set = slotByInst.get(inst)
      if (set) set.add(chosen)
      else slotByInst.set(inst, new Set([chosen]))
    }
    out.set(l.id, topBusColorAt(chosen))
  }
  return out
}

export const TOP_SUBBLOCK_PALETTE = [
  '#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#ec4899',
  '#06b6d4', '#6366f1', '#84cc16', '#f97316', '#14b8a6',
]

export interface TopBusLink {
  id: string
  bus_name: string
  protocol: TopBusProtocol
  src_inst: string
  dst_inst: string
  bit_width: number
  src_local_xy?: [number, number] | null
  dst_local_xy?: [number, number] | null
  src_span?: [number, number, number, number] | null
  dst_span?: [number, number, number, number] | null
  src_side?: 'L' | 'R' | 'B' | 'T' | null
  dst_side?: 'L' | 'R' | 'B' | 'T' | null
  src_pins?: string[]
  dst_pins?: string[]
  /** `corporate`: VWP TopBusResolver (사내 구현) 결과. `manual`/`csv`: 사용자가 직접 입력. */
  source: 'corporate' | 'manual' | 'csv'
  /** Kept for stored plans; the canvas colours buses with `assignDistinctTopBusColors` instead. */
  color?: string | null
  note?: string
}

export interface TopSubblockEntry {
  id: string
  inst_name: string
  master: string
  kind: 'subblock' | 'macro'
  mode: 'blackbox' | 'real_db'
  llx: number
  lly: number
  width: number
  height: number
  orient: Orient
  halo_um: [number, number, number, number]
  core_margin_um: number
  polygon?: [number, number][] | null
  color: string
  locked: boolean
  bound_block_id?: string | null
  bound_block_name?: string | null
  bound_fp_version_id?: string | null
  bound_fp_ver?: string | null
  bound_area_upload_id?: string | null
  orig_db_width?: number | null
  orig_db_height?: number | null
  est_std_area_um2: number
  est_macro_area_um2: number
  area_source: 'manual' | 'fp_db' | 'area_db'
  target_util_pct?: number | null
  custom_pins: PinMarker[]
  note?: string
}

export interface TopFloorplanPlan {
  id?: string
  entity_id?: string
  row_version?: number
  created_by?: string
  created_at?: string
  updated_at?: string
  base_fp_version_id?: string | null
  title: string
  note: string
  die_width_um: number
  die_height_um: number
  die_polygon?: [number, number][] | null
  target_util_pct: number
  subblocks: TopSubblockEntry[]
  bus_links: TopBusLink[]
  top_pins: PinMarker[]
}

export interface TopCatalogFpVersion {
  id: string
  block_id: string
  fp_ver: string
  step?: string | null
  design_stage?: string | null
  net_ver?: string | null
  revision?: string | null
  layout?: string | null
  eco_num?: string | null
  scope_kind: 'top' | 'subblock'
  design_name: string
  title: string
  stats: Record<string, number>
  updated_at?: string
}

export interface TopCatalogAreaUpload {
  id: string
  block_id: string
  version_id: string
  original_filename: string
  process_label: string
  design_stage?: string | null
  step?: string | null
  total_area?: number | null
  logic_area?: number | null
  sram_area?: number | null
  io_area?: number | null
  others_area?: number | null
  total_cells?: number | null
  sram_cells?: number | null
  gate_count?: number | null
  created_at?: string
}

export interface TopCatalogBlock {
  block_id: string
  block_name: string
  is_top: boolean
  fp_versions: TopCatalogFpVersion[]
  area_uploads: TopCatalogAreaUpload[]
}

export interface TopCatalogData {
  project_id: string
  project_name: string
  unit_area?: number | null
  blocks: TopCatalogBlock[]
  top_plans: TopFloorplanPlan[]
}

export interface TopSubblockBundle {
  fp_version_id: string
  block_id: string
  block_name: string
  fp_ver: string
  step?: string | null
  design_name: string
  die_bbox: [number, number, number, number]
  die_polygon: [number, number][]
  macros: MacroBox[]
  pins: PinMarker[]
  stats: Record<string, number>
  area_summary?: TopCatalogAreaUpload | null
}

export interface PlacedInternalMacro {
  macro: MacroBox
  /** Placed local LLX inside the sub-block [0..sb.width] */
  lx: number
  /** Placed local LLY inside the sub-block [0..sb.height] */
  ly: number
  /** Strictly fixed physical oriented width (µm) — never scaled or rotated */
  width: number
  /** Strictly fixed physical oriented height (µm) — never scaled or rotated */
  height: number
  /** Exact oriented macro outline polygon in sub-block local coords (preserves L/T/non-rect LEF polygons) */
  localPolygon: [number, number][]
  /** True when shifted away from original DB local coordinates */
  relocated: boolean
  /** True when the macro could not legally fit inside the resized boundary without overlap */
  overflow: boolean
}

export type InternalMacroLayoutMode = 'exact_db' | 'anchored' | 'packed' | 'tight_packed' | 'overflow'

export interface SubblockMacroLayoutResult {
  macros: PlacedInternalMacro[]
  totalCount: number
  relocatedCount: number
  overflowCount: number
  isExactDb: boolean
  mode: InternalMacroLayoutMode
  /** Largest single fixed-orientation macro width (µm) */
  minRequiredWidth: number
  /** Largest single fixed-orientation macro height (µm) */
  minRequiredHeight: number
}

export type UtilSeverity = 'empty' | 'low' | 'ok' | 'warn' | 'critical' | 'overflow'

export interface SubblockUtilMetrics {
  grossAreaUm2: number
  coreAreaUm2: number
  macroAreaUm2: number
  availStdAreaUm2: number
  stdAreaUm2: number
  stdUtilPct: number | null
  totalUtilPct: number | null
  origStdUtilPct: number | null
  deltaStdUtilPct: number | null
  areaRatioVsOrig: number | null
  severity: UtilSeverity
  statusLabel: string
}

export interface TopPlanCollisionReport {
  outOfBounds: string[]
  overlaps: { a: string; b: string }[]
  oobSet: Set<string>
  overlapSet: Set<string>
}

export type BusFacingStatus = 'aligned' | 'orthogonal' | 'detour' | 'unknown'

export interface ResolvedTopBusGeometry {
  link: TopBusLink
  srcWorld: [number, number]
  dstWorld: [number, number]
  srcSpanWorld: [[number, number], [number, number]] | null
  dstSpanWorld: [[number, number], [number, number]] | null
  srcWorldSide: 'L' | 'R' | 'B' | 'T' | null
  dstWorldSide: 'L' | 'R' | 'B' | 'T' | null
  /** The real port position when the drawn endpoint (`srcWorld`) was spread off it for readability. */
  srcPortWorld?: [number, number]
  dstPortWorld?: [number, number]
  manhattanUm: number
  euclideanUm: number
  facing: BusFacingStatus
  facingLabel: string
  color: string
}

export interface TopPlanSummaryMetrics {
  dieAreaUm2: number
  subblockGrossAreaUm2: number
  packingRatioPct: number
  freeChannelAreaUm2: number
  freeChannelPct: number
  totalStdAreaUm2: number
  totalMacroAreaUm2: number
  weightedStdUtilPct: number | null
  weightedTotalUtilPct: number | null
  totalBusCount: number
  totalBusBits: number
  totalBusManhattanUm: number
  detourBusCount: number
  overUtilBlockCount: number
}

// ---------------------------------------------------------------------------
// Coordinate & Polygon Geometry Helpers (Orientation + Proportional Resize)
// ---------------------------------------------------------------------------

export function transformLocalToWorld(
  u: number,
  v: number,
  width: number,
  height: number,
  orient: Orient,
  llx: number,
  lly: number,
): [number, number] {
  switch (orient) {
    case 'N': return [llx + u, lly + v]
    case 'S': return [llx + width - u, lly + height - v]
    case 'FN': return [llx + width - u, lly + v]
    case 'FS': return [llx + u, lly + height - v]
    case 'W': return [llx + height - v, lly + u]
    case 'E': return [llx + v, lly + width - u]
    case 'FW': return [llx + v, lly + u]
    case 'FE': return [llx + height - v, lly + width - u]
    default: return [llx + u, lly + v]
  }
}

export function transformWorldToLocal(
  wx: number,
  wy: number,
  width: number,
  height: number,
  orient: Orient,
  llx: number,
  lly: number,
): [number, number] {
  const dx = wx - llx
  const dy = wy - lly
  switch (orient) {
    case 'N': return [dx, dy]
    case 'S': return [width - dx, height - dy]
    case 'FN': return [width - dx, dy]
    case 'FS': return [dx, height - dy]
    case 'W': return [dy, height - dx]
    case 'E': return [width - dy, dx]
    case 'FW': return [dy, dx]
    case 'FE': return [width - dy, height - dx]
    default: return [dx, dy]
  }
}

export function mapLocalSideToWorld(side: 'L' | 'R' | 'B' | 'T', orient: Orient): 'L' | 'R' | 'B' | 'T' {
  const map: Record<Orient, Record<'L' | 'R' | 'B' | 'T', 'L' | 'R' | 'B' | 'T'>> = {
    N: { L: 'L', R: 'R', B: 'B', T: 'T' },
    S: { L: 'R', R: 'L', B: 'T', T: 'B' },
    FN: { L: 'R', R: 'L', B: 'B', T: 'T' },
    FS: { L: 'L', R: 'R', B: 'T', T: 'B' },
    W: { L: 'B', R: 'T', B: 'R', T: 'L' },
    E: { L: 'T', R: 'B', B: 'L', T: 'R' },
    FW: { L: 'B', R: 'T', B: 'L', T: 'R' },
    FE: { L: 'T', R: 'B', B: 'R', T: 'L' },
  }
  return map[orient]?.[side] ?? side
}

export function inferLocalSide(u: number, v: number, width: number, height: number): 'L' | 'R' | 'B' | 'T' {
  const dl = Math.abs(u)
  const dr = Math.abs(width - u)
  const db = Math.abs(v)
  const dt = Math.abs(height - v)
  const m = Math.min(dl, dr, db, dt)
  if (m === dl) return 'L'
  if (m === dr) return 'R'
  if (m === db) return 'B'
  return 'T'
}

export function scaleLocalPolygon(
  polygon: [number, number][] | null | undefined,
  fromW: number,
  fromH: number,
  toW: number,
  toH: number,
): [number, number][] | null {
  if (!polygon || polygon.length < 3 || fromW <= 0 || fromH <= 0) return null
  const sx = toW / fromW
  const sy = toH / fromH
  return polygon.map(([u, v]) => [Math.round(u * sx * 100) / 100, Math.round(v * sy * 100) / 100])
}

export function subblockWorldBbox(sb: TopSubblockEntry): [number, number, number, number] {
  const [ow, oh] = orientedSize(sb.width, sb.height, sb.orient)
  return [sb.llx, sb.lly, sb.llx + ow, sb.lly + oh]
}

export function subblockWorldPolygon(sb: TopSubblockEntry): [number, number][] {
  if (sb.polygon && sb.polygon.length >= 3) {
    return sb.polygon.map(([u, v]) => transformLocalToWorld(u, v, sb.width, sb.height, sb.orient, sb.llx, sb.lly))
  }
  const [ow, oh] = orientedSize(sb.width, sb.height, sb.orient)
  return [
    [sb.llx, sb.lly],
    [sb.llx + ow, sb.lly],
    [sb.llx + ow, sb.lly + oh],
    [sb.llx, sb.lly + oh],
  ]
}

export function subblockAreaFactor(sb: TopSubblockEntry): number {
  const boxArea = sb.width * sb.height
  if (boxArea <= 0) return 1
  if (sb.polygon && sb.polygon.length >= 3) {
    const pArea = polygonArea(sb.polygon)
    if (pArea > 0) return Math.min(1, Math.max(0.05, pArea / boxArea))
  }
  return 1
}

export function subblockGrossArea(sb: TopSubblockEntry): number {
  if (sb.polygon && sb.polygon.length >= 3) {
    const pArea = polygonArea(sb.polygon)
    if (pArea > 0) return pArea
  }
  return Math.max(0, sb.width * sb.height)
}

export function resizeSubblockEntry(
  sb: TopSubblockEntry,
  nextW: number,
  nextH: number,
  nextLlx?: number,
  nextLly?: number,
): TopSubblockEntry {
  const clampedW = Math.max(20, Math.round(nextW * 10) / 10)
  const clampedH = Math.max(20, Math.round(nextH * 10) / 10)
  const sx = sb.width > 0 ? clampedW / sb.width : 1
  const sy = sb.height > 0 ? clampedH / sb.height : 1
  const scaledPoly = scaleLocalPolygon(sb.polygon, sb.width, sb.height, clampedW, clampedH)
  const scaledPins = (sb.custom_pins || []).map(p => ({
    ...p,
    x: Math.round(p.x * sx * 100) / 100,
    y: Math.round(p.y * sy * 100) / 100,
  }))
  return {
    ...sb,
    llx: nextLlx !== undefined ? Math.round(nextLlx * 10) / 10 : sb.llx,
    lly: nextLly !== undefined ? Math.round(nextLly * 10) / 10 : sb.lly,
    width: clampedW,
    height: clampedH,
    polygon: scaledPoly,
    custom_pins: scaledPins,
  }
}

export function resizeBusLinksForSubblock(
  links: TopBusLink[],
  instName: string,
  oldW: number,
  oldH: number,
  newW: number,
  newH: number,
): TopBusLink[] {
  if (oldW <= 0 || oldH <= 0 || (Math.abs(oldW - newW) < 1e-4 && Math.abs(oldH - newH) < 1e-4)) {
    return links
  }
  const sx = newW / oldW
  const sy = newH / oldH
  return links.map(link => {
    let next = link
    if (link.src_inst === instName) {
      next = {
        ...next,
        src_local_xy: link.src_local_xy
          ? [Math.round(link.src_local_xy[0] * sx * 100) / 100, Math.round(link.src_local_xy[1] * sy * 100) / 100]
          : link.src_local_xy,
        src_span: link.src_span
          ? [
              Math.round(link.src_span[0] * sx * 100) / 100,
              Math.round(link.src_span[1] * sy * 100) / 100,
              Math.round(link.src_span[2] * sx * 100) / 100,
              Math.round(link.src_span[3] * sy * 100) / 100,
            ]
          : link.src_span,
      }
    }
    if (link.dst_inst === instName) {
      next = {
        ...next,
        dst_local_xy: link.dst_local_xy
          ? [Math.round(link.dst_local_xy[0] * sx * 100) / 100, Math.round(link.dst_local_xy[1] * sy * 100) / 100]
          : link.dst_local_xy,
        dst_span: link.dst_span
          ? [
              Math.round(link.dst_span[0] * sx * 100) / 100,
              Math.round(link.dst_span[1] * sy * 100) / 100,
              Math.round(link.dst_span[2] * sx * 100) / 100,
              Math.round(link.dst_span[3] * sy * 100) / 100,
            ]
          : link.dst_span,
      }
    }
    return next
  })
}

// ---------------------------------------------------------------------------
// Utilization Calculator (Std Util + Total Util + Auto-Fit Size)
// ---------------------------------------------------------------------------

export function computeSubblockUtil(
  sb: TopSubblockEntry,
  planTargetUtilPct = 70,
): SubblockUtilMetrics {
  const grossAreaUm2 = subblockGrossArea(sb)
  const m = Math.max(0, sb.core_margin_um || 0)
  const effW = Math.max(0, sb.width - 2 * m)
  const effH = Math.max(0, sb.height - 2 * m)
  const areaFactor = subblockAreaFactor(sb)
  const coreAreaUm2 = m > 0 ? effW * effH * areaFactor : grossAreaUm2

  const stdAreaUm2 = Math.max(0, sb.est_std_area_um2 || 0)
  const macroAreaUm2 = Math.max(0, sb.est_macro_area_um2 || 0)
  const availStdAreaUm2 = coreAreaUm2 - macroAreaUm2

  let stdUtilPct: number | null = null
  let totalUtilPct: number | null = null

  if (coreAreaUm2 > 0) {
    totalUtilPct = ((stdAreaUm2 + macroAreaUm2) / coreAreaUm2) * 100
  }
  if (stdAreaUm2 === 0 && macroAreaUm2 === 0) {
    stdUtilPct = coreAreaUm2 > 0 ? 0 : null
  } else if (availStdAreaUm2 > 1e-3) {
    stdUtilPct = (stdAreaUm2 / availStdAreaUm2) * 100
  } else if (stdAreaUm2 > 0 || macroAreaUm2 > coreAreaUm2) {
    stdUtilPct = 999
  } else {
    stdUtilPct = 0
  }

  // Baseline original DB util (if bound to a real DB)
  let origStdUtilPct: number | null = null
  let deltaStdUtilPct: number | null = null
  let areaRatioVsOrig: number | null = null
  if (sb.orig_db_width && sb.orig_db_height && sb.orig_db_width > 0 && sb.orig_db_height > 0) {
    const origGross = sb.orig_db_width * sb.orig_db_height * areaFactor
    const origEffW = Math.max(0, sb.orig_db_width - 2 * m)
    const origEffH = Math.max(0, sb.orig_db_height - 2 * m)
    const origCore = m > 0 ? origEffW * origEffH * areaFactor : origGross
    const origAvail = origCore - macroAreaUm2
    if (origGross > 0) areaRatioVsOrig = grossAreaUm2 / origGross
    if (origAvail > 1e-3) {
      origStdUtilPct = (stdAreaUm2 / origAvail) * 100
      if (stdUtilPct !== null && stdUtilPct < 999) {
        deltaStdUtilPct = stdUtilPct - origStdUtilPct
      }
    }
  }

  const target = sb.target_util_pct ?? planTargetUtilPct
  let severity: UtilSeverity = 'empty'
  let statusLabel = '면적 미입력'
  if (stdAreaUm2 === 0 && macroAreaUm2 === 0) {
    severity = 'empty'
    statusLabel = '면적 미입력'
  } else if (availStdAreaUm2 <= 0 || (stdUtilPct !== null && stdUtilPct > 100)) {
    severity = 'overflow'
    statusLabel = availStdAreaUm2 <= 0 ? 'Macro 면적 초과' : '100% 초과'
  } else if (stdUtilPct !== null && stdUtilPct > Math.max(85, target + 12)) {
    severity = 'critical'
    statusLabel = '과밀 위험'
  } else if (stdUtilPct !== null && stdUtilPct > Math.max(75, target + 5)) {
    severity = 'warn'
    statusLabel = '주의'
  } else if (stdUtilPct !== null && stdUtilPct < Math.max(40, target - 20)) {
    severity = 'low'
    statusLabel = '여유 과다'
  } else {
    severity = 'ok'
    statusLabel = '적정'
  }

  return {
    grossAreaUm2,
    coreAreaUm2,
    macroAreaUm2,
    availStdAreaUm2,
    stdAreaUm2,
    stdUtilPct,
    totalUtilPct,
    origStdUtilPct,
    deltaStdUtilPct,
    areaRatioVsOrig,
    severity,
    statusLabel,
  }
}

export function utilSeverityColor(severity: UtilSeverity): string {
  switch (severity) {
    case 'overflow': return '#b91c1c'
    case 'critical': return '#dc2626'
    case 'warn': return '#d97706'
    case 'ok': return '#16a34a'
    case 'low': return '#0284c7'
    default: return '#64748b'
  }
}

export function computeAutoFitSize(
  sb: TopSubblockEntry,
  targetUtilPct: number,
  axis: 'both' | 'width' | 'height' = 'both',
  minSize?: { minWidth?: number; minHeight?: number },
): { width: number; height: number } | null {
  const target = Math.max(10, Math.min(98, targetUtilPct))
  const stdArea = Math.max(0, sb.est_std_area_um2 || 0)
  const macroArea = Math.max(0, sb.est_macro_area_um2 || 0)
  if (stdArea <= 0 && macroArea <= 0) return null
  const reqCoreArea = macroArea + (stdArea / (target / 100))
  const areaFactor = subblockAreaFactor(sb)
  const m = Math.max(0, sb.core_margin_um || 0)
  const reqEffRectArea = reqCoreArea / areaFactor
  const curEffW = Math.max(10, sb.width - 2 * m)
  const curEffH = Math.max(10, sb.height - 2 * m)
  const floorW = Math.max(40, Math.ceil(((minSize?.minWidth || 0) + 2 * m) * 10) / 10)
  const floorH = Math.max(40, Math.ceil(((minSize?.minHeight || 0) + 2 * m) * 10) / 10)

  if (axis === 'width') {
    const nextW = Math.max(floorW, Math.ceil((reqEffRectArea / curEffH + 2 * m) * 10) / 10)
    return { width: nextW, height: sb.height }
  }
  if (axis === 'height') {
    const nextH = Math.max(floorH, Math.ceil((reqEffRectArea / curEffW + 2 * m) * 10) / 10)
    return { width: sb.width, height: nextH }
  }
  const aspect = curEffW / curEffH
  const nextEffW = Math.sqrt(reqEffRectArea * aspect)
  const nextEffH = reqEffRectArea / nextEffW
  return {
    width: Math.max(floorW, Math.ceil((nextEffW + 2 * m) * 10) / 10),
    height: Math.max(floorH, Math.ceil((nextEffH + 2 * m) * 10) / 10),
  }
}

// ---------------------------------------------------------------------------
// Fixed-Size Internal Macro Auto-Layout (No Macro Scaling / No Auto-Rotation)
// ---------------------------------------------------------------------------

type LocalRect = [number, number, number, number]

const MAX_TOP_INTERNAL_MACROS = 320

function scanlineRunsAt(poly: [number, number][], ySample: number): [number, number][] {
  const hits: number[] = []
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    if ((ay <= ySample && ySample < by) || (by <= ySample && ySample < ay)) {
      hits.push(ax + ((ySample - ay) * (bx - ax)) / (by - ay))
    }
  }
  hits.sort((a, b) => a - b)
  const runs: [number, number][] = []
  for (let k = 0; k + 1 < hits.length; k += 2) {
    if (hits[k + 1] - hits[k] > 1e-4) runs.push([hits[k], hits[k + 1]])
  }
  return runs
}

function intersectRunLists(a: [number, number][], b: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) {
      const l = Math.max(a0, b0)
      const r = Math.min(a1, b1)
      if (r - l > 1e-4) out.push([l, r])
    }
  }
  return out
}

function pruneContainedRects(rects: LocalRect[], maxKeep = 220): LocalRect[] {
  const eps = 1e-3
  const n = rects.length
  if (n <= 1) return rects
  const removed = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    if (removed[i]) continue
    const a = rects[i]
    for (let j = i + 1; j < n; j++) {
      if (removed[j]) continue
      const b = rects[j]
      if (a[0] >= b[0] - eps && a[1] >= b[1] - eps && a[2] <= b[2] + eps && a[3] <= b[3] + eps) {
        removed[i] = 1
        break
      }
      if (b[0] >= a[0] - eps && b[1] >= a[1] - eps && b[2] <= a[2] + eps && b[3] <= a[3] + eps) {
        removed[j] = 1
      }
    }
  }
  const kept: LocalRect[] = []
  for (let i = 0; i < n; i++) {
    if (!removed[i]) kept.push(rects[i])
  }
  if (kept.length > maxKeep) {
    kept.sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1]))
    kept.length = maxKeep
  }
  return kept
}

/**
 * Decomposes a sub-block's local boundary (rectangle or L/T/concave polygon) into
 * its maximal axis-aligned interior rectangles, eroded inward by `coreMargin`.
 */
export function extractMaximalInteriorRects(
  width: number,
  height: number,
  polygon: [number, number][] | null | undefined,
  coreMargin = 0,
): LocalRect[] {
  const m = Math.max(0, coreMargin || 0)
  const eps = 1e-3
  if (width <= 2 * m + eps || height <= 2 * m + eps) return []
  if (!polygon || polygon.length < 3) {
    return [[m, m, width - m, height - m]]
  }

  const ys = [...new Set(polygon.map(p => Number(Math.max(0, Math.min(height, p[1])).toFixed(4))))].sort((a, b) => a - b)
  if (ys.length < 2) return [[m, m, width - m, height - m]]

  const slabs: { y0: number; y1: number; runs: [number, number][] }[] = []
  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = ys[si]
    const y1 = ys[si + 1]
    const span = y1 - y0
    if (span <= 1e-4) continue
    const d = Math.min(1e-3, span * 0.05)
    const rLow = scanlineRunsAt(polygon, y0 + d)
    const rMid = scanlineRunsAt(polygon, 0.5 * (y0 + y1))
    const rHi = scanlineRunsAt(polygon, y1 - d)
    const runs = intersectRunLists(intersectRunLists(rLow, rMid), rHi)
      .map(([x0, x1]) => [Math.max(0, x0), Math.min(width, x1)] as [number, number])
      .filter(([x0, x1]) => x1 - x0 > 1e-4)
    if (runs.length > 0) slabs.push({ y0, y1, runs })
  }
  if (slabs.length === 0) return [[m, m, width - m, height - m]]

  const rawRects: LocalRect[] = []
  for (let i = 0; i < slabs.length; i++) {
    const yLo = slabs[i].y0
    for (const run of slabs[i].runs) {
      let active: [number, number][] = [run]
      for (let j = i; j < slabs.length; j++) {
        const nextActive = intersectRunLists(active, slabs[j].runs)
        if (nextActive.length === 0) break
        const yHi = slabs[j].y1
        for (const [rx0, rx1] of nextActive) {
          rawRects.push([rx0, yLo, rx1, yHi])
        }
        active = nextActive
      }
    }
  }

  const maximal = pruneContainedRects(rawRects, 220)
  if (m <= 1e-4) return maximal
  const eroded: LocalRect[] = []
  for (const [x0, y0, x1, y1] of maximal) {
    const nx0 = x0 + m
    const ny0 = y0 + m
    const nx1 = x1 - m
    const ny1 = y1 - m
    if (nx1 - nx0 > eps && ny1 - ny0 > eps) {
      eroded.push([nx0, ny0, nx1, ny1])
    }
  }
  return pruneContainedRects(eroded, 220)
}

function splitFreeRectsByOccupied(
  freeRects: LocalRect[],
  occX0: number,
  occY0: number,
  occX1: number,
  occY1: number,
): LocalRect[] {
  const eps = 1e-3
  const next: LocalRect[] = []
  for (const r of freeRects) {
    const [rx0, ry0, rx1, ry1] = r
    if (occX0 >= rx1 - eps || occX1 <= rx0 + eps || occY0 >= ry1 - eps || occY1 <= ry0 + eps) {
      next.push(r)
      continue
    }
    if (occX0 > rx0 + eps) next.push([rx0, ry0, occX0, ry1])
    if (occX1 < rx1 - eps) next.push([occX1, ry0, rx1, ry1])
    if (occY0 > ry0 + eps) next.push([rx0, ry0, rx1, occY0])
    if (occY1 < ry1 - eps) next.push([rx0, occY1, rx1, ry1])
  }
  return pruneContainedRects(next, 220)
}

interface InternalMacroLayoutItem {
  origIdx: number
  macro: MacroBox
  w: number
  h: number
  /** Origin-relative oriented polygon of this macro in sub-block local space (fixed 1:1 size & orient) */
  relPoly: [number, number][]
  /** Axis-aligned rectilinear parts covering `relPoly` (length 1 for rect, >=2 for L/T/U polygons) */
  parts: LocalRect[]
  /** True physical polygon area (µm²) */
  polyArea: number
  origLx: number
  origLy: number
  tx: number
  ty: number
}

interface PlacedFootprint {
  x0: number
  y0: number
  x1: number
  y1: number
  parts: LocalRect[]
}

interface LayoutAttemptResult {
  placed: PlacedInternalMacro[]
  overflowCount: number
  totalDisp: number
}

function roundCoord(v: number): number {
  return Math.round(v * 100) / 100
}

function shiftLocalPoly(relPoly: [number, number][], lx: number, ly: number): [number, number][] {
  return relPoly.map(([u, v]) => [roundCoord(u + lx), roundCoord(v + ly)] as [number, number])
}

/**
 * Decomposes an origin-relative oriented macro polygon into axis-aligned covering rectangles.
 * Exact for all rectilinear (L/T/U/stepped) polygons and conservatively covering for slanted edges,
 * leaving concave cutout pockets open for interlocking placement.
 */
function extractMacroFootprintParts(relPoly: [number, number][], w: number, h: number): LocalRect[] {
  if (relPoly.length < 3) return [[0, 0, w, h]]
  const polyA = polygonArea(relPoly)
  if (relPoly.length <= 4 && polyA >= w * h * 0.995) {
    return [[0, 0, w, h]]
  }
  const ys = [...new Set(relPoly.map(p => Number(p[1].toFixed(4))))].sort((a, b) => a - b)
  if (ys.length < 2) return [[0, 0, w, h]]

  const slabParts: LocalRect[] = []
  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = ys[si]
    const y1 = ys[si + 1]
    const span = y1 - y0
    if (span <= 1e-4) continue
    const d = Math.min(1e-3, span * 0.05)
    const rawRuns = [
      ...scanlineRunsAt(relPoly, y0 + d),
      ...scanlineRunsAt(relPoly, 0.5 * (y0 + y1)),
      ...scanlineRunsAt(relPoly, y1 - d),
    ].sort((a, b) => a[0] - b[0])
    const mergedRuns: [number, number][] = []
    for (const [rx0, rx1] of rawRuns) {
      if (mergedRuns.length === 0 || rx0 > mergedRuns[mergedRuns.length - 1][1] + 1e-3) {
        mergedRuns.push([rx0, rx1])
      } else {
        mergedRuns[mergedRuns.length - 1][1] = Math.max(mergedRuns[mergedRuns.length - 1][1], rx1)
      }
    }
    for (const [rx0, rx1] of mergedRuns) {
      if (rx1 - rx0 > 1e-3) slabParts.push([rx0, y0, rx1, y1])
    }
  }
  if (slabParts.length === 0) return [[0, 0, w, h]]

  const coalesced: LocalRect[] = []
  for (const r of slabParts) {
    const prev = coalesced.find(
      c => Math.abs(c[0] - r[0]) <= 1e-2 && Math.abs(c[2] - r[2]) <= 1e-2 && Math.abs(c[3] - r[1]) <= 1e-2,
    )
    if (prev) {
      prev[3] = r[3]
    } else {
      coalesced.push([...r] as LocalRect)
    }
  }
  return coalesced
}

function rectFitsInsideAny(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rects: LocalRect[],
  eps = 1e-2,
): boolean {
  for (const [rx0, ry0, rx1, ry1] of rects) {
    if (x0 >= rx0 - eps && y0 >= ry0 - eps && x1 <= rx1 + eps && y1 <= ry1 + eps) return true
  }
  return false
}

function macroPartsFitInsideSubblock(
  lx: number,
  ly: number,
  parts: LocalRect[],
  initialFreeRects: LocalRect[],
  eps = 1e-2,
): boolean {
  for (const [px0, py0, px1, py1] of parts) {
    if (!rectFitsInsideAny(lx + px0, ly + py0, lx + px1, ly + py1, initialFreeRects, eps)) {
      return false
    }
  }
  return true
}

function distPointToSegLocal(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 <= 1e-12) return Math.hypot(px - ax, py - ay)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

function distPointToPolygonBoundary(px: number, py: number, poly: [number, number][]): number {
  let best = Infinity
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    const d = distPointToSegLocal(px, py, ax, ay, bx, by)
    if (d < best) best = d
  }
  return best
}

function polygonPerimeter(poly: [number, number][]): number {
  let sum = 0
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    sum += Math.hypot(bx - ax, by - ay)
  }
  return sum
}

/**
 * Checks whether two sub-block boundary polygons match within `edgeTol` µm linearly.
 * Uses vertex-to-boundary distance and perimeter-scaled area tolerance so sub-micron DEF/LEF
 * rounding (0.1 µm width/height or 0.01 µm polygon coordinates) on large blocks never falsely
 * invalidates exact DB macro preservation.
 */
function polygonsMatchWithinTol(
  a: [number, number][],
  b: [number, number][],
  edgeTol = 0.5,
): boolean {
  if (a.length < 3 || b.length < 3) return false
  const vertexTol = edgeTol * 1.5
  for (const [ux, uy] of a) {
    if (distPointToPolygonBoundary(ux, uy, b) > vertexTol) return false
  }
  for (const [cx, cy] of b) {
    if (distPointToPolygonBoundary(cx, cy, a) > vertexTol) return false
  }
  const maxPerim = Math.max(polygonPerimeter(a), polygonPerimeter(b))
  const maxAreaDiff = Math.max(1.0, maxPerim * (edgeTol + 0.1))
  return Math.abs(polygonArea(a) - polygonArea(b)) <= maxAreaDiff
}

/**
 * Caps the macro channel gap used during re-layout by the minimum actual clearance already
 * present between macros in the original DB. Prevents abutting SRAM banks (gap = 0 µm) from
 * being exploded apart and pushed into corner-packing when a sub-block is slightly adjusted.
 */
function computeOriginalDbClearanceCap(
  items: InternalMacroLayoutItem[],
  preferredGap: number,
): number {
  if (preferredGap <= 0 || items.length < 2) return preferredGap
  let minGap = preferredGap
  for (let i = 0; i < items.length; i++) {
    const a = items[i]
    const ax0 = a.origLx
    const ay0 = a.origLy
    const ax1 = ax0 + a.w
    const ay1 = ay0 + a.h
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]
      const bx0 = b.origLx
      const by0 = b.origLy
      const bx1 = bx0 + b.w
      const by1 = by0 + b.h
      const bdx = Math.max(0, ax0 - bx1, bx0 - ax1)
      const bdy = Math.max(0, ay0 - by1, by0 - ay1)
      const bboxGap = Math.max(bdx, bdy)
      if (bboxGap >= minGap) continue
      if (a.parts.length === 1 && b.parts.length === 1) {
        minGap = bboxGap
      } else {
        let pairGap = minGap
        for (const [apx0, apy0, apx1, apy1] of a.parts) {
          const sax0 = ax0 + apx0
          const say0 = ay0 + apy0
          const sax1 = ax0 + apx1
          const say1 = ay0 + apy1
          for (const [bpx0, bpy0, bpx1, bpy1] of b.parts) {
            const sbx0 = bx0 + bpx0
            const sby0 = by0 + bpy0
            const sbx1 = bx0 + bpx1
            const sby1 = by0 + bpy1
            const pdx = Math.max(0, sax0 - sbx1, sbx0 - sax1)
            const pdy = Math.max(0, say0 - sby1, sby0 - say1)
            const pg = Math.max(pdx, pdy)
            if (pg < pairGap) pairGap = pg
          }
        }
        if (pairGap < minGap) minGap = pairGap
      }
      if (minGap <= 0.05) return 0
    }
  }
  return Math.max(0, Math.floor(minGap * 10) / 10)
}

function macroPartsOverlapPlaced(
  lx: number,
  ly: number,
  w: number,
  h: number,
  parts: LocalRect[],
  placedFootprints: PlacedFootprint[],
  gap: number,
): boolean {
  const eps = 0.05
  const ax0 = lx
  const ay0 = ly
  const ax1 = lx + w
  const ay1 = ly + h
  for (const fp of placedFootprints) {
    if (ax0 >= fp.x1 + gap - eps || ax1 + gap <= fp.x0 + eps || ay0 >= fp.y1 + gap - eps || ay1 + gap <= fp.y0 + eps) {
      continue
    }
    for (const [px0, py0, px1, py1] of parts) {
      const sx0 = lx + px0
      const sy0 = ly + py0
      const sx1 = lx + px1
      const sy1 = ly + py1
      for (const [qx0, qy0, qx1, qy1] of fp.parts) {
        if (sx0 < qx1 + gap - eps && sx1 + gap > qx0 + eps && sy0 < qy1 + gap - eps && sy1 + gap > qy0 + eps) {
          return true
        }
      }
    }
  }
  return false
}

function dedupeSortedNearest(vals: number[], target: number, limit = 28): number[] {
  const sorted = vals.filter(Number.isFinite).sort((a, b) => a - b)
  const uniq: number[] = []
  for (const v of sorted) {
    if (uniq.length === 0 || v - uniq[uniq.length - 1] > 0.25) uniq.push(v)
  }
  if (uniq.length <= limit) return uniq
  return uniq.sort((a, b) => Math.abs(a - target) - Math.abs(b - target)).slice(0, limit)
}

function runMaxRectsAttempt(
  items: InternalMacroLayoutItem[],
  order: number[],
  initialFreeRects: LocalRect[],
  gap: number,
  strategy: 'anchored' | 'packed',
  sbWidth: number,
  sbHeight: number,
): LayoutAttemptResult {
  const eps = 1e-2
  let freeRects: LocalRect[] = initialFreeRects.map(r => [...r] as LocalRect)
  const placedFootprints: PlacedFootprint[] = []
  const placedByIdx: PlacedInternalMacro[] = new Array(items.length)
  let overflowCount = 0
  let totalDisp = 0

  for (const idx of order) {
    const it = items[idx]
    let bestScore = Infinity
    let bestDist = Infinity
    let bestX = 0
    let bestY = 0
    let found = false

    for (const [rx0, ry0, rx1, ry1] of freeRects) {
      const rw = rx1 - rx0
      const rh = ry1 - ry0
      if (rw + eps < it.w || rh + eps < it.h) continue

      const maxX = Math.max(rx0, rx1 - it.w)
      const maxY = Math.max(ry0, ry1 - it.h)

      if (strategy === 'anchored') {
        const cx = Math.max(rx0, Math.min(maxX, it.tx))
        const cy = Math.max(ry0, Math.min(maxY, it.ty))
        const dist = Math.hypot(cx - it.tx, cy - it.ty)
        const ssf = Math.min(Math.max(0, rw - it.w), Math.max(0, rh - it.h))
        const score = dist + ssf * 0.002
        if (score < bestScore - 1e-6 || (Math.abs(score - bestScore) <= 1e-6 && dist < bestDist)) {
          bestScore = score
          bestDist = dist
          bestX = cx
          bestY = cy
          found = true
        }
      } else {
        const ssf = Math.min(Math.max(0, rw - it.w), Math.max(0, rh - it.h))
        const lsf = Math.max(Math.max(0, rw - it.w), Math.max(0, rh - it.h))
        const corners: [number, number][] = [
          [rx0, ry0],
          [maxX, ry0],
          [rx0, maxY],
          [maxX, maxY],
        ]
        for (const [cx, cy] of corners) {
          const dist = Math.hypot(cx - it.tx, cy - it.ty)
          const score = ssf * 1.45 + lsf * 0.06 + dist * 0.42
          if (score < bestScore - 1e-6 || (Math.abs(score - bestScore) <= 1e-6 && dist < bestDist)) {
            bestScore = score
            bestDist = dist
            bestX = cx
            bestY = cy
            found = true
          }
        }
      }
    }

    // Polygon interlocking search for non-rectangular macros (allows L/T/U macros to interlock
    // with concave sub-block notches and other macros even when their full bbox doesn't fit 1 free rect)
    if (it.parts.length > 1 && initialFreeRects.length > 0) {
      const rawXs: number[] = [it.tx]
      const rawYs: number[] = [it.ty]
      for (const [rx0, ry0, rx1, ry1] of initialFreeRects) {
        for (const [px0, py0, px1, py1] of it.parts) {
          rawXs.push(rx0 - px0, rx1 - px1)
          rawYs.push(ry0 - py0, ry1 - py1)
        }
      }
      for (const fp of placedFootprints) {
        for (const [qx0, qy0, qx1, qy1] of fp.parts) {
          for (const [px0, py0, px1, py1] of it.parts) {
            rawXs.push(qx1 + gap - px0, qx0 - gap - px1, qx0 - px0, qx1 - px1)
            rawYs.push(qy1 + gap - py0, qy0 - gap - py1, qy0 - py0, qy1 - py1)
          }
        }
      }
      const candXs = dedupeSortedNearest(rawXs, it.tx, 26)
      const candYs = dedupeSortedNearest(rawYs, it.ty, 26)

      for (const cx of candXs) {
        for (const cy of candYs) {
          const dist = Math.hypot(cx - it.tx, cy - it.ty)
          const score = strategy === 'anchored' ? dist : dist * 0.48
          if (found && score >= bestScore - 1e-6) continue
          if (!macroPartsFitInsideSubblock(cx, cy, it.parts, initialFreeRects)) continue
          if (macroPartsOverlapPlaced(cx, cy, it.w, it.h, it.parts, placedFootprints, gap)) continue
          bestScore = score
          bestDist = dist
          bestX = cx
          bestY = cy
          found = true
        }
      }
    }

    if (found) {
      const lx = roundCoord(bestX)
      const ly = roundCoord(bestY)
      const disp = Math.hypot(lx - it.tx, ly - it.ty)
      totalDisp += disp
      const shiftedParts: LocalRect[] = it.parts.map(([px0, py0, px1, py1]) => [
        bestX + px0,
        bestY + py0,
        bestX + px1,
        bestY + py1,
      ])
      placedFootprints.push({
        x0: bestX,
        y0: bestY,
        x1: bestX + it.w,
        y1: bestY + it.h,
        parts: shiftedParts,
      })
      placedByIdx[idx] = {
        macro: it.macro,
        lx,
        ly,
        width: it.w,
        height: it.h,
        localPolygon: shiftLocalPoly(it.relPoly, lx, ly),
        relocated: Math.hypot(lx - it.origLx, ly - it.origLy) > 0.5,
        overflow: false,
      }
      // Subtract each polygon part separately so concave macro cutout pockets stay open in freeRects!
      for (const [sx0, sy0, sx1, sy1] of shiftedParts) {
        freeRects = splitFreeRectsByOccupied(
          freeRects,
          sx0 - gap,
          sy0 - gap,
          sx1 + gap,
          sy1 + gap,
        )
      }
    } else {
      overflowCount += 1
      // Keep exact 1:1 physical dimensions & polygon shape even on overflow; anchor visibly around target
      const clampedX = sbWidth >= it.w ? Math.max(0, Math.min(sbWidth - it.w, it.tx)) : (sbWidth - it.w) * 0.5
      const clampedY = sbHeight >= it.h ? Math.max(0, Math.min(sbHeight - it.h, it.ty)) : (sbHeight - it.h) * 0.5
      const lx = roundCoord(clampedX)
      const ly = roundCoord(clampedY)
      totalDisp += Math.hypot(lx - it.tx, ly - it.ty) + 1e5
      placedByIdx[idx] = {
        macro: it.macro,
        lx,
        ly,
        width: it.w,
        height: it.h,
        localPolygon: shiftLocalPoly(it.relPoly, lx, ly),
        relocated: Math.hypot(lx - it.origLx, ly - it.origLy) > 0.5,
        overflow: true,
      }
    }
  }

  return { placed: placedByIdx, overflowCount, totalDisp }
}

/**
 * Computes deterministic, strictly fixed-size & fixed-orientation placements for all
 * internal hard macros (SRAM / IP / Macro) inside a resized `real_db` sub-block.
 *
 * - Macros NEVER shrink, stretch, or change orientation, and preserve non-rectangular LEF polygons.
 * - At 1:1 original DB size & polygon (with zero core margin), exact original DB coordinates are preserved.
 * - During resize/polygon editing, macros track their relative anchor position and automatically
 *   re-layout inside the sub-block (including L/T/U sub-block and macro polygon interlocking).
 * - Macros that physically cannot fit are returned with `overflow: true` at exact 1:1 size & shape.
 */
export function layoutInternalMacrosForSubblock(
  sb: TopSubblockEntry,
  bundle: TopSubblockBundle | undefined,
): SubblockMacroLayoutResult {
  if (sb.mode !== 'real_db' || !bundle || bundle.macros.length === 0) {
    return {
      macros: [],
      totalCount: 0,
      relocatedCount: 0,
      overflowCount: 0,
      isExactDb: true,
      mode: 'exact_db',
      minRequiredWidth: 0,
      minRequiredHeight: 0,
    }
  }

  const ox = bundle.die_bbox[0]
  const oy = bundle.die_bbox[1]
  const origDbW = Math.max(1e-6, bundle.die_bbox[2] - bundle.die_bbox[0])
  const origDbH = Math.max(1e-6, bundle.die_bbox[3] - bundle.die_bbox[1])
  const rawMacros = bundle.macros.slice(0, MAX_TOP_INTERNAL_MACROS)

  let minRequiredWidth = 0
  let minRequiredHeight = 0
  const items: InternalMacroLayoutItem[] = rawMacros.map((macro, origIdx) => {
    const [w, h] = orientedSize(macro.width, macro.height, macro.orient)
    if (w > minRequiredWidth) minRequiredWidth = w
    if (h > minRequiredHeight) minRequiredHeight = h
    const relPoly = macroWorldPolygon({ ...macro, llx: 0, lly: 0 })
    const parts = extractMacroFootprintParts(relPoly, w, h)
    const polyArea = parts.reduce((acc, [x0, y0, x1, y1]) => acc + (x1 - x0) * (y1 - y0), 0)
    const origLx = roundCoord(macro.llx - ox)
    const origLy = roundCoord(macro.lly - oy)
    const origSpanX = origDbW - w
    const origSpanY = origDbH - h
    const fx = origSpanX > 1e-3 ? Math.max(0, Math.min(1, origLx / origSpanX)) : 0.5
    const fy = origSpanY > 1e-3 ? Math.max(0, Math.min(1, origLy / origSpanY)) : 0.5
    const tx = sb.width >= w ? fx * (sb.width - w) : (sb.width - w) * 0.5
    const ty = sb.height >= h ? fy * (sb.height - h) : (sb.height - h) * 0.5
    return { origIdx, macro, w, h, relPoly, parts, polyArea, origLx, origLy, tx, ty }
  })

  const coreMargin = Math.max(0, sb.core_margin_um || 0)
  const origPolyPts: [number, number][] = bundle.die_polygon && bundle.die_polygon.length >= 3
    ? bundle.die_polygon.map(([px, py]) => [px - ox, py - oy] as [number, number])
    : [[0, 0], [origDbW, 0], [origDbW, origDbH], [0, origDbH]]
  const curPolyPts: [number, number][] = sb.polygon && sb.polygon.length >= 3
    ? sb.polygon
    : [[0, 0], [sb.width, 0], [sb.width, sb.height], [0, sb.height]]
  const polyMatchesOrig = polygonsMatchWithinTol(origPolyPts, curPolyPts, 0.5)
  const isExactDb =
    Math.abs(sb.width - origDbW) <= 0.5 &&
    Math.abs(sb.height - origDbH) <= 0.5 &&
    coreMargin <= 0.01 &&
    polyMatchesOrig

  const buildExactDbResult = (exactBoundary: boolean): SubblockMacroLayoutResult => ({
    macros: items.map(it => ({
      macro: it.macro,
      lx: it.origLx,
      ly: it.origLy,
      width: it.w,
      height: it.h,
      localPolygon: shiftLocalPoly(it.relPoly, it.origLx, it.origLy),
      relocated: false,
      overflow: false,
    })),
    totalCount: items.length,
    relocatedCount: 0,
    overflowCount: 0,
    isExactDb: exactBoundary,
    mode: 'exact_db',
    minRequiredWidth,
    minRequiredHeight,
  })

  if (isExactDb) {
    return buildExactDbResult(true)
  }

  const initialFreeRects = extractMaximalInteriorRects(sb.width, sb.height, sb.polygon, coreMargin)

  // Preserve exact original DB macro coordinates whenever every macro already fits inside the
  // current sub-block boundary (e.g., slight TOP LEF vs sub-block DEF size/polygon difference,
  // block expansion, or empty-corner notch carve) instead of needlessly relocating or re-packing.
  const origFitEps = coreMargin <= 0.01 ? 0.1 : 0.01
  if (
    initialFreeRects.length > 0 &&
    items.every(it => macroPartsFitInsideSubblock(it.origLx, it.origLy, it.parts, initialFreeRects, origFitEps))
  ) {
    return buildExactDbResult(false)
  }

  const haloVals = items
    .map(it => Math.max(it.macro.halo_um[0], it.macro.halo_um[1], it.macro.halo_um[2], it.macro.halo_um[3]))
    .filter(v => v > 0)
  const preferredGap = haloVals.length > 0
    ? Math.max(4, Math.min(10, Math.round(haloVals.reduce((s, v) => s + v, 0) / haloVals.length)))
    : 4
  const effectiveGap = computeOriginalDbClearanceCap(items, preferredGap)

  // Fast smooth path: when all macros (with their true polygon parts) at their proportional anchor
  // targets already fit inside the sub-block polygon with zero pairwise part collision, preserve
  // exact continuous anchor coordinates with zero order-dependent jumps.
  let directAnchoredValid = initialFreeRects.length > 0
  if (directAnchoredValid) {
    const anchoredFootprints: PlacedFootprint[] = []
    for (let i = 0; i < items.length; i++) {
      const a = items[i]
      if (!macroPartsFitInsideSubblock(a.tx, a.ty, a.parts, initialFreeRects)) {
        directAnchoredValid = false
        break
      }
      if (macroPartsOverlapPlaced(a.tx, a.ty, a.w, a.h, a.parts, anchoredFootprints, effectiveGap)) {
        directAnchoredValid = false
        break
      }
      anchoredFootprints.push({
        x0: a.tx,
        y0: a.ty,
        x1: a.tx + a.w,
        y1: a.ty + a.h,
        parts: a.parts.map(([px0, py0, px1, py1]) => [a.tx + px0, a.ty + py0, a.tx + px1, a.ty + py1]),
      })
    }
  }

  if (directAnchoredValid) {
    const placed: PlacedInternalMacro[] = items.map(it => {
      const lx = roundCoord(it.tx)
      const ly = roundCoord(it.ty)
      return {
        macro: it.macro,
        lx,
        ly,
        width: it.w,
        height: it.h,
        localPolygon: shiftLocalPoly(it.relPoly, lx, ly),
        relocated: Math.hypot(lx - it.origLx, ly - it.origLy) > 0.5,
        overflow: false,
      }
    })
    return {
      macros: placed,
      totalCount: items.length,
      relocatedCount: placed.filter(p => p.relocated).length,
      overflowCount: 0,
      isExactDb: false,
      mode: 'anchored',
      minRequiredWidth,
      minRequiredHeight,
    }
  }

  const areaOrder = items
    .map((_, i) => i)
    .sort((a, b) => {
      // Place multi-part polygon macros slightly ahead of equal-area rectangles so smaller
      // rectangular SRAMs can naturally tuck into their concave cutout pockets
      const da = items[b].polyArea - items[a].polyArea
      if (Math.abs(da) > 1e-3) return da
      const dp = items[b].parts.length - items[a].parts.length
      if (dp !== 0) return dp
      const dm = Math.max(items[b].w, items[b].h) - Math.max(items[a].w, items[a].h)
      if (Math.abs(dm) > 1e-3) return dm
      return a - b
    })

  const maxSideOrder = items
    .map((_, i) => i)
    .sort((a, b) => {
      const dm = Math.max(items[b].w, items[b].h) - Math.max(items[a].w, items[a].h)
      if (Math.abs(dm) > 1e-3) return dm
      const dp = items[b].parts.length - items[a].parts.length
      if (dp !== 0) return dp
      const da = items[b].polyArea - items[a].polyArea
      if (Math.abs(da) > 1e-3) return da
      return a - b
    })

  const finalize = (res: LayoutAttemptResult, mode: InternalMacroLayoutMode): SubblockMacroLayoutResult => ({
    macros: res.placed,
    totalCount: items.length,
    relocatedCount: res.placed.filter(p => p.relocated).length,
    overflowCount: res.overflowCount,
    isExactDb: false,
    mode: res.overflowCount > 0 ? 'overflow' : mode,
    minRequiredWidth,
    minRequiredHeight,
  })

  // Stage 1a: Anchored nearest-free-slot MaxRects respecting the original DB's macro clearance
  const anchoredRes = runMaxRectsAttempt(items, areaOrder, initialFreeRects, effectiveGap, 'anchored', sb.width, sb.height)
  if (anchoredRes.overflowCount === 0) {
    return finalize(anchoredRes, 'anchored')
  }

  // Stage 1b: Anchored zero-gap MaxRects before ever resorting to corner-packing
  let anchoredTightRes: LayoutAttemptResult | null = null
  if (effectiveGap > 0) {
    anchoredTightRes = runMaxRectsAttempt(items, areaOrder, initialFreeRects, 0, 'anchored', sb.width, sb.height)
    if (anchoredTightRes.overflowCount === 0) {
      return finalize(anchoredTightRes, 'anchored')
    }
  }

  // Stage 2a: Tight corner MaxRects packing with effective channel gap (handles aspect-ratio reflow)
  let bestPackedGap: LayoutAttemptResult | null = null
  if (effectiveGap > 0) {
    const packedGapA = runMaxRectsAttempt(items, areaOrder, initialFreeRects, effectiveGap, 'packed', sb.width, sb.height)
    const packedGapB = runMaxRectsAttempt(items, maxSideOrder, initialFreeRects, effectiveGap, 'packed', sb.width, sb.height)
    bestPackedGap =
      packedGapB.overflowCount < packedGapA.overflowCount ||
      (packedGapB.overflowCount === packedGapA.overflowCount && packedGapB.totalDisp < packedGapA.totalDisp)
        ? packedGapB
        : packedGapA
    if (bestPackedGap.overflowCount === 0) {
      return finalize(bestPackedGap, 'packed')
    }
  }

  // Stage 2b: Tight zero-gap packing (bare physical macro footprint, touching allowed)
  const packedTightA = runMaxRectsAttempt(items, areaOrder, initialFreeRects, 0, 'packed', sb.width, sb.height)
  const packedTightB = runMaxRectsAttempt(items, maxSideOrder, initialFreeRects, 0, 'packed', sb.width, sb.height)
  const bestPackedTight =
    packedTightB.overflowCount < packedTightA.overflowCount ||
    (packedTightB.overflowCount === packedTightA.overflowCount && packedTightB.totalDisp < packedTightA.totalDisp)
      ? packedTightB
      : packedTightA
  if (bestPackedTight.overflowCount === 0) {
    return finalize(bestPackedTight, 'tight_packed')
  }

  // True physical overflow: pick whichever attempt cleanly placed the most fixed-size macros
  const candidates = [bestPackedTight, bestPackedGap, anchoredTightRes, anchoredRes].filter(
    (c): c is LayoutAttemptResult => c !== null,
  )
  let best = candidates[0]
  for (let i = 1; i < candidates.length; i++) {
    if (
      candidates[i].overflowCount < best.overflowCount ||
      (candidates[i].overflowCount === best.overflowCount && candidates[i].totalDisp < best.totalDisp)
    ) {
      best = candidates[i]
    }
  }
  return finalize(best, 'overflow')
}

// ---------------------------------------------------------------------------
// Collision & Die Containment Checker
// ---------------------------------------------------------------------------

export function evaluateTopPlanCollisions(plan: TopFloorplanPlan): TopPlanCollisionReport {
  const outOfBounds: string[] = []
  const overlaps: { a: string; b: string }[] = []
  const oobSet = new Set<string>()
  const overlapSet = new Set<string>()
  const diePoly = plan.die_polygon && plan.die_polygon.length >= 3 ? plan.die_polygon : null
  const hasNonRectDie = Boolean(diePoly && diePoly.length > 4)

  const boxes = plan.subblocks.map(sb => {
    const [x0, y0, x1, y1] = subblockWorldBbox(sb)
    const poly = subblockWorldPolygon(sb)
    const isPoly = Boolean(sb.polygon && sb.polygon.length >= 3)
    const oob = hasNonRectDie && diePoly
      ? poly.some(([px, py]) => !pointInPolygon(px, py, diePoly))
      : (x0 < -0.05 || y0 < -0.05 || x1 > plan.die_width_um + 0.05 || y1 > plan.die_height_um + 0.05)
    if (oob) {
      outOfBounds.push(sb.inst_name)
      oobSet.add(sb.inst_name)
    }
    const halo = sb.halo_um || [0, 0, 0, 0]
    const [hl, hb, hr, ht] = halo
    const hasHalo = hl > 0 || hb > 0 || hr > 0 || ht > 0
    const haloPoly: [number, number][] = isPoly
      ? (hasHalo ? offsetPolygonHalo(poly, halo) : poly)
      : [
          [x0 - hl, y0 - hb],
          [x1 + hr, y0 - hb],
          [x1 + hr, y1 + ht],
          [x0 - hl, y1 + ht],
        ]
    return {
      inst: sb.inst_name,
      isPoly,
      haloPoly,
      hx0: x0 - hl,
      hy0: y0 - hb,
      hx1: x1 + hr,
      hy1: y1 + ht,
    }
  })

  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i]
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j]
      if (a.hx0 < b.hx1 - 0.05 && a.hx1 > b.hx0 + 0.05 && a.hy0 < b.hy1 - 0.05 && a.hy1 > b.hy0 + 0.05) {
        if ((a.isPoly || b.isPoly) && !polygonsOverlap(a.haloPoly, b.haloPoly, 0.05)) {
          continue
        }
        overlaps.push({ a: a.inst, b: b.inst })
        overlapSet.add(a.inst)
        overlapSet.add(b.inst)
      }
    }
  }

  return { outOfBounds, overlaps, oobSet, overlapSet }
}

// ---------------------------------------------------------------------------
// Port / Bus Coordinate Resolution, Facing Analysis & Auto-Matching
// ---------------------------------------------------------------------------

function sideToEdgePointLocal(
  side: 'L' | 'R' | 'B' | 'T',
  width: number,
  height: number,
  frac = 0.5,
): [number, number] {
  const f = Math.max(0.08, Math.min(0.92, frac))
  if (side === 'L') return [0, height * f]
  if (side === 'R') return [width, height * f]
  if (side === 'B') return [width * f, 0]
  return [width * f, height]
}

function getEffectiveSubblockPins(
  sb: TopSubblockEntry,
  bundle: TopSubblockBundle | undefined,
): PinMarker[] {
  if (sb.mode === 'real_db' && bundle && bundle.pins.length > 0) {
    const origW = Math.max(1e-6, bundle.die_bbox[2] - bundle.die_bbox[0])
    const origH = Math.max(1e-6, bundle.die_bbox[3] - bundle.die_bbox[1])
    const sx = sb.width / origW
    const sy = sb.height / origH
    const ox = bundle.die_bbox[0]
    const oy = bundle.die_bbox[1]
    return bundle.pins.map(p => ({
      ...p,
      x: (p.x - ox) * sx,
      y: (p.y - oy) * sy,
    }))
  }
  return sb.custom_pins || []
}

/**
 * Project a bus endpoint onto the block's real outer boundary edge that faces `worldSide`.
 *
 * Port anchors come from pin centroids (LEF pin-shape centres averaged over the bus, or matched
 * real-DB pins), which can sit inside the block — pins spread over several edges, deep pin shapes,
 * or a declared side that disagrees with the pins. The router connects to the exact point, so an
 * unsnapped anchor makes the route dig into the block. Snapping keeps every bus ending on the
 * edge it leaves from; the span band is projected onto the same edge.
 */
export function snapEndpointToOuterEdge(
  sb: TopSubblockEntry,
  world: [number, number],
  spanWorld: [[number, number], [number, number]] | null,
  worldSide: 'L' | 'R' | 'B' | 'T',
): { world: [number, number]; spanWorld: [[number, number], [number, number]] | null } {
  const poly = subblockWorldPolygon(sb)
  if (poly.length < 3) return { world, spanWorld }
  const vertical = worldSide === 'L' || worldSide === 'R'
  const [nx, ny] = sideNormal(worldSide)
  const probe = 0.05
  let best: { fixed: number; lo: number; hi: number; cost: number } | null = null
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % poly.length]
    const isV = Math.abs(a[0] - b[0]) < 1e-6
    const isH = Math.abs(a[1] - b[1]) < 1e-6
    if (vertical ? !isV : !isH) continue
    const fixed = vertical ? a[0] : a[1]
    const lo = vertical ? Math.min(a[1], b[1]) : Math.min(a[0], b[0])
    const hi = vertical ? Math.max(a[1], b[1]) : Math.max(a[0], b[0])
    if (hi - lo < 1e-6) continue
    // Keep only edges whose outside lies in the port's outward direction.
    const mid = 0.5 * (lo + hi)
    const mx = vertical ? fixed : mid
    const my = vertical ? mid : fixed
    if (pointInPolygon(mx + nx * probe, my + ny * probe, poly, false) || !pointInPolygon(mx - nx * probe, my - ny * probe, poly, false)) continue
    const along = vertical ? world[1] : world[0]
    const across = vertical ? world[0] : world[1]
    const alongGap = along < lo ? lo - along : along > hi ? along - hi : 0
    const cost = Math.abs(across - fixed) + alongGap * 2
    if (!best || cost < best.cost) best = { fixed, lo, hi, cost }
  }
  if (!best) return { world, spanWorld }
  const { fixed, lo, hi } = best
  const onEdge = (p: [number, number]): [number, number] =>
    vertical ? [fixed, Math.min(hi, Math.max(lo, p[1]))] : [Math.min(hi, Math.max(lo, p[0])), fixed]
  return {
    world: onEdge(world),
    spanWorld: spanWorld ? [onEdge(spanWorld[0]), onEdge(spanWorld[1])] : null,
  }
}

function resolveEndpointOnSubblock(
  sb: TopSubblockEntry,
  bundle: TopSubblockBundle | undefined,
  localXY: [number, number] | null | undefined,
  localSpan: [number, number, number, number] | null | undefined,
  localSide: 'L' | 'R' | 'B' | 'T' | null | undefined,
  pinNames: string[] | undefined,
  targetWorldCenter: [number, number] | null,
): {
  world: [number, number]
  spanWorld: [[number, number], [number, number]] | null
  worldSide: 'L' | 'R' | 'B' | 'T'
  isAutoPlaced: boolean
} {
  const raw = resolveEndpointOnSubblockRaw(sb, bundle, localXY, localSpan, localSide, pinNames, targetWorldCenter)
  return { ...raw, ...snapEndpointToOuterEdge(sb, raw.world, raw.spanWorld, raw.worldSide) }
}

function resolveEndpointOnSubblockRaw(
  sb: TopSubblockEntry,
  bundle: TopSubblockBundle | undefined,
  localXY: [number, number] | null | undefined,
  localSpan: [number, number, number, number] | null | undefined,
  localSide: 'L' | 'R' | 'B' | 'T' | null | undefined,
  pinNames: string[] | undefined,
  targetWorldCenter: [number, number] | null,
): {
  world: [number, number]
  spanWorld: [[number, number], [number, number]] | null
  worldSide: 'L' | 'R' | 'B' | 'T'
  isAutoPlaced: boolean
} {
  // 1) If real DB is bound and pin names match actual DB pins, use real DB pin geometry!
  if (pinNames && pinNames.length > 0) {
    const effPins = getEffectiveSubblockPins(sb, bundle)
    if (effPins.length > 0) {
      const pinSet = new Set(pinNames.map(n => n.toLowerCase()))
      const matched = effPins.filter(p => pinSet.has(p.name.toLowerCase()))
      if (matched.length > 0) {
        const avgU = matched.reduce((s, p) => s + p.x, 0) / matched.length
        const avgV = matched.reduce((s, p) => s + p.y, 0) / matched.length
        const minU = Math.min(...matched.map(p => p.x))
        const maxU = Math.max(...matched.map(p => p.x))
        const minV = Math.min(...matched.map(p => p.y))
        const maxV = Math.max(...matched.map(p => p.y))
        const wPt = transformLocalToWorld(avgU, avgV, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
        const s0 = transformLocalToWorld(minU, minV, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
        const s1 = transformLocalToWorld(maxU, maxV, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
        const lSide = inferLocalSide(avgU, avgV, sb.width, sb.height)
        return {
          world: wPt,
          spanWorld: matched.length >= 2 ? [s0, s1] : null,
          worldSide: mapLocalSideToWorld(lSide, sb.orient),
          isAutoPlaced: false,
        }
      }
    }
  }

  // 2) Explicit local XY stored on bus link (from TOP DEF LEF PINs or user drag)
  if (localXY) {
    const [u, v] = localXY
    const wPt = transformLocalToWorld(u, v, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
    const spanWorld: [[number, number], [number, number]] | null = localSpan
      ? [
          transformLocalToWorld(localSpan[0], localSpan[1], sb.width, sb.height, sb.orient, sb.llx, sb.lly),
          transformLocalToWorld(localSpan[2], localSpan[3], sb.width, sb.height, sb.orient, sb.llx, sb.lly),
        ]
      : null
    const lSide = localSide || inferLocalSide(u, v, sb.width, sb.height)
    return {
      world: wPt,
      spanWorld,
      worldSide: mapLocalSideToWorld(lSide, sb.orient),
      isAutoPlaced: false,
    }
  }

  // 3) Explicit local side (e.g. manual/CSV bus link specifying L/R/T/B edge)
  if (localSide) {
    const [u, v] = sideToEdgePointLocal(localSide, sb.width, sb.height, 0.5)
    const wPt = transformLocalToWorld(u, v, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
    const bandHalf = (localSide === 'L' || localSide === 'R' ? sb.height : sb.width) * 0.12
    const s0 = localSide === 'L' || localSide === 'R'
      ? transformLocalToWorld(u, Math.max(0, v - bandHalf), sb.width, sb.height, sb.orient, sb.llx, sb.lly)
      : transformLocalToWorld(Math.max(0, u - bandHalf), v, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
    const s1 = localSide === 'L' || localSide === 'R'
      ? transformLocalToWorld(u, Math.min(sb.height, v + bandHalf), sb.width, sb.height, sb.orient, sb.llx, sb.lly)
      : transformLocalToWorld(Math.min(sb.width, u + bandHalf), v, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
    return {
      world: wPt,
      spanWorld: [s0, s1],
      worldSide: mapLocalSideToWorld(localSide, sb.orient),
      isAutoPlaced: true,
    }
  }

  // 4) Fallback: pick closest edge toward destination center
  const [x0, y0, x1, y1] = subblockWorldBbox(sb)
  const cx = 0.5 * (x0 + x1)
  const cy = 0.5 * (y0 + y1)
  if (!targetWorldCenter) {
    return { world: [cx, cy], spanWorld: null, worldSide: 'R', isAutoPlaced: true }
  }
  const dx = targetWorldCenter[0] - cx
  const dy = targetWorldCenter[1] - cy
  if (Math.abs(dx) >= Math.abs(dy)) {
    const wSide: 'L' | 'R' = dx >= 0 ? 'R' : 'L'
    return { world: [wSide === 'R' ? x1 : x0, cy], spanWorld: null, worldSide: wSide, isAutoPlaced: true }
  }
  const wSide: 'T' | 'B' = dy >= 0 ? 'T' : 'B'
  return { world: [cx, wSide === 'T' ? y1 : y0], spanWorld: null, worldSide: wSide, isAutoPlaced: true }
}

function sideNormal(side: 'L' | 'R' | 'B' | 'T'): [number, number] {
  if (side === 'L') return [-1, 0]
  if (side === 'R') return [1, 0]
  if (side === 'B') return [0, -1]
  return [0, 1]
}

export function evaluateBusFacing(
  srcWorld: [number, number],
  dstWorld: [number, number],
  srcSide: 'L' | 'R' | 'B' | 'T' | null,
  dstSide: 'L' | 'R' | 'B' | 'T' | null,
): { facing: BusFacingStatus; label: string } {
  if (!srcSide || !dstSide) return { facing: 'unknown', label: '포트 위치 미지정' }
  const vx = dstWorld[0] - srcWorld[0]
  const vy = dstWorld[1] - srcWorld[1]
  const len = Math.hypot(vx, vy)
  if (len < 1e-3) return { facing: 'aligned', label: '인접 대향' }
  const ux = vx / len
  const uy = vy / len
  const [snx, sny] = sideNormal(srcSide)
  const [dnx, dny] = sideNormal(dstSide)
  const srcDot = snx * ux + sny * uy
  const dstDot = dnx * (-ux) + dny * (-uy)
  if (srcDot >= 0.35 && dstDot >= 0.35) {
    return { facing: 'aligned', label: '정면 대향' }
  }
  if (srcDot < -0.25 || dstDot < -0.25) {
    return { facing: 'detour', label: '반대편 포트 (우회)' }
  }
  return { facing: 'orthogonal', label: '직교 방향' }
}

export function resolveAllTopBuses(
  plan: TopFloorplanPlan,
  bundlesByFpId: Record<string, TopSubblockBundle>,
): ResolvedTopBusGeometry[] {
  const sbByInst = new Map<string, TopSubblockEntry>()
  for (const sb of plan.subblocks) sbByInst.set(sb.inst_name, sb)
  const topPinByName = new Map<string, PinMarker>()
  for (const p of plan.top_pins) topPinByName.set(p.name, p)

  const sbCenter = (inst: string): [number, number] | null => {
    if (inst === TOP_IO_INST) return [plan.die_width_um * 0.5, plan.die_height_um * 0.5]
    const sb = sbByInst.get(inst)
    if (!sb) return null
    const [x0, y0, x1, y1] = subblockWorldBbox(sb)
    return [0.5 * (x0 + x1), 0.5 * (y0 + y1)]
  }

  const resolveTopIo = (
    localXY: [number, number] | null | undefined,
    side: 'L' | 'R' | 'B' | 'T' | null | undefined,
    pinNames: string[] | undefined,
  ): {
    world: [number, number]
    spanWorld: [[number, number], [number, number]] | null
    worldSide: 'L' | 'R' | 'B' | 'T'
    isAutoPlaced: boolean
  } => {
    if (pinNames && pinNames.length > 0) {
      const hits = pinNames.map(n => topPinByName.get(n)).filter((x): x is PinMarker => Boolean(x))
      if (hits.length > 0) {
        const ax = hits.reduce((s, p) => s + p.x, 0) / hits.length
        const ay = hits.reduce((s, p) => s + p.y, 0) / hits.length
        return {
          world: [ax, ay],
          spanWorld: hits.length >= 2
            ? [
                [Math.min(...hits.map(p => p.x)), Math.min(...hits.map(p => p.y))],
                [Math.max(...hits.map(p => p.x)), Math.max(...hits.map(p => p.y))],
              ]
            : null,
          worldSide: hits[0].side,
          isAutoPlaced: false,
        }
      }
    }
    if (localXY) {
      const s = side || inferLocalSide(localXY[0], localXY[1], plan.die_width_um, plan.die_height_um)
      return { world: localXY, spanWorld: null, worldSide: s, isAutoPlaced: false }
    }
    const s = side || 'L'
    return {
      world: sideToEdgePointLocal(s, plan.die_width_um, plan.die_height_um, 0.5),
      spanWorld: null,
      worldSide: s,
      isAutoPlaced: true,
    }
  }

  const flipEdge = (s: 'L' | 'R' | 'B' | 'T'): 'L' | 'R' | 'B' | 'T' =>
    s === 'L' ? 'R' : s === 'R' ? 'L' : s === 'B' ? 'T' : 'B'

  const out: ResolvedTopBusGeometry[] = []
  const autoEndpoints: {
    busIdx: number
    end: 'src' | 'dst'
    inst: string
    side: 'L' | 'R' | 'B' | 'T'
  }[] = []

  for (const link of plan.bus_links) {
    const srcSb = link.src_inst !== TOP_IO_INST ? sbByInst.get(link.src_inst) : undefined
    const dstSb = link.dst_inst !== TOP_IO_INST ? sbByInst.get(link.dst_inst) : undefined
    if (link.src_inst !== TOP_IO_INST && !srcSb) continue
    if (link.dst_inst !== TOP_IO_INST && !dstSb) continue

    const srcRes = link.src_inst === TOP_IO_INST
      ? resolveTopIo(link.src_local_xy, link.src_side, link.src_pins)
      : resolveEndpointOnSubblock(
          srcSb!,
          srcSb!.bound_fp_version_id ? bundlesByFpId[srcSb!.bound_fp_version_id] : undefined,
          link.src_local_xy,
          link.src_span,
          link.src_side,
          link.src_pins,
          sbCenter(link.dst_inst),
        )
    const dstRes = link.dst_inst === TOP_IO_INST
      ? resolveTopIo(link.dst_local_xy, link.dst_side, link.dst_pins)
      : resolveEndpointOnSubblock(
          dstSb!,
          dstSb!.bound_fp_version_id ? bundlesByFpId[dstSb!.bound_fp_version_id] : undefined,
          link.dst_local_xy,
          link.dst_span,
          link.dst_side,
          link.dst_pins,
          sbCenter(link.src_inst),
        )

    const dx = Math.abs(dstRes.world[0] - srcRes.world[0])
    const dy = Math.abs(dstRes.world[1] - srcRes.world[1])
    const manhattanUm = Math.round((dx + dy) * 10) / 10
    const euclideanUm = Math.round(Math.hypot(dx, dy) * 10) / 10
    const effSrcSide = link.src_inst === TOP_IO_INST ? flipEdge(srcRes.worldSide) : srcRes.worldSide
    const effDstSide = link.dst_inst === TOP_IO_INST ? flipEdge(dstRes.worldSide) : dstRes.worldSide
    const { facing, label } = evaluateBusFacing(srcRes.world, dstRes.world, effSrcSide, effDstSide)

    const busIdx = out.length
    out.push({
      link,
      srcWorld: srcRes.world,
      dstWorld: dstRes.world,
      srcSpanWorld: srcRes.spanWorld,
      dstSpanWorld: dstRes.spanWorld,
      srcWorldSide: srcRes.worldSide,
      dstWorldSide: dstRes.worldSide,
      manhattanUm,
      euclideanUm,
      facing,
      facingLabel: label,
      color: '',
    })
    if (srcRes.isAutoPlaced) {
      autoEndpoints.push({ busIdx, end: 'src', inst: link.src_inst, side: srcRes.worldSide })
    }
    if (dstRes.isAutoPlaced) {
      autoEndpoints.push({ busIdx, end: 'dst', inst: link.dst_inst, side: dstRes.worldSide })
    }
  }

  // Spread multiple auto-placed (side-only/fallback) endpoints sharing the same block edge
  // along that edge ordered by their peer coordinate so port stubs fan out without stacking.
  const autoGroups = new Map<string, typeof autoEndpoints>()
  for (const ep of autoEndpoints) {
    const key = `${ep.inst}::${ep.side}`
    const list = autoGroups.get(key)
    if (list) list.push(ep)
    else autoGroups.set(key, [ep])
  }

  const getOuterEdgeSpan = (
    inst: string,
    side: 'L' | 'R' | 'B' | 'T',
  ): { fixed: number; lo: number; hi: number } | null => {
    if (inst === TOP_IO_INST) {
      if (side === 'L') return { fixed: 0, lo: 0, hi: plan.die_height_um }
      if (side === 'R') return { fixed: plan.die_width_um, lo: 0, hi: plan.die_height_um }
      if (side === 'B') return { fixed: 0, lo: 0, hi: plan.die_width_um }
      return { fixed: plan.die_height_um, lo: 0, hi: plan.die_width_um }
    }
    const sb = sbByInst.get(inst)
    if (!sb) return null
    const [x0, y0, x1, y1] = subblockWorldBbox(sb)
    const poly = subblockWorldPolygon(sb)
    const fixed = side === 'L' ? x0 : side === 'R' ? x1 : side === 'B' ? y0 : y1
    const isVert = side === 'L' || side === 'R'
    // Find longest actual polygon edge lying on `fixed` (handles L/notched sub-blocks cleanly)
    let bestLo = isVert ? y0 : x0
    let bestHi = isVert ? y1 : x1
    let bestLen = -1
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]
      const b = poly[(i + 1) % poly.length]
      if (isVert) {
        if (Math.abs(a[0] - fixed) < 0.5 && Math.abs(b[0] - fixed) < 0.5) {
          const lo = Math.min(a[1], b[1])
          const hi = Math.max(a[1], b[1])
          if (hi - lo > bestLen) {
            bestLen = hi - lo
            bestLo = lo
            bestHi = hi
          }
        }
      } else {
        if (Math.abs(a[1] - fixed) < 0.5 && Math.abs(b[1] - fixed) < 0.5) {
          const lo = Math.min(a[0], b[0])
          const hi = Math.max(a[0], b[0])
          if (hi - lo > bestLen) {
            bestLen = hi - lo
            bestLo = lo
            bestHi = hi
          }
        }
      }
    }
    return { fixed, lo: bestLo, hi: bestHi }
  }

  const touchedBusIndices = new Set<number>()
  for (const group of autoGroups.values()) {
    if (group.length < 2) continue
    const { inst, side } = group[0]
    const span = getOuterEdgeSpan(inst, side)
    if (!span || span.hi - span.lo <= 1) continue
    const isVert = side === 'L' || side === 'R'
    group.sort((a, b) => {
      const ba = out[a.busIdx]
      const bb = out[b.busIdx]
      const peerA = a.end === 'src' ? ba.dstWorld : ba.srcWorld
      const peerB = b.end === 'src' ? bb.dstWorld : bb.srcWorld
      const keyA = isVert ? peerA[1] : peerA[0]
      const keyB = isVert ? peerB[1] : peerB[0]
      return keyA - keyB || ba.link.id.localeCompare(bb.link.id)
    })
    const edgeLen = span.hi - span.lo
    const bandHalf = Math.min(edgeLen * 0.08, (edgeLen * 0.68) / (group.length * 2.5))
    for (let i = 0; i < group.length; i++) {
      const frac = 0.14 + (0.72 * i) / (group.length - 1)
      const pos = span.lo + edgeLen * frac
      const pt: [number, number] = isVert ? [span.fixed, pos] : [pos, span.fixed]
      const bus = out[group[i].busIdx]
      if (group[i].end === 'src') {
        bus.srcWorld = pt
        if (bus.srcSpanWorld) {
          bus.srcSpanWorld = isVert
            ? [[span.fixed, Math.max(span.lo, pos - bandHalf)], [span.fixed, Math.min(span.hi, pos + bandHalf)]]
            : [[Math.max(span.lo, pos - bandHalf), span.fixed], [Math.min(span.hi, pos + bandHalf), span.fixed]]
        }
      } else {
        bus.dstWorld = pt
        if (bus.dstSpanWorld) {
          bus.dstSpanWorld = isVert
            ? [[span.fixed, Math.max(span.lo, pos - bandHalf)], [span.fixed, Math.min(span.hi, pos + bandHalf)]]
            : [[Math.max(span.lo, pos - bandHalf), span.fixed], [Math.min(span.hi, pos + bandHalf), span.fixed]]
        }
      }
      touchedBusIndices.add(group[i].busIdx)
    }
  }

  // Explicit block ports that (nearly) coincide on one block edge: spread them a little so each bus
  // leaves from its own point instead of all from one, never leaving its own port: a bus with a pin
  // range stays inside it (the gap narrows when the ranges leave no room), only a bare point port
  // moves as little as the gap needs. Each bunch is ordered by where its far ends lie (seen from the
  // port, far end taken a little inside its own block) so the fan nests instead of crossing.
  // Positions are the closest ones a gap apart in that order. Lengths and facing stay measured from
  // the real ports (`srcPortWorld`).
  {
    const portGap = topBusTrackGapUm(plan.die_width_um, plan.die_height_um) * 1.1
    const sideOf = (bus: ResolvedTopBusGeometry, end: 'src' | 'dst') => (end === 'src' ? bus.srcWorldSide : bus.dstWorldSide)
    const instOf = (bus: ResolvedTopBusGeometry, end: 'src' | 'dst') => (end === 'src' ? bus.link.src_inst : bus.link.dst_inst)
    const pointOf = (bus: ResolvedTopBusGeometry, end: 'src' | 'dst') => (end === 'src' ? bus.srcWorld : bus.dstWorld)
    // Direction a bus leaves an endpoint in (a die pin is left inward, away from its die edge).
    const leaveNormal = (inst: string, side: 'L' | 'R' | 'B' | 'T'): [number, number] => {
      const s = inst === TOP_IO_INST ? flipEdge(side) : side
      return s === 'L' ? [-1, 0] : s === 'R' ? [1, 0] : s === 'B' ? [0, -1] : [0, 1]
    }
    type PortEnd = { busIdx: number; end: 'src' | 'dst'; along: number; lo: number; hi: number; pinLo: number; pinHi: number }
    const edges = new Map<string, PortEnd[]>()
    out.forEach((bus, busIdx) => {
      for (const end of ['src', 'dst'] as const) {
        const inst = instOf(bus, end)
        const side = sideOf(bus, end)
        const sb = inst !== TOP_IO_INST ? sbByInst.get(inst) : undefined
        if (!sb || !side) continue
        const p = pointOf(bus, end)
        const vert = side === 'L' || side === 'R'
        const fixed = vert ? p[0] : p[1]
        const along = vert ? p[1] : p[0]
        // The polygon edge the port sits on bounds how far it may move.
        const [bx0, by0, bx1, by1] = subblockWorldBbox(sb)
        let lo = vert ? by0 : bx0
        let hi = vert ? by1 : bx1
        const poly = subblockWorldPolygon(sb)
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i]
          const b = poly[(i + 1) % poly.length]
          const [fa, fb, la, lb] = vert ? [a[0], b[0], a[1], b[1]] : [a[1], b[1], a[0], b[0]]
          if (Math.abs(fa - fixed) > 0.5 || Math.abs(fb - fixed) > 0.5) continue
          if (along < Math.min(la, lb) - 0.5 || along > Math.max(la, lb) + 0.5) continue
          lo = Math.min(la, lb)
          hi = Math.max(la, lb)
          break
        }
        // The bus's own pin range along the edge (a lone pin or a bare point is just its position).
        const span = end === 'src' ? bus.srcSpanWorld : bus.dstSpanWorld
        const k = vert ? 1 : 0
        const pinLo = span ? Math.max(lo, Math.min(along, span[0][k], span[1][k])) : along
        const pinHi = span ? Math.min(hi, Math.max(along, span[0][k], span[1][k])) : along
        const key = `${inst}|${side}|${Math.round(fixed * 10)}|${Math.round(lo * 10)}|${Math.round(hi * 10)}`
        const list = edges.get(key) ?? []
        list.push({ busIdx, end, along, lo, hi, pinLo, pinHi })
        edges.set(key, list)
      }
    })
    // Seen from the bunch's common point `ref`, so only where the far ends lie decides the order.
    const fanKey = (e: PortEnd, ref: number) => {
      const bus = out[e.busIdx]
      const side = sideOf(bus, e.end)!
      const far = e.end === 'src' ? 'dst' : 'src'
      const farSide = sideOf(bus, far)
      const own = pointOf(bus, e.end)
      const p = side === 'L' || side === 'R' ? [own[0], ref] : [ref, own[1]]
      const f = pointOf(bus, far)
      const fn = farSide ? leaveNormal(instOf(bus, far), farSide) : [0, 0]
      const inset = portGap * 4
      const fx = f[0] - fn[0] * inset - p[0]
      const fy = f[1] - fn[1] * inset - p[1]
      const n = leaveNormal(instOf(bus, e.end), side)
      const vert = side === 'L' || side === 'R'
      return Math.atan2(vert ? fy : fx, fx * n[0] + fy * n[1])
    }
    // Slope of one port's cost at position `x`: off its own pin range or off the edge (hard), off a
    // bare point port (weight 1), and a faint pull to its real position so it moves inside its pins
    // only as far as needed.
    const HARD = 1e4
    const ranged = (e: PortEnd) => e.pinHi - e.pinLo > 0.5
    const slope = (e: PortEnd, x: number) =>
      (ranged(e) ? HARD : 1) * (x < e.pinLo ? x - e.pinLo : x > e.pinHi ? x - e.pinHi : 0) +
      0.01 * (x - e.along) +
      HARD * (x < e.lo ? x - e.lo : x > e.hi ? x - e.hi : 0)
    for (const list of edges.values()) {
      if (list.length < 2) continue
      list.sort((a, b) => a.along - b.along)
      // Bunches of ports closer than the gap, each fanned in order.
      const order: PortEnd[] = []
      let bunch: PortEnd[] = []
      const flush = () => {
        if (bunch.length > 1) {
          const ref = bunch.reduce((t, e) => t + e.along, 0) / bunch.length
          const keys = new Map(bunch.map(e => [e, fanKey(e, ref)] as const))
          bunch.sort((x, y) => keys.get(x)! - keys.get(y)! || x.along - y.along || out[x.busIdx].link.id.localeCompare(out[y.busIdx].link.id))
        }
        order.push(...bunch)
        bunch = []
      }
      for (const e of list) {
        if (bunch.length > 0 && e.along - bunch[bunch.length - 1].along >= portGap - 1e-6) flush()
        bunch.push(e)
      }
      flush()
      // Closest positions at least `g` apart in that order: with q_k = p_k - k·g the order becomes
      // q non-decreasing, solved by pooling adjacent violators; a pool's position zeroes its summed
      // (monotone) cost slope, found by bisection.
      const place = (seq: PortEnd[], g: number): number[] => {
        const solve = (from: number, to: number): number => {
          let a = Infinity
          let b = -Infinity
          for (let k = from; k <= to; k++) {
            const e = seq[k]
            a = Math.min(a, Math.min(e.along, e.pinLo, e.lo) - k * g - 1)
            b = Math.max(b, Math.max(e.along, e.pinHi, e.hi) - k * g + 1)
          }
          for (let it = 0; it < 60; it++) {
            const m = 0.5 * (a + b)
            let d = 0
            for (let k = from; k <= to; k++) d += slope(seq[k], m + k * g)
            if (d > 0) b = m
            else a = m
          }
          return 0.5 * (a + b)
        }
        const pools: { from: number; to: number; q: number }[] = []
        for (let k = 0; k < seq.length; k++) {
          pools.push({ from: k, to: k, q: solve(k, k) })
          while (pools.length > 1 && pools[pools.length - 2].q > pools[pools.length - 1].q) {
            const top = pools.pop()!
            const prev = pools[pools.length - 1]
            prev.to = top.to
            prev.q = solve(prev.from, prev.to)
          }
        }
        const pos = new Array<number>(seq.length)
        for (const pool of pools) for (let k = pool.from; k <= pool.to; k++) pos[k] = pool.q + k * g
        return pos
      }
      // How far any ranged port ends up outside its own pins.
      const spill = (seq: PortEnd[], pos: number[]) =>
        seq.reduce((m, e, k) => (ranged(e) ? Math.max(m, e.pinLo - pos[k], pos[k] - e.pinHi) : m), 0)
      // The widest gap (up to the readable one) that keeps every ranged port inside its pins; when
      // the fan order itself cannot fit the ranges, the ports keep their order along the edge.
      const fit = (seq: PortEnd[], gMax: number): { pos: number[]; ok: boolean } => {
        const full = place(seq, gMax)
        if (spill(seq, full) <= 0.05) return { pos: full, ok: true }
        if (spill(seq, place(seq, 0)) > 0.05) return { pos: full, ok: false }
        let lo = 0
        let hi = gMax
        for (let it = 0; it < 24; it++) {
          const m = 0.5 * (lo + hi)
          if (spill(seq, place(seq, m)) <= 0.05) lo = m
          else hi = m
        }
        return { pos: place(seq, lo), ok: true }
      }
      const gMax = Math.min(portGap, (list[0].hi - list[0].lo) / (order.length + 1))
      const fanFit = fit(order, gMax)
      const seq = fanFit.ok ? order : [...list]
      const pos = fanFit.ok ? fanFit.pos : fit(seq, gMax).pos
      for (let k = 0; k < seq.length; k++) {
        const e = seq[k]
        const at = pos[k]
        if (Math.abs(at - e.along) < 0.01) continue
        const bus = out[e.busIdx]
        const side = sideOf(bus, e.end)!
        const p = pointOf(bus, e.end)
        const moved: [number, number] = side === 'L' || side === 'R' ? [p[0], at] : [at, p[1]]
        if (e.end === 'src') {
          bus.srcPortWorld = bus.srcPortWorld ?? p
          bus.srcWorld = moved
        } else {
          bus.dstPortWorld = bus.dstPortWorld ?? p
          bus.dstWorld = moved
        }
      }
    }
  }

  const busColors = assignDistinctTopBusColors(out.map(b => b.link))
  for (const b of out) b.color = busColors.get(b.link.id) || TOP_BUS_PALETTE[0]

  for (const idx of touchedBusIndices) {
    const bus = out[idx]
    const S = bus.srcPortWorld ?? bus.srcWorld
    const D = bus.dstPortWorld ?? bus.dstWorld
    const dx = Math.abs(D[0] - S[0])
    const dy = Math.abs(D[1] - S[1])
    bus.manhattanUm = Math.round((dx + dy) * 10) / 10
    bus.euclideanUm = Math.round(Math.hypot(dx, dy) * 10) / 10
    const effSrcSide = bus.link.src_inst === TOP_IO_INST && bus.srcWorldSide ? flipEdge(bus.srcWorldSide) : bus.srcWorldSide
    const effDstSide = bus.link.dst_inst === TOP_IO_INST && bus.dstWorldSide ? flipEdge(bus.dstWorldSide) : bus.dstWorldSide
    const { facing, label } = evaluateBusFacing(S, D, effSrcSide, effDstSide)
    bus.facing = facing
    bus.facingLabel = label
  }

  return out
}

// ---------------------------------------------------------------------------
// Manual / CSV bus input helpers (bus connectivity itself comes from the corporate VWP TopBusResolver)
// ---------------------------------------------------------------------------

const AHB_CHAN_RE = /(?:^|_)(?:hreadyout|hmastlock|hready_in|hready_out|haddr|hwdata|hrdata|htrans|hwrite|hsize|hburst|hprot|hready|hresp|hsel|hlock)(?:_i|_o|_n|_b)?$/i
const AXI_CHAN_RE = /(?:^|_)(?:awvalid|awready|awaddr|awburst|awcache|awlock|awprot|awsize|awlen|awid|arvalid|arready|araddr|arburst|arcache|arlock|arprot|arsize|arlen|arid|wvalid|wready|wdata|wstrb|wlast|wid|bvalid|bready|bresp|bid|rvalid|rready|rdata|rresp|rlast|rid)(?:_i|_o|_n|_b)?$/i
const APB_CHAN_RE = /(?:^|_)(?:penable|pslverr|paddr|pwrite|pwdata|prdata|pready|pprot|pstrb|psel\d*)(?:_i|_o|_n|_b)?$/i

export function inferProtocolFromName(name: string): TopBusProtocol {
  const s = name.replace(/\[\d+(?::\d+)?\]$/g, '')
  const low = s.toLowerCase()
  if (low.includes('ahb') || AHB_CHAN_RE.test(s)) return 'AHB'
  if (low.includes('axi') || AXI_CHAN_RE.test(s)) return 'AXI'
  if (low.includes('apb') || APB_CHAN_RE.test(s)) return 'APB'
  if (/(?:^|_)(?:hclk|aclk|pclk|clk|clock|pll)(?:_|\d|$)/i.test(s)) return 'CLK'
  if (/(?:^|_)(?:irq|intr|interrupt|fiq)(?:_|\d|$)/i.test(s)) return 'IRQ'
  if (/(?:^|_)(?:data|dq|tx|rx|pix|dma|ddr|pcie|serdes|noc|pkt)(?:_|\d|$)/i.test(s)) return 'DATA'
  if (/(?:^|_)(?:ctrl|cfg|csr|rst|reset|req|ack|valid|ready|dbg|dft|bist)(?:_|\d|$)/i.test(s)) return 'CTRL'
  return 'OTHER'
}

export function parseTopBusCsv(
  rawText: string,
  subblocks: TopSubblockEntry[],
): { links: TopBusLink[]; errors: string[] } {
  const lines = rawText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
  const links: TopBusLink[] = []
  const errors: string[] = []
  const validInsts = new Map<string, string>()
  for (const sb of subblocks) {
    validInsts.set(sb.inst_name.toLowerCase(), sb.inst_name)
    if (sb.master) validInsts.set(sb.master.toLowerCase(), sb.inst_name)
    if (sb.bound_block_name) validInsts.set(sb.bound_block_name.toLowerCase(), sb.inst_name)
  }
  validInsts.set('top_io', TOP_IO_INST)
  validInsts.set('__top_io__', TOP_IO_INST)
  validInsts.set('io', TOP_IO_INST)

  const parseSide = (v?: string): 'L' | 'R' | 'B' | 'T' | null => {
    const u = (v || '').trim().toUpperCase()
    if (u === 'L' || u === 'LEFT') return 'L'
    if (u === 'R' || u === 'RIGHT') return 'R'
    if (u === 'T' || u === 'TOP') return 'T'
    if (u === 'B' || u === 'BOTTOM') return 'B'
    return null
  }

  lines.forEach((line, idx) => {
    const cols = line.split(/[,\t]+/).map(c => c.trim())
    if (idx === 0 && /bus/i.test(cols[0]) && /src|from/i.test(cols.join(' '))) return
    if (cols.length < 3) {
      errors.push(`줄 ${idx + 1}: 최소 3열(bus_name, src, dst) 필요`)
      return
    }
    // Support both (bus_name, protocol, src, dst, bits, src_side, dst_side) and (bus_name, src, dst, bits)
    let busName = cols[0]
    let proto: TopBusProtocol
    let rawSrc: string
    let rawDst: string
    let rawBits: string | undefined
    let rawSrcSide: string | undefined
    let rawDstSide: string | undefined

    const maybeProto = cols[1].toUpperCase() as TopBusProtocol
    if (TOP_BUS_PROTOCOLS.includes(maybeProto) && cols.length >= 4) {
      proto = maybeProto
      rawSrc = cols[2]
      rawDst = cols[3]
      rawBits = cols[4]
      rawSrcSide = cols[5]
      rawDstSide = cols[6]
    } else {
      proto = inferProtocolFromName(busName)
      rawSrc = cols[1]
      rawDst = cols[2]
      rawBits = cols[3]
      rawSrcSide = cols[4]
      rawDstSide = cols[5]
    }
    const src = validInsts.get(rawSrc.toLowerCase())
    const dst = validInsts.get(rawDst.toLowerCase())
    if (!src || !dst) {
      errors.push(`줄 ${idx + 1}: 블록을 찾을 수 없음 (${!src ? rawSrc : ''}${!src && !dst ? ', ' : ''}${!dst ? rawDst : ''})`)
      return
    }
    if (src === dst) {
      errors.push(`줄 ${idx + 1}: 출발/도착 블록이 동일함 (${src})`)
      return
    }
    const bits = Math.max(1, Math.min(200000, Number(rawBits) || 32))
    links.push({
      id: `csv_bus_${Date.now()}_${idx}`,
      bus_name: busName || `${proto}_${src}_${dst}`,
      protocol: proto,
      src_inst: src,
      dst_inst: dst,
      bit_width: bits,
      src_side: parseSide(rawSrcSide),
      dst_side: parseSide(rawDstSide),
      source: 'csv',
    })
  })
  return { links, errors }
}

// ---------------------------------------------------------------------------
// TOP Summary Metrics & Initial Plan Builders
// ---------------------------------------------------------------------------

export function computeTopPlanSummary(
  plan: TopFloorplanPlan,
  resolvedBuses: ResolvedTopBusGeometry[],
): TopPlanSummaryMetrics {
  const dieAreaUm2 = plan.die_polygon && plan.die_polygon.length >= 3
    ? polygonArea(plan.die_polygon)
    : plan.die_width_um * plan.die_height_um
  let subblockGrossAreaUm2 = 0
  let totalCoreArea = 0
  let totalStdAreaUm2 = 0
  let totalMacroAreaUm2 = 0
  let overUtilBlockCount = 0

  for (const sb of plan.subblocks) {
    const u = computeSubblockUtil(sb, plan.target_util_pct)
    subblockGrossAreaUm2 += u.grossAreaUm2
    if (sb.kind === 'subblock') {
      totalCoreArea += u.coreAreaUm2
      totalStdAreaUm2 += u.stdAreaUm2
      totalMacroAreaUm2 += u.macroAreaUm2
      if (u.severity === 'critical' || u.severity === 'overflow') overUtilBlockCount += 1
    }
  }

  const packingRatioPct = dieAreaUm2 > 0 ? (subblockGrossAreaUm2 / dieAreaUm2) * 100 : 0
  const freeChannelAreaUm2 = Math.max(0, dieAreaUm2 - subblockGrossAreaUm2)
  const freeChannelPct = dieAreaUm2 > 0 ? (freeChannelAreaUm2 / dieAreaUm2) * 100 : 0
  const availStd = totalCoreArea - totalMacroAreaUm2
  const weightedStdUtilPct = availStd > 0 && totalStdAreaUm2 > 0 ? (totalStdAreaUm2 / availStd) * 100 : null
  const weightedTotalUtilPct = totalCoreArea > 0 && (totalStdAreaUm2 + totalMacroAreaUm2) > 0
    ? ((totalStdAreaUm2 + totalMacroAreaUm2) / totalCoreArea) * 100
    : null

  return {
    dieAreaUm2,
    subblockGrossAreaUm2,
    packingRatioPct,
    freeChannelAreaUm2,
    freeChannelPct,
    totalStdAreaUm2,
    totalMacroAreaUm2,
    weightedStdUtilPct,
    weightedTotalUtilPct,
    totalBusCount: resolvedBuses.length,
    totalBusBits: resolvedBuses.reduce((s, b) => s + b.link.bit_width, 0),
    totalBusManhattanUm: Math.round(resolvedBuses.reduce((s, b) => s + b.manhattanUm, 0) * 10) / 10,
    detourBusCount: resolvedBuses.filter(b => b.facing === 'detour').length,
    overUtilBlockCount,
  }
}

export function matchTopCatalogBlock(
  instName: string,
  masterName: string,
  blocks: TopCatalogBlock[],
): TopCatalogBlock | undefined {
  const nonTop = blocks.filter(b => !b.is_top)
  if (nonTop.length === 0) return undefined

  const cleanMaster = (masterName || '').trim().toLowerCase()
  const instLeaf = ((instName || '').trim().split('/').pop() || '').toLowerCase()
  const cleanInst = instLeaf.replace(/^(?:u|i)_+/i, '')
  const cleanInstBase = cleanInst.replace(/_+\d+$/, '')

  const pickBest = (list: TopCatalogBlock[]): TopCatalogBlock | undefined => {
    if (list.length === 0) return undefined
    return [...list].sort(
      (a, b) =>
        (b.fp_versions.length > 0 ? 1 : 0) - (a.fp_versions.length > 0 ? 1 : 0) ||
        b.block_name.length - a.block_name.length,
    )[0]
  }

  // 1) Exact match on master name or FP version design_name
  if (cleanMaster) {
    const exactMaster = nonTop.filter(
      b =>
        b.block_name.trim().toLowerCase() === cleanMaster ||
        b.fp_versions.some(fv => (fv.design_name || '').trim().toLowerCase() === cleanMaster),
    )
    if (exactMaster.length > 0) return pickBest(exactMaster)
  }

  // 2) Exact match on normalized instance name (or trailing-index stripped base)
  if (cleanInst) {
    const exactInst = nonTop.filter(b => {
      const bn = b.block_name.trim().toLowerCase()
      return bn === cleanInst || (cleanInstBase.length >= 2 && bn === cleanInstBase)
    })
    if (exactInst.length > 0) return pickBest(exactInst)
  }

  // 3) Specific non-empty substring match (preferring blocks with actual FP DBs and longer block names)
  const partial = nonTop.filter(b => {
    const bn = b.block_name.trim().toLowerCase()
    if (bn.length < 2) return false
    const hitMaster = cleanMaster.length >= 2 && (cleanMaster.includes(bn) || bn.includes(cleanMaster))
    const hitInst = cleanInst.length >= 2 && (cleanInst.includes(bn) || bn.includes(cleanInst))
    return hitMaster || hitInst
  })
  return pickBest(partial)
}

export function hydrateAutoBoundSubblockWithBundle(
  sb: TopSubblockEntry,
  bundle: TopSubblockBundle,
  source: 'scene' | 'blank',
  dieWidthUm: number,
  dieHeightUm: number,
): TopSubblockEntry {
  if (sb.kind !== 'subblock' || sb.mode !== 'real_db' || sb.bound_fp_version_id !== bundle.fp_version_id) {
    return sb
  }
  const origW = Math.max(40, Math.round((bundle.die_bbox[2] - bundle.die_bbox[0]) * 10) / 10)
  const origH = Math.max(40, Math.round((bundle.die_bbox[3] - bundle.die_bbox[1]) * 10) / 10)
  const shiftedPoly: [number, number][] | null = bundle.die_polygon && bundle.die_polygon.length >= 3
    ? bundle.die_polygon.map(([px, py]) => [
        Math.round((px - bundle.die_bbox[0]) * 100) / 100,
        Math.round((py - bundle.die_bbox[1]) * 100) / 100,
      ])
    : null
  const stdArea = Number(bundle.stats?.std_cell_area_um2 || bundle.area_summary?.logic_area || 0)
  const hasBundleMacroStat = Boolean(
    (bundle.stats && 'macro_area_um2' in bundle.stats) ||
    bundle.area_summary?.sram_area !== undefined,
  )
  const macArea = Number(bundle.stats?.macro_area_um2 ?? bundle.area_summary?.sram_area ?? 0)
  const areaSource: 'fp_db' | 'area_db' | 'manual' = bundle.stats?.std_cell_area_um2
    ? 'fp_db'
    : bundle.area_summary?.logic_area
      ? 'area_db'
      : sb.area_source

  let nextW = sb.width
  let nextH = sb.height
  let nextPoly = sb.polygon ?? null

  if (source === 'blank') {
    const pad = Math.min(80, Math.round(Math.min(dieWidthUm, dieHeightUm) * 0.04))
    const maxW = Math.max(40, dieWidthUm - 2 * pad)
    const maxH = Math.max(40, dieHeightUm - 2 * pad)
    nextW = Math.min(maxW, origW)
    nextH = Math.min(maxH, origH)
    if (Math.abs(nextW - origW) <= 0.5 && Math.abs(nextH - origH) <= 0.5 && shiftedPoly) {
      nextPoly = shiftedPoly
    }
  } else if (!nextPoly && shiftedPoly && Math.abs(sb.width - origW) <= 0.5 && Math.abs(sb.height - origH) <= 0.5) {
    nextPoly = shiftedPoly
  }

  const nextMaster = source === 'blank' ? (bundle.design_name || sb.master) : sb.master
  const nextStd = stdArea > 0 ? stdArea : sb.est_std_area_um2
  const nextMac = hasBundleMacroStat || macArea > 0 ? macArea : sb.est_macro_area_um2
  const nextAreaUploadId = bundle.area_summary?.id ?? sb.bound_area_upload_id ?? null

  const samePoly =
    (nextPoly === null && (sb.polygon ?? null) === null) ||
    (nextPoly !== null &&
      sb.polygon != null &&
      nextPoly.length === sb.polygon.length &&
      nextPoly.every((pt, i) => pt[0] === sb.polygon![i][0] && pt[1] === sb.polygon![i][1]))

  if (
    sb.orig_db_width === origW &&
    sb.orig_db_height === origH &&
    sb.width === nextW &&
    sb.height === nextH &&
    samePoly &&
    sb.master === nextMaster &&
    sb.est_std_area_um2 === nextStd &&
    sb.est_macro_area_um2 === nextMac &&
    sb.area_source === areaSource &&
    (sb.bound_area_upload_id ?? null) === nextAreaUploadId
  ) {
    return sb
  }

  return {
    ...sb,
    master: nextMaster,
    orig_db_width: origW,
    orig_db_height: origH,
    width: nextW,
    height: nextH,
    polygon: nextPoly,
    bound_area_upload_id: nextAreaUploadId,
    est_std_area_um2: nextStd,
    est_macro_area_um2: nextMac,
    area_source: areaSource,
  }
}

export function buildTopPlanFromScene(
  scene: FloorplanScene,
  baseFpVersionId: string | null,
  catalog: TopCatalogData | null,
): TopFloorplanPlan {
  const [x0, y0, x1, y1] = scene.die_bbox
  const dieW = Math.max(100, Math.round((x1 - x0) * 10) / 10)
  const dieH = Math.max(100, Math.round((y1 - y0) * 10) / 10)
  const blocks = catalog?.blocks || []

  const subblocks: TopSubblockEntry[] = scene.macros.map((m, idx) => {
    const matchedBlk = m.kind === 'subblock' ? matchTopCatalogBlock(m.inst_name, m.master, blocks) : undefined
    const latestFp = matchedBlk?.fp_versions?.[0]
    const hasRealDb = Boolean(m.kind === 'subblock' && latestFp)
    const latestArea = matchedBlk?.area_uploads?.[0]
    const w = Math.round(m.width * 10) / 10
    const h = Math.round(m.height * 10) / 10
    const origDbW = hasRealDb
      ? (latestFp!.stats?.die_width_um ? Math.max(40, Math.round(latestFp!.stats.die_width_um * 10) / 10) : w)
      : null
    const origDbH = hasRealDb
      ? (latestFp!.stats?.die_height_um ? Math.max(40, Math.round(latestFp!.stats.die_height_um * 10) / 10) : h)
      : null
    const estStd = Number(latestFp?.stats?.std_cell_area_um2 || latestArea?.logic_area || 0)
    const hasKnownMacroStat = Boolean(
      (latestFp?.stats && 'macro_area_um2' in latestFp.stats) ||
      latestArea?.sram_area !== undefined,
    )
    const estMac = Number(latestFp?.stats?.macro_area_um2 ?? latestArea?.sram_area ?? 0)
    const boxArea = m.polygon && m.polygon.length >= 3 ? polygonArea(m.polygon) : m.width * m.height
    // Default sensible black-box area estimate (~56% std, 14% macro) only if subblock has zero DB area yet
    const fallbackStd = m.kind === 'subblock' && estStd === 0 ? Math.round(boxArea * 0.56) : estStd
    const fallbackMac = m.kind === 'subblock' && estMac === 0 && !hasKnownMacroStat ? Math.round(boxArea * 0.14) : estMac
    return {
      id: m.inst_name,
      inst_name: m.inst_name,
      master: m.master,
      kind: m.kind === 'subblock' ? 'subblock' : 'macro',
      mode: hasRealDb ? 'real_db' : 'blackbox',
      llx: Math.round((m.llx - x0) * 10) / 10,
      lly: Math.round((m.lly - y0) * 10) / 10,
      width: w,
      height: h,
      orient: m.orient,
      halo_um: [...m.halo_um] as [number, number, number, number],
      core_margin_um: 0,
      polygon: m.polygon ? m.polygon.map(([u, v]) => [u, v] as [number, number]) : null,
      color: TOP_SUBBLOCK_PALETTE[idx % TOP_SUBBLOCK_PALETTE.length],
      locked: false,
      bound_block_id: matchedBlk?.block_id ?? null,
      bound_block_name: matchedBlk?.block_name ?? null,
      bound_fp_version_id: hasRealDb ? latestFp!.id : null,
      bound_fp_ver: hasRealDb ? latestFp!.fp_ver : null,
      bound_area_upload_id: latestArea?.id ?? null,
      orig_db_width: origDbW,
      orig_db_height: origDbH,
      est_std_area_um2: fallbackStd,
      est_macro_area_um2: fallbackMac,
      area_source: estStd > 0 ? (latestFp?.stats?.std_cell_area_um2 ? 'fp_db' : 'area_db') : 'manual',
      target_util_pct: null,
      custom_pins: [],
    }
  })

  const shiftedDiePoly = scene.die_polygon && scene.die_polygon.length >= 3
    ? scene.die_polygon.map(([px, py]) => [Math.round((px - x0) * 10) / 10, Math.round((py - y0) * 10) / 10] as [number, number])
    : null

  const shiftedPins = (scene.pins || []).map(p => ({
    ...p,
    x: Math.round((p.x - x0) * 10) / 10,
    y: Math.round((p.y - y0) * 10) / 10,
  }))

  // 이전 이름 추정(def_net/auto_match) 링크는 버리고 사내 TopBusResolver 결과(corporate)만 사용한다.
  const defLinks: TopBusLink[] = (scene.top_bus_links || [])
    .filter(l => l.source === 'corporate')
    .map(l => ({ ...l }))

  return {
    base_fp_version_id: baseFpVersionId,
    title: `${scene.design_name} TOP Plan (${scene.fp_ver})`,
    note: '',
    die_width_um: dieW,
    die_height_um: dieH,
    die_polygon: shiftedDiePoly,
    target_util_pct: 70,
    subblocks,
    bus_links: defLinks,
    top_pins: shiftedPins,
  }
}

export function buildBlankTopPlan(
  projectName: string,
  dieWidthUm: number,
  dieHeightUm: number,
  catalog: TopCatalogData | null,
  autoPopulateFromCatalog = true,
): TopFloorplanPlan {
  const dieW = Math.max(200, Math.round(dieWidthUm))
  const dieH = Math.max(200, Math.round(dieHeightUm))
  const subblocks: TopSubblockEntry[] = []

  if (autoPopulateFromCatalog && catalog) {
    const nonTopBlocks = catalog.blocks.filter(b => !b.is_top)
    const cols = Math.max(1, Math.ceil(Math.sqrt(nonTopBlocks.length || 1)))
    const rows = Math.max(1, Math.ceil((nonTopBlocks.length || 1) / cols))
    const pad = Math.min(80, Math.round(Math.min(dieW, dieH) * 0.04))
    const gap = Math.min(60, Math.round(Math.min(dieW, dieH) * 0.03))
    const cellW = Math.max(120, Math.floor((dieW - 2 * pad - (cols - 1) * gap) / cols))
    const cellH = Math.max(120, Math.floor((dieH - 2 * pad - (rows - 1) * gap) / rows))

    nonTopBlocks.forEach((blk, idx) => {
      const col = idx % cols
      const row = Math.floor(idx / cols)
      const latestFp = blk.fp_versions[0]
      const hasRealDb = Boolean(latestFp)
      const latestArea = blk.area_uploads[0]
      const origDbW = hasRealDb && latestFp.stats?.die_width_um
        ? Math.max(40, Math.round(latestFp.stats.die_width_um * 10) / 10)
        : null
      const origDbH = hasRealDb && latestFp.stats?.die_height_um
        ? Math.max(40, Math.round(latestFp.stats.die_height_um * 10) / 10)
        : null
      const w = origDbW ? Math.min(dieW - 2 * pad, origDbW) : cellW
      const h = origDbH ? Math.min(dieH - 2 * pad, origDbH) : cellH
      const hasKnownMacroStat = Boolean(
        (latestFp?.stats && 'macro_area_um2' in latestFp.stats) ||
        latestArea?.sram_area !== undefined,
      )
      const estStd = Number(latestFp?.stats?.std_cell_area_um2 || latestArea?.logic_area || Math.round(w * h * 0.52))
      const rawMac = Number(latestFp?.stats?.macro_area_um2 ?? latestArea?.sram_area ?? 0)
      const estMac = rawMac === 0 && !hasKnownMacroStat ? Math.round(w * h * 0.14) : rawMac
      subblocks.push({
        id: `u_${blk.block_name.toLowerCase()}`,
        inst_name: `u_${blk.block_name.toLowerCase()}`,
        master: hasRealDb && latestFp.design_name ? latestFp.design_name : blk.block_name,
        kind: 'subblock',
        mode: hasRealDb ? 'real_db' : 'blackbox',
        llx: pad + col * (cellW + gap),
        lly: Math.max(pad, dieH - pad - (row + 1) * cellH - row * gap),
        width: w,
        height: h,
        orient: 'N',
        halo_um: [15, 15, 15, 15],
        core_margin_um: 0,
        polygon: null,
        color: TOP_SUBBLOCK_PALETTE[idx % TOP_SUBBLOCK_PALETTE.length],
        locked: false,
        bound_block_id: blk.block_id,
        bound_block_name: blk.block_name,
        bound_fp_version_id: hasRealDb ? latestFp.id : null,
        bound_fp_ver: hasRealDb ? latestFp.fp_ver : null,
        bound_area_upload_id: latestArea?.id ?? null,
        orig_db_width: hasRealDb ? (origDbW ?? w) : null,
        orig_db_height: hasRealDb ? (origDbH ?? h) : null,
        est_std_area_um2: estStd,
        est_macro_area_um2: estMac,
        area_source: latestFp?.stats?.std_cell_area_um2 ? 'fp_db' : latestArea?.logic_area ? 'area_db' : 'manual',
        target_util_pct: null,
        custom_pins: [],
      })
    })
  }

  return {
    base_fp_version_id: null,
    title: `${projectName || 'SOC_TOP'} 초기 TOP What-if`,
    note: 'DEF 업로드 전 백지 TOP Floorplan 계획',
    die_width_um: dieW,
    die_height_um: dieH,
    die_polygon: [[0, 0], [dieW, 0], [dieW, dieH], [0, dieH]],
    target_util_pct: 70,
    subblocks,
    bus_links: [],
    top_pins: [],
  }
}

// ---------------------------------------------------------------------------
// Export Helpers (Summary CSV & Placement/Resize Guide Tcl)
// ---------------------------------------------------------------------------

export function exportTopPlanCsv(plan: TopFloorplanPlan): string {
  const header = [
    'inst_name', 'master', 'kind', 'mode', 'bound_fp_ver',
    'llx_um', 'lly_um', 'width_um', 'height_um', 'orient',
    'orig_db_w_um', 'orig_db_h_um', 'gross_area_um2', 'std_area_um2', 'macro_area_um2',
    'std_util_pct', 'total_util_pct', 'status',
  ]
  const rows = plan.subblocks.map(sb => {
    const u = computeSubblockUtil(sb, plan.target_util_pct)
    return [
      sb.inst_name,
      sb.master,
      sb.kind,
      sb.mode,
      sb.bound_fp_ver || '',
      sb.llx.toFixed(2),
      sb.lly.toFixed(2),
      sb.width.toFixed(2),
      sb.height.toFixed(2),
      sb.orient,
      sb.orig_db_width ? sb.orig_db_width.toFixed(2) : '',
      sb.orig_db_height ? sb.orig_db_height.toFixed(2) : '',
      u.grossAreaUm2.toFixed(1),
      u.stdAreaUm2.toFixed(1),
      u.macroAreaUm2.toFixed(1),
      u.stdUtilPct !== null && u.stdUtilPct < 999 ? u.stdUtilPct.toFixed(1) : 'OVERFLOW',
      u.totalUtilPct !== null ? u.totalUtilPct.toFixed(1) : '',
      u.statusLabel,
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')
  })
  return [header.join(','), ...rows].join('\n') + '\n'
}

export function exportTopPlanTcl(
  plan: TopFloorplanPlan,
  fmt: 'innovus' | 'icc2',
): string {
  const collisions = evaluateTopPlanCollisions(plan)
  const lines: string[] = [
    `# Design Atlas — TOP Floorplan Review & Resize Guide (${fmt === 'innovus' ? 'Cadence Innovus' : 'Synopsys ICC2 / Fusion Compiler'})`,
    `# Plan: ${plan.title}`,
    `# Die: ${plan.die_width_um.toFixed(2)} x ${plan.die_height_um.toFixed(2)} um | Target Util: ${plan.target_util_pct}%`,
    `# Sub-blocks: ${plan.subblocks.length} | OOB: ${collisions.outOfBounds.length} | Overlaps: ${collisions.overlaps.length}`,
    '',
  ]

  for (const sb of plan.subblocks) {
    const u = computeSubblockUtil(sb, plan.target_util_pct)
    const utilStr = u.stdUtilPct !== null && u.stdUtilPct < 999 ? `${u.stdUtilPct.toFixed(1)}%` : 'OVERFLOW'
    const resized = Boolean(
      sb.orig_db_width && sb.orig_db_height &&
      (Math.abs(sb.width - sb.orig_db_width) > 0.2 || Math.abs(sb.height - sb.orig_db_height) > 0.2),
    )
    lines.push(
      `# [${sb.mode.toUpperCase()}] ${sb.inst_name} (${sb.master}) | W=${sb.width.toFixed(2)} H=${sb.height.toFixed(2)} | StdUtil=${utilStr}${resized ? ` (RESIZED from ${sb.orig_db_width?.toFixed(1)}x${sb.orig_db_height?.toFixed(1)})` : ''}`,
    )
    if (fmt === 'innovus') {
      lines.push(`placeInstance {${sb.inst_name}} ${sb.llx.toFixed(3)} ${sb.lly.toFixed(3)} ${sb.orient} -fixed`)
      const [hl, hb, hr, ht] = sb.halo_um
      if (hl > 0 || hb > 0 || hr > 0 || ht > 0) {
        lines.push(`addHaloToBlock ${hl.toFixed(2)} ${hb.toFixed(2)} ${hr.toFixed(2)} ${ht.toFixed(2)} {${sb.inst_name}}`)
      }
      if (sb.kind === 'subblock' && (sb.mode === 'blackbox' || resized)) {
        lines.push(`# Block floorplan target size: floorPlan -s ${sb.width.toFixed(2)} ${sb.height.toFixed(2)} 0 0 0 0  ;# inside ${sb.master}`)
      }
    } else {
      const iccOri = DEF_TO_ICC2[sb.orient] || 'R0'
      lines.push(`set _blk [get_cells -quiet {${sb.inst_name}}]`)
      lines.push('if {[sizeof_collection $_blk] > 0} {')
      lines.push(`  set_attribute $_blk orientation ${iccOri}`)
      lines.push(`  set_attribute $_blk origin {${sb.llx.toFixed(3)} ${sb.lly.toFixed(3)}}`)
      lines.push('  set_attribute $_blk physical_status fixed')
      const [hl, hb, hr, ht] = sb.halo_um
      if (hl > 0 || hb > 0 || hr > 0 || ht > 0) {
        lines.push(`  create_keepout_margin -type hard -outer {${hl.toFixed(2)} ${hb.toFixed(2)} ${hr.toFixed(2)} ${ht.toFixed(2)}} $_blk`)
      }
      lines.push('}')
      if (sb.kind === 'subblock' && (sb.mode === 'blackbox' || resized)) {
        lines.push(`# Block boundary resize target: initialize_floorplan -side_length {${sb.width.toFixed(2)} ${sb.height.toFixed(2)}}  ;# inside ${sb.master}`)
      }
    }
    lines.push('')
  }
  if (fmt === 'icc2') lines.push('unset -nocomplain _blk\n')
  return lines.join('\n')
}
