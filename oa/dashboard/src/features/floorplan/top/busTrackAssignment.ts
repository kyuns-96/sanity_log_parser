import type { ResolvedTopBusGeometry } from '../topFloorplan'
import {
  CELL_FREE,
  clampCorridor,
  cleanOrthogonalPoints,
  EPS,
  type AStarBusCellPath,
  type CardinalSide,
  type ChannelRoutingGrid,
  type GridCellCoord,
  type PathRun,
} from './busRouterGeometry'

export interface TrackRequest {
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

export interface RoutedBusDraft {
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

/**
 * Buses only need visible separation when they can be highlighted together, i.e. when they share
 * a sub-block (selecting that block shows both). Unrelated buses may overlap freely, which lets
 * every bus take its direct route instead of detouring around other blocks' traffic.
 */
export function areSiblingTracks(a: TrackRequest, b: TrackRequest): boolean {
  if (a.busId === b.busId) return true
  for (const g of a.portGroups) if (b.portGroups.includes(g)) return false
  for (const inst of a.insts) if (b.insts.includes(inst)) return true
  return false
}

/**
 * Crossing-minimizing river-routing order for parallel runs sharing a channel:
 *  - Low-side U-turns (`sideBias < 0`): shortest nested loops closest to low wall.
 *  - Through-runs (`sideBias === 0`): ordered by slope/midpoint to minimize pairwise crossings.
 *  - High-side U-turns (`sideBias > 0`): shortest nested loops closest to high wall.
 */
export function compareTrackOrder(a: TrackRequest, b: TrackRequest): number {
  const grpA = a.sideBias < 0 ? -1 : a.sideBias > 0 ? 1 : 0
  const grpB = b.sideBias < 0 ? -1 : b.sideBias > 0 ? 1 : 0
  if (grpA !== grpB) return grpA - grpB

  const spanA = a.ivEnd - a.ivStart
  const spanB = b.ivEnd - b.ivStart
  if (grpA < 0) {
    if (Math.abs(spanA - spanB) > EPS) return spanA - spanB
  } else if (grpA > 0) {
    if (Math.abs(spanA - spanB) > EPS) return spanB - spanA
  } else {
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
 */
export function relaxAxisSeparation(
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
          const nextA = clampCorridor(a.assignedCoord - sign * push, a.lo, a.hi)
          const nextB = clampCorridor(b.assignedCoord + sign * push, b.lo, b.hi)
          const actualSep = Math.abs(nextB - nextA)
          let finalA = nextA
          let finalB = nextB
          if (actualSep < targetGap) {
            const rem = targetGap - actualSep
            if (Math.abs(nextA - a.assignedCoord) < push * 0.5) {
              finalB = clampCorridor(nextB + sign * rem, b.lo, b.hi)
            } else if (Math.abs(nextB - b.assignedCoord) < push * 0.5) {
              finalA = clampCorridor(nextA - sign * rem, a.lo, a.hi)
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
 * up glued to a block edge while the rest of its channel stays empty.
 */
export function equalizeAxisTracksWithWalls(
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
        const next = clampCorridor(clampCorridor(r.pref, lowB, highB), r.lo, r.hi)
        maxMove = Math.max(maxMove, Math.abs(next - r.assignedCoord))
        r.assignedCoord = next
        continue
      }
      let next = 0.5 * (low + high)
      if (lowIsTrack && !highIsTrack) next = Math.min(next, low + maxComfortableGap)
      if (highIsTrack && !lowIsTrack) next = Math.max(next, high - maxComfortableGap)
      next = clampCorridor(next, r.lo, r.hi)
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
export function assignAxisTracks(
  reqs: TrackRequest[],
  maxComfortableGap: number,
  minClearGap: number,
): void {
  const n = reqs.length
  if (n === 0) return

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
      r.assignedCoord = r.pinAnchored ? clampCorridor(r.pref, r.lo, r.hi) : 0.5 * (r.lo + r.hi)
      continue
    }

    cluster.sort(compareTrackOrder)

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
        req.assignedCoord = req.pinAnchored ? clampCorridor(req.pref, req.lo, req.hi) : 0.5 * (req.lo + req.hi)
      }
      continue
    }

    const hasAnchored = cluster.some(r => r.pinAnchored)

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
        const center = clampCorridor(anchor, commonLo + halfSpread, commonHi - halfSpread)
        for (const req of cluster) {
          const slot = reqSlot.get(req) ?? 0
          req.assignedCoord = clampCorridor(center - halfSpread + slot * step, req.lo, req.hi)
        }
      } else {
        const naturalStep = avail / (numTracks + 1)
        if (naturalStep <= maxComfortableGap) {
          for (const req of cluster) {
            const slot = reqSlot.get(req) ?? 0
            const pos = commonLo + avail * ((slot + 1) / (numTracks + 1))
            req.assignedCoord = clampCorridor(pos, req.lo, req.hi)
          }
        } else {
          const step = maxComfortableGap
          const halfSpread = 0.5 * (numTracks - 1) * step
          const center = clampCorridor(anchor, commonLo + halfSpread + step * 0.5, commonHi - halfSpread - step * 0.5)
          for (const req of cluster) {
            const slot = reqSlot.get(req) ?? 0
            req.assignedCoord = clampCorridor(center - halfSpread + slot * step, req.lo, req.hi)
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

  relaxAxisSeparation(reqs, minClearGap, 20)
}

export function buildAndAssignBusTracksAndPolylines(
  cellPaths: AStarBusCellPath[],
  grid: ChannelRoutingGrid,
): {
  drafts: RoutedBusDraft[]
  finalPoints: Map<string, [number, number][]>
} {
  const {
    solidRects,
    xBands,
    yBands,
    W,
    H,
    cellKinds,
    preferredWallPad,
    minClearGap,
    maxComfortableGap,
    escapeBand,
    isRowFreeAcross,
    isColFreeAcross,
    computeBandRangeSafeInterval,
  } = grid

  const drafts: RoutedBusDraft[] = []
  const hTrackRequests: TrackRequest[] = []
  const vTrackRequests: TrackRequest[] = []

  // Step 5: Convert cell sequences into maximal expanded free corridors & register track requests.
  for (const cp of cellPaths) {
    const { bus, sSide, dSide, srcGroup, dstGroup, busInsts, cells, usedSolidFallback } = cp
    const S = bus.srcWorld
    const D = bus.dstWorld
    const sH = sSide === 'L' || sSide === 'R'
    const dH = dSide === 'L' || dSide === 'R'

    if (cells.length <= 1) {
      const c0 = cells[0] || { ix: 0, iy: 0 }
      const c0Free = cellKinds[c0.iy * W + c0.ix] === CELL_FREE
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
          const prefX = clampCorridor(0.5 * (safeX0 + safeX1), safeX0, safeX1)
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
          const prefY = clampCorridor(0.5 * (safeY0 + safeY1), safeY0, safeY1)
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
          const prefX = clampCorridor(0.5 * (safeX0 + safeX1), safeX0, safeX1)
          const prefY = clampCorridor(0.5 * (safeY0 + safeY1), safeY0, safeY1)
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

    for (let j = 0; j < runs.length - 1; j++) {
      const rA = runs[j]
      const rB = runs[j + 1]
      if (!rA.allFree || !rB.allFree) {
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

    const runReqs: TrackRequest[] = []
    for (let j = 0; j < runs.length; j++) {
      const run = runs[j]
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
        pref: clampCorridor(pref, lo, hi),
        pinAnchored,
        sideBias,
        lowEndPos,
        highEndPos,
        assignedCoord: clampCorridor(pref, lo, hi),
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

  // Step 6: Global 2D non-overlapping parallel track allocation on both axes!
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

  syncRunTravelIntervals()
  assignAxisTracks(hTrackRequests, maxComfortableGap, minClearGap)
  assignAxisTracks(vTrackRequests, maxComfortableGap, minClearGap)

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
          hiStub.runReq.assignedCoord = clampCorridor(hiStub.runReq.assignedCoord, hiStub.runReq.lo, hiStub.runReq.hi)
          loStub.runReq.assignedCoord = clampCorridor(loStub.runReq.assignedCoord, loStub.runReq.lo, loStub.runReq.hi)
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

  for (let pass = 0; pass < 2; pass++) {
    syncRunTravelIntervals()
    equalizeAxisTracksWithWalls(hTrackRequests, minClearGap, maxComfortableGap)
    syncRunTravelIntervals()
    equalizeAxisTracksWithWalls(vTrackRequests, minClearGap, maxComfortableGap)
  }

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
  const stubClear = (dir: 'H' | 'V', across: number, portAlong: number, endAlong: number, pad: number): boolean => {
    const len = Math.abs(endAlong - portAlong)
    if (len <= pad) return true
    const start = portAlong + Math.sign(endAlong - portAlong) * pad
    return dir === 'H' ? segmentClear(start, across, endAlong, across, pad) : segmentClear(across, start, across, endAlong, pad)
  }
  const siblingGapTooSmall = (gap: number, iv0: number, iv1: number, o: TrackRequest): boolean => {
    const shared = Math.min(iv1, o.ivEnd) - Math.max(iv0, o.ivStart)
    if (shared < 0) return false
    return gap < (shared > minClearGap * 2 ? minClearGap * 0.5 : minClearGap * 0.2)
  }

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
        if (Math.sign(a1 - a0) === 0 || Math.sign(a1 - a0) !== Math.sign(a2 - a1)) continue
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
          const lo = Math.min(cA, cB)
          const hi = Math.max(cA, cB)
          for (let k = 1; k <= 6; k++) cands.push(lo - k * minClearGap * 0.5, hi + k * minClearGap * 0.5)
          const distToSpan = (x: number) => (x < lo ? lo - x : x > hi ? x - hi : 0)
          cands.sort((x, y) => distToSpan(x) - distToSpan(y) || Math.abs(x - keep) - Math.abs(y - keep))
        }
        let chosen: number | null = null
        for (const c of cands) {
          if (startPortParallel || endPortParallel) {
            const from = startPortParallel ? a0 : a2
            const to = startPortParallel ? a2 : a0
            if (!stubClear(dir, c, from, to, preferredWallPad)) continue
            if (startPortParallel && endPortParallel && !stubClear(dir, c, a2, a0, preferredWallPad)) continue
          } else if (!seg(dir, c, a0, a2, preferredWallPad)) continue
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

  // Step 7: Materialize clean orthogonal polylines.
  const finalPoints = new Map<string, [number, number][]>()
  const stubUseCount = new Map<string, number>()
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
    const share = singleRun ? 0.3 : 0.5
    const base = Math.max(preferredWallPad, Math.min(share * runLen, Math.max(minClearGap * 2, escapeBand)))
    const dist = base + idx * Math.max(3, step)
    return clampCorridor(portPos + dirSign * dist, safeLo, safeHi)
  }

  for (const draft of drafts) {
    const { bus, sSide, dSide, cells } = draft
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

  return { drafts, finalPoints }
}
