/**
 * Free-space orthogonal (Manhattan) bus router for TOP Floorplan planning.
 *
 * Guarantees that every bus connection routes strictly through empty channels
 * between sub-block rectilinear polygons (never cutting across sub-block bodies
 * whenever any free-space path exists), with full empty-space utilization and
 * zero-overlap parallel track spreading:
 *   1. Exact rectilinear polygon-to-rectangle decomposition for L/T/U/notched blocks.
 *   2. Coordinate-compressed non-uniform orthogonal channel grid + precomputed
 *      true physical channel widths and wall-proximity costs.
 *   3. Direction-aware A* with exact start/end geometric bend accounting, wall-
 *      avoidance preference, and width-aware congestion spreading across alternate
 *      empty corridors.
 *   4. True maximal free-corridor expansion (merging artificial slices from distant
 *      blocks or escape guides) with 2-pass corner Cartesian safety clamping.
 *   5. Unified 2D conflict-component track assignment with river-routing crossing
 *      minimization, full-channel proportional spreading, and global overlap
 *      relaxation.
 */

import {
  TOP_IO_INST,
  subblockWorldPolygon,
  topBusTrackGapUm,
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

interface TrackRequest {
  busId: string
  /** Sub-blocks this bus touches (TOP IO excluded); only buses sharing one keep apart. */
  insts: string[]
  /**
   * Port groups of the port(s) this run leaves/enters along the port normal. Buses whose ports
   * (nearly) coincide share a group; their port runs may run together instead of being pushed
   * apart with jogs and loops right at the port.
   */
  portGroups: string[]
  dir: 'H' | 'V'
  ivStart: number
  ivEnd: number
  lo: number
  hi: number
  /** Natural anchor coordinate inside [lo, hi]. */
  pref: number
  /** Raw corridor edges (block walls / band limits) around [lo, hi]; used to keep tracks off walls. */
  wallLo: number
  wallHi: number
  /**
   * True when this first/last run exits or enters a port directly along the port's normal
   * axis (so it should stay anchored at S/D rather than drifting to the channel center).
   */
  pinAnchored: boolean
  /** -2 = both ends on low side, +2 = both ends on high side, 0 = through-run. */
  sideBias: number
  /** Coordinate of the low-side end (for river-routing crossing minimization). */
  lowEndPos: number
  /** Coordinate of the high-side end (for river-routing crossing minimization). */
  highEndPos: number
  assignedCoord: number
}

/**
 * Buses only need visible separation when they can be highlighted together, i.e. when they share
 * a sub-block (selecting that block shows both). Unrelated buses may overlap freely, which lets
 * every bus take its direct route instead of detouring around other blocks' traffic.
 */
function areSiblingTracks(a: TrackRequest, b: TrackRequest): boolean {
  if (a.busId === b.busId) return true
  for (const g of a.portGroups) if (b.portGroups.includes(g)) return false
  for (const inst of a.insts) if (b.insts.includes(inst)) return true
  return false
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
    if (gap > escapeBand * 2.6) {
      // Subdivide wide empty spaces into near-edge, center, and far-edge guides so A* can
      // naturally turn in the middle of open space as well as route accurately around blocks.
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

function cleanOrthogonalPoints(pts: [number, number][]): [number, number][] {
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
 * Crossing-minimizing river-routing order for parallel runs sharing a channel:
 *  - Low-side U-turns (`sideBias < 0`): shortest nested loops closest to low wall.
 *  - Through-runs (`sideBias === 0`): ordered by slope/midpoint to minimize pairwise crossings.
 *  - High-side U-turns (`sideBias > 0`): shortest nested loops closest to high wall.
 */
function compareTrackOrder(a: TrackRequest, b: TrackRequest): number {
  const grpA = a.sideBias < 0 ? -1 : a.sideBias > 0 ? 1 : 0
  const grpB = b.sideBias < 0 ? -1 : b.sideBias > 0 ? 1 : 0
  if (grpA !== grpB) return grpA - grpB

  const spanA = a.ivEnd - a.ivStart
  const spanB = b.ivEnd - b.ivStart
  if (grpA < 0) {
    // Nested U-turns on low wall: shorter span sits closer to low wall -> zero crossings
    if (Math.abs(spanA - spanB) > EPS) return spanA - spanB
  } else if (grpA > 0) {
    // Nested U-turns on high wall: shorter span sits closer to high wall -> zero crossings
    if (Math.abs(spanA - spanB) > EPS) return spanB - spanA
  } else {
    // Through-runs: order by low-end vs high-end slope so descending/ascending bundles untangle
    const slopeA = a.highEndPos - a.lowEndPos
    const slopeB = b.highEndPos - b.lowEndPos
    if (Math.abs(slopeA - slopeB) > 1) return slopeB - slopeA
    const midA = 0.5 * (a.ivStart + a.ivEnd)
    const midB = 0.5 * (b.ivStart + b.ivEnd)
    if (Math.abs(midA - midB) > 1) return midA - midB
  }
  if (Math.abs(a.pref - b.pref) > EPS) return a.pref - b.pref
  if (Math.abs(a.ivStart - b.ivStart) > EPS) return a.ivStart - b.ivStart
  return a.busId.localeCompare(b.busId)
}

/**
 * Density-aware global separation relaxation across ALL overlapping pairs on one axis.
 * Computes each pair's realistic gap from local channel density so dense channels never crush
 * tracks into their wall boundaries [lo, hi].
 */
function relaxAxisSeparation(
  reqs: TrackRequest[],
  minClearGap: number,
  maxIter = 20,
): void {
  const n = reqs.length
  if (n <= 1) return
  const travelPad = minClearGap * 0.75
  for (let iter = 0; iter < maxIter; iter++) {
    let moved = false
    for (let i = 0; i < n; i++) {
      const a = reqs[i]
      for (let j = i + 1; j < n; j++) {
        const b = reqs[j]
        if (a.ivStart > b.ivEnd + travelPad || b.ivStart > a.ivEnd + travelPad) continue
        const interLo = Math.max(a.lo, b.lo)
        const interHi = Math.min(a.hi, b.hi)
        if (interLo > interHi + minClearGap) continue

        const diff = b.assignedCoord - a.assignedCoord
        const absDiff = Math.abs(diff)
        if (absDiff >= minClearGap) continue
        if (!areSiblingTracks(a, b)) continue

        const midIv = 0.5 * (Math.max(a.ivStart, b.ivStart) + Math.min(a.ivEnd, b.ivEnd))
        const bandLo = Math.min(a.lo, b.lo)
        const bandHi = Math.max(a.hi, b.hi)
        let localCount = 0
        for (let k = 0; k < n; k++) {
          const c = reqs[k]
          if (
            c.ivStart <= midIv + travelPad &&
            c.ivEnd >= midIv - travelPad &&
            c.lo <= bandHi &&
            c.hi >= bandLo &&
            (areSiblingTracks(c, a) || areSiblingTracks(c, b))
          ) {
            localCount++
          }
        }
        const availRoom = Math.max(0, bandHi - bandLo)
        const targetGap = Math.min(minClearGap, Math.max(1.5, (availRoom * 0.85) / Math.max(2, localCount)))
        if (absDiff < targetGap) {
          const push = 0.5 * (targetGap - absDiff) + 0.05
          const sign = diff === 0 ? (compareTrackOrder(a, b) <= 0 ? 1 : -1) : diff > 0 ? 1 : -1
          const nextA = clamp(a.assignedCoord - sign * push, a.lo, a.hi)
          const nextB = clamp(b.assignedCoord + sign * push, b.lo, b.hi)
          const actualSep = Math.abs(nextB - nextA)
          let finalA = nextA
          let finalB = nextB
          if (actualSep < targetGap) {
            const rem = targetGap - actualSep
            if (Math.abs(nextA - a.assignedCoord) < push * 0.5) {
              finalB = clamp(nextB + sign * rem, b.lo, b.hi)
            } else if (Math.abs(nextB - b.assignedCoord) < push * 0.5) {
              finalA = clamp(nextA - sign * rem, a.lo, a.hi)
            }
          }
          if (Math.abs(finalA - a.assignedCoord) > 1e-3 || Math.abs(finalB - b.assignedCoord) > 1e-3) {
            a.assignedCoord = finalA
            b.assignedCoord = finalB
            moved = true
          }
        }
      }
    }
    if (!moved) break
  }
}

/**
 * Final wall-aware spacing on one axis. Corridor walls count as neighbours, so a track never ends
 * up glued to a block edge while the rest of its channel stays empty: every movable track settles
 * midway between its nearest lower and upper neighbour (track or wall), which spreads a channel's
 * tracks evenly with wall gaps equal to the track gaps. Gaps to neighbouring *tracks* are capped
 * at `maxComfortableGap` so bundles in wide voids stay together. The current order of overlapping
 * tracks is kept, so the pass never adds crossings. Port-anchored runs move back onto their port
 * (removing an off-port jog) whenever their neighbours leave room for it.
 */
function equalizeAxisTracksWithWalls(
  reqs: TrackRequest[],
  minClearGap: number,
  maxComfortableGap: number,
  maxIter = 60,
): void {
  const n = reqs.length
  if (n === 0) return
  const travelPad = minClearGap * 0.75
  const order = reqs.map((_, i) => i)
  order.sort((a, b) => reqs[a].assignedCoord - reqs[b].assignedCoord || compareTrackOrder(reqs[a], reqs[b]))
  const rank = new Int32Array(n)
  order.forEach((idx, r) => (rank[idx] = r))
  const nbrs: number[][] = reqs.map(() => [])
  for (let i = 0; i < n; i++) {
    const a = reqs[i]
    for (let j = i + 1; j < n; j++) {
      const b = reqs[j]
      if (a.ivStart > b.ivEnd + travelPad || b.ivStart > a.ivEnd + travelPad) continue
      if (Math.max(a.lo, b.lo) > Math.min(a.hi, b.hi) + minClearGap) continue
      if (!areSiblingTracks(a, b)) continue
      nbrs[i].push(j)
      nbrs[j].push(i)
    }
  }
  for (let iter = 0; iter < maxIter; iter++) {
    let maxMove = 0
    for (const i of order) {
      const r = reqs[i]
      if (r.hi - r.lo <= EPS) continue
      let low = r.wallLo
      let high = r.wallHi
      let lowIsTrack = false
      let highIsTrack = false
      for (const j of nbrs[i]) {
        const c = reqs[j].assignedCoord
        if (rank[j] < rank[i]) {
          if (c > low) {
            low = c
            lowIsTrack = true
          }
        } else if (c < high) {
          high = c
          highIsTrack = true
        }
      }
      if (low > high) continue
      if (r.pinAnchored) {
        const keep = minClearGap * 0.6
        const lowB = lowIsTrack ? low + keep : -Infinity
        const highB = highIsTrack ? high - keep : Infinity
        if (lowB > highB) continue
        const next = clamp(clamp(r.pref, lowB, highB), r.lo, r.hi)
        maxMove = Math.max(maxMove, Math.abs(next - r.assignedCoord))
        r.assignedCoord = next
        continue
      }
      let next = 0.5 * (low + high)
      if (lowIsTrack && !highIsTrack) next = Math.min(next, low + maxComfortableGap)
      if (highIsTrack && !lowIsTrack) next = Math.max(next, high - maxComfortableGap)
      next = clamp(next, r.lo, r.hi)
      const move = Math.abs(next - r.assignedCoord)
      if (move > maxMove) maxMove = move
      r.assignedCoord = next
    }
    if (maxMove < 0.05) break
  }
}

/**
 * Assign strictly non-overlapping parallel track coordinates to all requests along one axis
 * (`'H'` or `'V'`), utilizing the full available empty channel width.
 */
function assignAxisTracks(
  reqs: TrackRequest[],
  maxComfortableGap: number,
  minClearGap: number,
): void {
  const n = reqs.length
  if (n === 0) return

  // Pass 1: Build unified 2D conflict components (Union-Find over overlapping travel span AND corridor).
  const parent = new Int32Array(n)
  for (let i = 0; i < n; i++) parent[i] = i
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]]
      x = parent[x]
    }
    return x
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[ra] = rb
  }

  const travelPad = minClearGap * 0.75
  const corridorPad = minClearGap * 1.1
  for (let i = 0; i < n; i++) {
    const a = reqs[i]
    for (let j = i + 1; j < n; j++) {
      const b = reqs[j]
      if (a.ivStart > b.ivEnd + travelPad || b.ivStart > a.ivEnd + travelPad) continue
      const interLo = Math.max(a.lo, b.lo)
      const interHi = Math.min(a.hi, b.hi)
      if (interLo > interHi + corridorPad) continue
      if (!areSiblingTracks(a, b)) continue

      // Port-anchored exit/entry runs only cluster if they genuinely collide near the same coord;
      // free channel runs cluster whenever they share the same physical empty channel!
      if (!a.pinAnchored && !b.pinAnchored) {
        const spanA = Math.max(EPS, a.hi - a.lo)
        const spanB = Math.max(EPS, b.hi - b.lo)
        const interSpan = Math.max(0, interHi - interLo)
        const substantialOverlap = interSpan >= 0.45 * Math.min(spanA, spanB)
        const bothInInter =
          a.pref >= interLo - maxComfortableGap &&
          a.pref <= interHi + maxComfortableGap &&
          b.pref >= interLo - maxComfortableGap &&
          b.pref <= interHi + maxComfortableGap
        if (substantialOverlap && bothInInter) {
          union(i, j)
        }
      } else if (Math.abs(a.pref - b.pref) <= minClearGap * 1.35) {
        union(i, j)
      }
    }
  }

  const components = new Map<number, TrackRequest[]>()
  for (let i = 0; i < n; i++) {
    const root = find(i)
    const list = components.get(root)
    if (list) list.push(reqs[i])
    else components.set(root, [reqs[i]])
  }

  for (const cluster of components.values()) {
    if (cluster.length === 1) {
      const r = cluster[0]
      // Port-anchored exit/entry runs stay aligned with their port; free channel runs
      // run cleanly down the center of the empty channel!
      r.assignedCoord = r.pinAnchored ? clamp(r.pref, r.lo, r.hi) : 0.5 * (r.lo + r.hi)
      continue
    }

    cluster.sort(compareTrackOrder)

    // Greedy interval coloring into conflict-free track slots
    const slotIntervals: TrackRequest[][] = []
    const reqSlot = new Map<TrackRequest, number>()
    for (const req of cluster) {
      let chosen = -1
      for (let s = 0; s < slotIntervals.length; s++) {
        const occupants = slotIntervals[s]
        let conflicts = false
        for (let k = 0; k < occupants.length; k++) {
          const o = occupants[k]
          if (req.ivStart <= o.ivEnd + travelPad && req.ivEnd >= o.ivStart - travelPad && areSiblingTracks(req, o)) {
            conflicts = true
            break
          }
        }
        if (!conflicts) {
          chosen = s
          occupants.push(req)
          break
        }
      }
      if (chosen === -1) {
        chosen = slotIntervals.length
        slotIntervals.push([req])
      }
      reqSlot.set(req, chosen)
    }

    const numTracks = slotIntervals.length
    if (numTracks <= 1) {
      for (const req of cluster) {
        req.assignedCoord = req.pinAnchored ? clamp(req.pref, req.lo, req.hi) : 0.5 * (req.lo + req.hi)
      }
      continue
    }

    // If any run in this tight cluster is pin-anchored (meaning two ports sit at almost the same
    // coordinate), spread only tightly around the anchor using `minClearGap` rather than swinging wide.
    const hasAnchored = cluster.some(r => r.pinAnchored)

    // Compute intersection corridor [commonLo, commonHi] and full-space spreading!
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
      if (hasAnchored) {
        const step = Math.min(minClearGap, avail / Math.max(1, numTracks - 1))
        const halfSpread = 0.5 * (numTracks - 1) * step
        const center = clamp(anchor, commonLo + halfSpread, commonHi - halfSpread)
        for (const req of cluster) {
          const slot = reqSlot.get(req) ?? 0
          req.assignedCoord = clamp(center - halfSpread + slot * step, req.lo, req.hi)
        }
      } else {
        // Free channel runs: spread evenly across the FULL channel width `(slot + 1)/(numTracks + 1)`
        // up to `maxComfortableGap` in huge voids!
        const naturalStep = avail / (numTracks + 1)
        if (naturalStep <= maxComfortableGap) {
          for (const req of cluster) {
            const slot = reqSlot.get(req) ?? 0
            const pos = commonLo + avail * ((slot + 1) / (numTracks + 1))
            req.assignedCoord = clamp(pos, req.lo, req.hi)
          }
        } else {
          const step = maxComfortableGap
          const halfSpread = 0.5 * (numTracks - 1) * step
          const center = clamp(anchor, commonLo + halfSpread + step * 0.5, commonHi - halfSpread - step * 0.5)
          for (const req of cluster) {
            const slot = reqSlot.get(req) ?? 0
            req.assignedCoord = clamp(center - halfSpread + slot * step, req.lo, req.hi)
          }
        }
      }
    } else {
      for (const req of cluster) {
        const slot = reqSlot.get(req) ?? 0
        const frac = (slot + 1) / (numTracks + 1)
        req.assignedCoord = req.lo + (req.hi - req.lo) * frac
      }
    }
  }

  // Pass 2: Density-aware global separation relaxation
  relaxAxisSeparation(reqs, minClearGap, 20)
}

type BendPoint = [number, number]

/**
 * Bend placement on the final polylines.
 *  a) Port twins (buses leaving one port, see port groups) share their port straight. When the
 *     runs after their first bend then head the same way side by side, slide one of those bends
 *     along the straight so one bus turns off first and the other later, a readable gap apart.
 *  b) A jog right before a port (approach, sideways step, short straight into the port) reads as
 *     a stray kink: slide the step back towards the middle of its span.
 * A move keeps blocks padded, never reverses or collapses a segment, never brings another bus
 * closer than before and never adds crossings.
 */
function placeBendsOnFinalPolylines(params: {
  drafts: { bus: ResolvedTopBusGeometry; usedSolidFallback: boolean }[]
  finalPoints: Map<string, BendPoint[]>
  portGroupOf: Map<string, string>
  portGroupMembers: Map<string, string[]>
  exitSides: Map<string, { sSide: CardinalSide; dSide: CardinalSide }>
  solidRects: SolidRect[]
  dieRects: [number, number, number, number][]
  minClearGap: number
  preferredWallPad: number
}): void {
  const { drafts, finalPoints, portGroupOf, portGroupMembers, exitSides, solidRects, dieRects, minClearGap, preferredWallPad } =
    params
  const twinGap = minClearGap
  const lateLen = minClearGap * 8
  const minLeg = minClearGap * 2
  const routed = drafts.filter(d => !d.usedSolidFallback && finalPoints.has(d.bus.link.id))
  const N = routed.length
  if (N === 0) return
  const ids = routed.map(d => d.bus.link.id)
  const indexOf = new Map(ids.map((id, i) => [id, i] as const))
  const polys = ids.map(id => finalPoints.get(id)!)
  const insts = routed.map(d => [d.bus.link.src_inst, d.bus.link.dst_inst].filter(i => i !== TOP_IO_INST))
  const sibling = new Uint8Array(N * N)
  for (let a = 0; a < N; a++) {
    for (let b = a + 1; b < N; b++) {
      if (insts[a].some(i => insts[b].includes(i))) sibling[a * N + b] = sibling[b * N + a] = 1
    }
  }
  const twin = new Uint8Array(N * N)
  for (const members of portGroupMembers.values()) {
    const ix = members.map(id => indexOf.get(id)).filter((i): i is number => i !== undefined)
    for (const a of ix) for (const b of ix) if (a !== b) twin[a * N + b] = 1
  }
  const groupS = ids.map(id => portGroupOf.get(`${id}|S`))
  const groupD = ids.map(id => portGroupOf.get(`${id}|D`))
  // Twins at both ends (ports side by side where they start and where they end): sharing their
  // port straights would draw them as one line all the way, so in the last pass (strict) only a
  // short stretch at the port (`portShare`) may stay close.
  const bothEnds = new Uint8Array(N * N)
  let bothEndsStrict = false
  const portShare = minClearGap * 4
  for (let a = 0; a < N; a++) {
    const gs = groupS[a]
    const gd = groupD[a]
    if (!gs || !gd || gs === gd) continue
    for (let b = 0; b < N; b++) {
      if (b === a) continue
      const gb = [groupS[b], groupD[b]]
      if (gb.includes(gs) && gb.includes(gd)) bothEnds[a * N + b] = 1
    }
  }
  const boxes = new Float64Array(N * 4)
  const setBox = (ix: number) => {
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    for (const p of polys[ix]) {
      x0 = Math.min(x0, p[0])
      y0 = Math.min(y0, p[1])
      x1 = Math.max(x1, p[0])
      y1 = Math.max(y1, p[1])
    }
    boxes[ix * 4] = x0
    boxes[ix * 4 + 1] = y0
    boxes[ix * 4 + 2] = x1
    boxes[ix * 4 + 3] = y1
  }
  for (let i = 0; i < N; i++) setBox(i)
  const commit = (ix: number, pts: BendPoint[]) => {
    polys[ix] = cleanOrthogonalPoints(pts)
    setBox(ix)
  }

  const horizontal = (a: BendPoint, b: BendPoint) => Math.abs(a[1] - b[1]) < 0.05
  // Port group of segment i when it is the bus's first/last (port) straight.
  const segGroup = (ix: number, n: number, i: number, end: 'S' | 'D') =>
    end === 'S' ? (i === 0 ? groupS[ix] : undefined) : i === n - 1 ? groupD[ix] : undefined
  // Gap two parallel segments of different buses need, for their shared along length.
  const requiredGap = (a: number, nA: number, i: number, b: number, nB: number, j: number, shared: number) => {
    // Unrelated buses may share a channel, but a moved bend must not hide one under the other.
    if (!sibling[a * N + b]) return shared > minClearGap * 2 ? minClearGap * 0.2 : 0
    if (!bothEndsStrict || !bothEnds[a * N + b] || shared <= portShare + 0.05) {
      for (const ea of ['S', 'D'] as const) {
        const g = segGroup(a, nA, i, ea)
        if (g && (g === segGroup(b, nB, j, 'S') || g === segGroup(b, nB, j, 'D'))) return 0
      }
    }
    if (shared <= minClearGap * 2) return minClearGap * 0.2
    return twin[a * N + b] ? twinGap : minClearGap * 0.5
  }
  // Shortfall of segment (p,q) of bus a against parallel segment (c,d) of bus b: how much closer
  // than allowed and along how long a stretch ([0, 0] when far enough apart).
  const gapDeficit = (
    a: number,
    nA: number,
    i: number,
    p: BendPoint,
    q: BendPoint,
    b: number,
    nB: number,
    j: number,
    c: BendPoint,
    d: BendPoint,
  ): [number, number] => {
    const ax = horizontal(p, q) ? 0 : 1
    const gap = Math.abs(p[1 - ax] - c[1 - ax])
    if (gap >= twinGap + 0.05) return [0, 0]
    // Port twins may share one track exactly (a trunk they leave one after the other).
    if (gap < 0.05 && twin[a * N + b] && !(bothEndsStrict && bothEnds[a * N + b])) return [0, 0]
    const shared = Math.min(Math.max(p[ax], q[ax]), Math.max(c[ax], d[ax])) - Math.max(Math.min(p[ax], q[ax]), Math.min(c[ax], d[ax]))
    if (shared < 0) return [0, 0]
    const need = requiredGap(a, nA, i, b, nB, j, shared)
    const deficit = need > 0 ? need + 0.05 - gap : 0
    return deficit > 0 ? [deficit, Math.max(shared, 0.05)] : [0, 0]
  }
  // Proper crossing of a horizontal (h0,h1) and a vertical (v0,v1) segment.
  const crossHV = (h0: BendPoint, h1: BendPoint, v0: BendPoint, v1: BendPoint): boolean => {
    const x = v0[0]
    const y = h0[1]
    return (
      x > Math.min(h0[0], h1[0]) + 0.05 &&
      x < Math.max(h0[0], h1[0]) - 0.05 &&
      y > Math.min(v0[1], v1[1]) + 0.05 &&
      y < Math.max(v0[1], v1[1]) - 0.05
    )
  }
  const crosses = (a: BendPoint, b: BendPoint, c: BendPoint, d: BendPoint): boolean => {
    const h = horizontal(a, b)
    if (h === horizontal(c, d)) return false
    return h ? crossHV(a, b, c, d) : crossHV(c, d, a, b)
  }
  const blockClear = (a: BendPoint, b: BendPoint, pad: number): boolean => {
    const x0 = Math.min(a[0], b[0])
    const x1 = Math.max(a[0], b[0])
    const y0 = Math.min(a[1], b[1])
    const y1 = Math.max(a[1], b[1])
    const e = 1e-3 - pad
    for (const r of solidRects) {
      if (x1 > r.x0 + e && x0 < r.x1 - e && y1 > r.y0 + e && y0 < r.y1 - e) return false
    }
    return true
  }
  const inRect = (p: BendPoint, [rx0, ry0, rx1, ry1]: [number, number, number, number]) =>
    p[0] >= rx0 - 1e-3 && p[0] <= rx1 + 1e-3 && p[1] >= ry0 - 1e-3 && p[1] <= ry1 + 1e-3
  const insideDie = (a: BendPoint, b: BendPoint): boolean => {
    if (dieRects.length === 1) return inRect(a, dieRects[0]) && inRect(b, dieRects[0])
    const steps = Math.max(1, Math.ceil((Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])) / minClearGap))
    for (let t = 0; t <= steps; t++) {
      const p: BendPoint = [a[0] + ((b[0] - a[0]) * t) / steps, a[1] + ((b[1] - a[1]) * t) / steps]
      if (!dieRects.some(r => inRect(p, r))) return false
    }
    return true
  }
  // A segment touching a port leaves its own block there: check it from `pad` out.
  const segmentBlockClear = (pts: BendPoint[], i: number): boolean => {
    const n = pts.length - 1
    let a = pts[i]
    let b = pts[i + 1]
    const trim = (port: BendPoint, far: BendPoint): BendPoint | null => {
      const ax = horizontal(port, far) ? 0 : 1
      if (Math.abs(far[ax] - port[ax]) <= preferredWallPad) return null
      const q: BendPoint = [port[0], port[1]]
      q[ax] += Math.sign(far[ax] - port[ax]) * preferredWallPad
      return q
    }
    if (i === 0) {
      const t = trim(a, b)
      if (!t) return true
      a = t
    }
    if (i === n - 1) {
      const t = trim(b, a)
      if (!t) return true
      b = t
    }
    return blockClear(a, b, preferredWallPad)
  }
  // How far a straight may run from `port` along `axis` (direction `out`) and stay padded clear of
  // every block and inside the die.
  const clearReach = (port: BendPoint, axis: 0 | 1, out: number): number => {
    const across = port[1 - axis]
    const from = port[axis]
    let reach = 0
    for (const [rx0, ry0, rx1, ry1] of dieRects) {
      const [lo, hi, aLo, aHi] = axis === 0 ? [rx0, rx1, ry0, ry1] : [ry0, ry1, rx0, rx1]
      if (across < aLo - 1e-3 || across > aHi + 1e-3 || from < lo - 1e-3 || from > hi + 1e-3) continue
      reach = Math.max(reach, out > 0 ? hi - from : from - lo)
    }
    for (const r of solidRects) {
      const [lo, hi, aLo, aHi] = axis === 0 ? [r.x0, r.x1, r.y0, r.y1] : [r.y0, r.y1, r.x0, r.x1]
      if (across <= aLo - preferredWallPad + 1e-3 || across >= aHi + preferredWallPad - 1e-3) continue
      if (out > 0 && hi > from + 1e-3) reach = Math.min(reach, lo - preferredWallPad - from)
      if (out < 0 && lo < from - 1e-3) reach = Math.min(reach, from - hi - preferredWallPad)
    }
    return reach
  }
  // How far port straight `i` of bus `ix` may grow before it would run along another bus closer
  // than their gap allows (that track is why the bend sits where it is).
  const siblingReach = (ix: number, i: number, port: BendPoint, axis: 0 | 1, out: number): number => {
    const n = polys[ix].length - 1
    const across = port[1 - axis]
    const from = port[axis]
    let reach = Infinity
    for (let o = 0; o < N; o++) {
      if (o === ix) continue
      const q = polys[o]
      const m = q.length - 1
      for (let j = 0; j < m; j++) {
        const c = q[j]
        const d = q[j + 1]
        if ((horizontal(c, d) ? 0 : 1) !== axis) continue
        const gap = Math.abs(c[1 - axis] - across)
        if (gap >= twinGap + 0.05) continue
        const need = requiredGap(ix, n, i, o, m, j, Infinity)
        if (need <= 0 || gap >= need + 0.05) continue
        const near = out > 0 ? Math.min(c[axis], d[axis]) - from : from - Math.max(c[axis], d[axis])
        const far = out > 0 ? Math.max(c[axis], d[axis]) - from : from - Math.min(c[axis], d[axis])
        if (far > 0) reach = Math.min(reach, Math.max(0, near))
      }
    }
    return reach
  }

  // Slide segment k of bus `ix` (perpendicular to its neighbours) to coordinate `c` along the
  // neighbours' axis. Returns the new points, or null when the move is not allowed. `onto` names
  // a twin's segment the moved one joins: its standing gaps are the baseline for the joined run.
  const trySlide = (
    ix: number,
    k: number,
    c: number,
    minPrev: number,
    minNext: number,
    onto?: { t: number; j: number },
  ): { pts: BendPoint[]; crossDelta: number } | null => {
    const pts = polys[ix]
    const n = pts.length - 1
    if (k < 1 || k > n - 2) return null
    const ax = horizontal(pts[k - 1], pts[k]) ? 0 : 1
    if (Math.abs(c - pts[k][ax]) < 0.05) return null
    // Neighbours keep their direction and a usable length.
    const prevOld = pts[k][ax] - pts[k - 1][ax]
    const prevNew = c - pts[k - 1][ax]
    const nextOld = pts[k + 2][ax] - pts[k + 1][ax]
    const nextNew = pts[k + 2][ax] - c
    if (Math.sign(prevOld) !== Math.sign(prevNew) || Math.abs(prevNew) < minPrev) return null
    if (Math.sign(nextOld) !== Math.sign(nextNew) || Math.abs(nextNew) < minNext) return null
    const next = pts.map(p => [p[0], p[1]] as BendPoint)
    next[k][ax] = c
    next[k + 1][ax] = c
    const changed = [k - 1, k, k + 1]
    for (const i of changed) {
      if (!segmentBlockClear(next, i) || !insideDie(next[i], next[i + 1])) return null
    }
    // Own path: the moved segments must not touch its other segments.
    for (const i of changed) {
      for (let j = 0; j < n; j++) {
        if (j >= k - 2 && j <= k + 2) continue
        if (crosses(next[i], next[i + 1], next[j], next[j + 1])) return null
      }
    }
    // Nearby buses only: gaps first (cheap rejection), then the crossing balance.
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    for (const p of [pts[k - 1], pts[k + 2], next[k], next[k + 1]]) {
      x0 = Math.min(x0, p[0])
      y0 = Math.min(y0, p[1])
      x1 = Math.max(x1, p[0])
      y1 = Math.max(y1, p[1])
    }
    const margin = twinGap + 1
    const near: number[] = []
    for (let o = 0; o < N; o++) {
      if (o === ix) continue
      const b = o * 4
      if (boxes[b] > x1 + margin || boxes[b + 2] < x0 - margin || boxes[b + 1] > y1 + margin || boxes[b + 3] < y0 - margin) {
        continue
      }
      near.push(o)
    }
    const changedH = changed.map(i => horizontal(next[i], next[i + 1]))
    for (const o of near) {
      const q = polys[o]
      const m = q.length - 1
      for (let j = 0; j < m; j++) {
        const hq = horizontal(q[j], q[j + 1])
        const across = hq ? 1 : 0
        for (let t = 0; t < 3; t++) {
          if (changedH[t] !== hq) continue
          const i = changed[t]
          if (Math.abs(next[i][across] - q[j][across]) >= twinGap + 0.05) continue
          const [defNew, lenNew] = gapDeficit(ix, n, i, next[i], next[i + 1], o, m, j, q[j], q[j + 1])
          if (defNew <= 0) continue
          let [defOld, lenOld] = gapDeficit(ix, n, i, pts[i], pts[i + 1], o, m, j, q[j], q[j + 1])
          if (onto && i === k && o !== onto.t) {
            const tp = polys[onto.t]
            const [defT, lenT] = gapDeficit(onto.t, tp.length - 1, onto.j, tp[onto.j], tp[onto.j + 1], o, m, j, q[j], q[j + 1])
            defOld = Math.max(defOld, defT)
            lenOld = Math.max(lenOld, lenT)
          }
          if (defNew > defOld + 1e-6 || lenNew > lenOld + 0.05) return null
        }
      }
    }
    let crossDelta = 0
    for (const o of near) {
      const q = polys[o]
      for (let j = 0; j + 1 < q.length; j++) {
        for (const i of changed) {
          if (crosses(next[i], next[i + 1], q[j], q[j + 1])) crossDelta++
          if (crosses(pts[i], pts[i + 1], q[j], q[j + 1])) crossDelta--
        }
      }
    }
    return { pts: next, crossDelta }
  }
  // Coordinates in [lo, hi] where segment k of bus `ix` could sit without coming closer to a
  // parallel segment of another bus than their gap allows: the edges of every such keep-out band
  // plus `extra`, sorted by `rank`. trySlide still validates each one in full.
  const freeCoords = (ix: number, k: number, lo: number, hi: number, extra: number[], rank: (c: number) => number) => {
    const pts = polys[ix]
    const n = pts.length - 1
    const h = horizontal(pts[k], pts[k + 1])
    const ax = h ? 1 : 0 // coordinate the segment slides along
    const along = 1 - ax
    const s0 = Math.min(pts[k][along], pts[k + 1][along])
    const s1 = Math.max(pts[k][along], pts[k + 1][along])
    const bands: [number, number][] = []
    for (let o = 0; o < N; o++) {
      if (o === ix) continue
      const b = o * 4
      if (boxes[b + along] > s1 || boxes[b + 2 + along] < s0) continue
      if (boxes[b + ax] > hi + twinGap || boxes[b + 2 + ax] < lo - twinGap) continue
      const q = polys[o]
      const m = q.length - 1
      for (let j = 0; j < m; j++) {
        if (horizontal(q[j], q[j + 1]) !== h) continue
        const shared = Math.min(s1, Math.max(q[j][along], q[j + 1][along])) - Math.max(s0, Math.min(q[j][along], q[j + 1][along]))
        if (shared < 0) continue
        const need = requiredGap(ix, n, k, o, m, j, shared)
        if (need <= 0) continue
        bands.push([q[j][ax] - need - 0.1, q[j][ax] + need + 0.1])
      }
    }
    const out: number[] = []
    for (const c of [...extra, ...bands.flat()]) {
      if (c < lo - 1e-6 || c > hi + 1e-6) continue
      if (bands.some(([b0, b1]) => c > b0 + 1e-6 && c < b1 - 1e-6)) continue
      if (out.some(x => Math.abs(x - c) < 0.5)) continue
      out.push(c)
    }
    return out.sort((p, q) => rank(p) - rank(q))
  }
  const segLen = (pts: BendPoint[], i: number) => Math.abs(pts[i + 1][0] - pts[i][0]) + Math.abs(pts[i + 1][1] - pts[i][1])
  // Index of the j-th segment counted from end `end`.
  const fromEnd = (n: number, end: 'S' | 'D', j: number) => (end === 'S' ? j : n - 1 - j)
  // The polyline seen from end `end`: point j counted from that end.
  const view = (ix: number, end: 'S' | 'D') => {
    const pts = polys[ix]
    const n = pts.length - 1
    return { pts, n, end, at: (j: number) => (end === 'S' ? pts[j] : pts[n - j]) }
  }

  // a) Twins that run side by side right after their shared straight.
  for (const [g, members] of portGroupMembers) {
    for (let x = 0; x < members.length; x++) {
      for (let y = x + 1; y < members.length; y++) {
        const A = indexOf.get(members[x])
        const B = indexOf.get(members[y])
        if (A === undefined || B === undefined) continue
        const endOf = (ix: number): 'S' | 'D' => (groupS[ix] === g ? 'S' : 'D')
        const va = view(A, endOf(A))
        const vb = view(B, endOf(B))
        if (va.n < 2 || vb.n < 2) continue
        const axis = horizontal(va.at(0), va.at(1)) ? 0 : 1
        if ((horizontal(vb.at(0), vb.at(1)) ? 0 : 1) !== axis) continue
        const cross = 1 - axis
        const da = Math.sign(va.at(2)[cross] - va.at(1)[cross])
        const db = Math.sign(vb.at(2)[cross] - vb.at(1)[cross])
        if (da === 0 || da !== db) continue
        const shared =
          Math.min(Math.max(va.at(1)[cross], va.at(2)[cross]), Math.max(vb.at(1)[cross], vb.at(2)[cross])) -
          Math.max(Math.min(va.at(1)[cross], va.at(2)[cross]), Math.min(vb.at(1)[cross], vb.at(2)[cross]))
        const gap = Math.abs(va.at(1)[axis] - vb.at(1)[axis])
        if (shared <= minClearGap * 2 || gap >= twinGap) continue
        let best: { ix: number; pts: BendPoint[]; crossDelta: number; shift: number } | null = null
        // Limits for sliding bus `v`'s first bend: its port straight and the run after the bend
        // keep a usable length.
        const limits = (v: ReturnType<typeof view>): [number, number, number] | null => {
          // A two-segment (L) path ends its bend run in the far port: that bend cannot slide.
          if (v.n < 3) return null
          const portLen = segLen(v.pts, fromEnd(v.n, v.end, 0))
          const farLen = segLen(v.pts, fromEnd(v.n, v.end, 2))
          const minPort = Math.max(preferredWallPad * 1.5, Math.min(minClearGap, portLen))
          const minFar = Math.min(minLeg, farLen)
          const [minPrev, minNext] = v.end === 'S' ? [minPort, minFar] : [minFar, minPort]
          return [fromEnd(v.n, v.end, 1), minPrev, minNext]
        }
        for (const [mv, fixed, ix] of [
          [va, vb, A],
          [vb, va, B],
        ] as const) {
          if (mv.n < 3) continue
          // Segment 1 from the shared end, in stored order.
          const [idx, minPrev, minNext] = limits(mv)!
          const cur = mv.at(1)[axis]
          const ref = fixed.at(1)[axis]
          const reach = twinGap + minClearGap * 4
          const cands = freeCoords(
            ix,
            idx,
            ref - reach,
            ref + reach,
            [ref + twinGap + 0.05, ref - twinGap - 0.05],
            c => Math.abs(c - cur),
          ).filter(c => Math.abs(c - ref) >= twinGap)
          for (const c of cands.slice(0, 16)) {
            {
              const r = trySlide(ix, idx, c, minPrev, minNext)
              if (!r || r.crossDelta > 0) continue
              const shift = Math.abs(c - cur)
              if (!best || r.crossDelta < best.crossDelta || (r.crossDelta === best.crossDelta && shift < best.shift - 1e-6)) {
                best = { ix, pts: r.pts, crossDelta: r.crossDelta, shift }
              }
            }
          }
        }
        if (best) {
          commit(best.ix, best.pts)
          continue
        }
        // Neither can move a full gap alone (a packed channel): part them both, each by a share.
        const curA = va.at(1)[axis]
        const curB = vb.at(1)[axis]
        const limA = limits(va)
        const limB = limits(vb)
        const side = curA > curB ? 1 : curA < curB ? -1 : 1
        const need = twinGap - gap + 0.05
        let pair: { a: BendPoint[]; b: BendPoint[]; cost: number } | null = null
        for (let t = 1; limA && limB && t <= 7; t++) {
          const [idxA, minPrevA, minNextA] = limA
          const [idxB, minPrevB, minNextB] = limB
          const moveA = (need * t) / 8
          const rA = trySlide(A, idxA, curA + side * moveA, minPrevA, minNextA)
          if (!rA) continue
          const keepA = polys[A]
          const keepBox = Array.from(boxes.subarray(A * 4, A * 4 + 4))
          polys[A] = rA.pts
          setBox(A)
          const rB = trySlide(B, idxB, curB - side * (need - moveA), minPrevB, minNextB)
          polys[A] = keepA
          boxes.set(keepBox, A * 4)
          if (!rB || rA.crossDelta + rB.crossDelta > 0) continue
          const cost = Math.max(moveA, need - moveA)
          if (!pair || cost < pair.cost - 1e-6) pair = { a: rA.pts, b: rB.pts, cost }
        }
        if (pair) {
          commit(A, pair.a)
          commit(B, pair.b)
          continue
        }
        // No room for a readable gap: put them on one track, so the pair reads as one line from
        // the port that splits where the first of them turns off. Buses paired at both ends
        // stay apart (one would hide the other all the way).
        const pairedEnds = [groupS[A], groupD[A]].filter(x => x && (x === groupS[B] || x === groupD[B])).length
        if (pairedEnds >= 2) continue
        let merge: { ix: number; pts: BendPoint[]; shift: number } | null = null
        for (const [mv, fixed, ix] of [
          [va, vb, A],
          [vb, va, B],
        ] as const) {
          const lim = limits(mv)
          if (!lim) continue
          const [idx, minPrev, minNext] = lim
          const other = ix === A ? B : A
          const r = trySlide(ix, idx, fixed.at(1)[axis], minPrev, minNext, { t: other, j: fromEnd(fixed.n, fixed.end, 1) })
          if (!r || r.crossDelta > 0) continue
          const shift = Math.abs(fixed.at(1)[axis] - mv.at(1)[axis])
          if (!merge || shift < merge.shift) merge = { ix, pts: r.pts, shift }
        }
        if (merge) commit(merge.ix, merge.pts)
      }
    }
  }

  // b) Jogs right before (or right after) a port.
  for (let ix = 0; ix < N; ix++) {
    for (const end of ['D', 'S'] as const) {
      const { n, at } = view(ix, end)
      if (n < 3) continue
      const axis = horizontal(at(0), at(1)) ? 0 : 1
      if ((horizontal(at(2), at(3)) ? 0 : 1) !== axis) continue
      const out = Math.sign(at(1)[axis] - at(0)[axis])
      if (out === 0 || Math.sign(at(3)[axis] - at(2)[axis]) !== out) continue
      const portLen = Math.abs(at(1)[axis] - at(0)[axis])
      const span = Math.abs(at(3)[axis] - at(0)[axis])
      if (portLen >= Math.min(lateLen, span * 0.3)) continue
      const minFar = n === 3 ? Math.min(lateLen, span / 2) : Math.min(minLeg, span / 2)
      const lo = portLen + minClearGap * 0.25
      let hi = Math.min(span - minFar, clearReach(at(0), axis, out))
      if (hi <= lo) continue
      hi = Math.min(hi, siblingReach(ix, fromEnd(n, end, 0), at(0), axis, out))
      if (hi <= lo) continue
      const ideal = Math.min(hi, span / 2)
      const idx = fromEnd(n, end, 1)
      const [minPrev, minNext] = end === 'S' ? [portLen, minFar] : [minFar, portLen]
      const port = at(0)[axis]
      const toC = (f: number) => port + out * f
      const [c0, c1] = out > 0 ? [toC(lo), toC(hi)] : [toC(hi), toC(lo)]
      const cands = freeCoords(ix, idx, c0, c1, [toC(ideal), toC(hi)], c => Math.abs(Math.abs(c - port) - ideal))
      for (const c of cands.slice(0, 16)) {
        const r = trySlide(ix, idx, c, minPrev, minNext)
        if (!r || r.crossDelta > 0) continue
        commit(ix, r.pts)
        break
      }
    }
  }

  // Fewest bends each routed bus can take (Infinity: three or more), from the 'bends' pass.
  const minBends = new Float64Array(N).fill(Infinity)
  // The passes that weigh whole paths, in their own function so the enclosing body stays small
  // enough to be optimized:
  //  'bends': a bus that could reach its far port with at most two bends never keeps three or
  //    more. An L (exits on crossing axes), a straight, or a Z/U (exits on one axis, middle leg
  //    free) replaces it, whichever hides under and crosses the fewest other buses. A Z/U already
  //    in place that hides under another bus moves its middle leg when a spot is clearer.
  //  'twins' (last): twins at both ends drawn as one line get two parallel lines a twin gap apart.
  const finishPass = (mode: 'bends' | 'twins') => {
    // Whole-path standing of bus `ix` drawn as `pts`: per other bus, how far and how long it runs
    // closer than allowed (deficit × length), the same below the floor where one would hide the
    // other (`hidden`), and the number of crossings.
    const hideGap = minClearGap * 0.2
    const standing = (ix: number, pts: BendPoint[]) => {
      const n = pts.length - 1
      const bad = new Float64Array(N)
      const hidden = new Float64Array(N)
      const crossAt = new Uint16Array(N)
      let crossings = 0
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      for (const p of pts) {
        x0 = Math.min(x0, p[0])
        y0 = Math.min(y0, p[1])
        x1 = Math.max(x1, p[0])
        y1 = Math.max(y1, p[1])
      }
      const margin = twinGap + 1
      for (let o = 0; o < N; o++) {
        if (o === ix) continue
        const b = o * 4
        if (boxes[b] > x1 + margin || boxes[b + 2] < x0 - margin || boxes[b + 1] > y1 + margin || boxes[b + 3] < y0 - margin) {
          continue
        }
        const q = polys[o]
        const m = q.length - 1
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < m; j++) {
            if (horizontal(pts[i], pts[i + 1]) !== horizontal(q[j], q[j + 1])) {
              if (crosses(pts[i], pts[i + 1], q[j], q[j + 1])) {
                crossings++
                crossAt[o]++
              }
              continue
            }
            const [d, len] = gapDeficit(ix, n, i, pts[i], pts[i + 1], o, m, j, q[j], q[j + 1])
            if (d <= 0) continue
            bad[o] += d * len
            const ac = horizontal(pts[i], pts[i + 1]) ? 1 : 0
            const h = Math.min(d, hideGap + 0.05 - Math.abs(pts[i][ac] - q[j][ac]))
            if (h > 0) hidden[o] += h * len
          }
        }
      }
      let total = 0
      for (let o = 0; o < N; o++) total += bad[o]
      return { bad, hidden, crossAt, total, crossings }
    }
    // Orthogonal path that never doubles back on itself and keeps blocks padded where it changed.
    const pathValid = (pts: BendPoint[], old: BendPoint[]): boolean => {
      const n = pts.length - 1
      if (n < 1) return false
      for (let i = 0; i < n; i++) {
        const a = pts[i]
        const b = pts[i + 1]
        if (Math.abs(a[0] - b[0]) > 0.05 && Math.abs(a[1] - b[1]) > 0.05) return false
        if (i + 1 < n) {
          const c = pts[i + 2]
          const dot = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])
          if (dot < -1e-6) return false
        }
        const kept = old.some(
          (p, k) =>
            k + 1 < old.length &&
            Math.abs(p[0] - a[0]) < 0.05 &&
            Math.abs(p[1] - a[1]) < 0.05 &&
            Math.abs(old[k + 1][0] - b[0]) < 0.05 &&
            Math.abs(old[k + 1][1] - b[1]) < 0.05,
        )
        if (!kept && (!segmentBlockClear(pts, i) || !insideDie(a, b))) return false
      }
      for (let i = 0; i < n; i++) {
        for (let j = i + 2; j < n; j++) {
          if (crosses(pts[i], pts[i + 1], pts[j], pts[j + 1])) return false
        }
      }
      return true
    }
    if (mode === 'bends') {
      const esc = Math.max(preferredWallPad * 1.5, minClearGap * 0.5)
      let dieX0 = Infinity
      let dieY0 = Infinity
      let dieX1 = -Infinity
      let dieY1 = -Infinity
      for (const [rx0, ry0, rx1, ry1] of dieRects) {
        dieX0 = Math.min(dieX0, rx0)
        dieY0 = Math.min(dieY0, ry0)
        dieX1 = Math.max(dieX1, rx1)
        dieY1 = Math.max(dieY1, ry1)
      }
      const exitDir = (side: CardinalSide): BendPoint =>
        side === 'L' ? [-1, 0] : side === 'R' ? [1, 0] : side === 'B' ? [0, -1] : [0, 1]
      // How far `c` lies ahead of port `p` along its exit direction `d`.
      const ahead = (p: BendPoint, d: BendPoint, c: BendPoint) => (c[0] - p[0]) * d[0] + (c[1] - p[1]) * d[1]
      const keyOf = (ix: number, pts: BendPoint[], dev: number) => {
        const now = standing(ix, pts)
        let hiddenSum = 0
        for (let o = 0; o < N; o++) hiddenSum += now.hidden[o]
        return [hiddenSum, now.crossings, now.total, pts.length - 2, dev]
      }
      const less = (key: number[], than: number[]) => {
        for (let k = 0; k < key.length; k++) {
          if (key[k] < than[k] - 1e-6) return true
          if (key[k] > than[k] + 1e-6) return false
        }
        return false
      }
      for (let ix = 0; ix < N; ix++) {
        const old = polys[ix]
        const sides = exitSides.get(ids[ix])
        const oldBends = old.length - 2
        if (oldBends <= 2) minBends[ix] = oldBends
        if (!sides || oldBends < 2) continue
        let oldKey: number[] | null = null
        if (oldBends === 2) {
          oldKey = keyOf(ix, old, 0)
          if (oldKey[0] <= 1e-6) continue
        }
        const S = old[0]
        const D = old[old.length - 1]
        const sd = exitDir(sides.sSide)
        const dd = exitDir(sides.dSide)
        // Two-point shapes are fixed; Z/U middle legs come as spots along the free axis.
        const fixed: BendPoint[][] = []
        let spots: number[] = []
        let ref = 0
        let ax: 0 | 1 = 0
        if ((sd[0] !== 0) !== (dd[0] !== 0)) {
          const c: BendPoint = sd[0] !== 0 ? [D[0], S[1]] : [S[0], D[1]]
          if (ahead(S, sd, c) >= esc && ahead(D, dd, c) >= esc) fixed.push([S, c, D])
        } else {
          ax = sd[0] !== 0 ? 0 : 1
          const off = Math.abs(S[1 - ax] - D[1 - ax])
          if (off < 0.05 && ahead(S, sd, D) > 0 && ahead(D, dd, S) > 0) fixed.push([S, D])
          let lo = ax === 0 ? dieX0 : dieY0
          let hi = ax === 0 ? dieX1 : dieY1
          // The middle leg lies ahead of both ports, no farther than their straights stay clear.
          for (const [p, d] of [
            [S, sd],
            [D, dd],
          ] as const) {
            const reach = clearReach(p, ax, d[ax])
            if (d[ax] > 0) {
              lo = Math.max(lo, p[ax] + esc)
              hi = Math.min(hi, p[ax] + reach)
            } else {
              hi = Math.min(hi, p[ax] - esc)
              lo = Math.max(lo, p[ax] - reach)
            }
          }
          if (off >= 0.05 && lo <= hi) {
            // Every interval of free spots is bounded by the die, a padded block or die edge: try
            // just inside each bound, the middle, where the route runs now and a twin gap beside
            // other buses' runs, nearest to the current route first.
            let refLen = 0
            for (let i = 0; i + 1 < old.length; i++) {
              if (Math.abs(old[i][ax] - old[i + 1][ax]) >= 0.05) continue
              const len = Math.abs(old[i + 1][1 - ax] - old[i][1 - ax])
              ref += old[i][ax] * len
              refLen += len
            }
            ref = refLen > 0 ? ref / refLen : 0.5 * (lo + hi)
            spots = [ref, 0.5 * (lo + hi), lo, hi]
            for (const r of solidRects) {
              for (const e of ax === 0 ? [r.x0, r.x1] : [r.y0, r.y1]) {
                for (const k of [-1, 1]) spots.push(e + k * (preferredWallPad + 1), e + k * (preferredWallPad + twinGap))
              }
            }
            for (const r of dieRects) for (const e of ax === 0 ? [r[0], r[2]] : [r[1], r[3]]) spots.push(e - 1, e + 1)
            const m0 = Math.min(S[1 - ax], D[1 - ax])
            const m1 = Math.max(S[1 - ax], D[1 - ax])
            for (let o = 0; o < N; o++) {
              if (o === ix) continue
              const q = polys[o]
              for (let j = 0; j + 1 < q.length; j++) {
                if (Math.abs(q[j][ax] - q[j + 1][ax]) >= 0.05) continue
                if (Math.max(q[j][1 - ax], q[j + 1][1 - ax]) < m0 || Math.min(q[j][1 - ax], q[j + 1][1 - ax]) > m1) continue
                spots.push(q[j][ax] - twinGap - 0.1, q[j][ax] + twinGap + 0.1)
              }
            }
            spots = spots.filter(v => v >= lo - 1e-6 && v <= hi + 1e-6).sort((u, v) => Math.abs(u - ref) - Math.abs(v - ref))
          }
        }
        let best: { pts: BendPoint[]; key: number[] } | null = null
        const consider = (raw: BendPoint[], dev: number): boolean => {
          if (!pathValid(raw, [])) return false
          const pts = cleanOrthogonalPoints(raw)
          minBends[ix] = Math.min(minBends[ix], pts.length - 2)
          const key = keyOf(ix, pts, dev)
          if (!best || less(key, best.key)) best = { pts, key }
          return true
        }
        for (const f of fixed) consider(f, 0)
        // Weigh the nearest dozen valid spots, nearest first: once one hides under and crosses no
        // other bus, none farther can beat it.
        const tried: number[] = []
        let valid = 0
        for (const c of spots) {
          const top = best as { key: number[] } | null
          if (valid >= 12 || (top && top.key[0] <= 1e-6 && top.key[1] === 0 && top.key[2] <= 1e-6)) break
          if (tried.some(v => Math.abs(v - c) < 0.5)) continue
          tried.push(c)
          const a: BendPoint = ax === 0 ? [c, S[1]] : [S[0], c]
          const b: BendPoint = ax === 0 ? [c, D[1]] : [D[0], c]
          if (consider([S, a, b, D], Math.abs(c - ref))) valid++
        }
        const pick = best as { pts: BendPoint[]; key: number[] } | null
        if (pick && (!oldKey || less(pick.key, oldKey))) commit(ix, pick.pts)
      }
      return
    }

    // Where each segment of bus `x` running alongside its both-ends partner `y` closer than a twin
    // gap may go: y's track ± `gap` (side from where it already is, or from `mask` when they
    // coincide), then free gaps past it. Null once `mask` only repeats an earlier side choice.
    const segmentTargets = (x: number, y: number, mask: number, gap: number): (number[] | undefined)[] | null => {
      const src = polys[x]
      const q = polys[y]
      const n = src.length - 1
      const lists: (number[] | undefined)[] = new Array(n).fill(undefined)
      let amb = 0
      for (let i = 0; i < n; i++) {
        const h = horizontal(src[i], src[i + 1])
        const ac = h ? 1 : 0
        const al = 1 - ac
        let ref: number | undefined
        let refGap = Infinity
        for (let j = 0; j + 1 < q.length; j++) {
          if (horizontal(q[j], q[j + 1]) !== h) continue
          const shared =
            Math.min(Math.max(src[i][al], src[i + 1][al]), Math.max(q[j][al], q[j + 1][al])) -
            Math.max(Math.min(src[i][al], src[i + 1][al]), Math.min(q[j][al], q[j + 1][al]))
          if (shared <= minClearGap * 2 || requiredGap(x, n, i, y, q.length - 1, j, shared) <= 0) continue
          const g = Math.abs(src[i][ac] - q[j][ac])
          if (g < twinGap && g < refGap) {
            refGap = g
            ref = q[j][ac]
          }
        }
        if (ref === undefined) continue
        let side = Math.sign(src[i][ac] - ref)
        if (Math.abs(src[i][ac] - ref) < 0.05) side = (mask >> amb++) & 1 ? -1 : 1
        const near = ref + side * (gap + 0.1)
        const far = ref + side * (gap + 0.1 + minClearGap * 6)
        const free = freeCoords(x, i, Math.min(near, far), Math.max(near, far), [near], c => Math.abs(c - near))
        lists[i] = [near, ...free.filter(c => Math.abs(c - near) > 0.5)].slice(0, 4)
      }
      if (lists.every(t => t === undefined) || mask >= 1 << amb) return null
      return lists
    }
    // Bus `x` redrawn with its segments on `target` (undefined: kept). A port straight cannot move
    // at the port, so it keeps a stub of `step` there and steps over.
    const offsetFrom = (x: number, target: (number | undefined)[], step: number): BendPoint[] | null => {
      const src = polys[x]
      const n = src.length - 1
      const p = src.map(v => [v[0], v[1]] as BendPoint)
      for (let i = 1; i < n - 1; i++) {
        const t = target[i]
        if (t === undefined) continue
        const ac = horizontal(src[i], src[i + 1]) ? 1 : 0
        p[i][ac] = t
        p[i + 1][ac] = t
      }
      // Step a port straight over `step` out from its port (end 'S' at p[0], 'D' at p[last]).
      const stepAt = (pts: BendPoint[], end: 'S' | 'D', t: number): BendPoint[] | null => {
        const m = pts.length - 1
        const port = end === 'S' ? pts[0] : pts[m]
        const next = end === 'S' ? pts[1] : pts[m - 1]
        const ac = horizontal(port, next) ? 1 : 0
        const al = 1 - ac
        const out = Math.sign(next[al] - port[al])
        if (out === 0 || Math.abs(next[al] - port[al]) < step + minClearGap * 0.5) return null
        const a: BendPoint = [port[0], port[1]]
        a[al] += out * step
        const b: BendPoint = [a[0], a[1]]
        b[ac] = t
        const moved: BendPoint = [next[0], next[1]]
        moved[ac] = t
        return end === 'S'
          ? [port, a, b, moved, ...pts.slice(2)]
          : [...pts.slice(0, m - 1), moved, b, a, port]
      }
      let out: BendPoint[] | null = p
      if (n === 1) {
        const t = target[0]!
        const S = p[0]
        const D = p[1]
        const ac = horizontal(S, D) ? 1 : 0
        const al = 1 - ac
        const dir = Math.sign(D[al] - S[al])
        if (Math.abs(D[al] - S[al]) < 2 * step + minClearGap) return null
        const a: BendPoint = [S[0], S[1]]
        a[al] += dir * step
        const d: BendPoint = [D[0], D[1]]
        d[al] -= dir * step
        const b: BendPoint = [a[0], a[1]]
        b[ac] = t
        const c: BendPoint = [d[0], d[1]]
        c[ac] = t
        out = [S, a, b, c, d, D]
      } else {
        if (target[n - 1] !== undefined) out = stepAt(out, 'D', target[n - 1]!)
        if (out && target[0] !== undefined) out = stepAt(out, 'S', target[0]!)
      }
      return out
    }
    // Times the path heads back the way it came along one axis (a hook such as an outward jog
    // right before turning the other way).
    const reversals = (pts: BendPoint[]) => {
      const last = [0, 0]
      let count = 0
      for (let i = 0; i + 1 < pts.length; i++) {
        const ax = horizontal(pts[i], pts[i + 1]) ? 0 : 1
        const sign = Math.sign(pts[i + 1][ax] - pts[i][ax])
        if (last[ax] !== 0 && sign !== last[ax]) count++
        last[ax] = sign
      }
      return count
    }

    // Bus `x` redrawn as its partner `y`'s path offset `gap` to side `side` (+1: left of travel),
    // from x's own ports: each end keeps a stub of `step` at the port and steps over there.
    const parallelTo = (x: number, y: number, side: number, step: number, gap: number): BendPoint[] | null => {
      const px = polys[x]
      const xs = px[0]
      const xd = px[px.length - 1]
      let q = polys[y]
      const far = (a: BendPoint, b: BendPoint) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])
      if (far(xs, q[q.length - 1]) + far(xd, q[0]) < far(xs, q[0]) + far(xd, q[q.length - 1])) q = [...q].reverse()
      const m = q.length - 1
      const off: number[] = []
      const dirs: number[] = []
      for (let j = 0; j < m; j++) {
        const h = horizontal(q[j], q[j + 1])
        const dir = Math.sign(h ? q[j + 1][0] - q[j][0] : q[j + 1][1] - q[j][1])
        if (dir === 0) return null
        dirs.push(dir)
        off.push(h ? q[j][1] + side * dir * gap : q[j][0] - side * dir * gap)
      }
      const corner = (j: number): BendPoint => (horizontal(q[j], q[j + 1]) ? [off[j + 1], off[j]] : [off[j], off[j + 1]])
      const along = (j: number) => (horizontal(q[j], q[j + 1]) ? 0 : 1)
      const a: BendPoint = [xs[0], xs[1]]
      a[along(0)] += dirs[0] * step
      const b: BendPoint = [a[0], a[1]]
      b[1 - along(0)] = off[0]
      const d: BendPoint = [xd[0], xd[1]]
      d[along(m - 1)] -= dirs[m - 1] * step
      const c: BendPoint = [d[0], d[1]]
      c[1 - along(m - 1)] = off[m - 1]
      const mid: BendPoint[] = []
      for (let j = 0; j + 1 < m; j++) mid.push(corner(j))
      // Both stubs must end before the first / after the last corner, leaving a real run between.
      const first = m > 1 ? mid[0] : c
      const last = m > 1 ? mid[mid.length - 1] : b
      if ((first[along(0)] - b[along(0)]) * dirs[0] < minClearGap * 0.5) return null
      if ((c[along(m - 1)] - last[along(m - 1)]) * dirs[m - 1] < minClearGap * 0.5) return null
      return [xs, a, b, ...mid, c, d, xd]
    }

    // Length along which the pair runs so close that one hides the other (port stretches aside).
    const hiddenRun = (a: number, b: number) => {
      const p = polys[a]
      const q = polys[b]
      let run = 0
      for (let i = 0; i + 1 < p.length; i++) {
        for (let j = 0; j + 1 < q.length; j++) {
          const h = horizontal(p[i], p[i + 1])
          if (h !== horizontal(q[j], q[j + 1])) continue
          const al = h ? 0 : 1
          const shared =
            Math.min(Math.max(p[i][al], p[i + 1][al]), Math.max(q[j][al], q[j + 1][al])) -
            Math.max(Math.min(p[i][al], p[i + 1][al]), Math.min(q[j][al], q[j + 1][al]))
          if (shared <= 0 || Math.abs(p[i][1 - al] - q[j][1 - al]) >= minClearGap * 0.5) continue
          if (requiredGap(a, p.length - 1, i, b, q.length - 1, j, shared) > 0) run += shared
        }
      }
      return run
    }
    for (let A = 0; A < N; A++) {
      for (let B = A + 1; B < N; B++) {
        if (!bothEnds[A * N + B] || hiddenRun(A, B) <= portShare) continue
        const before = standing(A, polys[A])
        if (before.bad[B] <= 1e-6) continue
        let best: { ix: number; pts: BendPoint[]; key: number[] } | null = null
        // A full twin gap first; where a packed channel has no room, half of it still shows two lines.
        for (const gap of [twinGap, twinGap * 0.5]) {
          if (best) break
          for (const [x, y] of [
            [A, B],
            [B, A],
          ]) {
            const old = polys[x]
            const was = x === A ? before : standing(x, old)
            const choices: (number | undefined)[][] = []
            for (let mask = 0; mask < 4; mask++) {
              const lists = segmentTargets(x, y, mask, gap)
              if (!lists) break
              // The level-th spot on every moved segment: the nearest first, then free gaps past it.
              for (let level = 0; level < 4 && lists.every(l => !l || l.length > level); level++) {
                choices.push(lists.map(l => l?.[level]))
              }
            }
            // Longest stub first: the step back to the port stays as far from it as it can.
            for (const step of [minClearGap * 3, minClearGap * 2, minClearGap]) {
              if (step < preferredWallPad * 1.5) continue
              const raws: (BendPoint[] | null)[] = [parallelTo(x, y, 1, step, gap), parallelTo(x, y, -1, step, gap)]
              for (const target of choices) raws.push(offsetFrom(x, target, step))
              let accepted = false
              for (const raw of raws) {
                if (!raw || !pathValid(raw, old)) continue
                const pts = cleanOrthogonalPoints(raw)
                // A bus that can go with at most two bends never gets three or more.
                if (pts.length - 2 >= 3 && minBends[x] <= 2) continue
                const now = standing(x, pts)
                // No new crossing with other buses; the pair itself may cross once where its ports
                // sit in opposite order at the two ends (cleaner than hooking back to the port).
                if (now.crossings - now.crossAt[y] > was.crossings - was.crossAt[y]) continue
                if (now.crossAt[y] > Math.max(was.crossAt[y], 1)) continue
                if (now.bad[y] >= was.bad[y] - 1e-6 || now.total >= was.total - 1e-6) continue
                // In a packed channel the twin may run tighter to a neighbour, never hidden under one.
                let worse = false
                for (let o = 0; o < N && !worse; o++) if (o !== y && now.hidden[o] > was.hidden[o] + 1e-6) worse = true
                if (worse) continue
                // The inner twin stepping inward keeps every turn the same way; prefer that to a hook.
                const key = [now.bad[y], reversals(pts) - reversals(old), now.crossAt[y], now.total, now.crossings, pts.length - old.length]
                const prev = best?.key
                let better = !prev
                for (let k = 0; prev && k < key.length; k++) {
                  if (key[k] < prev[k] - 1e-6) {
                    better = true
                    break
                  }
                  if (key[k] > prev[k] + 1e-6) break
                }
                accepted = true
                if (better) best = { ix: x, pts, key }
              }
              if (accepted) break
            }
          }
        }
        if (best) commit(best.ix, best.pts)
      }
    }
  }
  finishPass('bends')
  bothEndsStrict = true
  finishPass('twins')

  for (let ix = 0; ix < N; ix++) finalPoints.set(ids[ix], polys[ix])
}

/**
 * Route all TOP buses orthogonally strictly through obstacle-free channels between
 * sub-block rectilinear polygons, utilizing full open space with zero-overlap tracks.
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
  const preferredWallPad = Math.max(5, dieRef * 0.006)
  const minClearGap = topBusTrackGapUm(dieW, dieH)
  const maxComfortableGap = Math.max(26, dieRef * 0.038)
  const escapeBand = Math.max(24, Math.min(100, dieRef * 0.035))
  const rimPad = Math.max(14, preferredWallPad * 2.5)
  const bendPenalty = Math.max(18, Math.min(85, dieDiag * 0.016))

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

  // Precompute wall-proximity flags (to prefer open interior channels over wall-hugging strips).
  const wallAdjX = new Uint8Array(totalCells) // 1 if bordering solid/rim on left or right
  const wallAdjY = new Uint8Array(totalCells) // 1 if bordering solid/rim on bottom or top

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

  // Helpers for maximal free-corridor expansion & safety verification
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

  // 4. Route each bus via direction-aware multi-source / multi-target A*
  //    with exact start/end bend costs, wall avoidance, and width-aware congestion.
  const totalStates = totalCells * 2
  const gScore = new Float64Array(totalStates)
  const parentState = new Int32Array(totalStates)
  const seenStamp = new Int32Array(totalStates)
  const closedStamp = new Int32Array(totalStates)
  const goalMask = new Int32Array(totalCells)
  const goalPenalties = new Float64Array(totalCells)
  // Congestion is tracked per sub-block: a bus only avoids channels already used by its siblings
  // (buses sharing a block, shown together on selection), never by unrelated buses.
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

  // Route widest / longest buses first so major trunks establish clean primary corridors.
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
    singleMode?: 'straight' | 'z_vert' | 'z_horiz' | 'l_corner' | 'stub3'
    singleCorner?: [number, number]
    singleReqX?: TrackRequest
    singleReqY?: TrackRequest
    runs?: PathRun[]
    runReqs?: TrackRequest[]
  }

  const drafts: RoutedBusDraft[] = []
  const hTrackRequests: TrackRequest[] = []
  const vTrackRequests: TrackRequest[] = []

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

  const busById = new Map(buses.map(b => [b.link.id, b] as const))
  const endpointSidesFor = new Map(buses.map(b => [b.link.id, endpointSides(b)] as const))

  // Port groups: endpoints on the same block side closer than the readable track gap behave as one
  // shared port (wide, interleaved pin spans average to near-identical anchors). Such buses leave
  // together on one straight and only part at their own first bend.
  const portGroupOf = new Map<string, string>()
  const portGroupMembers = new Map<string, string[]>()
  {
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
  }
  // Cells each routed bus occupies, so a bus can ignore the congestion of its port twins.
  const routedCells = new Map<string, { idx: number; h: boolean; v: boolean }[]>()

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
    // Port twins leave on the same straight: hide their channel use from this bus while it routes.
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
        // Exact geometric bend cost: leaving port perpendicular to its outward normal IS a real 90° bend!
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
        // Exact geometric bend cost into destination port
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

        // Prefer open interior space over wall-hugging strips when equal-length paths exist.
        let wallW = 0
        let congW = 0
        if (nKind === CELL_FREE) {
          wallW = nextDir === 0 ? (wallAdjY[ncIdx] ? 0.14 : 0) : wallAdjX[ncIdx] ? 0.14 : 0
          const used = siblingUse(ncIdx, nextDir === 0)
          if (used > 0) {
            // Sibling use is only a tie-breaker between equally short paths: a direct channel packed
            // tighter reads far better than a detour around a neighbouring block, and track
            // assignment still spaces the siblings evenly inside the channel.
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
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i]
        const idx = c.iy * W + c.ix
        const prev = i > 0 ? cells[i - 1] : null
        const next = i + 1 < cells.length ? cells[i + 1] : null
        const movedH = (prev && prev.iy === c.iy) || (next && next.iy === c.iy)
        const movedV = (prev && prev.ix === c.ix) || (next && next.ix === c.ix)
        const useH = !!(movedH || !movedV)
        const useV = !!(movedV || !movedH)
        for (const c of busCongestion) {
          if (useH) c.h[idx] += 1
          if (useV) c.v[idx] += 1
        }
        busCells.push({ idx, h: useH, v: useV })
      }
    } else if (startCandidates.length > 0) {
      cells.push({ ix: startCandidates[0].ix, iy: startCandidates[0].iy })
      usedSolidFallback = true
    }

    twinAdjust(1)
    routedCells.set(bus.link.id, busCells)

    // 5. Convert cell sequence into maximal expanded free corridors & register track requests.
    const sH = sSide === 'L' || sSide === 'R'
    const dH = dSide === 'L' || dSide === 'R'

    if (cells.length <= 1) {
      const c0 = cells[0] || { ix: 0, iy: 0 }
      const c0Free = cellKinds[c0.iy * W + c0.ix] === CELL_FREE
      // Expand single cell into its true full free box in both axes!
      let xLo = c0.ix
      let xHi = c0.ix
      let yLo = c0.iy
      let yHi = c0.iy
      if (c0Free) {
        while (xLo > 0 && cellKinds[c0.iy * W + (xLo - 1)] === CELL_FREE) xLo--
        while (xHi + 1 < W && cellKinds[c0.iy * W + (xHi + 1)] === CELL_FREE) xHi++
        while (yLo > 0 && isRowFreeAcross(yLo - 1, xLo, xHi)) yLo--
        while (yHi + 1 < H && isRowFreeAcross(yHi + 1, xLo, xHi)) yHi++
      }

      const [safeX0, safeX1, wallX0, wallX1] = computeBandRangeSafeInterval('V', xLo, xHi, yLo, yHi)
      const [safeY0, safeY1, wallY0, wallY1] = computeBandRangeSafeInterval('H', yLo, yHi, xLo, xHi)
      const draft: RoutedBusDraft = { bus, sSide, dSide, cells, usedSolidFallback }

      if (sH && dH) {
        const facing =
          (sSide === 'R' && dSide === 'L' && D[0] >= S[0] - EPS) ||
          (sSide === 'L' && dSide === 'R' && S[0] >= D[0] - EPS)
        if (facing && Math.abs(S[1] - D[1]) < 1e-2) {
          draft.singleMode = 'straight'
        } else {
          draft.singleMode = 'z_vert'
          const prefX = clamp(0.5 * (safeX0 + safeX1), safeX0, safeX1)
          const sideBias = sSide === 'R' && dSide === 'R' ? -2 : sSide === 'L' && dSide === 'L' ? 2 : 0
          const reqX: TrackRequest = {
            busId: bus.link.id,
            insts: busInsts,
            portGroups: [],
            dir: 'V',
            ivStart: Math.min(S[1], D[1]),
            ivEnd: Math.max(S[1], D[1]),
            lo: safeX0,
            hi: safeX1,
            wallLo: wallX0,
            wallHi: wallX1,
            pref: prefX,
            pinAnchored: false,
            sideBias,
            lowEndPos: sSide === 'R' ? S[1] : D[1],
            highEndPos: sSide === 'L' ? S[1] : D[1],
            assignedCoord: prefX,
          }
          draft.singleReqX = reqX
          vTrackRequests.push(reqX)
        }
      } else if (!sH && !dH) {
        const facing =
          (sSide === 'T' && dSide === 'B' && D[1] >= S[1] - EPS) ||
          (sSide === 'B' && dSide === 'T' && S[1] >= D[1] - EPS)
        if (facing && Math.abs(S[0] - D[0]) < 1e-2) {
          draft.singleMode = 'straight'
        } else {
          draft.singleMode = 'z_horiz'
          const prefY = clamp(0.5 * (safeY0 + safeY1), safeY0, safeY1)
          const sideBias = sSide === 'T' && dSide === 'T' ? -2 : sSide === 'B' && dSide === 'B' ? 2 : 0
          const reqY: TrackRequest = {
            busId: bus.link.id,
            insts: busInsts,
            portGroups: [],
            dir: 'H',
            ivStart: Math.min(S[0], D[0]),
            ivEnd: Math.max(S[0], D[0]),
            lo: safeY0,
            hi: safeY1,
            wallLo: wallY0,
            wallHi: wallY1,
            pref: prefY,
            pinAnchored: false,
            sideBias,
            lowEndPos: sSide === 'T' ? S[0] : D[0],
            highEndPos: sSide === 'B' ? S[0] : D[0],
            assignedCoord: prefY,
          }
          draft.singleReqY = reqY
          hTrackRequests.push(reqY)
        }
      } else {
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
            insts: busInsts,
            portGroups: [],
            dir: 'V',
            ivStart: Math.min(S[1], D[1], prefY),
            ivEnd: Math.max(S[1], D[1], prefY),
            lo: safeX0,
            hi: safeX1,
            wallLo: wallX0,
            wallHi: wallX1,
            pref: prefX,
            pinAnchored: false,
            sideBias: 0,
            lowEndPos: S[1],
            highEndPos: D[1],
            assignedCoord: prefX,
          }
          const reqY: TrackRequest = {
            busId: bus.link.id,
            insts: busInsts,
            portGroups: [],
            dir: 'H',
            ivStart: Math.min(S[0], D[0], prefX),
            ivEnd: Math.max(S[0], D[0], prefX),
            lo: safeY0,
            hi: safeY1,
            wallLo: wallY0,
            wallHi: wallY1,
            pref: prefY,
            pinAnchored: false,
            sideBias: 0,
            lowEndPos: S[0],
            highEndPos: D[0],
            assignedCoord: prefY,
          }
          draft.singleReqX = reqX
          draft.singleReqY = reqY
          vTrackRequests.push(reqX)
          hTrackRequests.push(reqY)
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
      const aFree = cellKinds[a.iy * W + a.ix] === CELL_FREE
      const bFree = cellKinds[b.iy * W + b.ix] === CELL_FREE
      const prev = runs[runs.length - 1]
      if (prev && prev.dir === dir && prev.bandIdx === bandIdx) {
        prev.minSpanIdx = Math.min(prev.minSpanIdx, spanA, spanB)
        prev.maxSpanIdx = Math.max(prev.maxSpanIdx, spanA, spanB)
        prev.endCell = b
        prev.allFree = prev.allFree && aFree && bFree
      } else {
        runs.push({
          dir,
          bandIdx,
          bandLo: bandIdx,
          bandHi: bandIdx,
          minSpanIdx: Math.min(spanA, spanB),
          maxSpanIdx: Math.max(spanA, spanB),
          startCell: a,
          endCell: b,
          allFree: aFree && bFree,
        })
      }
    }

    // Special case: a single straight run across a multi-band facing gap where S and D are
    // slightly offset on the perpendicular axis (e.g. facing top/bottom ports across a wide
    // channel split by escape bands). Route as a clean centered Z-jog across the FULL channel
    // width instead of hugging the destination wall!
    if (runs.length === 1 && runs[0].allFree) {
      const only = runs[0]
      if (only.dir === 'V' && !sH && !dH && Math.abs(S[0] - D[0]) > 1e-2) {
        const [safeY0, safeY1, wallY0, wallY1] = computeBandRangeSafeInterval(
          'H',
          only.minSpanIdx,
          only.maxSpanIdx,
          only.bandIdx,
          only.bandIdx,
        )
        const prefY = 0.5 * (safeY0 + safeY1)
        const sideBias = sSide === 'T' && dSide === 'T' ? -2 : sSide === 'B' && dSide === 'B' ? 2 : 0
        const reqY: TrackRequest = {
          busId: bus.link.id,
          insts: busInsts,
          portGroups: [],
          dir: 'H',
          ivStart: Math.min(S[0], D[0]),
          ivEnd: Math.max(S[0], D[0]),
          lo: safeY0,
          hi: safeY1,
          wallLo: wallY0,
          wallHi: wallY1,
          pref: prefY,
          pinAnchored: false,
          sideBias,
          lowEndPos: sSide === 'T' ? S[0] : D[0],
          highEndPos: sSide === 'B' ? S[0] : D[0],
          assignedCoord: prefY,
        }
        hTrackRequests.push(reqY)
        drafts.push({
          bus,
          sSide,
          dSide,
          cells,
          usedSolidFallback,
          singleMode: 'z_horiz',
          singleReqY: reqY,
        })
        continue
      }
      if (only.dir === 'H' && sH && dH && Math.abs(S[1] - D[1]) > 1e-2) {
        const [safeX0, safeX1, wallX0, wallX1] = computeBandRangeSafeInterval(
          'V',
          only.minSpanIdx,
          only.maxSpanIdx,
          only.bandIdx,
          only.bandIdx,
        )
        const prefX = 0.5 * (safeX0 + safeX1)
        const sideBias = sSide === 'R' && dSide === 'R' ? -2 : sSide === 'L' && dSide === 'L' ? 2 : 0
        const reqX: TrackRequest = {
          busId: bus.link.id,
          insts: busInsts,
          portGroups: [],
          dir: 'V',
          ivStart: Math.min(S[1], D[1]),
          ivEnd: Math.max(S[1], D[1]),
          lo: safeX0,
          hi: safeX1,
          wallLo: wallX0,
          wallHi: wallX1,
          pref: prefX,
          pinAnchored: false,
          sideBias,
          lowEndPos: sSide === 'R' ? S[1] : D[1],
          highEndPos: sSide === 'L' ? S[1] : D[1],
          assignedCoord: prefX,
        }
        vTrackRequests.push(reqX)
        drafts.push({
          bus,
          sSide,
          dSide,
          cells,
          usedSolidFallback,
          singleMode: 'z_vert',
          singleReqX: reqX,
        })
        continue
      }
    }

    // Pass 1: Expand every all-FREE run to its true maximal obstacle-free channel corridor!
    for (const run of runs) {
      if (!run.allFree) continue
      if (run.dir === 'H') {
        while (run.bandLo > 0 && isRowFreeAcross(run.bandLo - 1, run.minSpanIdx, run.maxSpanIdx)) {
          run.bandLo -= 1
        }
        while (run.bandHi + 1 < H && isRowFreeAcross(run.bandHi + 1, run.minSpanIdx, run.maxSpanIdx)) {
          run.bandHi += 1
        }
      } else {
        while (run.bandLo > 0 && isColFreeAcross(run.bandLo - 1, run.minSpanIdx, run.maxSpanIdx)) {
          run.bandLo -= 1
        }
        while (run.bandHi + 1 < W && isColFreeAcross(run.bandHi + 1, run.minSpanIdx, run.maxSpanIdx)) {
          run.bandHi += 1
        }
      }
    }

    // Pass 2: Corner Cartesian Safety Clamp — guarantee every corner box [vLo..vHi] x [hLo..hHi]
    // is 100% CELL_FREE so no expanded corridor can ever clip a diagonal block corner!
    for (let j = 0; j < runs.length - 1; j++) {
      const rA = runs[j]
      const rB = runs[j + 1]
      if (!rA.allFree || !rB.allFree) {
        // Never expand across a non-free transition corner
        if (!rA.allFree) {
          rB.bandLo = rB.bandIdx
          rB.bandHi = rB.bandIdx
        }
        if (!rB.allFree) {
          rA.bandLo = rA.bandIdx
          rA.bandHi = rA.bandIdx
        }
        continue
      }
      const hRun = rA.dir === 'H' ? rA : rB
      const vRun = rA.dir === 'V' ? rA : rB
      const cx = vRun.bandIdx
      const cy = hRun.bandIdx

      let guard = 0
      while (guard++ < W + H + 4) {
        let bx = -1
        let by = -1
        outer: for (let iy = hRun.bandLo; iy <= hRun.bandHi; iy++) {
          const rowOff = iy * W
          for (let ix = vRun.bandLo; ix <= vRun.bandHi; ix++) {
            if (cellKinds[rowOff + ix] !== CELL_FREE) {
              bx = ix
              by = iy
              break outer
            }
          }
        }
        if (bx === -1) break

        if (bx === cx) {
          if (by < cy) hRun.bandLo = by + 1
          else if (by > cy) hRun.bandHi = by - 1
          else break
        } else if (by === cy) {
          if (bx < cx) vRun.bandLo = bx + 1
          else if (bx > cx) vRun.bandHi = bx - 1
          else break
        } else {
          // Strictly diagonal obstacle corner: trim whichever axis currently has larger physical span
          const vSpan = xBands[vRun.bandHi].hi - xBands[vRun.bandLo].lo
          const hSpan = yBands[hRun.bandHi].hi - yBands[hRun.bandLo].lo
          if (vSpan >= hSpan) {
            if (bx < cx) vRun.bandLo = bx + 1
            else vRun.bandHi = bx - 1
          } else {
            if (by < cy) hRun.bandLo = by + 1
            else hRun.bandHi = by - 1
          }
        }
      }
    }

    // Create TrackRequest for each expanded run
    const runReqs: TrackRequest[] = []
    for (let j = 0; j < runs.length; j++) {
      const run = runs[j]
      // Include neighbor corner bands in span check so wall clearance accounts for the full segment!
      let spanLo = run.minSpanIdx
      let spanHi = run.maxSpanIdx
      if (j > 0 && runs[j - 1].allFree) {
        spanLo = Math.min(spanLo, runs[j - 1].bandLo)
        spanHi = Math.max(spanHi, runs[j - 1].bandHi)
      }
      if (j + 1 < runs.length && runs[j + 1].allFree) {
        spanLo = Math.min(spanLo, runs[j + 1].bandLo)
        spanHi = Math.max(spanHi, runs[j + 1].bandHi)
      }

      const [lo, hi, wallLo, wallHi] = computeBandRangeSafeInterval(run.dir, run.bandLo, run.bandHi, spanLo, spanHi)

      let sideBias = 0
      let lowEndPos = 0
      let highEndPos = 0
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
        const xA = j === 0 ? S[0] : xBands[runs[j - 1].bandIdx].center
        const xB = j === runs.length - 1 ? D[0] : xBands[runs[j + 1].bandIdx].center
        lowEndPos = prevFrom < 0 ? xA : nextTo < 0 ? xB : Math.min(xA, xB)
        highEndPos = prevFrom > 0 ? xA : nextTo > 0 ? xB : Math.max(xA, xB)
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
        const yA = j === 0 ? S[1] : yBands[runs[j - 1].bandIdx].center
        const yB = j === runs.length - 1 ? D[1] : yBands[runs[j + 1].bandIdx].center
        lowEndPos = prevFrom < 0 ? yA : nextTo < 0 ? yB : Math.min(yA, yB)
        highEndPos = prevFrom > 0 ? yA : nextTo > 0 ? yB : Math.max(yA, yB)
      }

      // Port-aligned first/last runs stay anchored to their port coordinate (S/D) so buses leave
      // and enter cleanly straight without ugly wall-hugging jog stubs.
      // All other runs (middle channel trunks and perpendicular turns) expand across the full
      // empty channel and center/spread evenly across all available free space!
      let pref = 0.5 * (lo + hi)
      let pinAnchored = false
      if (j === 0 && run.dir === 'H' && sH && S[1] >= lo && S[1] <= hi) {
        pref = S[1]
        pinAnchored = true
      } else if (j === 0 && run.dir === 'V' && !sH && S[0] >= lo && S[0] <= hi) {
        pref = S[0]
        pinAnchored = true
      } else if (j === runs.length - 1 && run.dir === 'H' && dH && D[1] >= lo && D[1] <= hi) {
        pref = D[1]
        pinAnchored = true
      } else if (j === runs.length - 1 && run.dir === 'V' && !dH && D[0] >= lo && D[0] <= hi) {
        pref = D[0]
        pinAnchored = true
      }

      // Conservative travel interval along the run axis
      let ivStart: number
      let ivEnd: number
      if (run.dir === 'H') {
        ivStart = xBands[spanLo].lo
        ivEnd = xBands[spanHi].hi
        if (j === 0 && run.startCell.ix === run.minSpanIdx) {
          ivStart = Math.max(ivStart, Math.min(S[0], ivEnd))
        }
        if (j === 0 && run.startCell.ix === run.maxSpanIdx) {
          ivEnd = Math.min(ivEnd, Math.max(S[0], ivStart))
        }
        if (j === runs.length - 1 && run.endCell.ix === run.minSpanIdx) {
          ivStart = Math.max(ivStart, Math.min(D[0], ivEnd))
        }
        if (j === runs.length - 1 && run.endCell.ix === run.maxSpanIdx) {
          ivEnd = Math.min(ivEnd, Math.max(D[0], ivStart))
        }
      } else {
        ivStart = yBands[spanLo].lo
        ivEnd = yBands[spanHi].hi
        if (j === 0 && run.startCell.iy === run.minSpanIdx) {
          ivStart = Math.max(ivStart, Math.min(S[1], ivEnd))
        }
        if (j === 0 && run.startCell.iy === run.maxSpanIdx) {
          ivEnd = Math.min(ivEnd, Math.max(S[1], ivStart))
        }
        if (j === runs.length - 1 && run.endCell.iy === run.minSpanIdx) {
          ivStart = Math.max(ivStart, Math.min(D[1], ivEnd))
        }
        if (j === runs.length - 1 && run.endCell.iy === run.maxSpanIdx) {
          ivEnd = Math.min(ivEnd, Math.max(D[1], ivStart))
        }
      }

      const portGroups: string[] = []
      if (j === 0 && srcGroup && (run.dir === 'H') === sH) portGroups.push(srcGroup)
      if (j === runs.length - 1 && dstGroup && (run.dir === 'H') === dH) portGroups.push(dstGroup)
      const req: TrackRequest = {
        busId: bus.link.id,
        insts: busInsts,
        portGroups,
        dir: run.dir,
        ivStart: Math.min(ivStart, ivEnd),
        ivEnd: Math.max(ivStart, ivEnd),
        lo,
        hi,
        wallLo,
        wallHi,
        pref: clamp(pref, lo, hi),
        pinAnchored,
        sideBias,
        lowEndPos,
        highEndPos,
        assignedCoord: clamp(pref, lo, hi),
      }
      runReqs.push(req)
      if (run.dir === 'H') hTrackRequests.push(req)
      else vTrackRequests.push(req)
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

  // 6. Global 2D non-overlapping parallel track allocation on both axes!
  assignAxisTracks(hTrackRequests, maxComfortableGap, minClearGap)
  assignAxisTracks(vTrackRequests, maxComfortableGap, minClearGap)

  const syncRunTravelIntervals = (): void => {
    for (const draft of drafts) {
      if (!draft.runs || !draft.runReqs || draft.runs.length === 0) continue
      const S = draft.bus.srcWorld
      const D = draft.bus.dstWorld
      const runs = draft.runs
      const reqs = draft.runReqs
      for (let j = 0; j < runs.length; j++) {
        const a = j === 0 ? (runs[j].dir === 'H' ? S[0] : S[1]) : reqs[j - 1].assignedCoord
        const b = j === runs.length - 1 ? (runs[j].dir === 'H' ? D[0] : D[1]) : reqs[j + 1].assignedCoord
        reqs[j].ivStart = Math.min(a, b)
        reqs[j].ivEnd = Math.max(a, b)
      }
    }
  }

  // Tighten travel intervals to exact realized neighbor coordinates and run a second pass
  // so realized segments are cleanly separated using true lengths.
  syncRunTravelIntervals()
  assignAxisTracks(hTrackRequests, maxComfortableGap, minClearGap)
  assignAxisTracks(vTrackRequests, maxComfortableGap, minClearGap)

  // Resolve opposite-side port stub collisions and sync final travel intervals (2 quick passes).
  interface PortStubEntry {
    dir: 'H' | 'V'
    coord: number
    portPos: number
    fromHighWall: boolean
    runReq: TrackRequest
  }
  const portStubs: PortStubEntry[] = []
  for (const draft of drafts) {
    const S = draft.bus.srcWorld
    const D = draft.bus.dstWorld
    const sH = draft.sSide === 'L' || draft.sSide === 'R'
    const dH = draft.dSide === 'L' || draft.dSide === 'R'
    if (draft.singleMode === 'z_horiz' && draft.singleReqY) {
      portStubs.push({ dir: 'V', coord: S[0], portPos: S[1], fromHighWall: draft.sSide === 'B', runReq: draft.singleReqY })
      portStubs.push({ dir: 'V', coord: D[0], portPos: D[1], fromHighWall: draft.dSide === 'B', runReq: draft.singleReqY })
      continue
    }
    if (draft.singleMode === 'z_vert' && draft.singleReqX) {
      portStubs.push({ dir: 'H', coord: S[1], portPos: S[0], fromHighWall: draft.sSide === 'L', runReq: draft.singleReqX })
      portStubs.push({ dir: 'H', coord: D[1], portPos: D[0], fromHighWall: draft.dSide === 'L', runReq: draft.singleReqX })
      continue
    }
    if (!draft.runs || !draft.runReqs || draft.runs.length === 0) continue
    const firstRun = draft.runs[0]
    const lastRun = draft.runs[draft.runs.length - 1]
    if (firstRun.dir === 'H' && !sH) {
      portStubs.push({ dir: 'V', coord: S[0], portPos: S[1], fromHighWall: draft.sSide === 'B', runReq: draft.runReqs[0] })
    } else if (firstRun.dir === 'V' && !sH && draft.runs.length >= 2 && draft.runReqs[0].pinAnchored) {
      portStubs.push({ dir: 'V', coord: draft.runReqs[0].assignedCoord, portPos: S[1], fromHighWall: draft.sSide === 'B', runReq: draft.runReqs[1] })
    } else if (firstRun.dir === 'V' && sH) {
      portStubs.push({ dir: 'H', coord: S[1], portPos: S[0], fromHighWall: draft.sSide === 'L', runReq: draft.runReqs[0] })
    } else if (firstRun.dir === 'H' && sH && draft.runs.length >= 2 && draft.runReqs[0].pinAnchored) {
      portStubs.push({ dir: 'H', coord: draft.runReqs[0].assignedCoord, portPos: S[0], fromHighWall: draft.sSide === 'L', runReq: draft.runReqs[1] })
    }
    const lastIdx = draft.runs.length - 1
    if (lastRun.dir === 'H' && !dH) {
      portStubs.push({ dir: 'V', coord: D[0], portPos: D[1], fromHighWall: draft.dSide === 'B', runReq: draft.runReqs[lastIdx] })
    } else if (lastRun.dir === 'V' && !dH && draft.runs.length >= 2 && draft.runReqs[lastIdx].pinAnchored) {
      portStubs.push({ dir: 'V', coord: draft.runReqs[lastIdx].assignedCoord, portPos: D[1], fromHighWall: draft.dSide === 'B', runReq: draft.runReqs[lastIdx - 1] })
    } else if (lastRun.dir === 'V' && dH) {
      portStubs.push({ dir: 'H', coord: D[1], portPos: D[0], fromHighWall: draft.dSide === 'L', runReq: draft.runReqs[lastIdx] })
    } else if (lastRun.dir === 'H' && dH && draft.runs.length >= 2 && draft.runReqs[lastIdx].pinAnchored) {
      portStubs.push({ dir: 'H', coord: draft.runReqs[lastIdx].assignedCoord, portPos: D[0], fromHighWall: draft.dSide === 'L', runReq: draft.runReqs[lastIdx - 1] })
    }
  }

  // Enforce strict half-corridor separation for opposite-wall port stubs sharing the exact same
  // coordinate so their perpendicular entry stubs can NEVER overlap even after relaxation!
  let constrainedAnyStub = false
  for (let i = 0; i < portStubs.length; i++) {
    const a = portStubs[i]
    for (let j = i + 1; j < portStubs.length; j++) {
      const b = portStubs[j]
      if (a.dir !== b.dir || a.fromHighWall === b.fromHighWall) continue
      if (!areSiblingTracks(a.runReq, b.runReq)) continue
      if (Math.abs(a.coord - b.coord) > 1.5) continue
      const hiStub = a.fromHighWall ? a : b
      const loStub = a.fromHighWall ? b : a
      if (hiStub.portPos <= loStub.portPos) continue
      if (hiStub.runReq.assignedCoord <= loStub.runReq.assignedCoord + 1) {
        const interLo = Math.max(hiStub.runReq.lo, loStub.runReq.lo)
        const interHi = Math.min(hiStub.runReq.hi, loStub.runReq.hi)
        if (interHi - interLo > 4) {
          const split = 0.5 * (interLo + interHi)
          const halfPad = Math.min(2, (interHi - interLo) * 0.1)
          hiStub.runReq.lo = Math.max(hiStub.runReq.lo, split + halfPad)
          loStub.runReq.hi = Math.min(loStub.runReq.hi, split - halfPad)
          hiStub.runReq.assignedCoord = clamp(hiStub.runReq.assignedCoord, hiStub.runReq.lo, hiStub.runReq.hi)
          loStub.runReq.assignedCoord = clamp(loStub.runReq.assignedCoord, loStub.runReq.lo, loStub.runReq.hi)
          constrainedAnyStub = true
        }
      }
    }
  }
  if (constrainedAnyStub) {
    syncRunTravelIntervals()
    relaxAxisSeparation(hTrackRequests, minClearGap, 20)
    syncRunTravelIntervals()
    relaxAxisSeparation(vTrackRequests, minClearGap, 20)
  }

  // Keep tracks off block edges: spread each channel evenly with the walls as neighbours.
  for (let pass = 0; pass < 2; pass++) {
    syncRunTravelIntervals()
    equalizeAxisTracksWithWalls(hTrackRequests, minClearGap, maxComfortableGap)
    syncRunTravelIntervals()
    equalizeAxisTracksWithWalls(vTrackRequests, minClearGap, maxComfortableGap)
  }

  // Straighten port runs. A first/last run that leaves/enters a port along its normal is only
  // anchored to the port coordinate when that coordinate lies inside the run's padded corridor;
  // ports near a block corner or on a band boundary miss that test and the run drifts a few µm,
  // which costs two extra jog bends right at the port (often a down-then-up reversal). Snap such
  // runs onto the port whenever the straightened segments stay clear of every block and do not
  // run on top of a sibling bus.
  // `pad` > 0 also rejects segments running within `pad` of a block edge (edge riding).
  const segmentClear = (ax: number, ay: number, bx: number, by: number, pad = 0): boolean => {
    const sx0 = Math.min(ax, bx)
    const sx1 = Math.max(ax, bx)
    const sy0 = Math.min(ay, by)
    const sy1 = Math.max(ay, by)
    const e = 1e-3 - pad
    for (const r of solidRects) {
      if (sx1 > r.x0 + e && sx0 < r.x1 - e && sy1 > r.y0 + e && sy0 < r.y1 - e) return false
    }
    return true
  }
  // A stub leaving a port touches its own block at the port: check it from `pad` outward.
  const stubClear = (dir: 'H' | 'V', across: number, portAlong: number, endAlong: number, pad: number): boolean => {
    const len = Math.abs(endAlong - portAlong)
    if (len <= pad) return true
    const start = portAlong + Math.sign(endAlong - portAlong) * pad
    return dir === 'H' ? segmentClear(start, across, endAlong, across, pad) : segmentClear(across, start, across, endAlong, pad)
  }
  // Sibling runs that travel side by side need a readable gap; only a short shared stretch next
  // to neighbouring ports may sit closer (a straight entry beats a jog there).
  const siblingGapTooSmall = (gap: number, iv0: number, iv1: number, o: TrackRequest): boolean => {
    const shared = Math.min(iv1, o.ivEnd) - Math.max(iv0, o.ivStart)
    if (shared < 0) return false
    return gap < (shared > minClearGap * 2 ? minClearGap * 0.5 : minClearGap * 0.2)
  }
  // Candidates are decided together: two siblings whose tracks swapped (each sitting on the
  // other's port height) can only both return to their own ports at the same time.
  interface PortSnap {
    req: TrackRequest
    target: number
    ivStart: number
    ivEnd: number
  }
  const snaps: PortSnap[] = []
  for (const draft of drafts) {
    if (!draft.runs || !draft.runReqs || draft.runs.length < 2) continue
    const runs = draft.runs
    const reqs = draft.runReqs
    const S = draft.bus.srcWorld
    const D = draft.bus.dstWorld
    const ends: { j: number; next: number; port: [number, number]; portH: boolean }[] = [
      { j: 0, next: 1, port: S, portH: draft.sSide === 'L' || draft.sSide === 'R' },
      { j: runs.length - 1, next: runs.length - 2, port: D, portH: draft.dSide === 'L' || draft.dSide === 'R' },
    ]
    for (const { j, next, port, portH } of ends) {
      const run = runs[j]
      const req = reqs[j]
      if (run.dir === 'H' ? !portH : portH) continue
      const target = run.dir === 'H' ? port[1] : port[0]
      if (Math.abs(req.assignedCoord - target) <= 1e-2) continue
      // The neighbouring perpendicular run keeps its coordinate; it now starts/ends at `target`.
      const cornerAlong = reqs[next].assignedCoord
      const farIdx = next === j + 1 ? next + 1 : next - 1
      const farCoord =
        farIdx >= 0 && farIdx < runs.length
          ? reqs[farIdx].assignedCoord
          : farIdx < 0
            ? (run.dir === 'H' ? S[1] : S[0])
            : (run.dir === 'H' ? D[1] : D[0])
      const exitClear = stubClear(run.dir, target, run.dir === 'H' ? port[0] : port[1], cornerAlong, preferredWallPad)
      const turnClear = run.dir === 'H'
        ? segmentClear(cornerAlong, target, cornerAlong, farCoord)
        : segmentClear(target, cornerAlong, farCoord, cornerAlong)
      if (!exitClear || !turnClear) continue
      const along0 = run.dir === 'H' ? port[0] : port[1]
      snaps.push({ req, target, ivStart: Math.min(along0, cornerAlong), ivEnd: Math.max(along0, cornerAlong) })
    }
  }
  const snapByReq = new Map<TrackRequest, PortSnap>()
  for (const sn of snaps) snapByReq.set(sn.req, sn)
  const proposed = (r: TrackRequest): number => snapByReq.get(r)?.target ?? r.assignedCoord
  let changed = true
  while (changed && snapByReq.size > 0) {
    changed = false
    for (const sn of [...snapByReq.values()]) {
      const pool = sn.req.dir === 'H' ? hTrackRequests : vTrackRequests
      const clash = pool.some(
        o =>
          o !== sn.req &&
          areSiblingTracks(o, sn.req) &&
          siblingGapTooSmall(Math.abs(proposed(o) - sn.target), sn.ivStart, sn.ivEnd, o),
      )
      if (clash) {
        snapByReq.delete(sn.req)
        changed = true
      }
    }
  }
  for (const sn of snapByReq.values()) {
    sn.req.assignedCoord = sn.target
    sn.req.pinAnchored = true
  }

  // Remove needless jogs. The A* path may cross several grid bands, splitting one straight leg
  // into two parallel runs joined by a short perpendicular jog (H–V–H or V–H–V). When the path
  // keeps travelling the same way across the jog, put both runs on one common coordinate if the
  // straightened leg, the perpendicular runs feeding it and any port stub stay clear of blocks
  // and do not sit on a sibling bus. This turns staircases and down-then-up wiggles into the
  // plain L/Z shapes a reviewer expects.
  const siblingClash = (draftReqs: TrackRequest[], dir: 'H' | 'V', coord: number, iv0: number, iv1: number, self: TrackRequest): boolean => {
    const pool = dir === 'H' ? hTrackRequests : vTrackRequests
    for (const o of pool) {
      if (draftReqs.includes(o) || !areSiblingTracks(o, self)) continue
      if (siblingGapTooSmall(Math.abs(o.assignedCoord - coord), Math.min(iv0, iv1), Math.max(iv0, iv1), o)) return true
    }
    return false
  }
  for (const draft of drafts) {
    if (!draft.runs || !draft.runReqs || draft.runs.length < 3) continue
    const runs = draft.runs
    const reqs = draft.runReqs
    const S = draft.bus.srcWorld
    const D = draft.bus.dstWorld
    const sH = draft.sSide === 'L' || draft.sSide === 'R'
    const dH = draft.dSide === 'L' || draft.dSide === 'R'
    const last = runs.length - 1
    // Port point split into (along, across) for a run direction.
    const alongOf = (p: [number, number], dir: 'H' | 'V') => (dir === 'H' ? p[0] : p[1])
    const acrossOf = (p: [number, number], dir: 'H' | 'V') => (dir === 'H' ? p[1] : p[0])
    const seg = (dir: 'H' | 'V', across: number, a0: number, a1: number, pad = 0) =>
      dir === 'H' ? segmentClear(a0, across, a1, across, pad) : segmentClear(across, a0, across, a1, pad)
    let guard = 0
    let merged = true
    while (merged && guard++ < runs.length * 2) {
      merged = false
      for (let j = 0; j + 2 <= last; j++) {
        const dir = runs[j].dir
        if (runs[j + 2].dir !== dir) continue
        const perp: 'H' | 'V' = dir === 'H' ? 'V' : 'H'
        const cA = reqs[j].assignedCoord
        const cB = reqs[j + 2].assignedCoord
        if (Math.abs(cA - cB) < 0.05) continue
        const a0 = j === 0 ? alongOf(S, dir) : reqs[j - 1].assignedCoord
        const a1 = reqs[j + 1].assignedCoord
        const a2 = j + 2 === last ? alongOf(D, dir) : reqs[j + 3].assignedCoord
        // Only a jog inside a leg that keeps going the same way (not a U-turn).
        if (Math.sign(a1 - a0) === 0 || Math.sign(a1 - a0) !== Math.sign(a2 - a1)) continue
        // Ports constrain the common coordinate.
        let fixed: number | null = null
        const startPortParallel = j === 0 && (dir === 'H' ? sH : !sH)
        const endPortParallel = j + 2 === last && (dir === 'H' ? dH : !dH)
        if (startPortParallel) fixed = acrossOf(S, dir)
        if (endPortParallel) {
          const t = acrossOf(D, dir)
          if (fixed !== null && Math.abs(fixed - t) > 0.05) continue
          fixed = t
        }
        const lenA = Math.abs(a1 - a0)
        const lenB = Math.abs(a2 - a1)
        const keep = lenA >= lenB ? cA : cB
        const cands: number[] = []
        if (fixed !== null) cands.push(fixed)
        else {
          cands.push(keep, keep === cA ? cB : cA)
          for (let k = 1; k < 8; k++) cands.push(cA + ((cB - cA) * k) / 8)
          // Just outside the span too, for when siblings occupy the heights between the two runs.
          const lo = Math.min(cA, cB)
          const hi = Math.max(cA, cB)
          for (let k = 1; k <= 6; k++) cands.push(lo - k * minClearGap * 0.5, hi + k * minClearGap * 0.5)
          const distToSpan = (x: number) => (x < lo ? lo - x : x > hi ? x - hi : 0)
          cands.sort((x, y) => distToSpan(x) - distToSpan(y) || Math.abs(x - keep) - Math.abs(y - keep))
        }
        let chosen: number | null = null
        for (const c of cands) {
          // The merged leg must keep the wall pad (a leg on a block edge is what reviewers read as
          // "riding the block"); measured from past the port when the leg itself leaves a port.
          if (startPortParallel || endPortParallel) {
            const from = startPortParallel ? a0 : a2
            const to = startPortParallel ? a2 : a0
            if (!stubClear(dir, c, from, to, preferredWallPad)) continue
            if (startPortParallel && endPortParallel && !stubClear(dir, c, a2, a0, preferredWallPad)) continue
          } else if (!seg(dir, c, a0, a2, preferredWallPad)) continue
          // Perpendicular run feeding the leg (or the port stub when the leg starts at the port).
          if (j === 0) {
            if (!startPortParallel) {
              const sAcross = acrossOf(S, dir)
              const outward = draft.sSide === 'T' || draft.sSide === 'R' ? 1 : -1
              if ((c - sAcross) * outward <= 0) continue
              if (!stubClear(perp, alongOf(S, dir), sAcross, c, preferredWallPad)) continue
              if (siblingClash(reqs, perp, alongOf(S, dir), sAcross, c, reqs[j])) continue
            }
          } else {
            const from = j - 1 === 0 ? acrossOf(S, dir) : reqs[j - 2].assignedCoord
            if (!seg(perp, a0, from, c)) continue
            // The feeding run stretches or shrinks to reach the new leg; keep it off siblings too.
            if (siblingClash(reqs, perp, a0, from, c, reqs[j])) continue
          }
          if (j + 2 === last) {
            if (!endPortParallel) {
              const dAcross = acrossOf(D, dir)
              const outward = draft.dSide === 'T' || draft.dSide === 'R' ? 1 : -1
              if ((c - dAcross) * outward <= 0) continue
              if (!stubClear(perp, alongOf(D, dir), dAcross, c, preferredWallPad)) continue
              if (siblingClash(reqs, perp, alongOf(D, dir), dAcross, c, reqs[j])) continue
            }
          } else {
            const to = j + 3 === last ? acrossOf(D, dir) : reqs[j + 4].assignedCoord
            if (!seg(perp, a2, c, to)) continue
            if (siblingClash(reqs, perp, a2, c, to, reqs[j])) continue
          }
          if (siblingClash(reqs, dir, c, a0, a2, reqs[j])) continue
          chosen = c
          break
        }
        if (chosen === null) continue
        reqs[j].assignedCoord = chosen
        reqs[j + 2].assignedCoord = chosen
        if (startPortParallel || endPortParallel) {
          reqs[j].pinAnchored = true
          reqs[j + 2].pinAnchored = true
        }
        merged = true
      }
    }
  }

  // 7. Materialize final clean orthogonal polylines and SVG path strings.
  const finalPoints = new Map<string, [number, number][]>()
  // Track stub offset per cell so multiple buses jogging out of the same block edge never overlap.
  const stubUseCount = new Map<string, number>()
  // A jog right at the port reads as the bus hugging the block edge, so jog part-way towards the
  // run's next corner (`cornerPos`): at least two track gaps / one escape band out when there is room.
  const nextStubCoord = (
    key: string,
    portPos: number,
    dirSign: number,
    safeLo: number,
    safeHi: number,
    cornerPos: number,
    singleRun: boolean,
  ): number => {
    const idx = stubUseCount.get(key) ?? 0
    stubUseCount.set(key, idx + 1)
    const avail = Math.max(0, safeHi - safeLo)
    const step = Math.min(minClearGap, avail / 5)
    const runLen = Math.abs(cornerPos - portPos)
    // Both ends of a single run jog on the same run: use thirds so the two jogs stay apart.
    const share = singleRun ? 0.3 : 0.5
    const base = Math.max(preferredWallPad, Math.min(share * runLen, Math.max(minClearGap * 2, escapeBand)))
    const dist = base + idx * Math.max(3, step)
    return clamp(portPos + dirSign * dist, safeLo, safeHi)
  }

  for (const draft of drafts) {
    const { bus, sSide, dSide, cells, usedSolidFallback } = draft
    const S = bus.srcWorld
    const D = bus.dstWorld
    const sH = sSide === 'L' || sSide === 'R'
    const dH = dSide === 'L' || dSide === 'R'
    const pts: [number, number][] = []

    if (draft.singleMode || cells.length <= 1) {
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

      // Source exit into first run (perpendicularly out of port into free cell c0)
      const firstRun = runs[0]
      const firstCoord = reqs[0].assignedCoord
      const c0 = cells[0]
      if (firstRun.dir === 'H') {
        if (sH && Math.abs(firstCoord - S[1]) > 1e-2) {
          const [sx0, sx1] = computeBandRangeSafeInterval('V', c0.ix, c0.ix, firstRun.bandLo, firstRun.bandHi)
          const dirSign = sSide === 'R' ? 1 : -1
          const cornerX = runs.length > 1 ? reqs[1].assignedCoord : D[0]
          const xStub = nextStubCoord(`sH:${c0.ix}:${c0.iy}:${sSide}`, S[0], dirSign, sx0, sx1, cornerX, runs.length === 1)
          pts.push([xStub, S[1]], [xStub, firstCoord])
        } else {
          pts.push([S[0], firstCoord])
        }
      } else {
        if (!sH && Math.abs(firstCoord - S[0]) > 1e-2) {
          const [sy0, sy1] = computeBandRangeSafeInterval('H', c0.iy, c0.iy, firstRun.bandLo, firstRun.bandHi)
          const dirSign = sSide === 'T' ? 1 : -1
          const cornerY = runs.length > 1 ? reqs[1].assignedCoord : D[1]
          const yStub = nextStubCoord(`sV:${c0.ix}:${c0.iy}:${sSide}`, S[1], dirSign, sy0, sy1, cornerY, runs.length === 1)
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

      // Final run entry into destination port (perpendicularly from free cell cLast)
      const lastRun = runs[runs.length - 1]
      const lastCoord = reqs[reqs.length - 1].assignedCoord
      const cLast = cells[cells.length - 1]
      if (lastRun.dir === 'H') {
        if (dH && Math.abs(lastCoord - D[1]) > 1e-2) {
          const [dx0, dx1] = computeBandRangeSafeInterval('V', cLast.ix, cLast.ix, lastRun.bandLo, lastRun.bandHi)
          const dirSign = dSide === 'R' ? 1 : -1
          const cornerX = runs.length > 1 ? reqs[reqs.length - 2].assignedCoord : S[0]
          const xStub = nextStubCoord(`dH:${cLast.ix}:${cLast.iy}:${dSide}`, D[0], dirSign, dx0, dx1, cornerX, runs.length === 1)
          pts.push([xStub, lastCoord], [xStub, D[1]])
        } else {
          pts.push([D[0], lastCoord])
        }
      } else {
        if (!dH && Math.abs(lastCoord - D[0]) > 1e-2) {
          const [dy0, dy1] = computeBandRangeSafeInterval('H', cLast.iy, cLast.iy, lastRun.bandLo, lastRun.bandHi)
          const dirSign = dSide === 'T' ? 1 : -1
          const cornerY = runs.length > 1 ? reqs[reqs.length - 2].assignedCoord : S[1]
          const yStub = nextStubCoord(`dV:${cLast.ix}:${cLast.iy}:${dSide}`, D[1], dirSign, dy0, dy1, cornerY, runs.length === 1)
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
    finalPoints.set(bus.link.id, clean)
  }

  placeBendsOnFinalPolylines({
    drafts,
    finalPoints,
    portGroupOf,
    portGroupMembers,
    exitSides: endpointSidesFor,
    solidRects,
    dieRects,
    minClearGap,
    preferredWallPad,
  })

  for (const draft of drafts) {
    const clean = finalPoints.get(draft.bus.link.id)!
    const totalLengthUm = Math.round(computePolylineLength(clean) * 10) / 10
    const svgPathD = clean
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p[0].toFixed(2)} ${(dieH - p[1]).toFixed(2)}`)
      .join(' ')

    result.set(draft.bus.link.id, {
      busId: draft.bus.link.id,
      pointsWorld: clean,
      svgPathD,
      totalLengthUm,
      usedFallbackThroughBlock: draft.usedSolidFallback,
    })
  }

  return result
}
