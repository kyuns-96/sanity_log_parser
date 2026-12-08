import {
  offsetPolygonHalo,
  orientedSize,
  type Orient,
} from './floorplanApi'
import {
  computeChopSegments,
  getRulerLegs,
  type Pt,
  type RulerItem,
  type RulerObstacle,
} from './rulerGeometry'
import type { ComputedRulerEntry } from './canvas/RulerOverlay'
import {
  exportTopPlanCsv,
  exportTopPlanTcl,
  subblockWorldBbox,
  subblockWorldPolygon,
  type TopFloorplanPlan,
  type TopSubblockEntry,
} from './topFloorplan'
import type { TopAlignEdge } from './topCommandSchema'

export type TopCanvasTool = 'inspect' | 'place' | 'polygon' | 'bus' | 'ruler'

export type TopCanvasLayers = {
  internalMacros: boolean
  ports: boolean
  buses: boolean
  utilTint: boolean
  halo: boolean
  origOutline: boolean
  labels: boolean
  /** Names of Hard IP / Macro entries (under `labels`). */
  macroLabels: boolean
  /** Show only the last hierarchy segment of instance names (`u_soc/u_ddr/u_phy0` → `u_phy0`). */
  leafNames: boolean
  /** Every bus in its own colour; off, buses rest in one calm ink and take their colour on focus. */
  busColors: boolean
}

export const DEFAULT_TOP_CANVAS_LAYERS: TopCanvasLayers = {
  internalMacros: true,
  ports: true,
  buses: true,
  utilTint: true,
  halo: true,
  origOutline: true,
  labels: true,
  macroLabels: true,
  leafNames: false,
  busColors: false,
}

export const TOP_LAYER_META: { key: keyof TopCanvasLayers; label: string }[] = [
  { key: 'buses', label: 'Port / Bus 연결선' },
  { key: 'ports', label: 'Sub-block 경계 포트' },
  { key: 'internalMacros', label: '실제 DB 내부 SRAM/IP' },
  { key: 'utilTint', label: 'Utilization 상태 채색' },
  { key: 'halo', label: 'Halo Keepout 영역' },
  { key: 'origOutline', label: '리사이즈 시 원본 DB 외곽' },
  { key: 'labels', label: '블록 · Util · 버스 라벨' },
  { key: 'macroLabels', label: 'Hard IP · Macro 이름' },
]

/** Display options listed under the layers (not counted as layers). */
export const TOP_DISPLAY_OPTION_META: { key: keyof TopCanvasLayers; label: string }[] = [
  { key: 'leafNames', label: '마지막 셀 이름만 (계층 경로 생략)' },
  { key: 'busColors', label: '버스별 색 항상 표시 (끄면 선택·호버 시에만)' },
]

/** Last hierarchy segment of an instance name; escaped slashes (`\/`) stay part of the name. */
export function leafInstName(name: string): string {
  const parts = name.split(/(?<!\\)\//).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : name
}

export type TopQuickSelectFilter = 'all' | 'subblock' | 'macro' | 'real_db' | 'blackbox' | 'clear'

export const TOP_TOOL_HINT: Record<TopCanvasTool, string> = {
  inspect: '클릭 선택 · 빈 공간 드래그 화면 이동 · Shift+드래그 다중 선택 · 방향키 이동 · K 자 · F 맞춤 · 배치 버튼으로 이동/편집 진입',
  place: '드래그 이동 · 빈 공간 드래그 다중 선택 · 우클릭 변/꼭짓점 편집 · Alt 스냅 해제 · R 회전 · K 자 · F 맞춤 · Esc 선택으로',
  polygon: '파란 변/꼭짓점 드래그로 L·T자 편집 · 변 우클릭 꼭짓점 추가 · 꼭짓점 우클릭 제거 · F 맞춤 · Esc 선택으로',
  bus: '블록 클릭 시 연결 버스 강조 · 버스선 클릭 시 상세 인스펙터 이동 · 드래그 화면 이동 · Esc 선택으로',
  ruler: '클릭·드래그 거리 측정 (Shift 대각선 · Alt 스냅 해제) · 빈 공간 더블클릭 채널 자동 측정 · Shift+K 모두 지우기 · Esc 선택으로',
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function polyBbox(pts: Pt[]): [number, number, number, number] {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const [x, y] of pts) {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return [minX, minY, maxX, maxY]
}

export function selectTopSubblocksByFilter(
  subblocks: readonly TopSubblockEntry[],
  filter: TopQuickSelectFilter,
): string[] {
  if (filter === 'clear') return []
  if (filter === 'all') return subblocks.map(s => s.inst_name)
  if (filter === 'subblock') return subblocks.filter(s => s.kind === 'subblock').map(s => s.inst_name)
  if (filter === 'macro') return subblocks.filter(s => s.kind === 'macro').map(s => s.inst_name)
  if (filter === 'real_db') return subblocks.filter(s => s.mode === 'real_db').map(s => s.inst_name)
  if (filter === 'blackbox') return subblocks.filter(s => s.mode === 'blackbox').map(s => s.inst_name)
  return []
}

/**
 * Align selected TOP sub-blocks along an edge or center axis.
 * Mirrors Macro Place's `alignEdges`: locked members act as anchors when present.
 */
export function alignTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  edge: TopAlignEdge,
): { plan: TopFloorplanPlan; movedCount: number } {
  const targets = plan.subblocks.filter(s => selectedInsts.has(s.inst_name))
  if (targets.length < 2) return { plan, movedCount: 0 }
  const anchors = targets.filter(s => s.locked)
  const refSet = anchors.length > 0 ? anchors : targets
  const refBoxes = refSet.map(s => subblockWorldBbox(s))
  const minX = Math.min(...refBoxes.map(b => b[0]))
  const maxX = Math.max(...refBoxes.map(b => b[2]))
  const minY = Math.min(...refBoxes.map(b => b[1]))
  const maxY = Math.max(...refBoxes.map(b => b[3]))
  const midX = (minX + maxX) * 0.5
  const midY = (minY + maxY) * 0.5

  let movedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    if (!selectedInsts.has(sb.inst_name) || sb.locked) return sb
    const [x0, y0, x1, y1] = subblockWorldBbox(sb)
    const bw = x1 - x0
    const bh = y1 - y0
    let nx = sb.llx
    let ny = sb.lly
    if (edge === 'left') nx = round1(minX)
    else if (edge === 'right') nx = round1(maxX - bw)
    else if (edge === 'hcenter') nx = round1(midX - bw * 0.5)
    else if (edge === 'bottom') ny = round1(minY)
    else if (edge === 'top') ny = round1(maxY - bh)
    else if (edge === 'vcenter') ny = round1(midY - bh * 0.5)
    if (nx === sb.llx && ny === sb.lly) return sb
    movedCount += 1
    return { ...sb, llx: nx, lly: ny }
  })
  if (movedCount === 0) return { plan, movedCount: 0 }
  return { plan: { ...plan, subblocks: nextSubblocks }, movedCount }
}

/**
 * Stack selected TOP sub-blocks along X or Y with a uniform channel gap (µm),
 * respecting each block's halo margins (same convention as Macro Place).
 */
export function stackTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  axis: 'x' | 'y',
  gapUm: number,
): { plan: TopFloorplanPlan; movedCount: number } {
  const targets = plan.subblocks.filter(s => selectedInsts.has(s.inst_name))
  if (targets.length < 2) return { plan, movedCount: 0 }
  const safeGap = Math.max(0, Math.min(2000, Number.isFinite(gapUm) ? gapUm : 20))
  const sorted = [...targets].sort((a, b) => {
    const ba = subblockWorldBbox(a)
    const bb = subblockWorldBbox(b)
    return axis === 'x' ? ba[0] - bb[0] : ba[1] - bb[1]
  })
  const firstBox = subblockWorldBbox(sorted[0])
  let cursor = axis === 'x' ? firstBox[0] : firstBox[1]
  const fixedCross = axis === 'x' ? firstBox[1] : firstBox[0]
  const posMap = new Map<string, { llx: number; lly: number }>()

  for (let i = 0; i < sorted.length; i++) {
    const sb = sorted[i]
    const [x0, y0, x1, y1] = subblockWorldBbox(sb)
    const bw = x1 - x0
    const bh = y1 - y0
    const [hl, hb, hr, ht] = sb.halo_um
    if (sb.locked) {
      cursor = axis === 'x' ? x1 + hr + safeGap : y1 + ht + safeGap
      continue
    }
    if (axis === 'x') {
      const placeX = i === 0 ? cursor : cursor + hl
      posMap.set(sb.inst_name, { llx: round1(placeX), lly: round1(fixedCross) })
      cursor = placeX + bw + hr + safeGap
    } else {
      const placeY = i === 0 ? cursor : cursor + hb
      posMap.set(sb.inst_name, { llx: round1(fixedCross), lly: round1(placeY) })
      cursor = placeY + bh + ht + safeGap
    }
  }

  let movedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    const nextPos = posMap.get(sb.inst_name)
    if (!nextPos || (nextPos.llx === sb.llx && nextPos.lly === sb.lly)) return sb
    movedCount += 1
    return { ...sb, llx: nextPos.llx, lly: nextPos.lly }
  })
  if (movedCount === 0) return { plan, movedCount: 0 }
  return { plan: { ...plan, subblocks: nextSubblocks }, movedCount }
}

/** Rotate or mirror all unlocked selected TOP sub-blocks in place (preserving each center). */
export function orientTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  fn: (o: Orient) => Orient,
): { plan: TopFloorplanPlan; changedCount: number } {
  let changedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    if (!selectedInsts.has(sb.inst_name) || sb.locked) return sb
    const nextOrient = fn(sb.orient)
    if (nextOrient === sb.orient) return sb
    const [oldW, oldH] = orientedSize(sb.width, sb.height, sb.orient)
    const [newW, newH] = orientedSize(sb.width, sb.height, nextOrient)
    const cx = sb.llx + oldW * 0.5
    const cy = sb.lly + oldH * 0.5
    changedCount += 1
    return {
      ...sb,
      orient: nextOrient,
      llx: round1(cx - newW * 0.5),
      lly: round1(cy - newH * 0.5),
    }
  })
  if (changedCount === 0) return { plan, changedCount: 0 }
  return { plan: { ...plan, subblocks: nextSubblocks }, changedCount }
}

export function toggleLockTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  explicitLock?: boolean,
): { plan: TopFloorplanPlan; locked: boolean; changedCount: number } {
  const targets = plan.subblocks.filter(s => selectedInsts.has(s.inst_name))
  if (!targets.length) return { plan, locked: false, changedCount: 0 }
  const allLocked = targets.every(s => s.locked)
  const targetLocked = explicitLock !== undefined ? explicitLock : !allLocked
  let changedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    if (!selectedInsts.has(sb.inst_name) || sb.locked === targetLocked) return sb
    changedCount += 1
    return { ...sb, locked: targetLocked }
  })
  return {
    plan: changedCount > 0 ? { ...plan, subblocks: nextSubblocks } : plan,
    locked: targetLocked,
    changedCount,
  }
}

export function nudgeTopSubblocks(
  plan: TopFloorplanPlan,
  selectedInsts: ReadonlySet<string>,
  dxUm: number,
  dyUm: number,
): { plan: TopFloorplanPlan; movedCount: number } {
  if (dxUm === 0 && dyUm === 0) return { plan, movedCount: 0 }
  let movedCount = 0
  const nextSubblocks = plan.subblocks.map(sb => {
    if (!selectedInsts.has(sb.inst_name) || sb.locked) return sb
    movedCount += 1
    return {
      ...sb,
      llx: round1(sb.llx + dxUm),
      lly: round1(sb.lly + dyUm),
    }
  })
  if (movedCount === 0) return { plan, movedCount: 0 }
  return { plan: { ...plan, subblocks: nextSubblocks }, movedCount }
}

/** Build shared RulerObstacle polygons from a TOP Floorplan plan so RulerOverlay works identically to Macro Place. */
export function buildTopRulerObstacles(
  plan: TopFloorplanPlan,
  includeHalo: boolean,
): RulerObstacle[] {
  const out: RulerObstacle[] = []
  const dieW = Math.max(100, plan.die_width_um)
  const dieH = Math.max(100, plan.die_height_um)
  const diePts: Pt[] = plan.die_polygon && plan.die_polygon.length >= 3
    ? (plan.die_polygon as Pt[])
    : [[0, 0], [dieW, 0], [dieW, dieH], [0, dieH]]
  out.push({ kind: 'die', name: 'DIE', points: diePts, bbox: polyBbox(diePts) })

  for (const sb of plan.subblocks) {
    const pts = subblockWorldPolygon(sb) as Pt[]
    if (pts.length < 3) continue
    out.push({ kind: 'macro', name: sb.inst_name, points: pts, bbox: polyBbox(pts) })
    if (includeHalo && sb.halo_um.some(v => v > 0)) {
      const hPts = offsetPolygonHalo(pts, sb.halo_um) as Pt[]
      if (hPts.length >= 3) {
        out.push({ kind: 'halo', name: `${sb.inst_name} halo`, points: hPts, bbox: polyBbox(hPts) })
      }
    }
  }
  return out
}

export function computeTopRulerEntry(
  ruler: RulerItem,
  obstacles: RulerObstacle[],
): ComputedRulerEntry {
  const legItems = getRulerLegs(ruler)
  let totalUm = 0
  const legs = legItems.map(leg => {
    const allSegs = computeChopSegments(leg, obstacles)
    const visibleSegs = leg.autoChop && leg.channelsOnly
      ? allSegs.filter(s => s.kind === 'channel')
      : allSegs
    const segsToUse = visibleSegs.length > 0 ? visibleSegs : allSegs
    for (const s of allSegs) totalUm += s.lengthUm
    return {
      x1: leg.x1,
      y1: leg.y1,
      x2: leg.x2,
      y2: leg.y2,
      allSegs,
      visibleSegs: segsToUse,
    }
  })
  return { ruler, legs, totalUm }
}

export function downloadTopPlanExport(
  plan: TopFloorplanPlan,
  format: 'innovus' | 'icc2' | 'csv',
): void {
  const safeBase = (plan.title || 'top_floorplan')
    .replace(/[^\w.-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'top_floorplan'
  const content = format === 'csv'
    ? exportTopPlanCsv(plan)
    : exportTopPlanTcl(plan, format)
  const ext = format === 'csv' ? 'csv' : 'tcl'
  const suffix = format === 'csv' ? '' : `_${format}`
  const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8'
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${safeBase}${suffix}.${ext}`
  a.click()
  URL.revokeObjectURL(url)
}

export interface SvgClipRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface ClippedDashSegment {
  x1: number
  y1: number
  x2: number
  y2: number
  /** Distance from polyline start to (x1, y1) in SVG world units, used to keep dash phase locked during pan/zoom. */
  offsetDist: number
}

/**
 * Screen-space perimeter threshold above which dashed strokes are viewport-clipped.
 * Below this threshold the browser generates at most ~500 dash segments; above it
 * (e.g. zoom up to 2000x where a single block perimeter reaches 10^6 screen px),
 * unclipped SVG `stroke-dasharray` forces Skia to tessellate 100k+ off-screen dashes per frame.
 */
export const DASH_CLIP_THRESHOLD_PX = 4096

export function bboxIntersectsRect(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rect: SvgClipRect,
): boolean {
  return x1 >= rect.x0 && x0 <= rect.x1 && y1 >= rect.y0 && y0 <= rect.y1
}

export function pointInRect(x: number, y: number, rect: SvgClipRect): boolean {
  return x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1
}

export function clipSegmentToRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: SvgClipRect,
): { x1: number; y1: number; x2: number; y2: number; startDist: number } | null {
  const dx = x2 - x1
  const dy = y2 - y1
  let t0 = 0
  let t1 = 1

  const clipEdge = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0
    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    return true
  }

  if (
    !clipEdge(-dx, x1 - rect.x0) ||
    !clipEdge(dx, rect.x1 - x1) ||
    !clipEdge(-dy, y1 - rect.y0) ||
    !clipEdge(dy, rect.y1 - y1)
  ) {
    return null
  }
  if (t0 > t1) return null
  const len = Math.hypot(dx, dy)
  return {
    x1: x1 + t0 * dx,
    y1: y1 + t0 * dy,
    x2: x1 + t1 * dx,
    y2: y1 + t1 * dy,
    startDist: t0 * len,
  }
}

export function clipPolylineToRect(
  pts: readonly [number, number][],
  closed: boolean,
  rect: SvgClipRect,
): ClippedDashSegment[] {
  const n = pts.length
  if (n < 2) return []
  const segCount = closed ? n : n - 1
  const out: ClippedDashSegment[] = []
  let cumDist = 0
  for (let i = 0; i < segCount; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % n]
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (segLen > 1e-9) {
      const clipped = clipSegmentToRect(a[0], a[1], b[0], b[1], rect)
      if (clipped) {
        out.push({
          x1: clipped.x1,
          y1: clipped.y1,
          x2: clipped.x2,
          y2: clipped.y2,
          offsetDist: cumDist + clipped.startDist,
        })
      }
      cumDist += segLen
    }
  }
  return out
}

export function polylinePerimeter(pts: readonly [number, number][], closed: boolean): number {
  const n = pts.length
  if (n < 2) return 0
  const segCount = closed ? n : n - 1
  let total = 0
  for (let i = 0; i < segCount; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % n]
    total += Math.hypot(b[0] - a[0], b[1] - a[1])
  }
  return total
}

export function svgRectCorners(x0: number, y0: number, x1: number, y1: number): [number, number][] {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ]
}

/**
 * Sutherland-Hodgman polygon clip against an axis-aligned SVG viewport rect.
 * Intended for fill-only overlays (e.g. diagonal hatch patterns) so huge off-screen
 * polygons are never rasterized at 2000x zoom.
 */
export function clipPolygonToRect(
  pts: readonly [number, number][],
  rect: SvgClipRect,
): [number, number][] {
  if (pts.length < 3) return []
  let current: [number, number][] = pts.map(([x, y]) => [x, y])

  const clipPass = (
    inside: (p: [number, number]) => boolean,
    intersect: (a: [number, number], b: [number, number]) => [number, number],
  ) => {
    if (current.length === 0) return
    const next: [number, number][] = []
    let prev = current[current.length - 1]
    let prevIn = inside(prev)
    for (let i = 0; i < current.length; i++) {
      const curr = current[i]
      const currIn = inside(curr)
      if (currIn) {
        if (!prevIn) next.push(intersect(prev, curr))
        next.push(curr)
      } else if (prevIn) {
        next.push(intersect(prev, curr))
      }
      prev = curr
      prevIn = currIn
    }
    current = next
  }

  clipPass(
    p => p[0] >= rect.x0,
    (a, b) => {
      const dx = b[0] - a[0]
      const t = Math.abs(dx) < 1e-12 ? 0 : (rect.x0 - a[0]) / dx
      return [rect.x0, a[1] + t * (b[1] - a[1])]
    },
  )
  clipPass(
    p => p[0] <= rect.x1,
    (a, b) => {
      const dx = b[0] - a[0]
      const t = Math.abs(dx) < 1e-12 ? 0 : (rect.x1 - a[0]) / dx
      return [rect.x1, a[1] + t * (b[1] - a[1])]
    },
  )
  clipPass(
    p => p[1] >= rect.y0,
    (a, b) => {
      const dy = b[1] - a[1]
      const t = Math.abs(dy) < 1e-12 ? 0 : (rect.y0 - a[1]) / dy
      return [a[0] + t * (b[0] - a[0]), rect.y0]
    },
  )
  clipPass(
    p => p[1] <= rect.y1,
    (a, b) => {
      const dy = b[1] - a[1]
      const t = Math.abs(dy) < 1e-12 ? 0 : (rect.y1 - a[1]) / dy
      return [a[0] + t * (b[0] - a[0]), rect.y1]
    },
  )

  return current.length >= 3 ? current : []
}

export function svgPointsAttr(pts: readonly [number, number][]): string {
  return pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ')
}
