import { clamp, round1, round2 } from '@/lib/math'
import {
  offsetPolygonHalo,
  orientedSize,
  pointInPolygon,
  polygonArea,
  polygonsOverlap,
  type MacroBox,
  type Orient,
  type PinMarker,
} from '../floorplanApi'
import type { TopDrawing } from '../topDrawing'
import i18n from '@/lib/i18n'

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

/** A pad or pin box at its real size; shown on the plan, not counted as a block. */
export interface TopPad {
  id: string
  name: string
  llx: number
  lly: number
  width: number
  height: number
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
  pads?: TopPad[]
  /** Source drawing under the plan. Saved plans only say `has_drawing` until it is loaded. */
  drawing?: TopDrawing | null
  has_drawing?: boolean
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
  return polygon.map(([u, v]) => [round2(u * sx), round2(v * sy)])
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
    if (pArea > 0) return clamp(pArea / boxArea, 0.05, 1)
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
  const clampedW = Math.max(20, round1(nextW))
  const clampedH = Math.max(20, round1(nextH))
  const sx = sb.width > 0 ? clampedW / sb.width : 1
  const sy = sb.height > 0 ? clampedH / sb.height : 1
  const scaledPoly = scaleLocalPolygon(sb.polygon, sb.width, sb.height, clampedW, clampedH)
  const scaledPins = (sb.custom_pins || []).map(p => ({
    ...p,
    x: round2(p.x * sx),
    y: round2(p.y * sy),
  }))
  return {
    ...sb,
    llx: nextLlx !== undefined ? round1(nextLlx) : sb.llx,
    lly: nextLly !== undefined ? round1(nextLly) : sb.lly,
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
          ? [round2(link.src_local_xy[0] * sx), round2(link.src_local_xy[1] * sy)]
          : link.src_local_xy,
        src_span: link.src_span
          ? [
              round2(link.src_span[0] * sx),
              round2(link.src_span[1] * sy),
              round2(link.src_span[2] * sx),
              round2(link.src_span[3] * sy),
            ]
          : link.src_span,
      }
    }
    if (link.dst_inst === instName) {
      next = {
        ...next,
        dst_local_xy: link.dst_local_xy
          ? [round2(link.dst_local_xy[0] * sx), round2(link.dst_local_xy[1] * sy)]
          : link.dst_local_xy,
        dst_span: link.dst_span
          ? [
              round2(link.dst_span[0] * sx),
              round2(link.dst_span[1] * sy),
              round2(link.dst_span[2] * sx),
              round2(link.dst_span[3] * sy),
            ]
          : link.dst_span,
      }
    }
    return next
  })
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
  const f = clamp(frac, 0.08, 0.92)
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

function sideNormal(side: 'L' | 'R' | 'B' | 'T'): [number, number] {
  if (side === 'L') return [-1, 0]
  if (side === 'R') return [1, 0]
  if (side === 'B') return [0, -1]
  return [0, 1]
}

/**
 * Project a bus endpoint onto the block's real outer boundary edge that faces `worldSide`.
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
    vertical ? [fixed, clamp(p[1], lo, hi)] : [clamp(p[0], lo, hi), fixed]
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

export function evaluateBusFacing(
  srcWorld: [number, number],
  dstWorld: [number, number],
  srcSide: 'L' | 'R' | 'B' | 'T' | null,
  dstSide: 'L' | 'R' | 'B' | 'T' | null,
): { facing: BusFacingStatus; label: string } {
  if (!srcSide || !dstSide) return { facing: 'unknown', label: i18n.t('포트 위치 미지정') }
  const vx = dstWorld[0] - srcWorld[0]
  const vy = dstWorld[1] - srcWorld[1]
  const len = Math.hypot(vx, vy)
  if (len < 1e-3) return { facing: 'aligned', label: i18n.t('인접 대향') }
  const ux = vx / len
  const uy = vy / len
  const [snx, sny] = sideNormal(srcSide)
  const [dnx, dny] = sideNormal(dstSide)
  const srcDot = snx * ux + sny * uy
  const dstDot = dnx * (-ux) + dny * (-uy)
  if (srcDot >= 0.35 && dstDot >= 0.35) {
    return { facing: 'aligned', label: i18n.t('정면 대향') }
  }
  if (srcDot < -0.25 || dstDot < -0.25) {
    return { facing: 'detour', label: i18n.t('반대편 포트 (우회)') }
  }
  return { facing: 'orthogonal', label: i18n.t('직교 방향') }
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
    const manhattanUm = round1(dx + dy)
    const euclideanUm = round1(Math.hypot(dx, dy))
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

  // Spread explicit block ports that coincide on one block edge while keeping lengths & facing
  // measured from the real ports (`srcPortWorld`).
  {
    const portGap = topBusTrackGapUm(plan.die_width_um, plan.die_height_um) * 1.1
    const sideOf = (bus: ResolvedTopBusGeometry, end: 'src' | 'dst') => (end === 'src' ? bus.srcWorldSide : bus.dstWorldSide)
    const instOf = (bus: ResolvedTopBusGeometry, end: 'src' | 'dst') => (end === 'src' ? bus.link.src_inst : bus.link.dst_inst)
    const pointOf = (bus: ResolvedTopBusGeometry, end: 'src' | 'dst') => (end === 'src' ? bus.srcWorld : bus.dstWorld)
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
    const slope = (e: PortEnd, x: number) =>
      (x < e.pinLo ? x - e.pinLo : x > e.pinHi ? x - e.pinHi : 0) +
      0.01 * (x - e.along) +
      1e4 * (x < e.lo ? x - e.lo : x > e.hi ? x - e.hi : 0)
    for (const list of edges.values()) {
      if (list.length < 2) continue
      list.sort((a, b) => a.along - b.along)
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
      const g = Math.min(portGap, (list[0].hi - list[0].lo) / (order.length + 1))
      const solve = (from: number, to: number): number => {
        let a = Infinity
        let b = -Infinity
        for (let k = from; k <= to; k++) {
          const e = order[k]
          a = Math.min(a, Math.min(e.along, e.pinLo, e.lo) - k * g - 1)
          b = Math.max(b, Math.max(e.along, e.pinHi, e.hi) - k * g + 1)
        }
        for (let it = 0; it < 60; it++) {
          const m = 0.5 * (a + b)
          let d = 0
          for (let k = from; k <= to; k++) d += slope(order[k], m + k * g)
          if (d > 0) b = m
          else a = m
        }
        return 0.5 * (a + b)
      }
      const pools: { from: number; to: number; q: number }[] = []
      for (let k = 0; k < order.length; k++) {
        pools.push({ from: k, to: k, q: solve(k, k) })
        while (pools.length > 1 && pools[pools.length - 2].q > pools[pools.length - 1].q) {
          const top = pools.pop()!
          const prev = pools[pools.length - 1]
          prev.to = top.to
          prev.q = solve(prev.from, prev.to)
        }
      }
      for (const pool of pools) {
        for (let k = pool.from; k <= pool.to; k++) {
          const e = order[k]
          const pos = pool.q + k * g
          if (Math.abs(pos - e.along) < 0.01) continue
          const bus = out[e.busIdx]
          const side = sideOf(bus, e.end)!
          const p = pointOf(bus, e.end)
          const moved: [number, number] = side === 'L' || side === 'R' ? [p[0], pos] : [pos, p[1]]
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
  }

  const busColors = assignDistinctTopBusColors(out.map(b => b.link))
  for (const b of out) b.color = busColors.get(b.link.id) || TOP_BUS_PALETTE[0]

  for (const idx of touchedBusIndices) {
    const bus = out[idx]
    const S = bus.srcPortWorld ?? bus.srcWorld
    const D = bus.dstPortWorld ?? bus.dstWorld
    const dx = Math.abs(D[0] - S[0])
    const dy = Math.abs(D[1] - S[1])
    bus.manhattanUm = round1(dx + dy)
    bus.euclideanUm = round1(Math.hypot(dx, dy))
    const effSrcSide = bus.link.src_inst === TOP_IO_INST && bus.srcWorldSide ? flipEdge(bus.srcWorldSide) : bus.srcWorldSide
    const effDstSide = bus.link.dst_inst === TOP_IO_INST && bus.dstWorldSide ? flipEdge(bus.dstWorldSide) : bus.dstWorldSide
    const { facing, label } = evaluateBusFacing(S, D, effSrcSide, effDstSide)
    bus.facing = facing
    bus.facingLabel = label
  }

  return out
}
