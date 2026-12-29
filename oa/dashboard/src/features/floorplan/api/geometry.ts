import {
  DEF_TO_ICC2,
  type BistGroupSummary,
  type EditableBlockage,
  type FloorplanScene,
  type MacroBox,
  type MacroOverride,
  type Orient,
} from './types'
import { formatBlockagesTcl, resolveEffectiveBlockages } from '../canvas/blockageModel'

export function orientedSize(width: number, height: number, orient: Orient): [number, number] {
  return orient === 'E' || orient === 'W' || orient === 'FE' || orient === 'FW' ? [height, width] : [width, height]
}

export function pin1Offset(width: number, height: number, orient: Orient): [number, number] {
  const [ow, oh] = orientedSize(width, height, orient)
  switch (orient) {
    case 'N': return [0, 0]
    case 'S': return [ow, oh]
    case 'FN': return [ow, 0]
    case 'FS': return [0, oh]
    case 'W': return [ow, 0]
    case 'E': return [0, oh]
    case 'FW': return [0, 0]
    case 'FE': return [ow, oh]
  }
}

export type MacroOrientOp = 'flip_x' | 'flip_y' | 'rotate_90' | 'rotate_cw' | 'rotate_180' | 'set'

export const ALL_ORIENTS: readonly Orient[] = ['N', 'W', 'S', 'E', 'FN', 'FE', 'FS', 'FW']

export function flipOrientX(orient: Orient): Orient {
  const map: Record<Orient, Orient> = { N: 'FN', FN: 'N', S: 'FS', FS: 'S', E: 'FE', FE: 'E', W: 'FW', FW: 'W' }
  return map[orient]
}

export function flipOrientY(orient: Orient): Orient {
  const map: Record<Orient, Orient> = { N: 'FS', FS: 'N', S: 'FN', FN: 'S', E: 'FW', FW: 'E', W: 'FE', FE: 'W' }
  return map[orient]
}

/** Rotate 90° counter-clockwise (DEF R90 step: N → W → S → E → N). */
export function rotateOrient90(orient: Orient): Orient {
  const map: Record<Orient, Orient> = { N: 'W', W: 'S', S: 'E', E: 'N', FN: 'FE', FE: 'FS', FS: 'FW', FW: 'FN' }
  return map[orient]
}

/** Rotate 90° clockwise (DEF R270 step: N → E → S → W → N). */
export function rotateOrientCw90(orient: Orient): Orient {
  const map: Record<Orient, Orient> = { N: 'E', E: 'S', S: 'W', W: 'N', FN: 'FW', FW: 'FS', FS: 'FE', FE: 'FN' }
  return map[orient]
}

/** Rotate 180° (N ↔ S, E ↔ W, FN ↔ FS, FE ↔ FW). */
export function rotateOrient180(orient: Orient): Orient {
  const map: Record<Orient, Orient> = { N: 'S', S: 'N', E: 'W', W: 'E', FN: 'FS', FS: 'FN', FE: 'FW', FW: 'FE' }
  return map[orient]
}

export function applyMacroOrientOp(orient: Orient, op: MacroOrientOp, explicitOrient?: Orient): Orient {
  switch (op) {
    case 'flip_x': return flipOrientX(orient)
    case 'flip_y': return flipOrientY(orient)
    case 'rotate_90': return rotateOrient90(orient)
    case 'rotate_cw': return rotateOrientCw90(orient)
    case 'rotate_180': return rotateOrient180(orient)
    case 'set': return explicitOrient ?? orient
  }
}

/**
 * Re-orient a rectangular/polygonal macro box in place while preserving its bbox center
 * whenever 90° rotation swaps width and height. Flips and 180° rotations keep llx/lly exact.
 */
export function orientBoxInPlace(
  llx: number,
  lly: number,
  width: number,
  height: number,
  curOrient: Orient,
  nextOrient: Orient,
): { llx: number; lly: number; orient: Orient } {
  if (nextOrient === curOrient) return { llx, lly, orient: curOrient }
  const [oldW, oldH] = orientedSize(width, height, curOrient)
  const [newW, newH] = orientedSize(width, height, nextOrient)
  if (oldW === newW && oldH === newH) return { llx, lly, orient: nextOrient }
  const cx = llx + oldW * 0.5
  const cy = lly + oldH * 0.5
  return {
    llx: Number((cx - newW * 0.5).toFixed(2)),
    lly: Number((cy - newH * 0.5).toFixed(2)),
    orient: nextOrient,
  }
}

export function transformLocalPoint(
  u: number,
  v: number,
  width: number,
  height: number,
  orient: Orient,
  llx = 0,
  lly = 0,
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
  }
}

export function polygonSignedArea(pts: [number, number][]): number {
  const n = pts.length
  if (n < 3) return 0
  let acc = 0
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i]
    const [x2, y2] = pts[(i + 1) % n]
    acc += x1 * y2 - x2 * y1
  }
  return 0.5 * acc
}

export function polygonArea(pts: [number, number][]): number {
  return Math.abs(polygonSignedArea(pts))
}

export function ensureCcw(pts: [number, number][]): [number, number][] {
  return pts.length >= 3 && polygonSignedArea(pts) < 0 ? [...pts].reverse() : [...pts]
}

export function simplifyPolygon(pts: [number, number][], eps = 1e-4): [number, number][] {
  const dedup: [number, number][] = []
  for (const [x, y] of pts) {
    const rx = Number(x.toFixed(4))
    const ry = Number(y.toFixed(4))
    if (!dedup.length || Math.abs(rx - dedup[dedup.length - 1][0]) > eps || Math.abs(ry - dedup[dedup.length - 1][1]) > eps) {
      dedup.push([rx, ry])
    }
  }
  while (dedup.length >= 2 && Math.abs(dedup[0][0] - dedup[dedup.length - 1][0]) <= eps && Math.abs(dedup[0][1] - dedup[dedup.length - 1][1]) <= eps) {
    dedup.pop()
  }
  if (dedup.length < 3) return dedup
  let out = dedup
  for (let pass = 0; pass < 3; pass++) {
    const n = out.length
    if (n < 3) break
    const nxt: [number, number][] = []
    for (let i = 0; i < n; i++) {
      const [ax, ay] = out[(i - 1 + n) % n]
      const [bx, by] = out[i]
      const [cx, cy] = out[(i + 1) % n]
      const abx = bx - ax, aby = by - ay
      const bcx = cx - bx, bcy = cy - by
      const cross = abx * bcy - aby * bcx
      const dot = abx * bcx + aby * bcy
      const scale = Math.max(Math.abs(abx) + Math.abs(aby), Math.abs(bcx) + Math.abs(bcy), 1)
      if (Math.abs(cross) <= eps * scale && dot >= -eps) continue
      nxt.push([bx, by])
    }
    if (nxt.length === out.length) break
    out = nxt
  }
  return out
}

export function macroWorldPolygon(m: Pick<MacroBox, 'llx' | 'lly' | 'width' | 'height' | 'orient' | 'polygon'>): [number, number][] {
  if (m.polygon && m.polygon.length >= 3) {
    return ensureCcw(m.polygon.map(([u, v]) => transformLocalPoint(u, v, m.width, m.height, m.orient, m.llx, m.lly)))
  }
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  return [[m.llx, m.lly], [m.llx + ow, m.lly], [m.llx + ow, m.lly + oh], [m.llx, m.lly + oh]]
}

function segIntersectStrict(a1: [number, number], a2: [number, number], b1: [number, number], b2: [number, number], eps = 1e-4): boolean {
  const ori = (p: [number, number], q: [number, number], r: [number, number]) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  const o1 = ori(a1, a2, b1), o2 = ori(a1, a2, b2)
  const o3 = ori(b1, b2, a1), o4 = ori(b1, b2, a2)
  return ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))
}

function distPointToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 <= 1e-12) return Math.hypot(px - ax, py - ay)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

export function pointInPolygon(px: number, py: number, poly: [number, number][], includeBoundary = true, eps = 0.01): boolean {
  const n = poly.length
  if (n < 3) return false
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    if (distPointToSeg(px, py, ax, ay, bx, by) <= eps) return includeBoundary
  }
  let inside = false
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if ((yi > py) !== (yj > py)) {
      const xInt = ((xj - xi) * (py - yi)) / (yj - yi) + xi
      if (px < xInt) inside = !inside
    }
  }
  return inside
}

export function largestInteriorRect(poly: [number, number][]): [number, number, number, number] {
  const n = poly.length
  if (n < 3) return [0, 0, 0, 0]
  const ys = [...new Set(poly.map(p => Number(p[1].toFixed(4))))].sort((a, b) => a - b)
  if (ys.length < 2) {
    const xs = poly.map(p => p[0])
    return [Math.min(...xs), ys[0], Math.max(...xs), ys[0]]
  }
  const slabs: { y0: number; y1: number; runs: [number, number][] }[] = []
  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = ys[si], y1 = ys[si + 1]
    if (y1 - y0 <= 1e-4) continue
    const ym = 0.5 * (y0 + y1)
    const hits: number[] = []
    for (let i = 0; i < n; i++) {
      const [ax, ay] = poly[i]
      const [bx, by] = poly[(i + 1) % n]
      if ((ay <= ym && ym < by) || (by <= ym && ym < ay)) {
        hits.push(ax + ((ym - ay) * (bx - ax)) / (by - ay))
      }
    }
    hits.sort((a, b) => a - b)
    const runs: [number, number][] = []
    for (let k = 0; k < hits.length - 1; k += 2) {
      if (hits[k + 1] - hits[k] > 1e-4) runs.push([hits[k], hits[k + 1]])
    }
    if (runs.length) slabs.push({ y0, y1, runs })
  }
  if (!slabs.length) {
    const xs = poly.map(p => p[0])
    return [Math.min(...xs), ys[0], Math.max(...xs), ys[ys.length - 1]]
  }
  let best: [number, number, number, number] = [slabs[0].runs[0][0], slabs[0].y0, slabs[0].runs[0][1], slabs[0].y1]
  let bestScore = -1
  for (let i = 0; i < slabs.length; i++) {
    const yLo = slabs[i].y0
    for (const [xa, xb] of slabs[i].runs) {
      let curL = xa, curR = xb
      for (let j = i; j < slabs.length; j++) {
        let bestW = 0
        let bestOv: [number, number] | null = null
        for (const [rx0, rx1] of slabs[j].runs) {
          const ol = Math.max(curL, rx0), orr = Math.min(curR, rx1)
          if (orr - ol > bestW) { bestW = orr - ol; bestOv = [ol, orr] }
        }
        if (!bestOv || bestW <= 1e-4) break
        curL = bestOv[0]; curR = bestOv[1]
        const yHi = slabs[j].y1
        const score = (curR - curL) * (yHi - yLo)
        if (score > bestScore) { bestScore = score; best = [curL, yLo, curR, yHi] }
      }
    }
  }
  return best
}

function polygonSelfIntersects(poly: [number, number][]): boolean {
  const n = poly.length
  if (n < 4) return false
  for (let i = 0; i < n; i++) {
    const a1 = poly[i], a2 = poly[(i + 1) % n]
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      if (segIntersectStrict(a1, a2, poly[j], poly[(j + 1) % n], 1e-4)) return true
    }
  }
  return false
}

export function isRectilinearPolygon(pts: readonly [number, number][], eps = 0.05): boolean {
  const n = pts.length
  if (n < 4) return false
  for (let i = 0; i < n; i++) {
    const [ax, ay] = pts[i]
    const [bx, by] = pts[(i + 1) % n]
    if (Math.abs(ax - bx) > eps && Math.abs(ay - by) > eps) return false
  }
  return true
}

/**
 * Exact horizontal-slab rectangle decomposition of a rectilinear polygon.
 * Merges vertically adjacent slabs with matching X runs so a 30~40-vertex Analog IP
 * decomposes into a compact set of disjoint rectangles whose union equals the polygon.
 * Returns `null` if the polygon has non-axis-aligned (diagonal) edges.
 */
export function decomposeRectilinearPolygon(pts: readonly [number, number][]): [number, number, number, number][] | null {
  if (!isRectilinearPolygon(pts)) return null
  const n = pts.length
  const ys = [...new Set(pts.map(p => Number(p[1].toFixed(4))))].sort((a, b) => a - b)
  if (ys.length < 2) return null

  const out: [number, number, number, number][] = []
  let prevRuns: Array<{ x0: number; x1: number; rectIdx: number }> = []

  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = ys[si]
    const y1 = ys[si + 1]
    if (y1 - y0 <= 1e-4) continue
    const ym = 0.5 * (y0 + y1)
    const hits: number[] = []
    for (let i = 0; i < n; i++) {
      const [ax, ay] = pts[i]
      const [bx, by] = pts[(i + 1) % n]
      if ((ay <= ym && ym < by) || (by <= ym && ym < ay)) {
        hits.push(Number((ax + ((ym - ay) * (bx - ax)) / (by - ay)).toFixed(4)))
      }
    }
    hits.sort((a, b) => a - b)
    const nextRuns: Array<{ x0: number; x1: number; rectIdx: number }> = []
    for (let k = 0; k + 1 < hits.length; k += 2) {
      const x0 = hits[k]
      const x1 = hits[k + 1]
      if (x1 - x0 <= 1e-4) continue
      const match = prevRuns.find(p => Math.abs(p.x0 - x0) <= 1e-3 && Math.abs(p.x1 - x1) <= 1e-3)
      if (match && Math.abs(out[match.rectIdx][3] - y0) <= 1e-3) {
        out[match.rectIdx][3] = y1
        nextRuns.push({ x0, x1, rectIdx: match.rectIdx })
      } else {
        const rectIdx = out.length
        out.push([x0, y0, x1, y1])
        nextRuns.push({ x0, x1, rectIdx })
      }
    }
    prevRuns = nextRuns
  }
  return out.length > 0 ? out : null
}

/**
 * Exact outer boundary contour (CCW rectilinear polygon) of a union of axis-aligned rectangles.
 * Eliminates self-intersection collapse when offsetting 30~40-vertex Analog IP polygons with jogs.
 */
export function rectilinearUnionOuterPolygon(
  rects: readonly [number, number, number, number][],
): [number, number][] | null {
  if (!rects.length) return null
  if (rects.length === 1) {
    const [x0, y0, x1, y1] = rects[0]
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
  }

  const dedupSorted = (vals: number[]) => {
    vals.sort((a, b) => a - b)
    const res: number[] = []
    for (const v of vals) {
      if (!res.length || v - res[res.length - 1] > 1e-3) res.push(v)
    }
    return res
  }
  const xs = dedupSorted(rects.flatMap(r => [Number(r[0].toFixed(4)), Number(r[2].toFixed(4))]))
  const ys = dedupSorted(rects.flatMap(r => [Number(r[1].toFixed(4)), Number(r[3].toFixed(4))]))
  const nx = xs.length - 1
  const ny = ys.length - 1
  if (nx < 1 || ny < 1 || nx * ny > 60_000) return null

  const filled = new Uint8Array(nx * ny)
  for (let iy = 0; iy < ny; iy++) {
    const my = 0.5 * (ys[iy] + ys[iy + 1])
    for (let ix = 0; ix < nx; ix++) {
      const mx = 0.5 * (xs[ix] + xs[ix + 1])
      for (const r of rects) {
        if (mx > r[0] && mx < r[2] && my > r[1] && my < r[3]) {
          filled[iy * nx + ix] = 1
          break
        }
      }
    }
  }

  // Emit CCW directed boundary edges around filled cells.
  // Direction codes: 0=right(+x), 1=up(+y), 2=left(-x), 3=down(-y).
  const stride = xs.length
  const outEdges = new Map<number, Array<{ to: number; dir: number; used: boolean }>>()
  const addEdge = (gx0: number, gy0: number, gx1: number, gy1: number, dir: number) => {
    const from = gy0 * stride + gx0
    const to = gy1 * stride + gx1
    const arr = outEdges.get(from)
    const e = { to, dir, used: false }
    if (arr) arr.push(e)
    else outEdges.set(from, [e])
  }

  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      if (!filled[iy * nx + ix]) continue
      if (iy === 0 || !filled[(iy - 1) * nx + ix]) addEdge(ix, iy, ix + 1, iy, 0)
      if (ix === nx - 1 || !filled[iy * nx + (ix + 1)]) addEdge(ix + 1, iy, ix + 1, iy + 1, 1)
      if (iy === ny - 1 || !filled[(iy + 1) * nx + ix]) addEdge(ix + 1, iy + 1, ix, iy + 1, 2)
      if (ix === 0 || !filled[iy * nx + (ix - 1)]) addEdge(ix, iy + 1, ix, iy, 3)
    }
  }

  // Trace all boundary loops, preferring right-turn at 4-way saddle points so loops don't cross.
  let bestPoly: [number, number][] | null = null
  let bestSignedArea = -Infinity

  for (const [startKey, edges] of outEdges.entries()) {
    for (const first of edges) {
      if (first.used) continue
      const loop: [number, number][] = []
      let curKey = startKey
      let curEdge = first
      let guard = 0
      const maxSteps = nx * ny * 4 + 16
      while (!curEdge.used && guard++ < maxSteps) {
        curEdge.used = true
        const gx = curKey % stride
        const gy = (curKey / stride) | 0
        loop.push([xs[gx], ys[gy]])
        const nextKey = curEdge.to
        if (nextKey === startKey) break
        const nextList = outEdges.get(nextKey)
        if (!nextList) break
        const avail = nextList.filter(e => !e.used)
        if (!avail.length) break
        if (avail.length === 1) {
          curEdge = avail[0]
        } else {
          // Prefer right turn ((dir + 3) % 4), then straight, then left turn
          const pref = [(curEdge.dir + 3) % 4, curEdge.dir, (curEdge.dir + 1) % 4]
          curEdge = avail.find(e => e.dir === pref[0])
            ?? avail.find(e => e.dir === pref[1])
            ?? avail[0]
        }
        curKey = nextKey
      }
      if (loop.length >= 4) {
        const cleaned = simplifyPolygon(loop)
        const sa = polygonSignedArea(cleaned)
        if (cleaned.length >= 3 && sa > bestSignedArea) {
          bestSignedArea = sa
          bestPoly = cleaned
        }
      }
    }
  }
  return bestPoly
}

export function rectsOverlap2d(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
  eps = 0.01,
): boolean {
  return a[0] < b[2] - eps && a[2] > b[0] + eps && a[1] < b[3] - eps && a[3] > b[1] + eps
}

export function rectListsOverlap(
  a: readonly [number, number, number, number][],
  b: readonly [number, number, number, number][],
  eps = 0.01,
): boolean {
  for (const ra of a) {
    for (const rb of b) {
      if (rectsOverlap2d(ra, rb, eps)) return true
    }
  }
  return false
}

/** Exact containment check for an axis-aligned rectangle inside an arbitrary rectilinear/concave polygon. */
export function rectInsidePolygonExact(
  rect: readonly [number, number, number, number],
  poly: [number, number][],
  eps = 0.02,
): boolean {
  const [x0, y0, x1, y1] = rect
  if (x1 < x0 - eps || y1 < y0 - eps) return false
  if (poly.length < 3) return true
  if (poly.length === 4) {
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
    for (const [px, py] of poly) {
      if (px < bx0) bx0 = px
      if (py < by0) by0 = py
      if (px > bx1) bx1 = px
      if (py > by1) by1 = py
    }
    if (Math.abs((bx1 - bx0) * (by1 - by0) - polygonArea(poly)) <= 0.05) {
      return x0 >= bx0 - eps && y0 >= by0 - eps && x1 <= bx1 + eps && y1 <= by1 + eps
    }
  }
  const mx = 0.5 * (x0 + x1)
  const my = 0.5 * (y0 + y1)
  const samples: [number, number][] = [
    [x0, y0], [x1, y0], [x1, y1], [x0, y1],
    [mx, y0], [mx, y1], [x0, my], [x1, my], [mx, my],
  ]
  for (const [sx, sy] of samples) {
    if (!pointInPolygon(sx, sy, poly, true, eps)) return false
  }
  for (const [vx, vy] of poly) {
    if (vx > x0 + eps && vx < x1 - eps && vy > y0 + eps && vy < y1 - eps) return false
  }
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    if (Math.abs(ax - bx) <= eps) {
      const ex = 0.5 * (ax + bx)
      const ey0 = Math.min(ay, by)
      const ey1 = Math.max(ay, by)
      if (ex > x0 + eps && ex < x1 - eps && ey0 < y1 - eps && ey1 > y0 + eps) return false
    } else if (Math.abs(ay - by) <= eps) {
      const ey = 0.5 * (ay + by)
      const ex0 = Math.min(ax, bx)
      const ex1 = Math.max(ax, bx)
      if (ey > y0 + eps && ey < y1 - eps && ex0 < x1 - eps && ex1 > x0 + eps) return false
    } else {
      const rectEdges: [[number, number], [number, number]][] = [
        [[x0, y0], [x1, y0]], [[x1, y0], [x1, y1]], [[x1, y1], [x0, y1]], [[x0, y1], [x0, y0]],
      ]
      for (const [r1, r2] of rectEdges) {
        if (segIntersectStrict(r1, r2, [ax, ay], [bx, by], 1e-3)) return false
      }
    }
  }
  return true
}

/** Exact rectilinear sub-rectangle decomposition of a macro body in world coordinates (null if diagonal polygon). */
export function macroWorldBodyRects(
  m: Pick<MacroBox, 'llx' | 'lly' | 'width' | 'height' | 'orient' | 'polygon'>,
): [number, number, number, number][] | null {
  if (m.polygon && m.polygon.length >= 3) {
    return decomposeRectilinearPolygon(macroWorldPolygon(m))
  }
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  return [[m.llx, m.lly, m.llx + ow, m.lly + oh]]
}

/** Exact rectilinear sub-rectangle decomposition of a macro's halo footprint (null if diagonal polygon). */
export function macroWorldHaloRects(
  m: Pick<MacroBox, 'llx' | 'lly' | 'width' | 'height' | 'orient' | 'polygon' | 'halo_um'>,
  respectHalo = true,
): [number, number, number, number][] | null {
  const body = macroWorldBodyRects(m)
  if (!body) return null
  if (!respectHalo) return body
  const [hl, hb, hr, ht] = m.halo_um
  if (hl <= 0 && hb <= 0 && hr <= 0 && ht <= 0) return body
  return body.map(([x0, y0, x1, y1]) => [x0 - hl, y0 - hb, x1 + hr, y1 + ht] as [number, number, number, number])
}

export function offsetPolygonHalo(worldPts: [number, number][], haloUm: [number, number, number, number]): [number, number][] {
  const [hl, hb, hr, ht] = haloUm
  if (hl <= 0 && hb <= 0 && hr <= 0 && ht <= 0) return worldPts
  const pts = ensureCcw(simplifyPolygon(worldPts))
  const n = pts.length
  if (n < 3) return pts

  // Exact Minkowski sum via rectilinear decomposition + union contour:
  // Handles 30~40-vertex Analog IP polygons with small concave jogs cleanly without collapsing to bbox!
  const bodyRects = decomposeRectilinearPolygon(pts)
  if (bodyRects && bodyRects.length > 0) {
    const expanded = bodyRects.map(([x0, y0, x1, y1]) => [x0 - hl, y0 - hb, x1 + hr, y1 + ht] as [number, number, number, number])
    const contour = rectilinearUnionOuterPolygon(expanded)
    if (contour && contour.length >= 3) return contour
  }

  const lines: [number, number, number, number][] = []
  for (let i = 0; i < n; i++) {
    const [ax, ay] = pts[i]
    const [bx, by] = pts[(i + 1) % n]
    const dx = bx - ax, dy = by - ay
    const len = Math.hypot(dx, dy)
    if (len <= 1e-6) continue
    const nx = dy / len, ny = -dx / len
    const dist = Math.abs(nx) * (nx > 0 ? hr : hl) + Math.abs(ny) * (ny > 0 ? ht : hb)
    lines.push([ax + nx * dist, ay + ny * dist, dx / len, dy / len])
  }
  const m = lines.length
  if (m < 3) return pts
  const out: [number, number][] = []
  for (let i = 0; i < m; i++) {
    const [p1x, p1y, d1x, d1y] = lines[(i - 1 + m) % m]
    const [p2x, p2y, d2x, d2y] = lines[i]
    const denom = d1x * d2y - d1y * d2x
    if (Math.abs(denom) <= 1e-6) {
      out.push([Number(p2x.toFixed(4)), Number(p2y.toFixed(4))])
    } else {
      const t = ((p2x - p1x) * d2y - (p2y - p1y) * d2x) / denom
      out.push([Number((p1x + t * d1x).toFixed(4)), Number((p1y + t * d1y).toFixed(4))])
    }
  }
  const clean = simplifyPolygon(out)
  if (clean.length >= 3 && polygonSignedArea(clean) > polygonArea(pts) * 0.99 && !polygonSelfIntersects(clean)) {
    return clean
  }
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1])
  return [
    [Math.min(...xs) - hl, Math.min(...ys) - hb],
    [Math.max(...xs) + hr, Math.min(...ys) - hb],
    [Math.max(...xs) + hr, Math.max(...ys) + ht],
    [Math.min(...xs) - hl, Math.max(...ys) + ht],
  ]
}

export function polygonsOverlap(polyA: [number, number][], polyB: [number, number][], eps = 0.01): boolean {
  if (polyA.length < 3 || polyB.length < 3) return false
  let ax0 = Infinity, ax1 = -Infinity, ay0 = Infinity, ay1 = -Infinity
  for (const [x, y] of polyA) { if (x < ax0) ax0 = x; if (x > ax1) ax1 = x; if (y < ay0) ay0 = y; if (y > ay1) ay1 = y }
  let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity
  for (const [x, y] of polyB) { if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y }
  if (ax0 >= bx1 - eps || ax1 <= bx0 + eps || ay0 >= by1 - eps || ay1 <= by0 + eps) return false

  const na = polyA.length, nb = polyB.length
  for (let i = 0; i < na; i++) {
    const a1 = polyA[i], a2 = polyA[(i + 1) % na]
    for (let j = 0; j < nb; j++) {
      if (segIntersectStrict(a1, a2, polyB[j], polyB[(j + 1) % nb], eps * 0.1)) return true
    }
  }
  for (const [px, py] of polyA) if (pointInPolygon(px, py, polyB, false, eps)) return true
  for (const [px, py] of polyB) if (pointInPolygon(px, py, polyA, false, eps)) return true
  for (let i = 0; i < na; i++) {
    const mx = 0.5 * (polyA[i][0] + polyA[(i + 1) % na][0])
    const my = 0.5 * (polyA[i][1] + polyA[(i + 1) % na][1])
    if (pointInPolygon(mx, my, polyB, false, eps)) return true
  }
  for (let j = 0; j < nb; j++) {
    const mx = 0.5 * (polyB[j][0] + polyB[(j + 1) % nb][0])
    const my = 0.5 * (polyB[j][1] + polyB[(j + 1) % nb][1])
    if (pointInPolygon(mx, my, polyA, false, eps)) return true
  }
  const ra = largestInteriorRect(polyA)
  if (pointInPolygon(0.5 * (ra[0] + ra[2]), 0.5 * (ra[1] + ra[3]), polyB, false, eps)) return true
  const rb = largestInteriorRect(polyB)
  if (pointInPolygon(0.5 * (rb[0] + rb[2]), 0.5 * (rb[1] + rb[3]), polyA, false, eps)) return true
  return false
}

export interface EffectiveMacroBox extends MacroBox {
  locked: boolean
  changed: boolean
  unplaced: boolean
}

export function isMacroModified(orig: MacroBox, ov?: MacroOverride): boolean {
  if (!ov) return false
  if (ov.unplaced) return true
  if (Math.abs(ov.llx - orig.llx) > 1e-3 || Math.abs(ov.lly - orig.lly) > 1e-3 || ov.orient !== orig.orient) {
    return true
  }
  if (ov.halo_um && ov.halo_um.some((v, idx) => Math.abs(v - orig.halo_um[idx]) > 1e-3)) {
    return true
  }
  return false
}

export function evaluateSandboxState(scene: FloorplanScene, overrideMap: Map<string, MacroOverride>) {
  const [x0, y0, x1, y1] = scene.die_bbox
  const outOfBounds = new Set<string>()
  const overlapping = new Set<string>()
  const overlapPairs: [string, string][] = []
  const unplaced = new Set<string>()
  let changedCount = 0
  let lockedCount = 0
  let unplacedCount = 0
  const effectiveMacros: EffectiveMacroBox[] = scene.macros.map(m => {
    const ov = overrideMap.get(m.inst_name)
    const changed = isMacroModified(m, ov)
    const locked = Boolean(ov?.locked)
    const isUnplaced = Boolean(ov?.unplaced)
    if (changed) changedCount++
    if (locked) lockedCount++
    if (isUnplaced) {
      unplacedCount++
      unplaced.add(m.inst_name)
    }
    return ov
      ? { ...m, llx: ov.llx, lly: ov.lly, orient: ov.orient, halo_um: ov.halo_um ?? m.halo_um, locked, changed, unplaced: isUnplaced }
      : { ...m, locked: false, changed: false, unplaced: false }
  })

  const hasPolyDie = scene.die_polygon.length > 4
  const boxes = effectiveMacros
    .filter(m => !m.unplaced)
    .map(m => {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const urx = m.llx + ow
      const ury = m.lly + oh
      const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
      const worldPoly = macroWorldPolygon(m)
      const bodyRects = macroWorldBodyRects(m)
      if (hasPolyDie) {
        if (bodyRects && bodyRects.length > 0) {
          if (bodyRects.some(r => !rectInsidePolygonExact(r, scene.die_polygon, 0.02))) {
            outOfBounds.add(m.inst_name)
          }
        } else if (worldPoly.some(([px, py]) => !pointInPolygon(px, py, scene.die_polygon, true, 0.02))) {
          outOfBounds.add(m.inst_name)
        }
      } else if (m.llx < x0 - 0.01 || m.lly < y0 - 0.01 || urx > x1 + 0.01 || ury > y1 + 0.01) {
        outOfBounds.add(m.inst_name)
      }
      const [hl, hb, hr, ht] = m.halo_um
      const hasHalo = hl > 0 || hb > 0 || hr > 0 || ht > 0
      const haloRects = bodyRects
        ? (hasHalo ? bodyRects.map(([rx0, ry0, rx1, ry1]) => [rx0 - hl, ry0 - hb, rx1 + hr, ry1 + ht] as [number, number, number, number]) : bodyRects)
        : null
      const haloPoly: [number, number][] = isPoly
        ? (hasHalo ? offsetPolygonHalo(worldPoly, m.halo_um) : worldPoly)
        : [[m.llx - hl, m.lly - hb], [urx + hr, m.lly - hb], [urx + hr, ury + ht], [m.llx - hl, ury + ht]]
      return { name: m.inst_name, ax0: m.llx - hl, ay0: m.lly - hb, ax1: urx + hr, ay1: ury + ht, isPoly, haloPoly, haloRects }
    })

  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      if (a.ax0 < b.ax1 - 0.01 && a.ax1 > b.ax0 + 0.01 && a.ay0 < b.ay1 - 0.01 && a.ay1 > b.ay0 + 0.01) {
        if (a.isPoly || b.isPoly) {
          if (a.haloRects && b.haloRects) {
            if (!rectListsOverlap(a.haloRects, b.haloRects, 0.01)) continue
          } else if (!polygonsOverlap(a.haloPoly, b.haloPoly, 0.01)) {
            continue
          }
        }
        overlapping.add(a.name)
        overlapping.add(b.name)
        overlapPairs.push([a.name, b.name])
      }
    }
  }

  // Live recomputed BIST group spans
  const byGroup = new Map<string, MacroBox[]>()
  for (const m of effectiveMacros) {
    if (m.bist_group) {
      const arr = byGroup.get(m.bist_group) || []
      arr.push(m)
      byGroup.set(m.bist_group, arr)
    }
  }
  const diag = Math.max((x1 - x0) + (y1 - y0), 1)
  const liveBist: BistGroupSummary[] = [...byGroup.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([grp, members]) => {
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
    const centers: [number, number][] = []
    for (const m of members) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      bx0 = Math.min(bx0, m.llx); by0 = Math.min(by0, m.lly)
      bx1 = Math.max(bx1, m.llx + ow); by1 = Math.max(by1, m.lly + oh)
      centers.push([m.llx + ow * 0.5, m.lly + oh * 0.5])
    }
    let maxSpan = 0
    for (let i = 0; i < centers.length; i++) {
      for (let j = i + 1; j < centers.length; j++) {
        const d = Math.abs(centers[i][0] - centers[j][0]) + Math.abs(centers[i][1] - centers[j][1])
        if (d > maxSpan) maxSpan = d
      }
    }
    return {
      bist_group: grp,
      controller: members.find(m => m.bist_controller)?.bist_controller || null,
      member_count: members.length,
      bbox_um: [Number(bx0.toFixed(2)), Number(by0.toFixed(2)), Number(bx1.toFixed(2)), Number(by1.toFixed(2))],
      max_manhattan_span_um: Number(maxSpan.toFixed(1)),
      dispersed_warning: members.length > 1 && maxSpan / diag > 0.45,
    }
  })

  return { effectiveMacros, outOfBounds, overlapping, overlapPairs, unplaced, liveBist, changedCount, lockedCount, unplacedCount }
}

export function generateClientTcl(
  scene: FloorplanScene,
  overrideMap: Map<string, MacroOverride>,
  format: 'innovus' | 'icc2' | 'csv',
  title: string,
  onlyChanged = false,
  userBlockages?: readonly EditableBlockage[],
  cleanSlate = false,
): string {
  const { outOfBounds, overlapping, unplaced } = evaluateSandboxState(scene, overrideMap)
  if (format === 'csv') {
    const rows = ['inst_name,master,kind,bist_group,orig_llx_um,orig_lly_um,orig_orient,orig_halo_um,new_llx_um,new_lly_um,new_orient,new_halo_um,dx_um,dy_um,locked,unplaced,changed']
    for (const m of scene.macros) {
      const ov = overrideMap.get(m.inst_name)
      const ch = isMacroModified(m, ov)
      if (onlyChanged && !ch) continue
      const nx = ov ? ov.llx : m.llx, ny = ov ? ov.lly : m.lly, no = ov ? ov.orient : m.orient
      const nh = ov?.halo_um ?? m.halo_um
      const dx = nx - m.llx, dy = ny - m.lly
      rows.push(`${m.inst_name},${m.master},${m.kind},${m.bist_group || ''},${m.llx.toFixed(3)},${m.lly.toFixed(3)},${m.orient},${m.halo_um.join('/')},${nx.toFixed(3)},${ny.toFixed(3)},${no},${nh.join('/')},${dx.toFixed(3)},${dy.toFixed(3)},${ov?.locked ? 'Y' : 'N'},${ov?.unplaced ? 'Y' : 'N'},${ch ? 'Y' : 'N'}`)
    }
    return rows.join('\n')
  }
  const modeLabel = cleanSlate
    ? 'CLEAN_SLATE_RE_FLOORPLAN'
    : onlyChanged
      ? 'MODIFIED_ONLY'
      : 'ALL_HARD_MACROS'
  const lines = [
    `# Design Atlas — ${format === 'innovus' ? 'Cadence Innovus' : 'Synopsys ICC2 / FC'} Hard Macro Placement Script${cleanSlate ? ' [CLEAN-SLATE]' : ''} (SRAM / IP / Macro / Sub-block)`,
    `# Design: ${scene.design_name} | FP_VER: ${scene.fp_ver} | Proposal: ${title} | Mode: ${modeLabel}`,
    `# Out-of-bounds: ${outOfBounds.size} | Overlaps: ${overlapping.size} | Unplaced: ${unplaced.size}`,
    '',
  ]
  if (cleanSlate && format === 'innovus') {
    lines.push(
      '# --- Phase 1: Clean-Slate Reset (unplace existing std cells & clear stale routes/CTS) ---',
      'puts "[DesignAtlas] Clean-Slate mode: unplacing non-fixed standard cells before macro re-placement"',
      'deleteTrialRoute',
      'catch { deleteRouteBlk -all }',
      'dbForEachCellInst [dbgTopCell] _da_inst {',
      '  if {[dbIsInstStdCell $_da_inst] && [dbInstPStatus $_da_inst] ne "fixed"} {',
      '    dbSet $_da_inst.pStatus unplaced',
      '  }',
      '}',
      'unset -nocomplain _da_inst',
      '',
      '# --- Phase 2: Apply Hard Macro Coordinates, 8-Way Orientations, Halos & Blockages ---',
    )
  } else if (cleanSlate && format === 'icc2') {
    lines.push(
      '# --- Phase 1: Clean-Slate Reset (unplace non-fixed std cells & invalidate old routes/CTS) ---',
      'puts "[DesignAtlas] Clean-Slate mode: unplacing non-fixed standard cells before macro re-placement"',
      'set _da_std_cells [get_cells -quiet -hierarchical -filter "is_hard_macro==false && physical_status!=fixed && physical_status!=locked"]',
      'if {[sizeof_collection $_da_std_cells] > 0} {',
      '  set_attribute $_da_std_cells physical_status unplaced',
      '}',
      'unset -nocomplain _da_std_cells',
      'catch { remove_routes -global_route -detail_route }',
      '',
      '# --- Phase 2: Apply Hard Macro Coordinates, 8-Way Orientations, Keepout Margins & Blockages ---',
    )
  }
  for (const m of scene.macros) {
    const ov = overrideMap.get(m.inst_name)
    const ch = isMacroModified(m, ov)
    if (onlyChanged && !cleanSlate && !ch) continue
    if (ov?.unplaced) {
      lines.push(`# [UNPLACED] ${m.inst_name} (staged outside die; skipped from placement)`)
      continue
    }
    const nx = ov ? ov.llx : m.llx, ny = ov ? ov.lly : m.lly, no = ov ? ov.orient : m.orient
    const nh = ov?.halo_um ?? m.halo_um
    const haloChanged = Boolean(ov?.halo_um && ov.halo_um.some((v, idx) => Math.abs(v - m.halo_um[idx]) > 1e-3))
    const hasHalo = nh.some(v => v > 0)
    if (format === 'innovus') {
      lines.push(`placeInstance {${m.inst_name}} ${nx.toFixed(4)} ${ny.toFixed(4)} ${no} -fixed ;# [${m.kind.toUpperCase()}]${ch ? ' MODIFIED' : ''}`)
      if (hasHalo || haloChanged) {
        lines.push(`deleteHaloFromBlock {${m.inst_name}}`)
        if (hasHalo) lines.push(`addHaloToBlock ${nh[0].toFixed(3)} ${nh[1].toFixed(3)} ${nh[2].toFixed(3)} ${nh[3].toFixed(3)} {${m.inst_name}}`)
      }
    } else {
      lines.push(
        `# [${m.kind.toUpperCase()}] ${m.master}${ch ? ' (MODIFIED)' : ''}`,
        `set _da_cell [get_cells -quiet {${m.inst_name}}]`,
        `if {[sizeof_collection $_da_cell] > 0} {`,
        `  set_attribute $_da_cell orientation ${DEF_TO_ICC2[no]}`,
        `  set_attribute $_da_cell origin {${nx.toFixed(4)} ${ny.toFixed(4)}}`,
        `  set_attribute $_da_cell physical_status fixed`,
      )
      if (hasHalo || haloChanged) {
        lines.push(`  remove_keepout_margins -quiet [get_keepout_margins -quiet -of_objects $_da_cell]`)
        if (hasHalo) lines.push(`  create_keepout_margin -type hard -outer {${nh[0].toFixed(3)} ${nh[1].toFixed(3)} ${nh[2].toFixed(3)} ${nh[3].toFixed(3)}} $_da_cell`)
      }
      lines.push(`}`)
    }
  }
  if (format === 'icc2') lines.push('unset -nocomplain _da_cell')
  const { active: activeBlks, deletedDef: deletedBlks } = resolveEffectiveBlockages(scene.regions, userBlockages)
  const blkLines = formatBlockagesTcl(activeBlks, deletedBlks, format, onlyChanged && !cleanSlate)
  if (blkLines.length > 0) lines.push(...blkLines)
  if (cleanSlate && format === 'innovus') {
    lines.push(
      '',
      '# --- Phase 3: Clean-Slate P&R Restart (re-run standard cell placement from scratch) ---',
      'checkPlace',
      'place_design',
    )
  } else if (cleanSlate && format === 'icc2') {
    lines.push(
      '',
      '# --- Phase 3: Clean-Slate P&R Restart (re-run standard cell placement from scratch) ---',
      'check_legality -verbose',
      'create_placement -effort medium',
      'legalize_placement',
    )
  }
  return lines.join('\n') + '\n'
}
