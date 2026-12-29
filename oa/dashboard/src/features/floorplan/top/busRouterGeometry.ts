import { clamp } from '@/lib/math'
import {
  subblockWorldPolygon,
  TOP_IO_INST,
  topBusTrackGapUm,
  type ResolvedTopBusGeometry,
  type TopSubblockEntry,
} from '../topFloorplan'

export const EPS = 1e-3

export const CELL_FREE = 0
export const CELL_OUTER_RIM = 1
export const CELL_SEAM = 2
export const CELL_SOLID = 3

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

export interface Band {
  lo: number
  hi: number
  center: number
  isSeam: boolean
}

export interface GridCellCoord {
  ix: number
  iy: number
}

export interface PathRun {
  dir: 'H' | 'V'
  /** Original A* band index (always inside [bandLo, bandHi]). */
  bandIdx: number
  /** Expanded maximal obstacle-free band range [bandLo, bandHi]. */
  bandLo: number
  bandHi: number
  minSpanIdx: number
  maxSpanIdx: number
  startCell: GridCellCoord
  endCell: GridCellCoord
  allFree: boolean
}

export interface EndpointCellCandidate {
  ix: number
  iy: number
  penalty: number
  isOutward: boolean
}

export interface ChannelRoutingGrid {
  solidRects: SolidRect[]
  dieRects: [number, number, number, number][]
  xBands: Band[]
  yBands: Band[]
  W: number
  H: number
  totalCells: number
  cellKinds: Uint8Array
  wallAdjX: Uint8Array
  wallAdjY: Uint8Array
  preferredWallPad: number
  minClearGap: number
  maxComfortableGap: number
  escapeBand: number
  bendPenalty: number
  isRowFreeAcross: (iy: number, ixMin: number, ixMax: number) => boolean
  isColFreeAcross: (ix: number, iyMin: number, iyMax: number) => boolean
  computeBandRangeSafeInterval: (
    dir: 'H' | 'V',
    bandLo: number,
    bandHi: number,
    minSpanIdx: number,
    maxSpanIdx: number,
  ) => [number, number, number, number]
}

export interface BusPortGroupInfo {
  endpointSidesFor: Map<string, { sSide: CardinalSide; dSide: CardinalSide }>
  portGroupOf: Map<string, string>
  portGroupMembers: Map<string, string[]>
}

export interface AStarBusCellPath {
  bus: ResolvedTopBusGeometry
  sSide: CardinalSide
  dSide: CardinalSide
  srcGroup: string | null
  dstGroup: string | null
  busInsts: string[]
  cells: GridCellCoord[]
  usedSolidFallback: boolean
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

export function clampCorridor(v: number, lo: number, hi: number): number {
  return lo > hi ? 0.5 * (lo + hi) : clamp(v, lo, hi)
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
    if (gap > escapeBand * 2.6) {
      expanded.push(a + escapeBand, 0.5 * (a + b), b - escapeBand)
    } else if (gap > escapeBand * 1.4) {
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
        penalty = isOutward ? 0 : bendPenalty * 0.8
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

  const nonSolid = candidates.filter(c => cellKinds[c.iy * W + c.ix] !== CELL_SOLID)
  return nonSolid.length > 0 ? nonSolid : candidates
}

export function cleanOrthogonalPoints(pts: [number, number][]): [number, number][] {
  if (pts.length <= 1) return pts
  const out: [number, number][] = []
  for (const p of pts) {
    const last = out[out.length - 1]
    if (last && Math.abs(last[0] - p[0]) < 0.05 && Math.abs(last[1] - p[1]) < 0.05) {
      continue
    }
    out.push([p[0], p[1]])
    while (out.length >= 3) {
      const a = out[out.length - 3]
      const b = out[out.length - 2]
      const c = out[out.length - 1]
      const sameX = Math.abs(a[0] - b[0]) < 0.05 && Math.abs(b[0] - c[0]) < 0.05
      const sameY = Math.abs(a[1] - b[1]) < 0.05 && Math.abs(b[1] - c[1]) < 0.05
      if (sameX || sameY) {
        out.splice(out.length - 2, 1)
        if (
          out.length >= 2 &&
          Math.abs(out[out.length - 2][0] - out[out.length - 1][0]) < 0.05 &&
          Math.abs(out[out.length - 2][1] - out[out.length - 1][1]) < 0.05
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

export function computePolylineLength(pts: [number, number][]): number {
  let sum = 0
  for (let i = 1; i < pts.length; i++) {
    sum += Math.abs(pts[i][0] - pts[i - 1][0]) + Math.abs(pts[i][1] - pts[i - 1][1])
  }
  return sum
}

export function buildChannelRoutingGrid(params: {
  dieW: number
  dieH: number
  diePolygon?: [number, number][] | null
  subblocks: TopSubblockEntry[]
  buses: ResolvedTopBusGeometry[]
}): ChannelRoutingGrid {
  const { dieW, dieH, diePolygon, subblocks, buses } = params

  const solidRects: SolidRect[] = []
  for (const sb of subblocks) {
    const poly = subblockWorldPolygon(sb)
    const rects = decomposeRectilinearPolygonToRects(poly)
    for (const [x0, y0, x1, y1] of rects) {
      solidRects.push({ x0, y0, x1, y1, inst: sb.inst_name })
    }
  }

  const dieRects: [number, number, number, number][] =
    diePolygon && diePolygon.length >= 4
      ? decomposeRectilinearPolygonToRects(diePolygon)
      : [[0, 0, dieW, dieH]]
  if (dieRects.length === 0) {
    dieRects.push([0, 0, dieW, dieH])
  }

  const dieRef = Math.max(100, Math.min(dieW, dieH))
  const dieDiag = Math.hypot(dieW, dieH)
  const preferredWallPad = Math.max(5, dieRef * 0.006)
  const minClearGap = topBusTrackGapUm(dieW, dieH)
  const maxComfortableGap = Math.max(26, dieRef * 0.038)
  const escapeBand = clamp(dieRef * 0.035, 24, 100)
  const rimPad = Math.max(14, preferredWallPad * 2.5)
  const bendPenalty = clamp(dieDiag * 0.016, 18, 85)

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

  const wallAdjX = new Uint8Array(totalCells)
  const wallAdjY = new Uint8Array(totalCells)

  for (let iy = 0; iy < H; iy++) {
    let ix = 0
    while (ix < W) {
      if (cellKinds[iy * W + ix] !== CELL_FREE) {
        ix++
        continue
      }
      let end = ix
      while (end + 1 < W && cellKinds[iy * W + (end + 1)] === CELL_FREE) end++
      for (let k = ix; k <= end; k++) {
        const leftWall = k === 0 || cellKinds[iy * W + (k - 1)] !== CELL_FREE
        const rightWall = k === W - 1 || cellKinds[iy * W + (k + 1)] !== CELL_FREE
        if ((leftWall || rightWall) && end > ix) {
          wallAdjX[iy * W + k] = 1
        }
      }
      ix = end + 1
    }
  }

  for (let ix = 0; ix < W; ix++) {
    let iy = 0
    while (iy < H) {
      if (cellKinds[iy * W + ix] !== CELL_FREE) {
        iy++
        continue
      }
      let end = iy
      while (end + 1 < H && cellKinds[(end + 1) * W + ix] === CELL_FREE) end++
      for (let k = iy; k <= end; k++) {
        const botWall = k === 0 || cellKinds[(k - 1) * W + ix] !== CELL_FREE
        const topWall = k === H - 1 || cellKinds[(k + 1) * W + ix] !== CELL_FREE
        if ((botWall || topWall) && end > iy) {
          wallAdjY[k * W + ix] = 1
        }
      }
      iy = end + 1
    }
  }

  const isRowFreeAcross = (iy: number, ixMin: number, ixMax: number): boolean => {
    if (iy < 0 || iy >= H) return false
    const rowOff = iy * W
    for (let ix = ixMin; ix <= ixMax; ix++) {
      if (cellKinds[rowOff + ix] !== CELL_FREE) return false
    }
    return true
  }

  const isColFreeAcross = (ix: number, iyMin: number, iyMax: number): boolean => {
    if (ix < 0 || ix >= W) return false
    for (let iy = iyMin; iy <= iyMax; iy++) {
      if (cellKinds[iy * W + ix] !== CELL_FREE) return false
    }
    return true
  }

  const computeBandRangeSafeInterval = (
    dir: 'H' | 'V',
    bandLo: number,
    bandHi: number,
    minSpanIdx: number,
    maxSpanIdx: number,
  ): [number, number, number, number] => {
    const bands = dir === 'H' ? yBands : xBands
    const loEdge = bands[bandLo].lo
    const hiEdge = bands[bandHi].hi
    const span = hiEdge - loEdge
    if (span <= EPS) return [0.5 * (loEdge + hiEdge), 0.5 * (loEdge + hiEdge), loEdge, hiEdge]

    let lowBlocked = false
    let highBlocked = false
    if (dir === 'H') {
      for (let ix = minSpanIdx; ix <= maxSpanIdx; ix++) {
        const selfLoKind = cellKinds[bandLo * W + ix]
        const selfHiKind = cellKinds[bandHi * W + ix]
        const belowKind = bandLo > 0 ? cellKinds[(bandLo - 1) * W + ix] : CELL_OUTER_RIM
        const aboveKind = bandHi + 1 < H ? cellKinds[(bandHi + 1) * W + ix] : CELL_OUTER_RIM
        if (belowKind === CELL_SOLID || belowKind === CELL_SEAM || (selfLoKind === CELL_FREE && belowKind !== CELL_FREE)) {
          lowBlocked = true
        }
        if (aboveKind === CELL_SOLID || aboveKind === CELL_SEAM || (selfHiKind === CELL_FREE && aboveKind !== CELL_FREE)) {
          highBlocked = true
        }
      }
    } else {
      for (let iy = minSpanIdx; iy <= maxSpanIdx; iy++) {
        const selfLoKind = cellKinds[iy * W + bandLo]
        const selfHiKind = cellKinds[iy * W + bandHi]
        const leftKind = bandLo > 0 ? cellKinds[iy * W + (bandLo - 1)] : CELL_OUTER_RIM
        const rightKind = bandHi + 1 < W ? cellKinds[iy * W + (bandHi + 1)] : CELL_OUTER_RIM
        if (leftKind === CELL_SOLID || leftKind === CELL_SEAM || (selfLoKind === CELL_FREE && leftKind !== CELL_FREE)) {
          lowBlocked = true
        }
        if (rightKind === CELL_SOLID || rightKind === CELL_SEAM || (selfHiKind === CELL_FREE && rightKind !== CELL_FREE)) {
          highBlocked = true
        }
      }
    }

    const hardPad = Math.min(preferredWallPad, span * 0.22)
    const softPad = Math.min(2, span * 0.05)
    const lo = loEdge + (lowBlocked ? hardPad : softPad)
    const hi = hiEdge - (highBlocked ? hardPad : softPad)
    if (lo > hi) return [0.5 * (loEdge + hiEdge), 0.5 * (loEdge + hiEdge), loEdge, hiEdge]
    return [lo, hi, loEdge, hiEdge]
  }

  return {
    solidRects,
    dieRects,
    xBands,
    yBands,
    W,
    H,
    totalCells,
    cellKinds,
    wallAdjX,
    wallAdjY,
    preferredWallPad,
    minClearGap,
    maxComfortableGap,
    escapeBand,
    bendPenalty,
    isRowFreeAcross,
    isColFreeAcross,
    computeBandRangeSafeInterval,
  }
}

export function computeBusPortGroups(
  buses: ResolvedTopBusGeometry[],
  minClearGap: number,
): BusPortGroupInfo {
  const towardX = (from: number, to: number): CardinalSide => (to >= from ? 'R' : 'L')
  const towardY = (from: number, to: number): CardinalSide => (to >= from ? 'T' : 'B')

  const endpointSides = (bus: ResolvedTopBusGeometry): { sSide: CardinalSide; dSide: CardinalSide } => {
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
    return { sSide: sides.src ?? fallbackS, dSide: sides.dst ?? fallbackD }
  }

  const endpointSidesFor = new Map(buses.map(b => [b.link.id, endpointSides(b)] as const))
  const portGroupOf = new Map<string, string>()
  const portGroupMembers = new Map<string, string[]>()

  const bySide = new Map<string, { key: string; busId: string; along: number }[]>()
  for (const bus of buses) {
    const { sSide, dSide } = endpointSidesFor.get(bus.link.id)!
    const ends: [string, CardinalSide, [number, number], 'S' | 'D'][] = [
      [bus.link.src_inst, sSide, bus.srcWorld, 'S'],
      [bus.link.dst_inst, dSide, bus.dstWorld, 'D'],
    ]
    for (const [inst, side, p, end] of ends) {
      if (inst === TOP_IO_INST) continue
      const k = `${inst}|${side}`
      const list = bySide.get(k) ?? []
      list.push({ key: `${bus.link.id}|${end}`, busId: bus.link.id, along: side === 'L' || side === 'R' ? p[1] : p[0] })
      bySide.set(k, list)
    }
  }
  for (const [k, list] of bySide) {
    if (list.length < 2) continue
    list.sort((a, b) => a.along - b.along)
    let start = 0
    for (let i = 1; i <= list.length; i++) {
      if (i < list.length && list[i].along - list[i - 1].along <= minClearGap) continue
      const run = list.slice(start, i)
      const members = [...new Set(run.map(e => e.busId))]
      if (members.length >= 2) {
        const g = `${k}|${start}`
        for (const e of run) portGroupOf.set(e.key, g)
        portGroupMembers.set(g, members)
      }
      start = i
    }
  }

  return { endpointSidesFor, portGroupOf, portGroupMembers }
}

export function routeAllBusCellPathsAStar(
  buses: ResolvedTopBusGeometry[],
  grid: ChannelRoutingGrid,
  portGroups: BusPortGroupInfo,
): AStarBusCellPath[] {
  const { xBands, yBands, W, H, totalCells, cellKinds, wallAdjX, wallAdjY, bendPenalty } = grid
  const { endpointSidesFor, portGroupOf, portGroupMembers } = portGroups

  const totalStates = totalCells * 2
  const gScore = new Float64Array(totalStates)
  const parentState = new Int32Array(totalStates)
  const seenStamp = new Int32Array(totalStates)
  const closedStamp = new Int32Array(totalStates)
  const goalMask = new Int32Array(totalCells)
  const goalPenalties = new Float64Array(totalCells)

  const congestionByInst = new Map<string, { h: Uint16Array; v: Uint16Array }>()
  const congestionFor = (inst: string) => {
    let c = congestionByInst.get(inst)
    if (!c) {
      c = { h: new Uint16Array(totalCells), v: new Uint16Array(totalCells) }
      congestionByInst.set(inst, c)
    }
    return c
  }
  const heap = new MinHeap()

  const cellWeight = (kind: number): number => {
    if (kind === CELL_FREE) return 1.0
    if (kind === CELL_SEAM) return 30.0
    if (kind === CELL_OUTER_RIM) return 50.0
    return 1e5
  }

  const orderedBuses = [...buses].sort(
    (a, b) =>
      b.link.bit_width - a.link.bit_width ||
      b.manhattanUm - a.manhattanUm ||
      a.link.id.localeCompare(b.link.id),
  )
  const busById = new Map(buses.map(b => [b.link.id, b] as const))
  const routedCells = new Map<string, { idx: number; h: boolean; v: boolean }[]>()
  const out: AStarBusCellPath[] = []

  let curStamp = 0
  for (const bus of orderedBuses) {
    curStamp += 1
    const S = bus.srcWorld
    const D = bus.dstWorld
    const busInsts = [bus.link.src_inst, bus.link.dst_inst].filter(inst => inst !== TOP_IO_INST)
    const { sSide, dSide } = endpointSidesFor.get(bus.link.id)!
    const srcGroup = portGroupOf.get(`${bus.link.id}|S`) ?? null
    const dstGroup = portGroupOf.get(`${bus.link.id}|D`) ?? null
    const startPrefDir = sSide === 'L' || sSide === 'R' ? 0 : 1
    const endPrefDir = dSide === 'L' || dSide === 'R' ? 0 : 1

    const busCongestion = busInsts.map(congestionFor)
    const twinIds = new Set<string>()
    for (const g of [srcGroup, dstGroup]) {
      if (g) for (const id of portGroupMembers.get(g) ?? []) if (id !== bus.link.id) twinIds.add(id)
    }
    const twinAdjust = (sign: 1 | -1) => {
      for (const id of twinIds) {
        const cellsOfTwin = routedCells.get(id)
        if (!cellsOfTwin) continue
        const twin = busById.get(id)!
        for (const inst of [twin.link.src_inst, twin.link.dst_inst]) {
          if (inst === TOP_IO_INST || !busInsts.includes(inst)) continue
          const c = congestionFor(inst)
          for (const cell of cellsOfTwin) {
            if (cell.h) c.h[cell.idx] += sign
            if (cell.v) c.v[cell.idx] += sign
          }
        }
      }
    }
    twinAdjust(-1)

    const siblingUse = (cIdx: number, horizontal: boolean): number => {
      let used = 0
      for (const c of busCongestion) used += horizontal ? c.h[cIdx] : c.v[cIdx]
      return used
    }
    const busCells: { idx: number; h: boolean; v: boolean }[] = []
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
        const initG = sc.penalty + (dir === startPrefDir ? 0 : bendPenalty)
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
        const endTurnPen = dir === endPrefDir ? 0 : bendPenalty
        const totalGoalCost = g + goalPenalties[cIdx] + endTurnPen
        if (totalGoalCost < bestGoalCost) {
          bestGoalCost = totalGoalCost
          bestGoalState = st
        }
      }

      const selfKind = cellKinds[cIdx]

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

        let wallW = 0
        let congW = 0
        if (nKind === CELL_FREE) {
          wallW = nextDir === 0 ? (wallAdjY[ncIdx] ? 0.14 : 0) : wallAdjX[ncIdx] ? 0.14 : 0
          const used = siblingUse(ncIdx, nextDir === 0)
          if (used > 0) {
            congW = 0.005 * Math.min(used, 4)
          }
        }

        const alongSeamW =
          nKind === CELL_FREE && ((nextDir === 1 && xBands[nix].isSeam) || (nextDir === 0 && yBands[niy].isSeam))
            ? 0.25
            : 0
        const turnCost = nextDir !== dir ? bendPenalty : 0
        const solidEntryPen = nKind === CELL_SOLID && selfKind !== CELL_SOLID ? 1e6 : 0
        const ng = g + stepDist * (baseW + wallW + alongSeamW + congW) + turnCost + solidEntryPen

        if (seenStamp[nst] !== curStamp || ng < gScore[nst]) {
          seenStamp[nst] = curStamp
          gScore[nst] = ng
          parentState[nst] = st
          heap.push(nst, ng + heuristic(nix, niy))
        }
      }
    }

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
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i]
        const idx = c.iy * W + c.ix
        const prev = i > 0 ? cells[i - 1] : null
        const next = i + 1 < cells.length ? cells[i + 1] : null
        const movedH = (prev && prev.iy === c.iy) || (next && next.iy === c.iy)
        const movedV = (prev && prev.ix === c.ix) || (next && next.ix === c.ix)
        const useH = !!(movedH || !movedV)
        const useV = !!(movedV || !movedH)
        for (const cong of busCongestion) {
          if (useH) cong.h[idx] += 1
          if (useV) cong.v[idx] += 1
        }
        busCells.push({ idx, h: useH, v: useV })
      }
    } else if (startCandidates.length > 0) {
      cells.push({ ix: startCandidates[0].ix, iy: startCandidates[0].iy })
      usedSolidFallback = true
    }

    twinAdjust(1)
    routedCells.set(bus.link.id, busCells)

    out.push({
      bus,
      sSide,
      dSide,
      srcGroup,
      dstGroup,
      busInsts,
      cells,
      usedSolidFallback,
    })
  }

  return out
}
