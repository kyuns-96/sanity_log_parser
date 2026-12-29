import { TOP_IO_INST, type ResolvedTopBusGeometry } from '../topFloorplan'
import { cleanOrthogonalPoints, type CardinalSide, type SolidRect } from './busRouterGeometry'

export type BendPoint = [number, number]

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
export function placeBendsOnFinalPolylines(params: {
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
  const segGroup = (ix: number, n: number, i: number, end: 'S' | 'D') =>
    end === 'S' ? (i === 0 ? groupS[ix] : undefined) : i === n - 1 ? groupD[ix] : undefined
  const requiredGap = (a: number, nA: number, i: number, b: number, nB: number, j: number, shared: number) => {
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
    if (gap < 0.05 && twin[a * N + b] && !(bothEndsStrict && bothEnds[a * N + b])) return [0, 0]
    const shared = Math.min(Math.max(p[ax], q[ax]), Math.max(c[ax], d[ax])) - Math.max(Math.min(p[ax], q[ax]), Math.min(c[ax], d[ax]))
    if (shared < 0) return [0, 0]
    const need = requiredGap(a, nA, i, b, nB, j, shared)
    const deficit = need > 0 ? need + 0.05 - gap : 0
    return deficit > 0 ? [deficit, Math.max(shared, 0.05)] : [0, 0]
  }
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
    for (const i of changed) {
      for (let j = 0; j < n; j++) {
        if (j >= k - 2 && j <= k + 2) continue
        if (crosses(next[i], next[i + 1], next[j], next[j + 1])) return null
      }
    }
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

  const freeCoords = (ix: number, k: number, lo: number, hi: number, extra: number[], rank: (c: number) => number) => {
    const pts = polys[ix]
    const n = pts.length - 1
    const h = horizontal(pts[k], pts[k + 1])
    const ax = h ? 1 : 0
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
  const fromEnd = (n: number, end: 'S' | 'D', j: number) => (end === 'S' ? j : n - 1 - j)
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
        const limits = (v: ReturnType<typeof view>): [number, number, number] | null => {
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
            const r = trySlide(ix, idx, c, minPrev, minNext)
            if (!r || r.crossDelta > 0) continue
            const shift = Math.abs(c - cur)
            if (!best || r.crossDelta < best.crossDelta || (r.crossDelta === best.crossDelta && shift < best.shift - 1e-6)) {
              best = { ix, pts: r.pts, crossDelta: r.crossDelta, shift }
            }
          }
        }
        if (best) {
          commit(best.ix, best.pts)
          continue
        }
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

  const minBends = new Float64Array(N).fill(Infinity)
  const finishPass = (mode: 'bends' | 'twins') => {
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
      const first = m > 1 ? mid[0] : c
      const last = m > 1 ? mid[mid.length - 1] : b
      if ((first[along(0)] - b[along(0)]) * dirs[0] < minClearGap * 0.5) return null
      if ((c[along(m - 1)] - last[along(m - 1)]) * dirs[m - 1] < minClearGap * 0.5) return null
      return [xs, a, b, ...mid, c, d, xd]
    }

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
              for (let level = 0; level < 4 && lists.every(l => !l || l.length > level); level++) {
                choices.push(lists.map(l => l?.[level]))
              }
            }
            for (const step of [minClearGap * 3, minClearGap * 2, minClearGap]) {
              if (step < preferredWallPad * 1.5) continue
              const raws: (BendPoint[] | null)[] = [parallelTo(x, y, 1, step, gap), parallelTo(x, y, -1, step, gap)]
              for (const target of choices) raws.push(offsetFrom(x, target, step))
              let accepted = false
              for (const raw of raws) {
                if (!raw || !pathValid(raw, old)) continue
                const pts = cleanOrthogonalPoints(raw)
                if (pts.length - 2 >= 3 && minBends[x] <= 2) continue
                const now = standing(x, pts)
                if (now.crossings - now.crossAt[y] > was.crossings - was.crossAt[y]) continue
                if (now.crossAt[y] > Math.max(was.crossAt[y], 1)) continue
                if (now.bad[y] >= was.bad[y] - 1e-6 || now.total >= was.total - 1e-6) continue
                let worse = false
                for (let o = 0; o < N && !worse; o++) if (o !== y && now.hidden[o] > was.hidden[o] + 1e-6) worse = true
                if (worse) continue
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
