import { clamp, round1, round2 } from '@/lib/math'
import {
  ensureCcw,
  orientedSize,
  polygonArea,
  polygonSignedArea,
} from './floorplanApi'
import {
  extractMaximalInteriorRects,
  layoutInternalMacrosForSubblock,
  mapLocalSideToWorld,
  resizeSubblockEntry,
  subblockWorldBbox,
  transformLocalToWorld,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from './topFloorplan'
import i18n from '@/lib/i18n'

export type CornerKey = 'nw' | 'ne' | 'se' | 'sw'
export type ResizeHandleKey = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

const EPS = 0.05

function snapCoord(v: number, grid: number): number {
  if (grid <= 0) return round1(v)
  return Math.round(v / grid) * grid
}

/**
 * Returns the sub-block's local rectilinear polygon in CCW order within [0..width] x [0..height].
 * Falls back to the 4-vertex bounding rectangle when `sb.polygon` is empty.
 */
export function getSubblockLocalPolygon(sb: TopSubblockEntry): [number, number][] {
  if (sb.polygon && sb.polygon.length >= 4) {
    return ensureCcw(sb.polygon.map(([u, v]) => [u, v] as [number, number]))
  }
  return [
    [0, 0],
    [sb.width, 0],
    [sb.width, sb.height],
    [0, sb.height],
  ]
}

/**
 * Returns true if vertex `idx` lies strictly collinearly on the segment joining its neighbors
 * (e.g., an explicit user-added edge split vertex).
 */
export function isCollinearVertex(poly: [number, number][], idx: number, eps = EPS): boolean {
  const n = poly.length
  if (n < 3) return false
  const [ax, ay] = poly[(idx - 1 + n) % n]
  const [bx, by] = poly[idx]
  const [cx, cy] = poly[(idx + 1) % n]
  const abx = bx - ax
  const aby = by - ay
  const bcx = cx - bx
  const bcy = cy - by
  const cross = abx * bcy - aby * bcx
  const dot = abx * bcx + aby * bcy
  const scale = Math.max(Math.abs(abx) + Math.abs(aby), Math.abs(bcx) + Math.abs(bcy), 1)
  return Math.abs(cross) <= eps * scale && dot > eps
}

/**
 * Returns true if vertex `idx` is a concave (reflex, 270° interior) notch corner in a CCW polygon.
 */
export function isReflexVertex(poly: [number, number][], idx: number, eps = EPS): boolean {
  const n = poly.length
  if (n < 4) return false
  const [ax, ay] = poly[(idx - 1 + n) % n]
  const [bx, by] = poly[idx]
  const [cx, cy] = poly[(idx + 1) % n]
  const cross = (bx - ax) * (cy - by) - (by - ay) * (cx - bx)
  const scale = Math.max(Math.abs(bx - ax) + Math.abs(by - ay), Math.abs(cx - bx) + Math.abs(cy - by), 1)
  return cross < -eps * scale
}

function cornerToSides(c: CornerKey): ['L' | 'R', 'B' | 'T'] {
  if (c === 'nw') return ['L', 'T']
  if (c === 'ne') return ['R', 'T']
  if (c === 'se') return ['R', 'B']
  return ['L', 'B']
}

function sidesToCorner(s1: 'L' | 'R' | 'B' | 'T', s2: 'L' | 'R' | 'B' | 'T'): CornerKey {
  const h = s1 === 'L' || s1 === 'R' ? s1 : s2
  const v = s1 === 'B' || s1 === 'T' ? s1 : s2
  if (h === 'L' && v === 'T') return 'nw'
  if (h === 'R' && v === 'T') return 'ne'
  if (h === 'R' && v === 'B') return 'se'
  return 'sw'
}

export function localCornerToWorldCorner(localCorner: CornerKey, orient: TopSubblockEntry['orient']): CornerKey {
  const [hs, vs] = cornerToSides(localCorner)
  return sidesToCorner(mapLocalSideToWorld(hs, orient), mapLocalSideToWorld(vs, orient))
}

export function worldCornerToLocalCorner(worldCorner: CornerKey, orient: TopSubblockEntry['orient']): CornerKey {
  const all: CornerKey[] = ['nw', 'ne', 'se', 'sw']
  return all.find(lc => localCornerToWorldCorner(lc, orient) === worldCorner) ?? worldCorner
}

/**
 * Counts actual 90-degree corners (excluding collinear split vertices).
 */
export function countCornerVertices(poly: [number, number][]): number {
  let count = 0
  for (let i = 0; i < poly.length; i++) {
    if (!isCollinearVertex(poly, i)) count += 1
  }
  return count
}

/**
 * Cleans up duplicate vertices, 180-degree hairpins, and (optionally) collinear pass-through points
 * while keeping CCW winding.
 */
export function simplifyRectilinearPolygon(
  pts: [number, number][],
  keepCollinear = false,
): [number, number][] {
  const dedup: [number, number][] = []
  for (const [x, y] of pts) {
    const rx = round2(x)
    const ry = round2(y)
    if (
      dedup.length === 0 ||
      Math.hypot(rx - dedup[dedup.length - 1][0], ry - dedup[dedup.length - 1][1]) > EPS
    ) {
      dedup.push([rx, ry])
    }
  }
  while (
    dedup.length >= 2 &&
    Math.hypot(dedup[0][0] - dedup[dedup.length - 1][0], dedup[0][1] - dedup[dedup.length - 1][1]) <= EPS
  ) {
    dedup.pop()
  }
  if (dedup.length < 3) return dedup

  let out = dedup
  for (let pass = 0; pass < 6; pass++) {
    const n = out.length
    if (n < 3) break
    let changed = false
    const next: [number, number][] = []
    for (let i = 0; i < n; i++) {
      const [ax, ay] = out[(i - 1 + n) % n]
      const [bx, by] = out[i]
      const [cx, cy] = out[(i + 1) % n]
      const abx = bx - ax
      const aby = by - ay
      const bcx = cx - bx
      const bcy = cy - by
      const cross = abx * bcy - aby * bcx
      const dot = abx * bcx + aby * bcy
      const scale = Math.max(Math.abs(abx) + Math.abs(aby), Math.abs(bcx) + Math.abs(bcy), 1)
      const isCollinear = Math.abs(cross) <= EPS * scale
      // Always collapse 180-degree backtracking spikes; collapse pass-throughs unless keepCollinear
      if (isCollinear && (dot <= 0 || !keepCollinear)) {
        changed = true
        continue
      }
      next.push([bx, by])
    }
    // Deduplicate again in case spike removal brought two identical vertices adjacent
    const compact: [number, number][] = []
    for (const p of next) {
      if (compact.length === 0 || Math.hypot(p[0] - compact[compact.length - 1][0], p[1] - compact[compact.length - 1][1]) > EPS) {
        compact.push(p)
      }
    }
    while (
      compact.length >= 2 &&
      Math.hypot(compact[0][0] - compact[compact.length - 1][0], compact[0][1] - compact[compact.length - 1][1]) <= EPS
    ) {
      compact.pop()
    }
    out = compact
    if (!changed) break
  }
  return out.length >= 3 ? ensureCcw(out) : out
}

export interface ValidateRectilinearOptions {
  /** Allow zero-width keyhole/slit bridges (opposite-direction edge overlaps & T-touches) when winding is strictly 0/1 */
  allowSlit?: boolean
  /** Maximum allowed connected interior components (prevents splitting an existing shape into more islands) */
  maxComponents?: number
  /** Maximum allowed opposite-direction overlapping slit segments (prevents introducing new slits/cracks) */
  maxSlits?: number
  /** Minimum interior rectangle width/height (defaults to max(8, minSpan * 0.5)) */
  minRectSpan?: number
  /** Minimum orthogonal edge length (defaults to 1) */
  minEdgeLen?: number
}

interface EdgeInteractionSummary {
  hasStrictCrossing: boolean
  hasSameDirOverlap: boolean
  slitCount: number
  touchCount: number
}

function analyzeEdgeInteractions(clean: [number, number][], eps = 0.08): EdgeInteractionSummary {
  const n = clean.length
  let hasStrictCrossing = false
  let hasSameDirOverlap = false
  let slitCount = 0
  let touchCount = 0

  for (let i = 0; i < n; i++) {
    const a1 = clean[i]
    const a2 = clean[(i + 1) % n]
    const ax0 = Math.min(a1[0], a2[0])
    const ax1 = Math.max(a1[0], a2[0])
    const ay0 = Math.min(a1[1], a2[1])
    const ay1 = Math.max(a1[1], a2[1])
    const aHoriz = Math.abs(a1[1] - a2[1]) <= eps

    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      const b1 = clean[j]
      const b2 = clean[(j + 1) % n]
      const bx0 = Math.min(b1[0], b2[0])
      const bx1 = Math.max(b1[0], b2[0])
      const by0 = Math.min(b1[1], b2[1])
      const by1 = Math.max(b1[1], b2[1])
      if (ax1 < bx0 - eps || bx1 < ax0 - eps || ay1 < by0 - eps || by1 < ay0 - eps) continue

      const bHoriz = Math.abs(b1[1] - b2[1]) <= eps
      if (aHoriz && bHoriz) {
        if (Math.abs(a1[1] - b1[1]) > eps) continue
        const ov = Math.min(ax1, bx1) - Math.max(ax0, bx0)
        if (ov > eps) {
          const dirA = Math.sign(a2[0] - a1[0])
          const dirB = Math.sign(b2[0] - b1[0])
          if (dirA === dirB) {
            hasSameDirOverlap = true
          } else {
            slitCount += 1
          }
        } else if (ov >= -eps) {
          touchCount += 1
        }
        continue
      }
      if (!aHoriz && !bHoriz) {
        if (Math.abs(a1[0] - b1[0]) > eps) continue
        const ov = Math.min(ay1, by1) - Math.max(ay0, by0)
        if (ov > eps) {
          const dirA = Math.sign(a2[1] - a1[1])
          const dirB = Math.sign(b2[1] - b1[1])
          if (dirA === dirB) {
            hasSameDirOverlap = true
          } else {
            slitCount += 1
          }
        } else if (ov >= -eps) {
          touchCount += 1
        }
        continue
      }

      // Perpendicular: one horizontal, one vertical
      const hx0 = aHoriz ? ax0 : bx0
      const hx1 = aHoriz ? ax1 : bx1
      const hy = aHoriz ? a1[1] : b1[1]
      const vx = aHoriz ? b1[0] : a1[0]
      const vy0 = aHoriz ? by0 : ay0
      const vy1 = aHoriz ? by1 : ay1
      if (vx > hx0 + eps && vx < hx1 - eps && hy > vy0 + eps && hy < vy1 - eps) {
        hasStrictCrossing = true
      } else {
        touchCount += 1
      }
    }
  }
  return { hasStrictCrossing, hasSameDirOverlap, slitCount, touchCount }
}

/**
 * Verifies via exact slab scanline winding that every elementary grid cell of a CCW orthogonal
 * polygon has winding number 0 (exterior) or 1 (interior) — allowing legitimate zero-width
 * keyhole/slit bridges while rejecting every bowtie, CW inversion, or double-covered self-overlap.
 */
function hasValidBinaryWinding(clean: [number, number][], eps = 0.08): boolean {
  const n = clean.length
  const rawYs = clean.map(p => p[1]).sort((a, b) => a - b)
  const ys: number[] = []
  for (const y of rawYs) {
    if (ys.length === 0 || y - ys[ys.length - 1] > 0.02) ys.push(y)
  }
  if (ys.length < 2) return false

  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = ys[si]
    const y1 = ys[si + 1]
    if (y1 - y0 <= 0.02) continue
    const ym = 0.5 * (y0 + y1)
    const events: { x: number; delta: number }[] = []
    for (let i = 0; i < n; i++) {
      const [ax, ay] = clean[i]
      const [bx, by] = clean[(i + 1) % n]
      if (Math.abs(ax - bx) > 0.12) continue
      if ((ay < ym && by > ym) || (by < ym && ay > ym)) {
        // CCW polygon: interior lies to the LEFT of directed edges.
        // Scanning left-to-right across a downward edge enters interior (+1); across upward exits (-1).
        events.push({ x: 0.5 * (ax + bx), delta: by < ay ? 1 : -1 })
      }
    }
    if (events.length === 0) continue
    events.sort((a, b) => a.x - b.x)
    let winding = 0
    let k = 0
    while (k < events.length) {
      const gx = events[k].x
      let net = 0
      while (k < events.length && events[k].x - gx <= eps) {
        net += events[k].delta
        k += 1
      }
      winding += net
      if (winding < 0 || winding > 1) return false
    }
    if (winding !== 0) return false
  }
  return true
}

function countInteriorComponents(rects: [number, number, number, number][], eps = 0.05): number {
  const m = rects.length
  if (m <= 1) return m
  const visited = new Uint8Array(m)
  let components = 0
  const queue: number[] = []

  const sharePositiveContact = (
    a: [number, number, number, number],
    b: [number, number, number, number],
  ): boolean => {
    const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0])
    const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
    return (ox > eps && oy >= -eps) || (oy > eps && ox >= -eps)
  }

  for (let i = 0; i < m; i++) {
    if (visited[i]) continue
    components += 1
    visited[i] = 1
    queue.length = 0
    queue.push(i)
    while (queue.length > 0) {
      const cur = queue.pop()!
      for (let j = 0; j < m; j++) {
        if (!visited[j] && sharePositiveContact(rects[cur], rects[j])) {
          visited[j] = 1
          queue.push(j)
        }
      }
    }
  }
  return components
}

/**
 * Derives polygon validation tolerances from an existing sub-block polygon so pre-existing
 * real-DB keyhole/slit bridges or narrow tabs remain editable while normal simple polygons
 * keep strict non-touching & minimum-span guards.
 */
function buildBaselineValidationOptions(
  origPoly: [number, number][],
  minSpan = 20,
): ValidateRectilinearOptions {
  const clean = simplifyRectilinearPolygon(origPoly, false)
  const defaultMinRect = Math.max(8, minSpan * 0.5)
  if (clean.length < 4) {
    return {
      allowSlit: false,
      maxComponents: 1,
      maxSlits: 0,
      minRectSpan: defaultMinRect,
      minEdgeLen: 1,
    }
  }

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let origMinEdge = Infinity
  for (let i = 0; i < clean.length; i++) {
    const a = clean[i]
    const b = clean[(i + 1) % clean.length]
    if (a[0] < minX) minX = a[0]
    if (a[0] > maxX) maxX = a[0]
    if (a[1] < minY) minY = a[1]
    if (a[1] > maxY) maxY = a[1]
    const len = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]))
    if (len > EPS && len < origMinEdge) origMinEdge = len
  }

  const interactions = analyzeEdgeInteractions(clean, 0.08)
  const shifted = clean.map(([x, y]) => [x - minX, y - minY] as [number, number])
  const rects = extractMaximalInteriorRects(maxX - minX, maxY - minY, shifted, 0)
  const origComponents = Math.max(1, countInteriorComponents(rects))
  let origMinRect = defaultMinRect
  for (const [rx0, ry0, rx1, ry1] of rects) {
    origMinRect = Math.min(origMinRect, rx1 - rx0, ry1 - ry0)
  }

  const hasBaselineSlit = interactions.slitCount > 0 || interactions.touchCount > 0
  return {
    allowSlit: hasBaselineSlit,
    maxComponents: origComponents,
    maxSlits: interactions.slitCount,
    minRectSpan: Math.max(0.5, Math.min(defaultMinRect, origMinRect)),
    minEdgeLen: Math.max(0.2, Math.min(1, Number.isFinite(origMinEdge) ? origMinEdge : 1)),
  }
}

/**
 * Validates that `pts` forms a valid CCW rectilinear polygon with positive area and minimum span.
 * By default forbids all non-adjacent edge touches; when `opts.allowSlit` is enabled (for existing
 * real-DB keyhole/slit polygons), permits zero-width opposite-direction bridges & T-touches while
 * strictly enforcing binary 0/1 winding, no proper crossings, no same-direction overlaps, and no
 * increase in disconnected components or slit count.
 */
export function validateRectilinearPolygon(
  pts: [number, number][],
  minSpan = 20,
  opts?: ValidateRectilinearOptions,
): boolean {
  const clean = simplifyRectilinearPolygon(pts, false)
  const n = clean.length
  if (n < 4) return false

  // Must be CCW with sufficient area
  const signed = polygonSignedArea(clean)
  if (signed < minSpan * minSpan * 0.85) return false

  // All edges must be strictly orthogonal and non-degenerate
  const minEdgeLen = opts?.minEdgeLen ?? 1
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (let i = 0; i < n; i++) {
    const a = clean[i]
    const b = clean[(i + 1) % n]
    if (a[0] < minX) minX = a[0]
    if (a[0] > maxX) maxX = a[0]
    if (a[1] < minY) minY = a[1]
    if (a[1] > maxY) maxY = a[1]
    const dx = Math.abs(b[0] - a[0])
    const dy = Math.abs(b[1] - a[1])
    if (dx > 0.12 && dy > 0.12) return false
    if (Math.max(dx, dy) < minEdgeLen - 1e-3) return false
  }
  if (maxX - minX < minSpan - 0.1 || maxY - minY < minSpan - 0.1) return false

  const allowSlit = Boolean(opts?.allowSlit)
  const interactions = analyzeEdgeInteractions(clean, 0.08)
  if (interactions.hasStrictCrossing || interactions.hasSameDirOverlap) return false
  if (!allowSlit && (interactions.slitCount > 0 || interactions.touchCount > 0)) return false
  if (allowSlit && opts?.maxSlits !== undefined && interactions.slitCount > opts.maxSlits) return false

  if (allowSlit && (interactions.slitCount > 0 || interactions.touchCount > 0)) {
    if (!hasValidBinaryWinding(clean, 0.08)) return false
  }

  // Verify slab decomposition produces valid interior rectangles matching positive span
  const shifted = clean.map(([x, y]) => [x - minX, y - minY] as [number, number])
  const rects = extractMaximalInteriorRects(maxX - minX, maxY - minY, shifted, 0)
  if (rects.length === 0) return false
  const minRectSpan = opts?.minRectSpan ?? Math.max(8, minSpan * 0.5)
  for (const [rx0, ry0, rx1, ry1] of rects) {
    if (rx1 - rx0 < minRectSpan - 0.1 || ry1 - ry0 < minRectSpan - 0.1) return false
  }
  if (opts?.maxComponents !== undefined && countInteriorComponents(rects) > opts.maxComponents) {
    return false
  }
  return true
}

function isSimpleBoundingRectangle(pts: [number, number][], w: number, h: number): boolean {
  if (pts.length !== 4) return false
  const expected: [number, number][] = [[0, 0], [w, 0], [w, h], [0, h]]
  return expected.every(([ex, ey]) => pts.some(([px, py]) => Math.abs(px - ex) <= 0.1 && Math.abs(py - ey) <= 0.1))
}

/**
 * Normalizes a local rectilinear polygon onto `[0..newW] x [0..newH]` while keeping all unmoved
 * world coordinates stationary across ALL 8 orientations (N, S, E, W, FN, FS, FE, FW).
 */
export function applyNormalizedPolygonToSubblock(
  sb: TopSubblockEntry,
  rawPoly: [number, number][],
  opts?: { keepCollinear?: boolean },
): TopSubblockEntry {
  const keepCollinear = Boolean(opts?.keepCollinear)
  const cleaned = simplifyRectilinearPolygon(rawPoly, keepCollinear)
  let minU = Infinity
  let minV = Infinity
  let maxU = -Infinity
  let maxV = -Infinity
  for (const [u, v] of cleaned) {
    if (u < minU) minU = u
    if (u > maxU) maxU = u
    if (v < minV) minV = v
    if (v > maxV) maxV = v
  }
  const newW = Math.max(20, round1(maxU - minU))
  const newH = Math.max(20, round1(maxV - minV))
  const shifted: [number, number][] = cleaned.map(([u, v]) => [
    clamp(round2(u - minU), 0, newW),
    clamp(round2(v - minV), 0, newH),
  ])

  const [worldAnchorX, worldAnchorY] = transformLocalToWorld(minU, minV, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
  const [zeroOffsetX, zeroOffsetY] = transformLocalToWorld(0, 0, newW, newH, sb.orient, 0, 0)
  const nextLlx = round1(worldAnchorX - zeroOffsetX)
  const nextLly = round1(worldAnchorY - zeroOffsetY)

  const storePoly = !keepCollinear && isSimpleBoundingRectangle(shifted, newW, newH) ? null : shifted
  const shiftedPins = (sb.custom_pins || []).map(p => ({
    ...p,
    x: clamp(round2(p.x - minU), 0, newW),
    y: clamp(round2(p.y - minV), 0, newH),
  }))

  return {
    ...sb,
    llx: nextLlx,
    lly: nextLly,
    width: newW,
    height: newH,
    polygon: storePoly,
    custom_pins: shiftedPins,
  }
}

export function isMacroFitAllowed(
  candidate: TopSubblockEntry,
  bundle: TopSubblockBundle | undefined,
  baselineOverflow = 0,
): boolean {
  if (candidate.mode !== 'real_db' || !bundle || bundle.macros.length === 0) return true
  const layout = layoutInternalMacrosForSubblock(candidate, bundle)
  return layout.overflowCount <= baselineOverflow
}

function getBaselineOverflow(sb: TopSubblockEntry, bundle: TopSubblockBundle | undefined): number {
  if (sb.mode !== 'real_db' || !bundle || bundle.macros.length === 0) return 0
  return layoutInternalMacrosForSubblock(sb, bundle).overflowCount
}

/**
 * Inserts an explicit collinear split vertex onto edge `edgeIndex` at the projected click position.
 * Once added, either half of the edge can be dragged independently to form an orthogonal L/T/U step.
 */
export function insertPolygonEdgeVertex(
  sb: TopSubblockEntry,
  edgeIndex: number,
  clickLocalU: number,
  clickLocalV: number,
  snapGrid = 10,
): { subblock: TopSubblockEntry; insertedVertexIndex: number } | null {
  if (sb.kind !== 'subblock' || sb.locked) return null
  const poly = getSubblockLocalPolygon(sb)
  const n = poly.length
  if (edgeIndex < 0 || edgeIndex >= n) return null

  const a = poly[edgeIndex]
  const b = poly[(edgeIndex + 1) % n]
  const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
  const len = isVert ? Math.abs(b[1] - a[1]) : Math.abs(b[0] - a[0])
  if (len < 24) return null

  const pad = Math.min(20, len * 0.25)
  let newPt: [number, number]
  if (isVert) {
    const lo = Math.min(a[1], b[1]) + pad
    const hi = Math.max(a[1], b[1]) - pad
    const rawY = snapCoord(clickLocalV, snapGrid)
    const clampedY = round2(clamp(rawY, lo, hi))
    newPt = [round2(a[0]), clampedY]
  } else {
    const lo = Math.min(a[0], b[0]) + pad
    const hi = Math.max(a[0], b[0]) - pad
    const rawX = snapCoord(clickLocalU, snapGrid)
    const clampedX = round2(clamp(rawX, lo, hi))
    newPt = [clampedX, round2(a[1])]
  }

  const nextPoly: [number, number][] = [
    ...poly.slice(0, edgeIndex + 1),
    newPt,
    ...poly.slice(edgeIndex + 1),
  ]
  return {
    subblock: {
      ...sb,
      polygon: nextPoly,
    },
    insertedVertexIndex: edgeIndex + 1,
  }
}

/**
 * Removes a polygon vertex cleanly:
 * - Collinear split vertex: deletes it and merges the two collinear segments back into one edge.
 * - 90° corner vertex (on >4-corner polygon): orthogonally collapses the step using `C = P1 + N1 - V`
 *   while enforcing non-self-intersection and macro-fit safety.
 */
export function removePolygonVertex(
  sb: TopSubblockEntry,
  vertexIndex: number,
  bundle: TopSubblockBundle | undefined,
): { subblock: TopSubblockEntry | null; reason?: string } {
  if (sb.kind !== 'subblock' || sb.locked) {
    return { subblock: null, reason: i18n.t('잠긴 블록 또는 고정 크기 블록은 편집할 수 없습니다.') }
  }
  const poly = getSubblockLocalPolygon(sb)
  const n = poly.length
  if (vertexIndex < 0 || vertexIndex >= n) {
    return { subblock: null, reason: i18n.t('유효하지 않은 꼭짓점입니다.') }
  }

  // Case 1: Collinear split vertex — simply delete it, preserving any other user split vertices
  if (isCollinearVertex(poly, vertexIndex)) {
    const nextPoly = poly.filter((_, idx) => idx !== vertexIndex)
    const isPlainRect =
      nextPoly.length === 4 &&
      isSimpleBoundingRectangle(nextPoly, sb.width, sb.height)
    return {
      subblock: {
        ...sb,
        polygon: isPlainRect ? null : nextPoly,
      },
    }
  }

  // Case 2: 90-degree corner vertex — collapse step via orthogonal box completion C = P1 + N1 - V
  if (countCornerVertices(poly) <= 4) {
    return { subblock: null, reason: i18n.t('사각형(4개 꼭짓점) 이하로는 제거할 수 없습니다.') }
  }

  // Collapse against the simplified corner polygon (preserving non-adjacent collinear splits isn't needed on collapse)
  const cleanPoly = simplifyRectilinearPolygon(poly, false)
  const vPt = poly[vertexIndex]
  const ci = cleanPoly.findIndex(([x, y]) => Math.hypot(x - vPt[0], y - vPt[1]) <= EPS * 2)
  if (ci < 0 || cleanPoly.length <= 4) {
    return { subblock: null, reason: i18n.t('사각형(4개 꼭짓점) 이하로는 제거할 수 없습니다.') }
  }

  const m = cleanPoly.length
  const p1Idx = (ci - 1 + m) % m
  const n1Idx = (ci + 1) % m
  const p1 = cleanPoly[p1Idx]
  const v = cleanPoly[ci]
  const n1 = cleanPoly[n1Idx]
  const cPt: [number, number] = [round2(p1[0] + n1[0] - v[0]), round2(p1[1] + n1[1] - v[1])]

  // Reconstruct ordered ring replacing [p1, v, n1] with [cPt]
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

  const valOpts = buildBaselineValidationOptions(poly, 20)
  if (!validateRectilinearPolygon(nextPts, 20, valOpts)) {
    return { subblock: null, reason: i18n.t('직교 폴리곤이 겹쳐 이 꼭짓점을 제거할 수 없습니다.') }
  }

  const baselineOverflow = getBaselineOverflow(sb, bundle)
  const candidate = applyNormalizedPolygonToSubblock(sb, nextPts, { keepCollinear: false })
  if (!isMacroFitAllowed(candidate, bundle, baselineOverflow)) {
    return { subblock: null, reason: i18n.t('이 꼭짓점을 제거하면 내부 매크로가 모두 배치되지 않습니다.') }
  }
  return { subblock: candidate }
}

/**
 * Resets a non-rectangular sub-block polygon back to its clean outer bounding rectangle.
 * (Strictly expands area, so always macro-safe.)
 */
export function resetSubblockToRectangle(sb: TopSubblockEntry): TopSubblockEntry {
  if (!sb.polygon) return sb
  return { ...sb, polygon: null }
}

function buildPolygonWithMovedEdge(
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
  const origCoord = isVert ? a[0] : a[1]
  const movedCoord = round2(targetCoord)
  if (Math.abs(movedCoord - origCoord) < 0.05) {
    return poly.map(([x, y]) => [x, y] as [number, number])
  }

  // Detect whether incoming/outgoing edges are collinear with edgeIndex (i.e. split vertices)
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

function buildPolygonWithMovedEdgeCoupledSlit(
  poly: [number, number][],
  edgeIndex: number,
  targetCoord: number,
): [number, number][] | null {
  const n = poly.length
  if (edgeIndex < 0 || edgeIndex >= n) return null
  const nextIdx = (edgeIndex + 1) % n
  const a = poly[edgeIndex]
  const b = poly[nextIdx]
  const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
  const origCoord = isVert ? a[0] : a[1]
  const movedCoord = round2(targetCoord)
  if (Math.abs(movedCoord - origCoord) < 0.05) return null

  const edgeDir = isVert ? Math.sign(b[1] - a[1]) : Math.sign(b[0] - a[0])
  if (edgeDir === 0) return null
  const edgeLo = isVert ? Math.min(a[1], b[1]) : Math.min(a[0], b[0])
  const edgeHi = isVert ? Math.max(a[1], b[1]) : Math.max(a[0], b[0])

  // Find opposite-direction slit edges embedded inside edgeIndex along origCoord
  const coupledVerts = new Set<number>()
  for (let k = 0; k < n; k++) {
    if (k === edgeIndex || k === nextIdx || (k + 1) % n === edgeIndex) continue
    const ka = poly[k]
    const kb = poly[(k + 1) % n]
    const kIsVert = Math.abs(ka[0] - kb[0]) <= Math.abs(ka[1] - kb[1])
    if (kIsVert !== isVert) continue
    const kCoord = isVert ? ka[0] : ka[1]
    if (Math.abs(kCoord - origCoord) > 0.08) continue
    const kDir = isVert ? Math.sign(kb[1] - ka[1]) : Math.sign(kb[0] - ka[0])
    if (kDir !== -edgeDir) continue
    const kLo = isVert ? Math.min(ka[1], kb[1]) : Math.min(ka[0], kb[0])
    const kHi = isVert ? Math.max(ka[1], kb[1]) : Math.max(ka[0], kb[0])
    if (kHi - kLo <= 0.08) continue
    if (kLo >= edgeLo - 0.08 && kHi <= edgeHi + 0.08) {
      coupledVerts.add(k)
      coupledVerts.add((k + 1) % n)
    }
  }
  if (coupledVerts.size === 0) return null

  const prevIdx = (edgeIndex - 1 + n) % n
  const next2Idx = (edgeIndex + 2) % n
  const prev = poly[prevIdx]
  const next2 = poly[next2Idx]
  const prevCollinear = isVert ? Math.abs(prev[0] - a[0]) <= EPS : Math.abs(prev[1] - a[1]) <= EPS
  const nextCollinear = isVert ? Math.abs(next2[0] - b[0]) <= EPS : Math.abs(next2[1] - b[1]) <= EPS

  const out: [number, number][] = []
  for (let i = 0; i < n; i++) {
    const pt = poly[i]
    if (i === edgeIndex) {
      if (prevCollinear) out.push([a[0], a[1]])
      out.push(isVert ? [movedCoord, a[1]] : [a[0], movedCoord])
    } else if (i === nextIdx) {
      out.push(isVert ? [movedCoord, b[1]] : [b[0], movedCoord])
      if (nextCollinear) out.push([b[0], b[1]])
    } else if (coupledVerts.has(i)) {
      out.push(isVert ? [movedCoord, pt[1]] : [pt[0], movedCoord])
    } else {
      out.push([pt[0], pt[1]])
    }
  }
  return out
}

/**
 * Slides a single orthogonal edge perpendicularly to `targetCoord` (inserting 90° jog shoulders
 * automatically when dragging a split edge segment), enforcing polygon validity and macro-fit clamping.
 */
export function movePolygonEdgeWithMacroClamp(
  origSb: TopSubblockEntry,
  edgeIndex: number,
  targetCoord: number,
  bundle: TopSubblockBundle | undefined,
  snapGrid = 10,
): { subblock: TopSubblockEntry; clamped: boolean; clampReason?: string } {
  const poly = getSubblockLocalPolygon(origSb)
  const n = poly.length
  if (edgeIndex < 0 || edgeIndex >= n) return { subblock: origSb, clamped: false }

  const a = poly[edgeIndex]
  const b = poly[(edgeIndex + 1) % n]
  const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
  const origCoord = isVert ? a[0] : a[1]
  const baselineOverflow = getBaselineOverflow(origSb, bundle)
  const valOpts = buildBaselineValidationOptions(poly, 20)

  const evaluateAt = (coord: number): { sb: TopSubblockEntry | null; macroFailed: boolean } => {
    let raw = buildPolygonWithMovedEdge(poly, edgeIndex, coord)
    if (!raw || !validateRectilinearPolygon(raw, 20, valOpts)) {
      raw = valOpts.allowSlit ? buildPolygonWithMovedEdgeCoupledSlit(poly, edgeIndex, coord) : null
      if (!raw || !validateRectilinearPolygon(raw, 20, valOpts)) {
        return { sb: null, macroFailed: false }
      }
    }
    const cand = applyNormalizedPolygonToSubblock(origSb, raw, { keepCollinear: false })
    if (!isMacroFitAllowed(cand, bundle, baselineOverflow)) return { sb: null, macroFailed: true }
    return { sb: cand, macroFailed: false }
  }

  const direct = evaluateAt(targetCoord)
  if (direct.sb) {
    return { subblock: direct.sb, clamped: false }
  }

  // Binary search furthest legal coordinate between origCoord and targetCoord
  let lo = 0
  let hi = 1
  let bestSb: TopSubblockEntry = origSb
  let sawMacroBlock = direct.macroFailed
  for (let iter = 0; iter < 12; iter++) {
    const mid = 0.5 * (lo + hi)
    const c = origCoord + (targetCoord - origCoord) * mid
    const res = evaluateAt(c)
    if (res.sb) {
      bestSb = res.sb
      lo = mid
    } else {
      if (res.macroFailed) sawMacroBlock = true
      hi = mid
    }
  }

  // Try grid-snapped version slightly inside lo for tidy coordinates
  if (snapGrid > 0 && lo > 0.02) {
    const rawBest = origCoord + (targetCoord - origCoord) * lo
    const snapped = targetCoord >= origCoord
      ? Math.floor(rawBest / snapGrid) * snapGrid
      : Math.ceil(rawBest / snapGrid) * snapGrid
    const snappedRes = evaluateAt(snapped)
    if (snappedRes.sb) bestSb = snappedRes.sb
  }

  return {
    subblock: bestSb,
    clamped: true,
    clampReason: sawMacroBlock ? i18n.t('매크로 배치 한계 도달') : i18n.t('폴리곤 최소 폭 한계 도달'),
  }
}

function buildPolygonWithMovedCorner(
  poly: [number, number][],
  vertexIndex: number,
  targetU: number,
  targetV: number,
): [number, number][] | null {
  const n = poly.length
  if (vertexIndex < 0 || vertexIndex >= n) return null
  if (isCollinearVertex(poly, vertexIndex)) return null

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
  const nu = round2(targetU)
  const nv = round2(targetV)

  const nextP: [number, number] = prevIsHoriz ? [p[0], nv] : [nu, p[1]]
  const nextQ: [number, number] = prevIsHoriz ? [nu, q[1]] : [q[0], nv]

  // Check if moving p or q breaks collinearity with p2 / q2 (user split vertices)
  const pNeedsShoulder = prevIsHoriz
    ? Math.abs(p2[1] - p[1]) <= EPS && Math.abs(nv - p[1]) > EPS
    : Math.abs(p2[0] - p[0]) <= EPS && Math.abs(nu - p[0]) > EPS
  const qNeedsShoulder = prevIsHoriz
    ? Math.abs(q2[0] - q[0]) <= EPS && Math.abs(nu - q[0]) > EPS
    : Math.abs(q2[1] - q[1]) <= EPS && Math.abs(nv - q[1]) > EPS

  const out: [number, number][] = []
  for (let i = 0; i < n; i++) {
    if (i === prevIdx) {
      if (pNeedsShoulder) out.push([p[0], p[1]])
      out.push(nextP)
    } else if (i === vertexIndex) {
      out.push([nu, nv])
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
 * Drags a 90-degree corner/notch vertex in 2D, sliding both incident orthogonal edges together
 * with per-axis fallback clamping so hitting a macro on one axis still slides smoothly along the other.
 */
export function movePolygonVertexWithMacroClamp(
  origSb: TopSubblockEntry,
  vertexIndex: number,
  targetU: number,
  targetV: number,
  bundle: TopSubblockBundle | undefined,
): { subblock: TopSubblockEntry; clamped: boolean; clampReason?: string } {
  const poly = getSubblockLocalPolygon(origSb)
  if (vertexIndex < 0 || vertexIndex >= poly.length || isCollinearVertex(poly, vertexIndex)) {
    return { subblock: origSb, clamped: false }
  }
  const [origU, origV] = poly[vertexIndex]
  const baselineOverflow = getBaselineOverflow(origSb, bundle)
  const valOpts = buildBaselineValidationOptions(poly, 20)

  const evaluateAt = (u: number, v: number): { sb: TopSubblockEntry | null; macroFailed: boolean } => {
    const raw = buildPolygonWithMovedCorner(poly, vertexIndex, u, v)
    if (!raw || !validateRectilinearPolygon(raw, 20, valOpts)) return { sb: null, macroFailed: false }
    const cand = applyNormalizedPolygonToSubblock(origSb, raw, { keepCollinear: false })
    if (!isMacroFitAllowed(cand, bundle, baselineOverflow)) return { sb: null, macroFailed: true }
    return { sb: cand, macroFailed: false }
  }

  const direct = evaluateAt(targetU, targetV)
  if (direct.sb) return { subblock: direct.sb, clamped: false }

  let sawMacroBlock = direct.macroFailed
  const search1D = (u0: number, v0: number, u1: number, v1: number): { u: number; v: number; sb: TopSubblockEntry | null } => {
    let lo = 0
    let hi = 1
    let bestU = u0
    let bestV = v0
    let bestSb: TopSubblockEntry | null = null
    for (let iter = 0; iter < 11; iter++) {
      const mid = 0.5 * (lo + hi)
      const cu = u0 + (u1 - u0) * mid
      const cv = v0 + (v1 - v0) * mid
      const res = evaluateAt(cu, cv)
      if (res.sb) {
        bestU = cu
        bestV = cv
        bestSb = res.sb
        lo = mid
      } else {
        if (res.macroFailed) sawMacroBlock = true
        hi = mid
      }
    }
    return { u: bestU, v: bestV, sb: bestSb }
  }

  // Try diagonal search, X-then-Y slide, and Y-then-X slide; pick closest to target pointer
  const diag = search1D(origU, origV, targetU, targetV)
  const xFirst = search1D(origU, origV, targetU, origV)
  const xy = search1D(xFirst.u, xFirst.v, xFirst.u, targetV)
  const yFirst = search1D(origU, origV, origU, targetV)
  const yx = search1D(yFirst.u, yFirst.v, targetU, yFirst.v)

  const candidates = [diag, xy, xFirst, yx, yFirst].filter(c => c.sb !== null)
  let best: { u: number; v: number; sb: TopSubblockEntry } = { u: origU, v: origV, sb: origSb }
  let bestDist = Math.hypot(origU - targetU, origV - targetV)
  for (const c of candidates) {
    const d = Math.hypot(c.u - targetU, c.v - targetV)
    if (c.sb && d < bestDist - 0.05) {
      bestDist = d
      best = { u: c.u, v: c.v, sb: c.sb }
    }
  }

  return {
    subblock: best.sb,
    clamped: true,
    clampReason: sawMacroBlock ? i18n.t('매크로 배치 한계 도달') : i18n.t('폴리곤 최소 폭 한계 도달'),
  }
}

function buildCornerNotchPolygon(
  sb: TopSubblockEntry,
  corner: CornerKey,
  nw: number,
  nh: number,
): [number, number][] | null {
  const poly = simplifyRectilinearPolygon(getSubblockLocalPolygon(sb), false)
  const w = sb.width
  const h = sb.height
  if (nw < 20 || nh < 20 || nw >= w - 20 || nh >= h - 20) return null

  const cornerPt: [number, number] =
    corner === 'sw' ? [0, 0] : corner === 'se' ? [w, 0] : corner === 'ne' ? [w, h] : [0, h]
  const idx = poly.findIndex(([x, y]) => Math.hypot(x - cornerPt[0], y - cornerPt[1]) <= 0.5)
  if (idx < 0) return null

  const n = poly.length
  const prev = poly[(idx - 1 + n) % n]
  const next = poly[(idx + 1) % n]
  const prevLen = Math.hypot(cornerPt[0] - prev[0], cornerPt[1] - prev[1])
  const nextLen = Math.hypot(next[0] - cornerPt[0], next[1] - cornerPt[1])

  // Compute incoming entry point (along prev -> cornerPt) and outgoing exit point (along cornerPt -> next)
  const prevHoriz = Math.abs(prev[1] - cornerPt[1]) <= EPS
  const stepPrev = prevHoriz ? nw : nh
  const stepNext = prevHoriz ? nh : nw
  if (stepPrev >= prevLen - 10 || stepNext >= nextLen - 10) return null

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

  return [...poly.slice(0, idx), pEntry, pInner, pExit, ...poly.slice(idx + 1)]
}

/**
 * Carves a clean rectangular L-notch out of any intact outer corner (`nw`, `ne`, `se`, `sw`),
 * automatically sizing down if needed so all fixed-size internal macros remain legally placed.
 */
export function carveCornerNotchWithMacroClamp(
  sb: TopSubblockEntry,
  corner: CornerKey,
  bundle: TopSubblockBundle | undefined,
  snapGrid = 10,
  preferredFrac = 0.36,
): { subblock: TopSubblockEntry | null; reason?: string } {
  if (sb.kind !== 'subblock' || sb.locked) {
    return { subblock: null, reason: i18n.t('잠긴 블록 또는 고정 크기 블록은 L자 깎기를 할 수 없습니다.') }
  }
  const baselineOverflow = getBaselineOverflow(sb, bundle)
  const valOpts = buildBaselineValidationOptions(getSubblockLocalPolygon(sb), 20)
  const fracs = [preferredFrac, 0.30, 0.24, 0.18, 0.14]
  let sawValidGeom = false

  for (const f of fracs) {
    const nw = Math.max(20, snapCoord(sb.width * f, snapGrid))
    const nh = Math.max(20, snapCoord(sb.height * f, snapGrid))
    const raw = buildCornerNotchPolygon(sb, corner, nw, nh)
    if (!raw || !validateRectilinearPolygon(raw, 20, valOpts)) continue
    sawValidGeom = true
    const cand = applyNormalizedPolygonToSubblock(sb, raw, { keepCollinear: false })
    if (isMacroFitAllowed(cand, bundle, baselineOverflow)) {
      return { subblock: cand }
    }
  }

  if (!sawValidGeom) {
    return { subblock: null, reason: i18n.t('해당 코너가 이미 깎여 있거나 크기가 너무 작습니다.') }
  }
  return { subblock: null, reason: i18n.t('이 코너 영역에 내부 매크로가 밀집해 L자 깎기 공간이 부족합니다.') }
}

function buildSideLPolygon(
  w: number,
  h: number,
  localSide: 'L' | 'R' | 'B' | 'T',
  half: 'low' | 'high',
  cutCoord: number,
  depth: number,
): [number, number][] {
  const c = round2(cutCoord)
  const d = round2(depth)
  if (localSide === 'R') {
    if (half === 'low') {
      // Bottom-right notch: lower [0..c] indents left to (w - d), upper [c..h] stays at w
      return [[0, 0], [w - d, 0], [w - d, c], [w, c], [w, h], [0, h]]
    }
    // Top-right notch: upper [c..h] indents left to (w - d), lower [0..c] stays at w
    return [[0, 0], [w, 0], [w, c], [w - d, c], [w - d, h], [0, h]]
  }
  if (localSide === 'L') {
    if (half === 'low') {
      // Bottom-left notch: lower [0..c] indents right to d, upper [c..h] stays at 0
      return [[d, 0], [w, 0], [w, h], [0, h], [0, c], [d, c]]
    }
    // Top-left notch: upper [c..h] indents right to d, lower [0..c] stays at 0
    return [[0, 0], [w, 0], [w, h], [d, h], [d, c], [0, c]]
  }
  if (localSide === 'T') {
    if (half === 'low') {
      // Top-left notch: left [0..c] indents down to (h - d), right [c..w] stays at h
      return [[0, 0], [w, 0], [w, h], [c, h], [c, h - d], [0, h - d]]
    }
    // Top-right notch: right [c..w] indents down to (h - d), left [0..c] stays at h
    return [[0, 0], [w, 0], [w, h - d], [c, h - d], [c, h], [0, h]]
  }
  // localSide === 'B'
  if (half === 'low') {
    // Bottom-left notch: left [0..c] indents up to d, right [c..w] stays at 0
    return [[c, 0], [w, 0], [w, h], [0, h], [0, d], [c, d]]
  }
  // Bottom-right notch: right [c..w] indents up to d, left [0..c] stays at 0
  return [[0, 0], [c, 0], [c, d], [w, d], [w, h], [0, h]]
}

function worldHandleToLocalSide(
  handle: ResizeHandleKey,
  orient: TopSubblockEntry['orient'],
): 'L' | 'R' | 'B' | 'T' | null {
  const worldSide: 'L' | 'R' | 'B' | 'T' | null =
    handle === 'e' ? 'R' : handle === 'w' ? 'L' : handle === 'n' ? 'T' : handle === 's' ? 'B' : null
  if (!worldSide) return null
  const sides: ('L' | 'R' | 'B' | 'T')[] = ['L', 'R', 'B', 'T']
  return sides.find(s => mapLocalSideToWorld(s, orient) === worldSide) ?? null
}

/**
 * Attempts to carve the macro-free half of a pushed edge into an L-shape when straight
 * rectangular shrinking hits the internal-macro capacity floor.
 */
function tryAutoCarveLShapeOnEdge(
  clampedSb: TopSubblockEntry,
  localSide: 'L' | 'R' | 'B' | 'T',
  desiredDepth: number,
  bundle: TopSubblockBundle | undefined,
  baselineOverflow: number,
  snapGrid: number,
): { subblock: TopSubblockEntry; achievedDepth: number } | null {
  if (!bundle || bundle.macros.length === 0 || desiredDepth < 15) return null
  // Auto-carve applies cleanly to rectangular (or 4-corner) sub-blocks; already-carved polygons
  // can be fine-tuned directly via their edge/vertex handles.
  const currentCorners = countCornerVertices(getSubblockLocalPolygon(clampedSb))
  if (currentCorners !== 4) return null

  const w = clampedSb.width
  const h = clampedSb.height
  const isHorizPush = localSide === 'L' || localSide === 'R'
  const parallelSpan = isHorizPush ? h : w
  const perpSpan = isHorizPush ? w : h
  const maxAllowedDepth = Math.min(desiredDepth, perpSpan - 40)
  if (maxAllowedDepth < 15 || parallelSpan < 80) return null

  const layout = layoutInternalMacrosForSubblock(clampedSb, bundle)
  const rawCuts = new Set<number>()
  for (const frac of [0.28, 0.38, 0.5, 0.62, 0.72]) {
    rawCuts.add(round1(snapCoord(parallelSpan * frac, snapGrid)))
  }
  for (const pm of layout.macros) {
    if (pm.overflow) continue
    const lo = isHorizPush ? pm.ly : pm.lx
    const hi = isHorizPush ? pm.ly + pm.height : pm.lx + pm.width
    rawCuts.add(round1(Math.max(30, lo - 4)))
    rawCuts.add(round1(Math.min(parallelSpan - 30, hi + 4)))
    if (pm.localPolygon.length > 4) {
      for (const [pu, pv] of pm.localPolygon) {
        const c = isHorizPush ? pv : pu
        rawCuts.add(round1(Math.max(30, Math.min(parallelSpan - 30, c - 4))))
        rawCuts.add(round1(Math.max(30, Math.min(parallelSpan - 30, c + 4))))
      }
    }
  }

  const cutCandidates = [...rawCuts]
    .filter(c => c >= 30 && c <= parallelSpan - 30)
    .sort((a, b) => a - b)

  let bestSb: TopSubblockEntry | null = null
  let bestDepth = 0
  let bestCarvedArea = 0

  const testL = (half: 'low' | 'high', cut: number, depth: number): TopSubblockEntry | null => {
    if (depth < 15 || depth > perpSpan - 30) return null
    const rawPoly = buildSideLPolygon(w, h, localSide, half, cut, depth)
    if (!validateRectilinearPolygon(rawPoly, 20)) return null
    const cand = applyNormalizedPolygonToSubblock(clampedSb, rawPoly, { keepCollinear: false })
    if (!isMacroFitAllowed(cand, bundle, baselineOverflow)) return null
    return cand
  }

  for (const half of ['low', 'high'] as const) {
    for (const cut of cutCandidates) {
      const cutSpan = half === 'low' ? cut : parallelSpan - cut
      if (cutSpan < 30) continue

      // Quick full-depth check first
      const fullCand = testL(half, cut, maxAllowedDepth)
      let achieved = 0
      let candSb: TopSubblockEntry | null = null
      if (fullCand) {
        achieved = maxAllowedDepth
        candSb = fullCand
      } else {
        // Quick minimum viability check before binary searching
        const minProbe = testL(half, cut, Math.min(20, maxAllowedDepth))
        if (!minProbe) continue
        let lo = Math.min(20, maxAllowedDepth)
        let hi = maxAllowedDepth
        achieved = lo
        candSb = minProbe
        for (let iter = 0; iter < 7; iter++) {
          const mid = 0.5 * (lo + hi)
          const res = testL(half, cut, mid)
          if (res) {
            achieved = mid
            candSb = res
            lo = mid
          } else {
            hi = mid
          }
        }
        if (snapGrid > 0) {
          const snappedD = Math.floor(achieved / snapGrid) * snapGrid
          if (snappedD >= 15) {
            const sRes = testL(half, cut, snappedD)
            if (sRes) {
              achieved = snappedD
              candSb = sRes
            }
          }
        }
      }

      if (!candSb) continue
      const carvedArea = achieved * cutSpan
      if (
        achieved > bestDepth + 2 ||
        (Math.abs(achieved - bestDepth) <= 2 && carvedArea > bestCarvedArea)
      ) {
        bestDepth = achieved
        bestCarvedArea = carvedArea
        bestSb = candSb
      }
    }
  }

  return bestSb ? { subblock: bestSb, achievedDepth: bestDepth } : null
}

/**
 * Resizes a sub-block via one of the 8 outer handles with strict internal-macro fit clamping:
 * - Never shrinks past the point where any fixed-size internal macro becomes unplaceable.
 * - When `autoCarveL` is enabled and an edge handle (`e`/`w`/`n`/`s`) is pulled past the macro limit,
 *   keeps the macro-occupied band fixed and automatically carves the macro-free band into an L-shape.
 */
export function resizeSubblockWithMacroGuard(
  origSb: TopSubblockEntry,
  handle: ResizeHandleKey,
  targetWorldX0: number,
  targetWorldY0: number,
  targetWorldX1: number,
  targetWorldY1: number,
  bundle: TopSubblockBundle | undefined,
  opts: { autoCarveL: boolean; snapGrid: number },
): {
  subblock: TopSubblockEntry
  clamped: boolean
  autoCarvedL: boolean
  clampReason?: string
} {
  const [ox0, oy0, ox1, oy1] = subblockWorldBbox(origSb)
  const swapped = origSb.orient === 'E' || origSb.orient === 'W' || origSb.orient === 'FE' || origSb.orient === 'FW'
  const baselineOverflow = getBaselineOverflow(origSb, bundle)

  const buildAtBox = (x0: number, y0: number, x1: number, y1: number): TopSubblockEntry => {
    const ww = Math.max(40, x1 - x0)
    const wh = Math.max(40, y1 - y0)
    const lw = swapped ? wh : ww
    const lh = swapped ? ww : wh
    return resizeSubblockEntry(origSb, lw, lh, x0, y0)
  }

  const direct = buildAtBox(targetWorldX0, targetWorldY0, targetWorldX1, targetWorldY1)
  if (isMacroFitAllowed(direct, bundle, baselineOverflow)) {
    return { subblock: direct, clamped: false, autoCarvedL: false }
  }

  // Binary search tightest legal bbox between origWorldBbox and targetWorldBbox
  let lo = 0
  let hi = 1
  let clampedSb: TopSubblockEntry = origSb
  for (let iter = 0; iter < 12; iter++) {
    const mid = 0.5 * (lo + hi)
    const bx0 = ox0 + (targetWorldX0 - ox0) * mid
    const by0 = oy0 + (targetWorldY0 - oy0) * mid
    const bx1 = ox1 + (targetWorldX1 - ox1) * mid
    const by1 = oy1 + (targetWorldY1 - oy1) * mid
    const cand = buildAtBox(bx0, by0, bx1, by1)
    if (isMacroFitAllowed(cand, bundle, baselineOverflow)) {
      clampedSb = cand
      lo = mid
    } else {
      hi = mid
    }
  }

  // Snap clamped bbox neatly to grid if still valid
  if (opts.snapGrid > 0 && lo > 0.01) {
    const [cx0, cy0, cx1, cy1] = subblockWorldBbox(clampedSb)
    const sx0 = handle.includes('w') ? Math.floor(cx0 / opts.snapGrid) * opts.snapGrid : cx0
    const sx1 = handle.includes('e') ? Math.ceil(cx1 / opts.snapGrid) * opts.snapGrid : cx1
    const sy0 = handle.includes('s') ? Math.floor(cy0 / opts.snapGrid) * opts.snapGrid : cy0
    const sy1 = handle.includes('n') ? Math.ceil(cy1 / opts.snapGrid) * opts.snapGrid : cy1
    const snapped = buildAtBox(sx0, sy0, sx1, sy1)
    if (isMacroFitAllowed(snapped, bundle, baselineOverflow)) {
      clampedSb = snapped
    }
  }

  // Optional Auto-L Carve when pulling an edge handle past the rectangular macro limit
  const localSide = opts.autoCarveL ? worldHandleToLocalSide(handle, origSb.orient) : null
  if (localSide) {
    const targetLocalW = swapped ? (targetWorldY1 - targetWorldY0) : (targetWorldX1 - targetWorldX0)
    const targetLocalH = swapped ? (targetWorldX1 - targetWorldX0) : (targetWorldY1 - targetWorldY0)
    const desiredDepth =
      localSide === 'L' || localSide === 'R'
        ? clampedSb.width - targetLocalW
        : clampedSb.height - targetLocalH

    if (desiredDepth >= 15) {
      const carved = tryAutoCarveLShapeOnEdge(
        clampedSb,
        localSide,
        desiredDepth,
        bundle,
        baselineOverflow,
        opts.snapGrid,
      )
      if (carved) {
        const hitCarveLimit = carved.achievedDepth < desiredDepth - Math.max(4, opts.snapGrid)
        return {
          subblock: carved.subblock,
          clamped: hitCarveLimit,
          autoCarvedL: true,
          clampReason: hitCarveLimit
            ? i18n.t('매크로 배치 한계 · 빈 영역 L자 최대 축소')
            : i18n.t('매크로 구간 고정 · 빈 영역 L자 자동 조정'),
        }
      }
    }
  }

  const [cw, ch] = orientedSize(clampedSb.width, clampedSb.height, clampedSb.orient)
  return {
    subblock: clampedSb,
    clamped: true,
    autoCarvedL: false,
    clampReason: i18n.t('매크로 배치 한계 ({{value}}×{{value2}} µm 이하 축소 불가)', { value: Math.round(cw), value2: Math.round(ch) }),
  }
}

/**
 * Numeric W/H resize guard for Inspector inputs & scale-nudge buttons: clamps to the tightest
 * macro-safe size if the requested dimensions would leave any internal macro unplaceable.
 */
export function clampNumericSubblockResize(
  origSb: TopSubblockEntry,
  nextW: number,
  nextH: number,
  bundle: TopSubblockBundle | undefined,
): { subblock: TopSubblockEntry; clamped: boolean; clampReason?: string } {
  const direct = resizeSubblockEntry(origSb, nextW, nextH)
  const baselineOverflow = getBaselineOverflow(origSb, bundle)
  if (isMacroFitAllowed(direct, bundle, baselineOverflow)) {
    return { subblock: direct, clamped: false }
  }

  let lo = 0
  let hi = 1
  let bestSb = origSb
  for (let iter = 0; iter < 12; iter++) {
    const mid = 0.5 * (lo + hi)
    const cw = origSb.width + (nextW - origSb.width) * mid
    const ch = origSb.height + (nextH - origSb.height) * mid
    const cand = resizeSubblockEntry(origSb, cw, ch)
    if (isMacroFitAllowed(cand, bundle, baselineOverflow)) {
      bestSb = cand
      lo = mid
    } else {
      hi = mid
    }
  }

  return {
    subblock: bestSb,
    clamped: true,
    clampReason: i18n.t('내부 매크로가 모두 배치 가능한 최소 크기({{width}}×{{height}} µm)로 제한되었습니다.', { width: Math.round(bestSb.width), height: Math.round(bestSb.height) }),
  }
}

export function polygonAreaRatio(sb: TopSubblockEntry): number {
  const box = sb.width * sb.height
  if (box <= 0) return 1
  if (!sb.polygon || sb.polygon.length < 4) return 1
  return Math.min(1, polygonArea(sb.polygon) / box)
}
