import { clamp, round2 } from '@/lib/math'
import {
  countCornerVertices,
  isCollinearVertex,
  isReflexVertex,
  simplifyRectilinearPolygon,
  validateRectilinearPolygon,
} from './topFloorplanPolygon'
import { rectToPolygon } from './boundCommands'
import { pointsBbox } from './stdUtilization'
import i18n from '@/lib/i18n'

export type RoiCornerKey = 'nw' | 'ne' | 'se' | 'sw'

export const ROI_CORNER_LABELS: Record<RoiCornerKey, string> = {
  get nw() { return i18n.t('좌상') },
  get ne() { return i18n.t('우상') },
  get se() { return i18n.t('우하') },
  get sw() { return i18n.t('좌하') },
}

export { countCornerVertices, isCollinearVertex, isReflexVertex }

const EPS = 0.05
const ROI_MIN_SPAN = 1.5
const ROI_VAL_OPTS = { minEdgeLen: 0.5, minRectSpan: 1.0, maxComponents: 1 } as const

function snapCoord(v: number, step: number): number {
  if (step <= 0) return round2(v)
  return round2(Math.round(v / step) * step)
}

function signedArea2(pts: [number, number][]): number {
  let sum = 0
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]
    const [x2, y2] = pts[(i + 1) % pts.length]
    sum += x1 * y2 - x2 * y1
  }
  return sum
}

/** Ensures CCW winding for a rectilinear ROI polygon without stripping explicit split vertices. */
export function ensureCcwRoi(points: [number, number][]): [number, number][] {
  if (points.length < 3) return points.map(([x, y]) => [round2(x), round2(y)])
  const copy = points.map(([x, y]) => [round2(x), round2(y)] as [number, number])
  return signedArea2(copy) < 0 ? copy.reverse() : copy
}

/** True when all edges of `points` are axis-aligned (horizontal/vertical) with >= 4 vertices. */
export function isRectilinearRoiPolygon(points: [number, number][]): boolean {
  if (points.length < 4) return false
  for (let i = 0; i < points.length; i++) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    const dx = Math.abs(b[0] - a[0])
    const dy = Math.abs(b[1] - a[1])
    if (dx > 0.15 && dy > 0.15) return false
  }
  return Math.abs(signedArea2(points)) > 1e-3
}

export function hasRoiSplitVertices(points: [number, number][]): boolean {
  for (let i = 0; i < points.length; i++) {
    if (isCollinearVertex(points, i)) return true
  }
  return false
}

/** True when `points` is a plain 4-vertex rectangle with no split vertices or notches. */
export function isPlainRectRoi(points: [number, number][]): boolean {
  return points.length === 4 && isRectilinearRoiPolygon(points) && !hasRoiSplitVertices(points)
}

/** True when `points` is an editable rectilinear polygon (has split vertices or >4 corners). */
export function isEditableRectilinearPolygonRoi(points: [number, number][]): boolean {
  return isRectilinearRoiPolygon(points) && (points.length > 4 || hasRoiSplitVertices(points))
}

/** Finds the closest intact outer bbox corner to `(clickX, clickY)` for 1-click L-carve menu suggestion. */
export function findSuggestedRoiCarveCorner(
  points: [number, number][],
  clickX: number,
  clickY: number,
): RoiCornerKey | null {
  if (!isRectilinearRoiPolygon(points)) return null
  const [x0, y0, x1, y1] = pointsBbox(points)
  if (x1 - x0 < ROI_MIN_SPAN * 2.5 || y1 - y0 < ROI_MIN_SPAN * 2.5) return null
  const corners: { key: RoiCornerKey; pt: [number, number] }[] = [
    { key: 'sw', pt: [x0, y0] },
    { key: 'se', pt: [x1, y0] },
    { key: 'ne', pt: [x1, y1] },
    { key: 'nw', pt: [x0, y1] },
  ]
  let bestKey: RoiCornerKey | null = null
  let bestDist = Infinity
  for (const c of corners) {
    const intact = points.some(([px, py]) => Math.hypot(px - c.pt[0], py - c.pt[1]) <= 0.35)
    if (!intact) continue
    const d = Math.hypot(clickX - c.pt[0], clickY - c.pt[1])
    if (d < bestDist) {
      bestDist = d
      bestKey = c.key
    }
  }
  return bestKey
}

/**
 * Inserts an explicit collinear split vertex onto edge `edgeIndex` at the projected click position.
 * Either split half can then be dragged perpendicularly to form an L/T/U/stair shape.
 */
export function insertRoiEdgeVertex(
  points: [number, number][],
  edgeIndex: number,
  clickX: number,
  clickY: number,
  snapUm = 0.1,
): { points: [number, number][]; insertedVertexIndex: number } | null {
  if (!isRectilinearRoiPolygon(points)) return null
  const poly = ensureCcwRoi(points)
  const n = poly.length
  if (edgeIndex < 0 || edgeIndex >= n) return null

  const a = poly[edgeIndex]
  const b = poly[(edgeIndex + 1) % n]
  const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
  const len = isVert ? Math.abs(b[1] - a[1]) : Math.abs(b[0] - a[0])
  if (len < 2.0) return null

  const pad = Math.min(Math.max(1.0, len * 0.15), len * 0.35)
  let newPt: [number, number]
  if (isVert) {
    const lo = Math.min(a[1], b[1]) + pad
    const hi = Math.max(a[1], b[1]) - pad
    const rawY = snapCoord(clickY, snapUm)
    newPt = [round2(a[0]), round2(clamp(rawY, lo, hi))]
  } else {
    const lo = Math.min(a[0], b[0]) + pad
    const hi = Math.max(a[0], b[0]) - pad
    const rawX = snapCoord(clickX, snapUm)
    newPt = [round2(clamp(rawX, lo, hi)), round2(a[1])]
  }

  return {
    points: [...poly.slice(0, edgeIndex + 1), newPt, ...poly.slice(edgeIndex + 1)],
    insertedVertexIndex: edgeIndex + 1,
  }
}

/**
 * Removes a polygon vertex cleanly:
 * - Collinear split vertex: deletes it and merges both segments into one edge.
 * - 90° corner vertex (on >4-corner polygon): orthogonally collapses step using `C = P1 + N1 - V`.
 */
export function removeRoiVertex(
  points: [number, number][],
  vertexIndex: number,
): { points: [number, number][] | null; reason?: string } {
  if (!isRectilinearRoiPolygon(points)) {
    return { points: null, reason: i18n.t('직교 폴리곤만 꼭짓점을 제거할 수 있습니다.') }
  }
  const poly = ensureCcwRoi(points)
  const n = poly.length
  if (vertexIndex < 0 || vertexIndex >= n) {
    return { points: null, reason: i18n.t('유효하지 않은 꼭짓점입니다.') }
  }

  if (isCollinearVertex(poly, vertexIndex)) {
    const nextPoly = poly.filter((_, idx) => idx !== vertexIndex)
    return { points: simplifyRectilinearPolygon(nextPoly, true) }
  }

  if (countCornerVertices(poly) <= 4) {
    return { points: null, reason: i18n.t('사각형(4개 꼭짓점) 이하로는 제거할 수 없습니다.') }
  }

  const cleanPoly = simplifyRectilinearPolygon(poly, false)
  const vPt = poly[vertexIndex]
  const ci = cleanPoly.findIndex(([x, y]) => Math.hypot(x - vPt[0], y - vPt[1]) <= EPS * 2)
  if (ci < 0 || cleanPoly.length <= 4) {
    return { points: null, reason: i18n.t('사각형(4개 꼭짓점) 이하로는 제거할 수 없습니다.') }
  }

  const m = cleanPoly.length
  const p1Idx = (ci - 1 + m) % m
  const n1Idx = (ci + 1) % m
  const p1 = cleanPoly[p1Idx]
  const v = cleanPoly[ci]
  const n1 = cleanPoly[n1Idx]
  const cPt: [number, number] = [round2(p1[0] + n1[0] - v[0]), round2(p1[1] + n1[1] - v[1])]

  const nextPts: [number, number][] = []
  for (let i = 0; i < m; i++) {
    if (i === p1Idx) {
      nextPts.push(cPt)
    } else if (i === ci || i === n1Idx) {
      continue
    } else {
      nextPts.push(cleanPoly[i])
    }
  }

  if (!validateRectilinearPolygon(nextPts, ROI_MIN_SPAN, ROI_VAL_OPTS)) {
    return { points: null, reason: i18n.t('폴리곤이 겹쳐 이 꼭짓점을 제거할 수 없습니다.') }
  }
  return { points: simplifyRectilinearPolygon(nextPts, false) }
}

/** Carves a clean rectangular L-notch out of an intact outer corner (`nw`/`ne`/`se`/`sw`). */
export function carveRoiCornerNotch(
  points: [number, number][],
  corner: RoiCornerKey,
  preferredFrac = 0.36,
): { points: [number, number][] | null; reason?: string } {
  if (!isRectilinearRoiPolygon(points)) {
    return { points: null, reason: i18n.t('직교 영역만 코너 L자 깎기를 할 수 있습니다.') }
  }
  const poly = simplifyRectilinearPolygon(ensureCcwRoi(points), false)
  const [x0, y0, x1, y1] = pointsBbox(poly)
  const w = x1 - x0
  const h = y1 - y0
  const cornerPt: [number, number] =
    corner === 'sw' ? [x0, y0] : corner === 'se' ? [x1, y0] : corner === 'ne' ? [x1, y1] : [x0, y1]
  const idx = poly.findIndex(([x, y]) => Math.hypot(x - cornerPt[0], y - cornerPt[1]) <= 0.35)
  if (idx < 0) {
    return { points: null, reason: i18n.t('이미 깎인 코너입니다.') }
  }

  const n = poly.length
  const prev = poly[(idx - 1 + n) % n]
  const next = poly[(idx + 1) % n]
  const prevLen = Math.hypot(cornerPt[0] - prev[0], cornerPt[1] - prev[1])
  const nextLen = Math.hypot(next[0] - cornerPt[0], next[1] - cornerPt[1])
  const prevHoriz = Math.abs(prev[1] - cornerPt[1]) <= EPS

  const fracs = [preferredFrac, 0.30, 0.24, 0.18, 0.14]
  for (const f of fracs) {
    const nw = round2(w * f)
    const nh = round2(h * f)
    if (nw < ROI_MIN_SPAN || nh < ROI_MIN_SPAN || nw >= w - ROI_MIN_SPAN || nh >= h - ROI_MIN_SPAN) continue
    const stepPrev = prevHoriz ? nw : nh
    const stepNext = prevHoriz ? nh : nw
    if (stepPrev >= prevLen - 0.8 || stepNext >= nextLen - 0.8) continue

    const dirPrevX = prevHoriz ? Math.sign(prev[0] - cornerPt[0]) : 0
    const dirPrevY = prevHoriz ? 0 : Math.sign(prev[1] - cornerPt[1])
    const dirNextX = prevHoriz ? 0 : Math.sign(next[0] - cornerPt[0])
    const dirNextY = prevHoriz ? Math.sign(next[1] - cornerPt[1]) : 0

    const pEntry: [number, number] = [round2(cornerPt[0] + dirPrevX * stepPrev), round2(cornerPt[1] + dirPrevY * stepPrev)]
    const pExit: [number, number] = [round2(cornerPt[0] + dirNextX * stepNext), round2(cornerPt[1] + dirNextY * stepNext)]
    const pInner: [number, number] = [
      round2(cornerPt[0] + dirPrevX * stepPrev + dirNextX * stepNext),
      round2(cornerPt[1] + dirPrevY * stepPrev + dirNextY * stepNext),
    ]
    const cand = [...poly.slice(0, idx), pEntry, pInner, pExit, ...poly.slice(idx + 1)]
    if (validateRectilinearPolygon(cand, ROI_MIN_SPAN, ROI_VAL_OPTS)) {
      return { points: simplifyRectilinearPolygon(cand, false) }
    }
  }
  return { points: null, reason: i18n.t('영역이 너무 작아 이 코너를 L자로 깎을 수 없습니다.') }
}

/** Resets any ROI polygon back to its 4-vertex bounding rectangle. */
export function resetRoiToRect(points: [number, number][]): [number, number][] {
  const [x0, y0, x1, y1] = pointsBbox(points)
  return rectToPolygon(round2(x0), round2(y0), round2(x1), round2(y1))
}

function buildRoiWithMovedEdge(
  poly: [number, number][],
  edgeIndex: number,
  targetCoord: number,
): [number, number][] | null {
  const n = poly.length
  if (edgeIndex < 0 || edgeIndex >= n) return null
  const nextIdx = (edgeIndex + 1) % n
  const prevIdx = (edgeIndex - 1 + n) % n
  const next2Idx = (edgeIndex + 2) % n

  const a = poly[edgeIndex]
  const b = poly[nextIdx]
  const prev = poly[prevIdx]
  const next2 = poly[next2Idx]
  const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
  const movedCoord = round2(targetCoord)

  const prevCollinear = isVert ? Math.abs(prev[0] - a[0]) <= EPS : Math.abs(prev[1] - a[1]) <= EPS
  const nextCollinear = isVert ? Math.abs(next2[0] - b[0]) <= EPS : Math.abs(next2[1] - b[1]) <= EPS

  const aMoved: [number, number] = isVert ? [movedCoord, a[1]] : [a[0], movedCoord]
  const bMoved: [number, number] = isVert ? [movedCoord, b[1]] : [b[0], movedCoord]

  const out: [number, number][] = []
  for (let i = 0; i < n; i++) {
    if (i === edgeIndex) {
      if (prevCollinear) out.push([a[0], a[1]])
      out.push(aMoved)
    } else if (i === nextIdx) {
      out.push(bMoved)
      if (nextCollinear) out.push([b[0], b[1]])
    } else {
      out.push([poly[i][0], poly[i][1]])
    }
  }
  return out
}

/**
 * Slides a single orthogonal edge perpendicularly to `targetCoord` (inserting 90° jog shoulders
 * automatically when dragging a split edge segment), clamping against self-intersection.
 */
export function moveRoiEdge(
  origPoints: [number, number][],
  edgeIndex: number,
  targetCoord: number,
  snapUm = 0.1,
): { points: [number, number][]; clamped: boolean } {
  const poly = ensureCcwRoi(origPoints)
  const n = poly.length
  if (edgeIndex < 0 || edgeIndex >= n) return { points: poly, clamped: false }

  const a = poly[edgeIndex]
  const b = poly[(edgeIndex + 1) % n]
  const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
  const origCoord = isVert ? a[0] : a[1]

  const evalAt = (coord: number): [number, number][] | null => {
    const raw = buildRoiWithMovedEdge(poly, edgeIndex, coord)
    if (!raw || !validateRectilinearPolygon(raw, ROI_MIN_SPAN, ROI_VAL_OPTS)) return null
    return simplifyRectilinearPolygon(raw, false)
  }

  const direct = evalAt(targetCoord)
  if (direct) return { points: direct, clamped: false }

  let lo = 0
  let hi = 1
  let best: [number, number][] = poly
  for (let iter = 0; iter < 12; iter++) {
    const mid = 0.5 * (lo + hi)
    const c = origCoord + (targetCoord - origCoord) * mid
    const cand = evalAt(c)
    if (cand) {
      best = cand
      lo = mid
    } else {
      hi = mid
    }
  }
  if (snapUm > 0 && lo > 0.02) {
    const rawBest = origCoord + (targetCoord - origCoord) * lo
    const snapped = targetCoord >= origCoord
      ? Math.floor(rawBest / snapUm) * snapUm
      : Math.ceil(rawBest / snapUm) * snapUm
    const cand = evalAt(snapped)
    if (cand) best = cand
  }
  return { points: best, clamped: true }
}

function buildRoiWithMovedCorner(
  poly: [number, number][],
  vertexIndex: number,
  targetX: number,
  targetY: number,
): [number, number][] | null {
  const n = poly.length
  if (vertexIndex < 0 || vertexIndex >= n || isCollinearVertex(poly, vertexIndex)) return null

  const prevIdx = (vertexIndex - 1 + n) % n
  const nextIdx = (vertexIndex + 1) % n
  const prev2Idx = (vertexIndex - 2 + n) % n
  const next2Idx = (vertexIndex + 2) % n

  const p = poly[prevIdx]
  const v = poly[vertexIndex]
  const q = poly[nextIdx]
  const p2 = poly[prev2Idx]
  const q2 = poly[next2Idx]

  const prevIsHoriz = Math.abs(p[1] - v[1]) <= Math.abs(p[0] - v[0])
  const nx = round2(targetX)
  const ny = round2(targetY)

  const nextP: [number, number] = prevIsHoriz ? [p[0], ny] : [nx, p[1]]
  const nextQ: [number, number] = prevIsHoriz ? [nx, q[1]] : [q[0], ny]

  const pNeedsShoulder = prevIsHoriz
    ? Math.abs(p2[1] - p[1]) <= EPS && Math.abs(ny - p[1]) > EPS
    : Math.abs(p2[0] - p[0]) <= EPS && Math.abs(nx - p[0]) > EPS
  const qNeedsShoulder = prevIsHoriz
    ? Math.abs(q2[0] - q[0]) <= EPS && Math.abs(nx - q[0]) > EPS
    : Math.abs(q2[1] - q[1]) <= EPS && Math.abs(ny - q[1]) > EPS

  const out: [number, number][] = []
  for (let i = 0; i < n; i++) {
    if (i === prevIdx) {
      if (pNeedsShoulder) out.push([p[0], p[1]])
      out.push(nextP)
    } else if (i === vertexIndex) {
      out.push([nx, ny])
    } else if (i === nextIdx) {
      out.push(nextQ)
      if (qNeedsShoulder) out.push([q[0], q[1]])
    } else {
      out.push([poly[i][0], poly[i][1]])
    }
  }
  return out
}

/**
 * Slides a 90° corner/notch vertex in 2D, moving both incident orthogonal edges together
 * with per-axis fallback clamping so hitting a limit on one axis still slides along the other.
 */
export function moveRoiCornerVertex(
  origPoints: [number, number][],
  vertexIndex: number,
  targetX: number,
  targetY: number,
): { points: [number, number][]; clamped: boolean } {
  const poly = ensureCcwRoi(origPoints)
  if (vertexIndex < 0 || vertexIndex >= poly.length || isCollinearVertex(poly, vertexIndex)) {
    return { points: poly, clamped: false }
  }
  const [origX, origY] = poly[vertexIndex]

  const evalAt = (x: number, y: number): [number, number][] | null => {
    const raw = buildRoiWithMovedCorner(poly, vertexIndex, x, y)
    if (!raw || !validateRectilinearPolygon(raw, ROI_MIN_SPAN, ROI_VAL_OPTS)) return null
    return simplifyRectilinearPolygon(raw, false)
  }

  const direct = evalAt(targetX, targetY)
  if (direct) return { points: direct, clamped: false }

  const searchAlong = (
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
  ): { x: number; y: number; pts: [number, number][] | null } => {
    let lo = 0
    let hi = 1
    let bestX = fromX
    let bestY = fromY
    let bestPts: [number, number][] | null = null
    for (let iter = 0; iter < 11; iter++) {
      const mid = 0.5 * (lo + hi)
      const cx = fromX + (toX - fromX) * mid
      const cy = fromY + (toY - fromY) * mid
      const cand = evalAt(cx, cy)
      if (cand) {
        bestX = cx
        bestY = cy
        bestPts = cand
        lo = mid
      } else {
        hi = mid
      }
    }
    return { x: bestX, y: bestY, pts: bestPts }
  }

  const diag = searchAlong(origX, origY, targetX, targetY)
  const xFirst = searchAlong(origX, origY, targetX, origY)
  const xy = xFirst.pts ? searchAlong(xFirst.x, xFirst.y, xFirst.x, targetY) : { x: origX, y: origY, pts: null }
  const yFirst = searchAlong(origX, origY, origX, targetY)
  const yx = yFirst.pts ? searchAlong(yFirst.x, yFirst.y, targetX, yFirst.y) : { x: origX, y: origY, pts: null }

  const candidates = [diag, xy, xFirst, yx, yFirst].filter(c => c.pts !== null)
  let best = { x: origX, y: origY, pts: poly }
  let bestDist = Math.hypot(origX - targetX, origY - targetY)
  for (const c of candidates) {
    const d = Math.hypot(c.x - targetX, c.y - targetY)
    if (c.pts && d < bestDist - 0.05) {
      bestDist = d
      best = { x: c.x, y: c.y, pts: c.pts }
    }
  }
  return { points: best.pts, clamped: true }
}
