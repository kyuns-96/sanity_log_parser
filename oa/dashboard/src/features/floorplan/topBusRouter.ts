/**
 * Free-space orthogonal (Manhattan) bus router for TOP Floorplan planning.
 *
 * Guarantees that every bus connection routes strictly through empty channels
 * between sub-block rectilinear polygons (never cutting across sub-block bodies
 * whenever any free-space path exists), with:
 *   1. Exact rectilinear polygon-to-rectangle decomposition for L/T/U/notched blocks.
 *   2. Coordinate-compressed non-uniform orthogonal channel grid (exact for any
 *      channel width, ultra-fast during interactive drag).
 *   3. Direction-aware A* with bend minimization, escape guide bands in wide open
 *      areas, and seam/perimeter fallbacks for abutting or tightly packed blocks.
 *   4. Crossing-minimizing parallel track spreading bounded strictly within each
 *      channel's available obstacle-free clearance.
 */

import {
  TOP_IO_INST,
  subblockWorldPolygon,
  type ResolvedTopBusGeometry,
  type TopSubblockEntry,
} from './topFloorplan'

const EPS = 1e-3

export type CardinalSide = 'L' | 'R' | 'B' | 'T'

export interface SolidRect {
  x0: number
  y0: number
  x1: number
  y1: number
  inst: string
}

export interface RoutedTopBusPath {
  busId: string
  /** Orthogonal polyline vertices in world coordinates [x, y] (Y-up). */
  pointsWorld: [number, number][]
  /** Pre-formatted SVG path string (`M x y L x y ...` with SVG Y = dieH - worldY). */
  svgPathD: string
  /** Total routed orthogonal wirelength in µm. */
  totalLengthUm: number
  /** True only when endpoints were geometrically trapped with zero free-space escape. */
  usedFallbackThroughBlock: boolean
}

const CELL_FREE = 0
const CELL_OUTER_RIM = 1
const CELL_SEAM = 2
const CELL_SOLID = 3

interface Band {
  lo: number
  hi: number
  center: number
  isSeam: boolean
}

interface GridCellCoord {
  ix: number
  iy: number
}

interface PathRun {
  dir: 'H' | 'V'
  bandIdx: number
  minSpanIdx: number
  maxSpanIdx: number
  startCell: GridCellCoord
  endCell: GridCellCoord
}

interface TrackRequest {
  busId: string
  dir: 'H' | 'V'
  bandIdx: number
  ivStart: number
  ivEnd: number
  lo: number
  hi: number
  pref: number
  sideBias: number
  assignedCoord: number
}

const flipSide = (s: CardinalSide | null): CardinalSide | null =>
  !s ? null : s === 'L' ? 'R' : s === 'R' ? 'L' : s === 'B' ? 'T' : 'B'

/** Outward-facing edge of each bus endpoint (TOP IO pins face inward into the die). */
export function busEndpointOutwardSides(bus: ResolvedTopBusGeometry): {
  src: CardinalSide | null
  dst: CardinalSide | null
} {
  return {
    src: bus.link.src_inst === TOP_IO_INST ? flipSide(bus.srcWorldSide) : bus.srcWorldSide,
    dst: bus.link.dst_inst === TOP_IO_INST ? flipSide(bus.dstWorldSide) : bus.dstWorldSide,
  }
}

function clamp(v: number, lo: number, hi: number): number {
  if (lo > hi) return 0.5 * (lo + hi)
  return v < lo ? lo : v > hi ? hi : v
}

function dedupeSorted(vals: number[], eps = EPS): number[] {
  if (vals.length === 0) return []
  vals.sort((a, b) => a - b)
  const out: number[] = [vals[0]]
  for (let i = 1; i < vals.length; i++) {
    if (vals[i] - out[out.length - 1] > eps) {
      out.push(vals[i])
    }
  }
  return out
}

/**
 * Exact horizontal scanline decomposition of a rectilinear polygon into disjoint
 * axis-aligned rectangles `[x0, y0, x1, y1]`.
 */
export function decomposeRectilinearPolygonToRects(
  poly: [number, number][],
): [number, number, number, number][] {
  if (!poly || poly.length < 3) return []
  const n = poly.length
  const ys = dedupeSorted(poly.map(p => p[1]))
  if (ys.length < 2) return []

  const rawRects: [number, number, number, number][] = []
  for (let yi = 0; yi < ys.length - 1; yi++) {
    const ya = ys[yi]
    const yb = ys[yi + 1]
    if (yb - ya <= EPS) continue
    const ym = 0.5 * (ya + yb)
    const xs: number[] = []
    for (let i = 0; i < n; i++) {
      const a = poly[i]
      const b = poly[(i + 1) % n]
      const minY = Math.min(a[1], b[1])
      const maxY = Math.max(a[1], b[1])
      if (minY < ym && maxY > ym) {
        if (Math.abs(b[1] - a[1]) > EPS) {
          const t = (ym - a[1]) / (b[1] - a[1])
          xs.push(a[0] + (b[0] - a[0]) * t)
        }
      }
    }
    xs.sort((u, v) => u - v)
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = xs[k]
      const x1 = xs[k + 1]
      if (x1 - x0 > EPS) {
        rawRects.push([x0, ya, x1, yb])
      }
    }
  }

  if (rawRects.length === 0) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const [x, y] of poly) {
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
    if (maxX - minX > EPS && maxY - minY > EPS) {
      return [[minX, minY, maxX, maxY]]
    }
    return []
  }

  // Merge vertically adjacent rects that share identical [x0, x1] spans.
  rawRects.sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[1] - b[1])
  const merged: [number, number, number, number][] = []
  for (const r of rawRects) {
    const prev = merged[merged.length - 1]
    if (
      prev &&
      Math.abs(prev[0] - r[0]) <= EPS &&
      Math.abs(prev[2] - r[2]) <= EPS &&
      Math.abs(prev[3] - r[1]) <= EPS
    ) {
      prev[3] = r[3]
    } else {
      merged.push([r[0], r[1], r[2], r[3]])
    }
  }
  return merged
}

function pointStrictlyInsideRect(x: number, y: number, r: SolidRect): boolean {
  return x > r.x0 + EPS && x < r.x1 - EPS && y > r.y0 + EPS && y < r.y1 - EPS
}

function findContainingInst(x: number, y: number, rects: SolidRect[]): string | null {
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]
    if (x > r.x0 && x < r.x1 && y > r.y0 && y < r.y1) {
      return r.inst
    }
  }
  return null
}

function pointInsideAnySimpleRect(
  x: number,
  y: number,
  rects: [number, number, number, number][],
): boolean {
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]
    if (x >= r[0] - EPS && x <= r[2] + EPS && y >= r[1] - EPS && y <= r[3] + EPS) {
      return true
    }
  }
  return false
}

function buildBands(
  baseCoords: number[],
  escapeBand: number,
  seamCoords: Set<number>,
): Band[] {
  const expanded: number[] = [...baseCoords]
  for (let i = 0; i < baseCoords.length - 1; i++) {
    const a = baseCoords[i]
    const b = baseCoords[i + 1]
    const gap = b - a
    if (gap > escapeBand * 2.5) {
      expanded.push(a + escapeBand, b - escapeBand)
    } else if (gap > escapeBand * 1.5) {
      expanded.push(0.5 * (a + b))
    }
  }
  const coords = dedupeSorted(expanded)
  const bands: Band[] = []
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i]
    const b = coords[i + 1]
    if (i > 0 && seamCoords.has(a)) {
      bands.push({ lo: a, hi: a, center: a, isSeam: true })
    }
    if (b - a > EPS) {
      bands.push({ lo: a, hi: b, center: 0.5 * (a + b), isSeam: false })
    }
  }
  return bands
}

function detectSeamCoords(
  rects: SolidRect[],
  axis: 'x' | 'y',
  baseCoords: number[],
): Set<number> {
  const seams = new Set<number>()
  for (const v of baseCoords) {
    const ending: SolidRect[] = []
    const starting: SolidRect[] = []
    for (const r of rects) {
      const a0 = axis === 'x' ? r.x0 : r.y0
      const a1 = axis === 'x' ? r.x1 : r.y1
      if (Math.abs(a1 - v) <= EPS) ending.push(r)
      if (Math.abs(a0 - v) <= EPS) starting.push(r)
    }
    if (ending.length === 0 || starting.length === 0) continue
    let touchesDifferentInst = false
    for (const r1 of ending) {
      for (const r2 of starting) {
        if (r1.inst === r2.inst) continue
        const o0 = axis === 'x' ? Math.max(r1.y0, r2.y0) : Math.max(r1.x0, r2.x0)
        const o1 = axis === 'x' ? Math.min(r1.y1, r2.y1) : Math.min(r1.x1, r2.x1)
        if (o1 - o0 > EPS) {
          touchesDifferentInst = true
          break
        }
      }
      if (touchesDifferentInst) break
    }
    if (touchesDifferentInst) {
      seams.add(v)
    }
  }
  return seams
}

/** Lightweight binary min-heap for A* state indices. */
class MinHeap {
  private states: number[] = []
  private priorities: number[] = []

  get size(): number {
    return this.states.length
  }

  peekPriority(): number {
    return this.priorities.length > 0 ? this.priorities[0] : Infinity
  }

  clear(): void {
    this.states.length = 0
    this.priorities.length = 0
  }

  push(state: number, priority: number): void {
    let idx = this.states.length
    this.states.push(state)
    this.priorities.push(priority)
    while (idx > 0) {
      const parent = (idx - 1) >> 1
      if (this.priorities[parent] <= priority) break
      this.states[idx] = this.states[parent]
      this.priorities[idx] = this.priorities[parent]
      idx = parent
    }
    this.states[idx] = state
    this.priorities[idx] = priority
  }

  pop(): number {
    const top = this.states[0]
    const lastState = this.states.pop()!
    const lastPrio = this.priorities.pop()!
    const len = this.states.length
    if (len > 0) {
      let idx = 0
      while (true) {
        const left = (idx << 1) + 1
        const right = left + 1
        let smallest = idx
        if (left < len && this.priorities[left] < lastPrio) {
          smallest = left
        }
        const curPrio = smallest === idx ? lastPrio : this.priorities[smallest]
        if (right < len && this.priorities[right] < curPrio) {
          smallest = right
        }
        if (smallest === idx) break
        this.states[idx] = this.states[smallest]
        this.priorities[idx] = this.priorities[smallest]
        idx = smallest
      }
      this.states[idx] = lastState
      this.priorities[idx] = lastPrio
    }
    return top
  }
}

function findTouchingBandIndices(bands: Band[], coord: number): number[] {
  const hits: number[] = []
  for (let i = 0; i < bands.length; i++) {
    if (coord >= bands[i].lo - EPS && coord <= bands[i].hi + EPS) {
      hits.push(i)
    }
  }
  if (hits.length > 0) return hits
  // Fallback: nearest band if out of range
  let bestIdx = 0
  let bestDist = Infinity
  for (let i = 0; i < bands.length; i++) {
    const d = coord < bands[i].lo ? bands[i].lo - coord : coord > bands[i].hi ? coord - bands[i].hi : 0
    if (d < bestDist) {
      bestDist = d
      bestIdx = i
    }
  }
  return [bestIdx]
}

interface EndpointCellCandidate {
  ix: number
  iy: number
  penalty: number
  isOutward: boolean
}

function findEndpointCandidates(
  pt: [number, number],
  outwardSide: CardinalSide | null,
  xBands: Band[],
  yBands: Band[],
  cellKinds: Uint8Array,
  W: number,
  bendPenalty: number,
): EndpointCellCandidate[] {
  const [px, py] = pt
  const ixs = findTouchingBandIndices(xBands, px)
  const iys = findTouchingBandIndices(yBands, py)

  const candidates: EndpointCellCandidate[] = []
  for (const ix of ixs) {
    const xb = xBands[ix]
    for (const iy of iys) {
      const yb = yBands[iy]
      const kind = cellKinds[iy * W + ix]
      let isOutward = false
      if (outwardSide === 'R') isOutward = !xb.isSeam && xb.lo >= px - EPS
      else if (outwardSide === 'L') isOutward = !xb.isSeam && xb.hi <= px + EPS
      else if (outwardSide === 'T') isOutward = !yb.isSeam && yb.lo >= py - EPS
      else if (outwardSide === 'B') isOutward = !yb.isSeam && yb.hi <= py + EPS
      else isOutward = !xb.isSeam && !yb.isSeam

      let penalty = 0
      if (kind === CELL_FREE) {
        penalty = isOutward ? 0 : bendPenalty * 0.6
      } else if (kind === CELL_SEAM) {
        penalty = bendPenalty * 3
      } else if (kind === CELL_OUTER_RIM) {
        penalty = bendPenalty * 5
      } else {
        penalty = 1e6
      }
      candidates.push({ ix, iy, penalty, isOutward })
    }
  }

  // If any non-solid candidate exists, drop solid candidates so routes leave cleanly into free/seam space.
  const nonSolid = candidates.filter(c => cellKinds[c.iy * W + c.ix] !== CELL_SOLID)
  return nonSolid.length > 0 ? nonSolid : candidates
}

function cleanOrthogonalPoints(pts: [number, number][]): [number, number][] {
  if (pts.length <= 1) return pts
  const out: [number, number][] = []
  for (const p of pts) {
    const last = out[out.length - 1]
    if (last && Math.abs(last[0] - p[0]) < 1e-3 && Math.abs(last[1] - p[1]) < 1e-3) {
      continue
    }
    out.push([p[0], p[1]])
    // Collapse collinear triples (including zero-width U-backtracks along the same axis).
    while (out.length >= 3) {
      const a = out[out.length - 3]
      const b = out[out.length - 2]
      const c = out[out.length - 1]
      const sameX = Math.abs(a[0] - b[0]) < 1e-3 && Math.abs(b[0] - c[0]) < 1e-3
      const sameY = Math.abs(a[1] - b[1]) < 1e-3 && Math.abs(b[1] - c[1]) < 1e-3
      if (sameX || sameY) {
        out.splice(out.length - 2, 1)
        // If collapsing brought `a` and `c` onto the same point, remove duplicate `c`.
        if (
          out.length >= 2 &&
          Math.abs(out[out.length - 2][0] - out[out.length - 1][0]) < 1e-3 &&
          Math.abs(out[out.length - 2][1] - out[out.length - 1][1]) < 1e-3
        ) {
          out.pop()
        }
      } else {
        break
      }
    }
  }
  return out
}

function computePolylineLength(pts: [number, number][]): number {
  let sum = 0
  for (let i = 1; i < pts.length; i++) {
    sum += Math.abs(pts[i][0] - pts[i - 1][0]) + Math.abs(pts[i][1] - pts[i - 1][1])
  }
  return sum
}

/**
 * Sample an anchor point (in SVG coordinates) at fraction `labelT` (`0..1`) of a
 * routed world-coordinate polyline.
 */
export function sampleRoutedPathAnchor(
  pointsWorld: [number, number][],
  dieH: number,
  labelT = 0.5,
): { midX: number; midY: number } {
  if (pointsWorld.length === 0) return { midX: 0, midY: 0 }
  if (pointsWorld.length === 1) {
    return { midX: pointsWorld[0][0], midY: dieH - pointsWorld[0][1] }
  }
  const segLens: number[] = []
  let total = 0
  for (let i = 1; i < pointsWorld.length; i++) {
    const l =
      Math.abs(pointsWorld[i][0] - pointsWorld[i - 1][0]) +
      Math.abs(pointsWorld[i][1] - pointsWorld[i - 1][1])
    segLens.push(l)
    total += l
  }
  if (total <= 1e-6) {
    return { midX: pointsWorld[0][0], midY: dieH - pointsWorld[0][1] }
  }
  const target = total * clamp(labelT, 0, 1)
  let acc = 0
  for (let i = 0; i < segLens.length; i++) {
    if (acc + segLens[i] >= target && segLens[i] > 0) {
      const t = (target - acc) / segLens[i]
      const wx = pointsWorld[i][0] + (pointsWorld[i + 1][0] - pointsWorld[i][0]) * t
      const wy = pointsWorld[i][1] + (pointsWorld[i + 1][1] - pointsWorld[i][1]) * t
      return { midX: wx, midY: dieH - wy }
    }
    acc += segLens[i]
  }
  const last = pointsWorld[pointsWorld.length - 1]
  return { midX: last[0], midY: dieH - last[1] }
}

/**
 * Route all TOP buses orthogonally strictly through obstacle-free channels between
 * sub-block rectilinear polygons, with parallel channel track spreading.
 */
export function routeTopBusesInFreeSpace(params: {
  dieW: number
  dieH: number
  diePolygon?: [number, number][] | null
  subblocks: TopSubblockEntry[]
  buses: ResolvedTopBusGeometry[]
}): Map<string, RoutedTopBusPath> {
  const { dieW, dieH, diePolygon, subblocks, buses } = params
  const result = new Map<string, RoutedTopBusPath>()
  if (buses.length === 0) return result

  // 1. Decompose all sub-block rectilinear polygons into exact solid obstacle rectangles.
  const solidRects: SolidRect[] = []
  for (const sb of subblocks) {
    const poly = subblockWorldPolygon(sb)
    const rects = decomposeRectilinearPolygonToRects(poly)
    for (const [x0, y0, x1, y1] of rects) {
      solidRects.push({ x0, y0, x1, y1, inst: sb.inst_name })
    }
  }

  // Die polygon decomposition (supports rectilinear L/T-shaped dies as well as rectangles).
  const dieRects: [number, number, number, number][] =
    diePolygon && diePolygon.length >= 4
      ? decomposeRectilinearPolygonToRects(diePolygon)
      : [[0, 0, dieW, dieH]]
  if (dieRects.length === 0) {
    dieRects.push([0, 0, dieW, dieH])
  }

  const dieRef = Math.max(100, Math.min(dieW, dieH))
  const dieDiag = Math.hypot(dieW, dieH)
  const preferredWallPad = Math.max(4, dieRef * 0.005)
  const desiredLaneGap = Math.max(6, dieRef * 0.008)
  const escapeBand = Math.max(20, Math.min(90, dieRef * 0.03))
  const rimPad = Math.max(12, preferredWallPad * 2.5)
  const bendPenalty = Math.max(15, Math.min(80, dieDiag * 0.015))

  // 2. Build non-uniform coordinate bands from obstacles, die edges, escape guides, and abutting seams.
  let minX = 0
  let maxX = dieW
  let minY = 0
  let maxY = dieH
  const rawXs: number[] = [0, dieW]
  const rawYs: number[] = [0, dieH]

  for (const r of dieRects) {
    rawXs.push(r[0], r[2])
    rawYs.push(r[1], r[3])
    if (r[0] < minX) minX = r[0]
    if (r[2] > maxX) maxX = r[2]
    if (r[1] < minY) minY = r[1]
    if (r[3] > maxY) maxY = r[3]
  }
  for (const r of solidRects) {
    rawXs.push(r.x0, r.x1)
    rawYs.push(r.y0, r.y1)
    if (r.x0 < minX) minX = r.x0
    if (r.x1 > maxX) maxX = r.x1
    if (r.y0 < minY) minY = r.y0
    if (r.y1 > maxY) maxY = r.y1
  }
  for (const b of buses) {
    if (b.srcWorld[0] < minX) minX = b.srcWorld[0]
    if (b.srcWorld[0] > maxX) maxX = b.srcWorld[0]
    if (b.srcWorld[1] < minY) minY = b.srcWorld[1]
    if (b.srcWorld[1] > maxY) maxY = b.srcWorld[1]
    if (b.dstWorld[0] < minX) minX = b.dstWorld[0]
    if (b.dstWorld[0] > maxX) maxX = b.dstWorld[0]
    if (b.dstWorld[1] < minY) minY = b.dstWorld[1]
    if (b.dstWorld[1] > maxY) maxY = b.dstWorld[1]
  }
  rawXs.push(minX - rimPad, maxX + rimPad)
  rawYs.push(minY - rimPad, maxY + rimPad)

  const baseXs = dedupeSorted(rawXs)
  const baseYs = dedupeSorted(rawYs)
  const xSeams = detectSeamCoords(solidRects, 'x', baseXs)
  const ySeams = detectSeamCoords(solidRects, 'y', baseYs)
  const xBands = buildBands(baseXs, escapeBand, xSeams)
  const yBands = buildBands(baseYs, escapeBand, ySeams)

  const W = xBands.length
  const H = yBands.length
  const totalCells = W * H
  const cellKinds = new Uint8Array(totalCells)

  // 3. Classify every elementary cell as FREE, OUTER_RIM, SEAM, or SOLID.
  const probeDelta = 1e-2
  for (let iy = 0; iy < H; iy++) {
    const yb = yBands[iy]
    const cy = yb.center
    for (let ix = 0; ix < W; ix++) {
      const xb = xBands[ix]
      const cx = xb.center
      const idx = iy * W + ix

      if (!xb.isSeam && !yb.isSeam) {
        const inst = findContainingInst(cx, cy, solidRects)
        if (inst !== null) {
          cellKinds[idx] = CELL_SOLID
        } else if (pointInsideAnySimpleRect(cx, cy, dieRects)) {
          cellKinds[idx] = CELL_FREE
        } else {
          cellKinds[idx] = CELL_OUTER_RIM
        }
      } else if (xb.isSeam && !yb.isSeam) {
        // Vertical 0-width seam at x = cx
        let cutsInterior = false
        for (let i = 0; i < solidRects.length; i++) {
          const r = solidRects[i]
          if (r.x0 < cx - EPS && r.x1 > cx + EPS && cy > r.y0 && cy < r.y1) {
            cutsInterior = true
            break
          }
        }
        if (cutsInterior) {
          cellKinds[idx] = CELL_SOLID
        } else {
          const instL = findContainingInst(cx - probeDelta, cy, solidRects)
          const instR = findContainingInst(cx + probeDelta, cy, solidRects)
          if (instL !== null && instL === instR) {
            cellKinds[idx] = CELL_SOLID
          } else if (instL !== null || instR !== null) {
            cellKinds[idx] = CELL_SEAM
          } else if (pointInsideAnySimpleRect(cx, cy, dieRects)) {
            cellKinds[idx] = CELL_FREE
          } else {
            cellKinds[idx] = CELL_OUTER_RIM
          }
        }
      } else if (!xb.isSeam && yb.isSeam) {
        // Horizontal 0-width seam at y = cy
        let cutsInterior = false
        for (let i = 0; i < solidRects.length; i++) {
          const r = solidRects[i]
          if (r.y0 < cy - EPS && r.y1 > cy + EPS && cx > r.x0 && cx < r.x1) {
            cutsInterior = true
            break
          }
        }
        if (cutsInterior) {
          cellKinds[idx] = CELL_SOLID
        } else {
          const instB = findContainingInst(cx, cy - probeDelta, solidRects)
          const instT = findContainingInst(cx, cy + probeDelta, solidRects)
          if (instB !== null && instB === instT) {
            cellKinds[idx] = CELL_SOLID
          } else if (instB !== null || instT !== null) {
            cellKinds[idx] = CELL_SEAM
          } else if (pointInsideAnySimpleRect(cx, cy, dieRects)) {
            cellKinds[idx] = CELL_FREE
          } else {
            cellKinds[idx] = CELL_OUTER_RIM
          }
        }
      } else {
        // Point intersection of vertical and horizontal seams
        let cutsInterior = false
        for (let i = 0; i < solidRects.length; i++) {
          if (pointStrictlyInsideRect(cx, cy, solidRects[i])) {
            cutsInterior = true
            break
          }
        }
        if (cutsInterior) {
          cellKinds[idx] = CELL_SOLID
        } else {
          const q1 = findContainingInst(cx - probeDelta, cy - probeDelta, solidRects)
          const q2 = findContainingInst(cx + probeDelta, cy - probeDelta, solidRects)
          const q3 = findContainingInst(cx - probeDelta, cy + probeDelta, solidRects)
          const q4 = findContainingInst(cx + probeDelta, cy + probeDelta, solidRects)
          const solidCount =
            (q1 !== null ? 1 : 0) +
            (q2 !== null ? 1 : 0) +
            (q3 !== null ? 1 : 0) +
            (q4 !== null ? 1 : 0)
          if (solidCount === 4 && q1 === q2 && q2 === q3 && q3 === q4) {
            cellKinds[idx] = CELL_SOLID
          } else if (solidCount > 0) {
            cellKinds[idx] = CELL_SEAM
          } else if (pointInsideAnySimpleRect(cx, cy, dieRects)) {
            cellKinds[idx] = CELL_FREE
          } else {
            cellKinds[idx] = CELL_OUTER_RIM
          }
        }
      }
    }
  }

  // Helper: compute safe clearance interval [lo, hi] for a horizontal run in row iy
  // spanning columns [ixMin .. ixMax], or vertical run in col ix spanning [iyMin .. iyMax].
  const computeSafeInterval = (
    dir: 'H' | 'V',
    bandIdx: number,
    minSpanIdx: number,
    maxSpanIdx: number,
  ): [number, number] => {
    const band = dir === 'H' ? yBands[bandIdx] : xBands[bandIdx]
    if (band.isSeam) return [band.center, band.center]
    const span = band.hi - band.lo
    if (span <= EPS) return [band.center, band.center]

    let lowBlocked = false
    let highBlocked = false
    if (dir === 'H') {
      const iy = bandIdx
      for (let ix = minSpanIdx; ix <= maxSpanIdx; ix++) {
        const selfKind = cellKinds[iy * W + ix]
        const belowKind = iy > 0 ? cellKinds[(iy - 1) * W + ix] : CELL_OUTER_RIM
        const aboveKind = iy + 1 < H ? cellKinds[(iy + 1) * W + ix] : CELL_OUTER_RIM
        if (belowKind === CELL_SOLID || belowKind === CELL_SEAM || (selfKind === CELL_FREE && belowKind !== CELL_FREE)) {
          lowBlocked = true
        }
        if (aboveKind === CELL_SOLID || aboveKind === CELL_SEAM || (selfKind === CELL_FREE && aboveKind !== CELL_FREE)) {
          highBlocked = true
        }
      }
    } else {
      const ix = bandIdx
      for (let iy = minSpanIdx; iy <= maxSpanIdx; iy++) {
        const selfKind = cellKinds[iy * W + ix]
        const leftKind = ix > 0 ? cellKinds[iy * W + (ix - 1)] : CELL_OUTER_RIM
        const rightKind = ix + 1 < W ? cellKinds[iy * W + (ix + 1)] : CELL_OUTER_RIM
        if (leftKind === CELL_SOLID || leftKind === CELL_SEAM || (selfKind === CELL_FREE && leftKind !== CELL_FREE)) {
          lowBlocked = true
        }
        if (rightKind === CELL_SOLID || rightKind === CELL_SEAM || (selfKind === CELL_FREE && rightKind !== CELL_FREE)) {
          highBlocked = true
        }
      }
    }

    const hardPad = Math.min(preferredWallPad, span * 0.28)
    const softPad = Math.min(2, span * 0.08)
    const lo = band.lo + (lowBlocked ? hardPad : softPad)
    const hi = band.hi - (highBlocked ? hardPad : softPad)
    if (lo > hi) return [band.center, band.center]
    return [lo, hi]
  }

  // 4. Route each bus via direction-aware multi-source / multi-target A*.
  const totalStates = totalCells * 2
  const gScore = new Float64Array(totalStates)
  const parentState = new Int32Array(totalStates)
  const seenStamp = new Int32Array(totalStates)
  const closedStamp = new Int32Array(totalStates)
  const goalMask = new Int32Array(totalCells)
  const goalPenalties = new Float64Array(totalCells)
  const congestion = new Uint16Array(totalCells)
  const heap = new MinHeap()

  const cellWeight = (kind: number): number => {
    if (kind === CELL_FREE) return 1.0
    if (kind === CELL_SEAM) return 30.0
    if (kind === CELL_OUTER_RIM) return 50.0
    return 1e5
  }

  // Route widest / longest buses first for deterministic congestion distribution.
  const orderedBuses = [...buses].sort(
    (a, b) =>
      b.link.bit_width - a.link.bit_width ||
      b.manhattanUm - a.manhattanUm ||
      a.link.id.localeCompare(b.link.id),
  )

  interface RoutedBusDraft {
    bus: ResolvedTopBusGeometry
    sSide: CardinalSide
    dSide: CardinalSide
    cells: GridCellCoord[]
    usedSolidFallback: boolean
    // Single-cell mode metadata
    singleMode?: 'straight' | 'z_vert' | 'z_horiz' | 'l_corner' | 'stub3'
    singleCorner?: [number, number]
    singleReqX?: TrackRequest
    singleReqY?: TrackRequest
    // Multi-cell runs and their track requests
    runs?: PathRun[]
    runReqs?: TrackRequest[]
  }

  const drafts: RoutedBusDraft[] = []
  const allTrackRequests: TrackRequest[] = []

  const towardX = (from: number, to: number): CardinalSide => (to >= from ? 'R' : 'L')
  const towardY = (from: number, to: number): CardinalSide => (to >= from ? 'T' : 'B')

  let curStamp = 0
  for (const bus of orderedBuses) {
    curStamp += 1
    const S = bus.srcWorld
    const D = bus.dstWorld
    const sides = busEndpointOutwardSides(bus)
    const fallbackS =
      Math.abs(D[0] - S[0]) >= Math.abs(D[1] - S[1])
        ? towardX(S[0], D[0])
        : towardY(S[1], D[1])
    const fallbackD =
      Math.abs(S[0] - D[0]) >= Math.abs(S[1] - D[1])
        ? towardX(D[0], S[0])
        : towardY(D[1], S[1])
    const sSide: CardinalSide = sides.src ?? fallbackS
    const dSide: CardinalSide = sides.dst ?? fallbackD
    const startPrefDir = sSide === 'L' || sSide === 'R' ? 0 : 1
    const endPrefDir = dSide === 'L' || dSide === 'R' ? 0 : 1

    const startCandidates = findEndpointCandidates(
      S,
      sSide,
      xBands,
      yBands,
      cellKinds,
      W,
      bendPenalty,
    )
    const endCandidates = findEndpointCandidates(
      D,
      dSide,
      xBands,
      yBands,
      cellKinds,
      W,
      bendPenalty,
    )

    // Mark goal cells for O(1) lookup and precompute target centers for admissible heuristic.
    const goalCentersX: number[] = []
    const goalCentersY: number[] = []
    for (const ec of endCandidates) {
      const cIdx = ec.iy * W + ec.ix
      if (goalMask[cIdx] !== curStamp || ec.penalty < goalPenalties[cIdx]) {
        goalMask[cIdx] = curStamp
        goalPenalties[cIdx] = ec.penalty
      }
      goalCentersX.push(xBands[ec.ix].center)
      goalCentersY.push(yBands[ec.iy].center)
    }

    const heuristic = (ix: number, iy: number): number => {
      const cx = xBands[ix].center
      const cy = yBands[iy].center
      let best = Infinity
      for (let i = 0; i < goalCentersX.length; i++) {
        const d = Math.abs(cx - goalCentersX[i]) + Math.abs(cy - goalCentersY[i])
        if (d < best) best = d
      }
      return best
    }

    heap.clear()
    for (const sc of startCandidates) {
      const cIdx = sc.iy * W + sc.ix
      const hVal = heuristic(sc.ix, sc.iy)
      for (let dir = 0; dir < 2; dir++) {
        const st = (cIdx << 1) | dir
        const initG = sc.penalty + (dir === startPrefDir ? 0 : bendPenalty * 0.25)
        if (seenStamp[st] !== curStamp || initG < gScore[st]) {
          seenStamp[st] = curStamp
          gScore[st] = initG
          parentState[st] = -1
          heap.push(st, initG + hVal)
        }
      }
    }

    let bestGoalCost = Infinity
    let bestGoalState = -1

    while (heap.size > 0) {
      if (heap.peekPriority() >= bestGoalCost) break
      const st = heap.pop()
      if (closedStamp[st] === curStamp) continue
      closedStamp[st] = curStamp

      const g = gScore[st]
      const cIdx = st >> 1
      const dir = st & 1
      const iy = Math.floor(cIdx / W)
      const ix = cIdx - iy * W

      if (goalMask[cIdx] === curStamp) {
        const endTurnPen = dir === endPrefDir ? 0 : bendPenalty * 0.25
        const totalGoalCost = g + goalPenalties[cIdx] + endTurnPen
        if (totalGoalCost < bestGoalCost) {
          bestGoalCost = totalGoalCost
          bestGoalState = st
        }
      }

      const selfKind = cellKinds[cIdx]

      // 4-neighbor expansion: 0=right, 1=left, 2=up, 3=down
      for (let m = 0; m < 4; m++) {
        let nix = ix
        let niy = iy
        let nextDir = 0
        if (m === 0) {
          nix = ix + 1
          nextDir = 0
        } else if (m === 1) {
          nix = ix - 1
          nextDir = 0
        } else if (m === 2) {
          niy = iy + 1
          nextDir = 1
        } else {
          niy = iy - 1
          nextDir = 1
        }
        if (nix < 0 || nix >= W || niy < 0 || niy >= H) continue

        const ncIdx = niy * W + nix
        const nst = (ncIdx << 1) | nextDir
        if (closedStamp[nst] === curStamp) continue

        const nKind = cellKinds[ncIdx]
        const stepDist =
          nextDir === 0
            ? Math.abs(xBands[nix].center - xBands[ix].center)
            : Math.abs(yBands[niy].center - yBands[iy].center)
        const baseW = cellWeight(nKind)
        // Prefer full-width channels over 0-width seam bands when traveling along a seam in open space
        const alongSeamW =
          nKind === CELL_FREE && ((nextDir === 1 && xBands[nix].isSeam) || (nextDir === 0 && yBands[niy].isSeam))
            ? 0.2
            : 0
        const congW = nKind === CELL_FREE ? congestion[ncIdx] * 0.05 : 0
        const turnCost = nextDir !== dir ? bendPenalty : 0
        const solidEntryPen = nKind === CELL_SOLID && selfKind !== CELL_SOLID ? 1e6 : 0
        const ng = g + stepDist * (baseW + alongSeamW + congW) + turnCost + solidEntryPen

        if (seenStamp[nst] !== curStamp || ng < gScore[nst]) {
          seenStamp[nst] = curStamp
          gScore[nst] = ng
          parentState[nst] = st
          heap.push(nst, ng + heuristic(nix, niy))
        }
      }
    }

    // Reconstruct cell path
    const cells: GridCellCoord[] = []
    let usedSolidFallback = false
    if (bestGoalState >= 0) {
      let cur = bestGoalState
      while (cur >= 0) {
        const cIdx = cur >> 1
        const iy = Math.floor(cIdx / W)
        const ix = cIdx - iy * W
        if (cellKinds[cIdx] === CELL_SOLID) usedSolidFallback = true
        cells.push({ ix, iy })
        cur = parentState[cur]
      }
      cells.reverse()
      for (const c of cells) {
        congestion[c.iy * W + c.ix] += 1
      }
    } else if (startCandidates.length > 0) {
      cells.push({ ix: startCandidates[0].ix, iy: startCandidates[0].iy })
      usedSolidFallback = true
    }

    // 5. Convert cell sequence to runs & register parallel channel track requests.
    const sH = sSide === 'L' || sSide === 'R'
    const dH = dSide === 'L' || dSide === 'R'

    if (cells.length <= 1) {
      const c0 = cells[0] || { ix: 0, iy: 0 }
      const [safeX0, safeX1] = computeSafeInterval('V', c0.ix, c0.iy, c0.iy)
      const [safeY0, safeY1] = computeSafeInterval('H', c0.iy, c0.ix, c0.ix)
      const draft: RoutedBusDraft = { bus, sSide, dSide, cells, usedSolidFallback }

      if (sH && dH) {
        const facing =
          (sSide === 'R' && dSide === 'L' && D[0] >= S[0] - EPS) ||
          (sSide === 'L' && dSide === 'R' && S[0] >= D[0] - EPS)
        if (facing && Math.abs(S[1] - D[1]) < 1e-2) {
          draft.singleMode = 'straight'
        } else {
          draft.singleMode = 'z_vert'
          const prefX = clamp(
            sSide === dSide
              ? sSide === 'R'
                ? Math.max(S[0], D[0]) + preferredWallPad
                : Math.min(S[0], D[0]) - preferredWallPad
              : 0.5 * (S[0] + D[0]),
            safeX0,
            safeX1,
          )
          const reqX: TrackRequest = {
            busId: bus.link.id,
            dir: 'V',
            bandIdx: c0.ix,
            ivStart: Math.min(S[1], D[1]),
            ivEnd: Math.max(S[1], D[1]),
            lo: safeX0,
            hi: safeX1,
            pref: prefX,
            sideBias: sSide === 'R' && dSide === 'R' ? -1 : sSide === 'L' && dSide === 'L' ? 1 : 0,
            assignedCoord: prefX,
          }
          draft.singleReqX = reqX
          allTrackRequests.push(reqX)
        }
      } else if (!sH && !dH) {
        const facing =
          (sSide === 'T' && dSide === 'B' && D[1] >= S[1] - EPS) ||
          (sSide === 'B' && dSide === 'T' && S[1] >= D[1] - EPS)
        if (facing && Math.abs(S[0] - D[0]) < 1e-2) {
          draft.singleMode = 'straight'
        } else {
          draft.singleMode = 'z_horiz'
          const prefY = clamp(
            sSide === dSide
              ? sSide === 'T'
                ? Math.max(S[1], D[1]) + preferredWallPad
                : Math.min(S[1], D[1]) - preferredWallPad
              : 0.5 * (S[1] + D[1]),
            safeY0,
            safeY1,
          )
          const reqY: TrackRequest = {
            busId: bus.link.id,
            dir: 'H',
            bandIdx: c0.iy,
            ivStart: Math.min(S[0], D[0]),
            ivEnd: Math.max(S[0], D[0]),
            lo: safeY0,
            hi: safeY1,
            pref: prefY,
            sideBias: sSide === 'T' && dSide === 'T' ? -1 : sSide === 'B' && dSide === 'B' ? 1 : 0,
            assignedCoord: prefY,
          }
          draft.singleReqY = reqY
          allTrackRequests.push(reqY)
        }
      } else {
        // One horizontal, one vertical end inside the same free cell
        const corner: [number, number] = sH ? [D[0], S[1]] : [S[0], D[1]]
        const inFrontS = sH
          ? (corner[0] - S[0]) * (sSide === 'R' ? 1 : -1) > EPS
          : (corner[1] - S[1]) * (sSide === 'T' ? 1 : -1) > EPS
        const inFrontD = dH
          ? (corner[0] - D[0]) * (dSide === 'R' ? 1 : -1) > EPS
          : (corner[1] - D[1]) * (dSide === 'T' ? 1 : -1) > EPS
        const cornerSafe =
          corner[0] >= safeX0 - EPS &&
          corner[0] <= safeX1 + EPS &&
          corner[1] >= safeY0 - EPS &&
          corner[1] <= safeY1 + EPS
        if (inFrontS && inFrontD && cornerSafe) {
          draft.singleMode = 'l_corner'
          draft.singleCorner = corner
        } else {
          draft.singleMode = 'stub3'
          const prefX = clamp(0.5 * (safeX0 + safeX1), safeX0, safeX1)
          const prefY = clamp(0.5 * (safeY0 + safeY1), safeY0, safeY1)
          const reqX: TrackRequest = {
            busId: bus.link.id,
            dir: 'V',
            bandIdx: c0.ix,
            ivStart: Math.min(S[1], D[1], prefY),
            ivEnd: Math.max(S[1], D[1], prefY),
            lo: safeX0,
            hi: safeX1,
            pref: prefX,
            sideBias: 0,
            assignedCoord: prefX,
          }
          const reqY: TrackRequest = {
            busId: bus.link.id,
            dir: 'H',
            bandIdx: c0.iy,
            ivStart: Math.min(S[0], D[0], prefX),
            ivEnd: Math.max(S[0], D[0], prefX),
            lo: safeY0,
            hi: safeY1,
            pref: prefY,
            sideBias: 0,
            assignedCoord: prefY,
          }
          draft.singleReqX = reqX
          draft.singleReqY = reqY
          allTrackRequests.push(reqX, reqY)
        }
      }
      drafts.push(draft)
      continue
    }

    // Multi-cell path: compress consecutive steps in the same axis into runs.
    const runs: PathRun[] = []
    for (let i = 0; i < cells.length - 1; i++) {
      const a = cells[i]
      const b = cells[i + 1]
      const dir: 'H' | 'V' = a.iy === b.iy ? 'H' : 'V'
      const bandIdx = dir === 'H' ? a.iy : a.ix
      const spanA = dir === 'H' ? a.ix : a.iy
      const spanB = dir === 'H' ? b.ix : b.iy
      const prev = runs[runs.length - 1]
      if (prev && prev.dir === dir && prev.bandIdx === bandIdx) {
        prev.minSpanIdx = Math.min(prev.minSpanIdx, spanA, spanB)
        prev.maxSpanIdx = Math.max(prev.maxSpanIdx, spanA, spanB)
        prev.endCell = b
      } else {
        runs.push({
          dir,
          bandIdx,
          minSpanIdx: Math.min(spanA, spanB),
          maxSpanIdx: Math.max(spanA, spanB),
          startCell: a,
          endCell: b,
        })
      }
    }

    const runReqs: TrackRequest[] = []
    for (let j = 0; j < runs.length; j++) {
      const run = runs[j]
      const [lo, hi] = computeSafeInterval(run.dir, run.bandIdx, run.minSpanIdx, run.maxSpanIdx)

      // Determine entry/exit sides for crossing-minimizing lane ordering and U-turn hugging.
      let sideBias = 0
      if (run.dir === 'H') {
        const prevFrom =
          j > 0
            ? runs[j - 1].startCell.iy < run.bandIdx
              ? -1
              : 1
            : !sH
              ? sSide === 'T'
                ? -1
                : 1
              : 0
        const nextTo =
          j + 1 < runs.length
            ? runs[j + 1].endCell.iy < run.bandIdx
              ? -1
              : 1
            : !dH
              ? dSide === 'T'
                ? -1
                : 1
              : 0
        sideBias = prevFrom + nextTo
      } else {
        const prevFrom =
          j > 0
            ? runs[j - 1].startCell.ix < run.bandIdx
              ? -1
              : 1
            : sH
              ? sSide === 'R'
                ? -1
                : 1
              : 0
        const nextTo =
          j + 1 < runs.length
            ? runs[j + 1].endCell.ix < run.bandIdx
              ? -1
              : 1
            : dH
              ? dSide === 'R'
                ? -1
                : 1
              : 0
        sideBias = prevFrom + nextTo
      }

      let pref = 0.5 * (lo + hi)
      if (j === 0 && run.dir === 'H' && sH && S[1] >= lo && S[1] <= hi) {
        pref = S[1]
      } else if (j === 0 && run.dir === 'V' && !sH && S[0] >= lo && S[0] <= hi) {
        pref = S[0]
      } else if (j === runs.length - 1 && run.dir === 'H' && dH && D[1] >= lo && D[1] <= hi) {
        pref = D[1]
      } else if (j === runs.length - 1 && run.dir === 'V' && !dH && D[0] >= lo && D[0] <= hi) {
        pref = D[0]
      } else if (sideBias <= -2) {
        pref = Math.min(hi, lo + Math.min(preferredWallPad, (hi - lo) * 0.3))
      } else if (sideBias >= 2) {
        pref = Math.max(lo, hi - Math.min(preferredWallPad, (hi - lo) * 0.3))
      }

      // Compute orthogonal travel span for channel overlap detection.
      let ivStart: number
      let ivEnd: number
      if (run.dir === 'H') {
        ivStart = xBands[run.minSpanIdx].lo
        ivEnd = xBands[run.maxSpanIdx].hi
        if (j === 0) {
          const sx = S[0]
          if (run.startCell.ix === run.minSpanIdx) ivStart = Math.max(ivStart, Math.min(sx, ivEnd))
          if (run.startCell.ix === run.maxSpanIdx) ivEnd = Math.min(ivEnd, Math.max(sx, ivStart))
        }
        if (j === runs.length - 1) {
          const dx = D[0]
          if (run.endCell.ix === run.minSpanIdx) ivStart = Math.max(ivStart, Math.min(dx, ivEnd))
          if (run.endCell.ix === run.maxSpanIdx) ivEnd = Math.min(ivEnd, Math.max(dx, ivStart))
        }
      } else {
        ivStart = yBands[run.minSpanIdx].lo
        ivEnd = yBands[run.maxSpanIdx].hi
        if (j === 0) {
          const sy = S[1]
          if (run.startCell.iy === run.minSpanIdx) ivStart = Math.max(ivStart, Math.min(sy, ivEnd))
          if (run.startCell.iy === run.maxSpanIdx) ivEnd = Math.min(ivEnd, Math.max(sy, ivStart))
        }
        if (j === runs.length - 1) {
          const dy = D[1]
          if (run.endCell.iy === run.minSpanIdx) ivStart = Math.max(ivStart, Math.min(dy, ivEnd))
          if (run.endCell.iy === run.maxSpanIdx) ivEnd = Math.min(ivEnd, Math.max(dy, ivStart))
        }
      }

      const req: TrackRequest = {
        busId: bus.link.id,
        dir: run.dir,
        bandIdx: run.bandIdx,
        ivStart: Math.min(ivStart, ivEnd),
        ivEnd: Math.max(ivStart, ivEnd),
        lo,
        hi,
        pref: clamp(pref, lo, hi),
        sideBias,
        assignedCoord: clamp(pref, lo, hi),
      }
      runReqs.push(req)
      allTrackRequests.push(req)
    }

    drafts.push({
      bus,
      sSide,
      dSide,
      cells,
      usedSolidFallback,
      runs,
      runReqs,
    })
  }

  // 6. Parallel track spreading per channel band (interval graph coloring within each band).
  const byBand = new Map<string, TrackRequest[]>()
  for (const req of allTrackRequests) {
    const key = `${req.dir}:${req.bandIdx}`
    const list = byBand.get(key)
    if (list) list.push(req)
    else byBand.set(key, [req])
  }

  const overlapPad = desiredLaneGap * 0.45
  for (const list of byBand.values()) {
    if (list.length <= 1) continue
    // Split into connected overlap components along the travel axis.
    list.sort((a, b) => a.ivStart - b.ivStart || a.ivEnd - b.ivEnd)
    const clusters: TrackRequest[][] = []
    let curCluster: TrackRequest[] = [list[0]]
    let curMaxEnd = list[0].ivEnd
    for (let i = 1; i < list.length; i++) {
      if (list[i].ivStart <= curMaxEnd + overlapPad) {
        curCluster.push(list[i])
        if (list[i].ivEnd > curMaxEnd) curMaxEnd = list[i].ivEnd
      } else {
        clusters.push(curCluster)
        curCluster = [list[i]]
        curMaxEnd = list[i].ivEnd
      }
    }
    clusters.push(curCluster)

    for (const cluster of clusters) {
      if (cluster.length <= 1) continue
      // Crossing-minimizing deterministic order
      cluster.sort(
        (a, b) =>
          a.sideBias - b.sideBias ||
          a.pref - b.pref ||
          a.ivStart - b.ivStart ||
          a.busId.localeCompare(b.busId),
      )

      // Greedy interval coloring into track slots
      const slotIntervals: [number, number][][] = []
      const reqSlot = new Map<TrackRequest, number>()
      for (const req of cluster) {
        let assignedSlot = -1
        for (let s = 0; s < slotIntervals.length; s++) {
          const ivs = slotIntervals[s]
          let conflicts = false
          for (let k = 0; k < ivs.length; k++) {
            if (req.ivStart <= ivs[k][1] + overlapPad && req.ivEnd >= ivs[k][0] - overlapPad) {
              conflicts = true
              break
            }
          }
          if (!conflicts) {
            assignedSlot = s
            ivs.push([req.ivStart, req.ivEnd])
            break
          }
        }
        if (assignedSlot === -1) {
          assignedSlot = slotIntervals.length
          slotIntervals.push([[req.ivStart, req.ivEnd]])
        }
        reqSlot.set(req, assignedSlot)
      }

      const numTracks = slotIntervals.length
      if (numTracks <= 1) continue

      let commonLo = -Infinity
      let commonHi = Infinity
      let prefSum = 0
      for (const req of cluster) {
        if (req.lo > commonLo) commonLo = req.lo
        if (req.hi < commonHi) commonHi = req.hi
        prefSum += req.pref
      }
      const anchor = prefSum / cluster.length

      if (commonLo <= commonHi) {
        const avail = commonHi - commonLo
        const step = Math.min(desiredLaneGap, avail / Math.max(1, numTracks - 1))
        const halfSpan = 0.5 * (numTracks - 1) * step
        const center = clamp(anchor, commonLo + halfSpan, commonHi - halfSpan)
        for (const req of cluster) {
          const slot = reqSlot.get(req) ?? 0
          const rawPos = center - halfSpan + slot * step
          req.assignedCoord = clamp(rawPos, req.lo, req.hi)
        }
      } else {
        for (const req of cluster) {
          const slot = reqSlot.get(req) ?? 0
          const frac = slot / Math.max(1, numTracks - 1)
          req.assignedCoord = req.lo + (req.hi - req.lo) * frac
        }
      }
    }
  }

  // 7. Materialize final clean orthogonal polylines and SVG path strings.
  for (const draft of drafts) {
    const { bus, sSide, dSide, cells, usedSolidFallback } = draft
    const S = bus.srcWorld
    const D = bus.dstWorld
    const sH = sSide === 'L' || sSide === 'R'
    const dH = dSide === 'L' || dSide === 'R'
    const pts: [number, number][] = []

    if (cells.length <= 1) {
      if (draft.singleMode === 'straight') {
        pts.push(S, D)
      } else if (draft.singleMode === 'z_vert' && draft.singleReqX) {
        const mx = draft.singleReqX.assignedCoord
        pts.push(S, [mx, S[1]], [mx, D[1]], D)
      } else if (draft.singleMode === 'z_horiz' && draft.singleReqY) {
        const my = draft.singleReqY.assignedCoord
        pts.push(S, [S[0], my], [D[0], my], D)
      } else if (draft.singleMode === 'l_corner' && draft.singleCorner) {
        pts.push(S, draft.singleCorner, D)
      } else if (draft.singleReqX && draft.singleReqY) {
        const mx = draft.singleReqX.assignedCoord
        const my = draft.singleReqY.assignedCoord
        if (sH) {
          pts.push(S, [mx, S[1]], [mx, my], [D[0], my], D)
        } else {
          pts.push(S, [S[0], my], [mx, my], [mx, D[1]], D)
        }
      } else {
        pts.push(S, D)
      }
    } else if (draft.runs && draft.runReqs && draft.runs.length > 0) {
      const runs = draft.runs
      const reqs = draft.runReqs
      pts.push(S)

      // Source exit into first run (always leave port perpendicularly into free cell c0)
      const firstRun = runs[0]
      const firstCoord = reqs[0].assignedCoord
      const c0 = cells[0]
      if (firstRun.dir === 'H') {
        if (sH && Math.abs(firstCoord - S[1]) > 1e-2) {
          const [sx0, sx1] = computeSafeInterval('V', c0.ix, c0.iy, c0.iy)
          const stubStep = Math.min(preferredWallPad, (sx1 - sx0) * 0.4)
          const dirSign = sSide === 'R' ? 1 : -1
          const xStub = clamp(S[0] + dirSign * Math.max(stubStep, 1), sx0, sx1)
          pts.push([xStub, S[1]], [xStub, firstCoord])
        } else {
          pts.push([S[0], firstCoord])
        }
      } else {
        if (!sH && Math.abs(firstCoord - S[0]) > 1e-2) {
          const [sy0, sy1] = computeSafeInterval('H', c0.iy, c0.ix, c0.ix)
          const stubStep = Math.min(preferredWallPad, (sy1 - sy0) * 0.4)
          const dirSign = sSide === 'T' ? 1 : -1
          const yStub = clamp(S[1] + dirSign * Math.max(stubStep, 1), sy0, sy1)
          pts.push([S[0], yStub], [firstCoord, yStub])
        } else {
          pts.push([firstCoord, S[1]])
        }
      }

      // Interior 90-degree corners between alternating H and V runs
      for (let j = 0; j < runs.length - 1; j++) {
        const curRun = runs[j]
        const curCoord = reqs[j].assignedCoord
        const nextCoord = reqs[j + 1].assignedCoord
        if (curRun.dir === 'H') {
          pts.push([nextCoord, curCoord])
        } else {
          pts.push([curCoord, nextCoord])
        }
      }

      // Final run entry into destination port (enter perpendicularly from free cell cLast)
      const lastRun = runs[runs.length - 1]
      const lastCoord = reqs[reqs.length - 1].assignedCoord
      const cLast = cells[cells.length - 1]
      if (lastRun.dir === 'H') {
        if (dH && Math.abs(lastCoord - D[1]) > 1e-2) {
          const [dx0, dx1] = computeSafeInterval('V', cLast.ix, cLast.iy, cLast.iy)
          const stubStep = Math.min(preferredWallPad, (dx1 - dx0) * 0.4)
          const dirSign = dSide === 'R' ? 1 : -1
          const xStub = clamp(D[0] + dirSign * Math.max(stubStep, 1), dx0, dx1)
          pts.push([xStub, lastCoord], [xStub, D[1]])
        } else {
          pts.push([D[0], lastCoord])
        }
      } else {
        if (!dH && Math.abs(lastCoord - D[0]) > 1e-2) {
          const [dy0, dy1] = computeSafeInterval('H', cLast.iy, cLast.ix, cLast.ix)
          const stubStep = Math.min(preferredWallPad, (dy1 - dy0) * 0.4)
          const dirSign = dSide === 'T' ? 1 : -1
          const yStub = clamp(D[1] + dirSign * Math.max(stubStep, 1), dy0, dy1)
          pts.push([lastCoord, yStub], [D[0], yStub])
        } else {
          pts.push([lastCoord, D[1]])
        }
      }

      pts.push(D)
    } else {
      pts.push(S, D)
    }

    const clean = cleanOrthogonalPoints(pts)
    if (clean.length === 1) {
      clean.push([D[0], D[1]])
    }
    const totalLengthUm = Math.round(computePolylineLength(clean) * 10) / 10
    const svgPathD = clean
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p[0].toFixed(2)} ${(dieH - p[1]).toFixed(2)}`)
      .join(' ')

    result.set(bus.link.id, {
      busId: bus.link.id,
      pointsWorld: clean,
      svgPathD,
      totalLengthUm,
      usedFallbackThroughBlock: usedSolidFallback,
    })
  }

  return result
}
