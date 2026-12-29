/**
 * Flyline-driven macro placement: minimises real netlist distance between macro data pins and their
 * placement anchors (`connectivity/placement-anchors`) under Die/Halo/Blockage/channel constraints.
 *
 * Search is deterministic: greedy insertion, equal-size swaps, then seeded ruin-and-recreate.
 */
import { round2 } from '@/lib/math'
import {
  evaluateSandboxState,
  orientedSize,
  polygonsOverlap,
  type EditableBlockage,
  type EffectiveMacroBox,
  type FloorplanScene,
  type MacroOverride,
  type MacroPlacementAnchors,
  type Orient,
} from '../floorplanApi'
import { applyCenterOrient, invertCenterOrient } from '../flylinePack'
import type { PinPackStore } from '../pinPack'
import { extractMacroPinProfiles } from './macroPlacementAnalysis'
import {
  buildPlacementObstacles,
  clusterKeyOf,
  computeSmartMacroAutoPlacement,
  macroFitsInsideDie,
  matchZonePlanEntry,
  type AutoPlaceEdge,
  type ZonePlanEntry,
} from './macroPlacementSolver'

/** Cost of one um away from the die wall per um of flyline; above 1 so macros never drift into the core. */
const WALL_COST = 1.2
/** Same, for a wall the user explicitly asked for. */
const FORCED_WALL_COST = 3
const MIN_GAIN = 0.005

export type Sides = [left: number, bottom: number, right: number, top: number]

interface Link {
  w: number
  /** Own pin offset from the macro centre, unrotated. */
  px: number
  py: number
  /** Fixed anchor position, or the other movable macro with its unrotated pin offset. */
  x: number
  y: number
  other: number
}

interface Node {
  m: EffectiveMacroBox
  w: number
  h: number
  orients: Orient[]
  cluster: string
  /** Links that affect the cost of this macro (own links plus the reverse of links pointing at it). */
  links: Link[]
  /** Links owned by this macro; summing these over all macros counts every flyline once. */
  own: Link[]
  weight: number
  /** Required routing channel per orientation on sides that carry connected pins. */
  pinClear: Map<Orient, Sides>
  walls: Wall[]
  wallCost: number
}

interface Spot { x: number; y: number; o: Orient }

export interface Wall { edge: AutoPlaceEdge; at: number; lo: number; hi: number }

export interface Obstacle {
  box: Sides
  halo: Sides
  gap: Sides
  isBlockage?: boolean
  poly?: [number, number][]
}

export interface FlylinePlacementOptions {
  channelGapUm?: number
  pinChannelUm?: number
  pairGapUm?: number
  edgeMarginUm?: number
  respectHalo: boolean
  respectBlockages?: boolean
  edges?: AutoPlaceEdge[]
  zonePlan?: readonly ZonePlanEntry[]
  userBlockages?: readonly EditableBlockage[]
  existingOverrides: Map<string, MacroOverride>
  pinPackStore?: PinPackStore | null
}

export type FlylinePlacementResult =
  | { ok: false; reason: 'no_anchors' | 'no_space' }
  | {
      ok: true
      placements: { inst_name: string; llx: number; lly: number; orient: Orient }[]
      /** Average flyline length per data bit; `before` is null when a target was not placed. */
      beforeUm: number | null
      afterUm: number
      improved: boolean
      worst: { name: string; avgUm: number }[]
    }

export function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Axis-aligned die walls labelled by the side of the core they bound (notch walls included). */
export function dieWalls(scene: FloorplanScene): Wall[] {
  const [x0, y0, x1, y1] = scene.die_bbox
  const poly: [number, number][] = scene.die_polygon.length > 4
    ? scene.die_polygon
    : [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
  let area = 0
  poly.forEach(([ax, ay], i) => {
    const [bx, by] = poly[(i + 1) % poly.length]
    area += ax * by - bx * ay
  })
  const ccw = area > 0
  const walls: Wall[] = []
  poly.forEach(([ax, ay], i) => {
    const [bx, by] = poly[(i + 1) % poly.length]
    if (Math.abs(ax - bx) < 1e-6 && ay !== by) {
      walls.push({ edge: (by > ay) === ccw ? 'right' : 'left', at: ax, lo: Math.min(ay, by), hi: Math.max(ay, by) })
    } else if (Math.abs(ay - by) < 1e-6 && ax !== bx) {
      walls.push({ edge: (bx > ax) === ccw ? 'bottom' : 'top', at: ay, lo: Math.min(ax, bx), hi: Math.max(ax, bx) })
    }
  })
  return walls
}

function wallDistance(walls: readonly Wall[], x: number, y: number, w: number, h: number): number {
  let best = Infinity
  for (const wall of walls) {
    const vert = wall.edge === 'left' || wall.edge === 'right'
    const depth = wall.edge === 'left' ? x - wall.at
      : wall.edge === 'right' ? wall.at - x - w
        : wall.edge === 'bottom' ? y - wall.at
          : wall.at - y - h
    if (depth < -0.01) continue
    const lo = vert ? y : x
    const hi = lo + (vert ? h : w)
    const d = depth + Math.max(0, wall.lo - hi, lo - wall.hi)
    if (d < best) best = d
  }
  return best
}

function pinSides(links: readonly Link[], w0: number, h0: number, o: Orient, channel: number): Sides {
  const out: Sides = [0, 0, 0, 0]
  const [w, h] = orientedSize(w0, h0, o)
  for (const l of links) {
    const [px, py] = applyCenterOrient(l.px, l.py, o)
    const rx = px / (w / 2)
    const ry = py / (h / 2)
    if (Math.max(Math.abs(rx), Math.abs(ry)) < 0.5) continue
    out[Math.abs(rx) >= Math.abs(ry) ? (rx < 0 ? 0 : 2) : (ry < 0 ? 1 : 3)] = channel
  }
  return out
}

export async function computeFlylineMacroPlacement(
  targets: EffectiveMacroBox[],
  scene: FloorplanScene,
  allMacros: EffectiveMacroBox[],
  anchorSets: readonly MacroPlacementAnchors[][],
  opts: FlylinePlacementOptions,
): Promise<FlylinePlacementResult> {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const minDim = Math.min(dx1 - dx0, dy1 - dy0)
  const channel = opts.channelGapUm ?? round2(Math.min(20, Math.max(8, minDim * 0.018)))
  const pinChannel = Math.max(channel, opts.pinChannelUm ?? round2(channel * 1.35))
  const pairGap = opts.pairGapUm ?? round2(Math.min(8, Math.max(2, channel * 0.35)))
  const margin = opts.edgeMarginUm ?? round2(Math.min(10, Math.max(2, minDim * 0.012)))

  const byName = new Map(allMacros.map(m => [m.inst_name, m]))
  const origOrient = new Map(scene.macros.map(m => [m.inst_name, m.orient]))
  const anchorsOf = new Map<string, MacroPlacementAnchors['anchors']>()
  for (const set of anchorSets) {
    for (const a of set) anchorsOf.set(a.name, [...(anchorsOf.get(a.name) || []), ...a.anchors])
  }
  if (!targets.some(t => anchorsOf.get(t.inst_name)?.length)) return { ok: false, reason: 'no_anchors' }

  // A placed macro without any traced connection has no reason to move.
  const movable = targets.filter(t => t.unplaced || anchorsOf.get(t.inst_name)?.length)
  const index = new Map(movable.map((m, i) => [m.inst_name, i]))
  const allWalls = dieWalls(scene)

  const nodes: Node[] = movable.map(m => {
    const [w, h] = orientedSize(m.width, m.height, m.orient)
    const upright = m.orient === 'N' || m.orient === 'S' || m.orient === 'FN' || m.orient === 'FS'
    const forced = matchZonePlanEntry(m, clusterKeyOf(m), opts.zonePlan || [])?.edge
    const wanted = forced ? [forced] : opts.edges
    const walls = wanted?.length ? allWalls.filter(wl => wanted.includes(wl.edge)) : allWalls
    return {
      m, w, h, walls,
      wallCost: wanted?.length ? FORCED_WALL_COST : WALL_COST,
      orients: upright ? ['N', 'S', 'FN', 'FS'] : ['W', 'E', 'FW', 'FE'],
      cluster: clusterKeyOf(m), links: [], own: [], weight: 0, pinClear: new Map(),
    }
  })
  nodes.forEach((n, i) => {
    for (const a of anchorsOf.get(n.m.inst_name) || []) {
      const [px, py] = invertCenterOrient(a.pin_dx_um, a.pin_dy_um, origOrient.get(n.m.inst_name) ?? 'N')
      const link: Link = { w: a.weight, px, py, x: a.x_um, y: a.y_um, other: -1 }
      if (a.kind === 'macro') {
        const j = index.get(a.name)
        const peer = byName.get(a.name)
        if (j === i || (j === undefined && peer?.unplaced)) continue
        if (j !== undefined) {
          link.other = j
          link.x = 0
          link.y = 0
          nodes[j].links.push({ w: a.weight, px: 0, py: 0, x: px, y: py, other: i })
        } else if (peer) {
          const [pw, ph] = orientedSize(peer.width, peer.height, peer.orient)
          link.x = peer.llx + pw / 2
          link.y = peer.lly + ph / 2
        }
      }
      n.links.push(link)
      n.own.push(link)
    }
  })
  for (const n of nodes) {
    n.weight = Math.max(1, n.links.reduce((s, l) => s + l.w, 0))
    for (const o of n.orients) n.pinClear.set(o, pinSides(n.own, n.m.width, n.m.height, o, pinChannel))
  }

  const fixed = allMacros.filter(m => !index.has(m.inst_name))
  const profiles = extractMacroPinProfiles(scene, fixed, opts.pinPackStore)
  const obstacles: Obstacle[] = buildPlacementObstacles(
    scene,
    fixed,
    opts.userBlockages,
    opts.respectHalo,
    profiles,
    Boolean(opts.respectBlockages),
  )
    .flatMap(ob => {
      const isBlockage = ob.source !== 'macro'
      const gapOn = (side: AutoPlaceEdge) => {
        if (isBlockage) return 0
        const p = ob.pinProfile
        return p && p.totalPins > 0 && p.pinCounts[side] / p.totalPins >= 0.2 ? pinChannel : channel
      }
      const gap: Sides = [gapOn('left'), gapOn('bottom'), gapOn('right'), gapOn('top')]
      const halo: Sides = isBlockage ? [0, 0, 0, 0] : [ob.bx0 - ob.hx0, ob.by0 - ob.hy0, ob.hx1 - ob.bx1, ob.hy1 - ob.by1]
      // Decompose complex rectilinear polygon obstacles (e.g., 30~40-vertex Analog IPs) into exact sub-rects
      // so concave cavities remain open and inner edges generate candidate alignment coordinates.
      if (ob.isPoly && ob.bodyRects && ob.bodyRects.length > 0) {
        return ob.bodyRects.map(r => ({
          box: r as Sides,
          halo,
          gap,
          isBlockage,
        }))
      }
      return [{
        box: [ob.bx0, ob.by0, ob.bx1, ob.by1] as Sides,
        halo,
        gap,
        isBlockage,
        poly: ob.isPoly ? ob.poly : undefined,
      }]
    })

  type State = (Spot | null)[]
  const haloOf = (n: Node): Sides => (opts.respectHalo ? n.m.halo_um : [0, 0, 0, 0])

  /** Keep-out rectangle around an obstacle for the lower-left body of `n` placed with orientation `o`. */
  const keepOut = (n: Node, o: Orient, box: Sides, halo: Sides, gap: Sides, base: number, isBlockage = false): Sides => {
    if (isBlockage) {
      return [box[0] - n.w, box[1] - n.h, box[2], box[3]]
    }
    const c = n.pinClear.get(o)!
    const nh = haloOf(n)
    const sep = (mine: number, theirs: number) => Math.max(base, c[mine], gap[theirs], nh[mine] + halo[theirs])
    return [box[0] - sep(2, 0) - n.w, box[1] - sep(3, 1) - n.h, box[2] + sep(0, 2), box[3] + sep(1, 3)]
  }
  const peerKeepOut = (n: Node, o: Orient, j: number, s: Spot): Sides => {
    const p = nodes[j]
    return keepOut(n, o, [s.x, s.y, s.x + p.w, s.y + p.h], haloOf(p), p.pinClear.get(s.o)!,
      p.cluster === n.cluster ? pairGap : channel)
  }
  const inside = (k: Sides, x: number, y: number) =>
    x > k[0] + 0.01 && x < k[2] - 0.01 && y > k[1] + 0.01 && y < k[3] - 0.01

  const legal = (i: number, s: Spot, st: State): boolean => {
    const n = nodes[i]
    for (let j = 0; j < nodes.length; j++) {
      const p = st[j]
      if (j !== i && p && inside(peerKeepOut(n, s.o, j, p), s.x, s.y)) return false
    }
    for (const ob of obstacles) {
      const k = keepOut(n, s.o, ob.box, ob.halo, ob.gap, 0, ob.isBlockage)
      if (!inside(k, s.x, s.y)) continue
      if (!ob.poly) return false
      const pl = ob.box[0] - k[0] - n.w, pb = ob.box[1] - k[1] - n.h, pr = k[2] - ob.box[2], pt = k[3] - ob.box[3]
      const reach: [number, number][] = [
        [s.x - pr, s.y - pt], [s.x + n.w + pl, s.y - pt],
        [s.x + n.w + pl, s.y + n.h + pb], [s.x - pr, s.y + n.h + pb],
      ]
      if (polygonsOverlap(reach, ob.poly, 0.01)) return false
    }
    // Connected pin sides need their routing channel towards the die wall as well.
    if (n.m.polygon && n.m.polygon.length >= 3) {
      return macroFitsInsideDie(n.m, s.x, s.y, s.o, scene)
    }
    const c = n.pinClear.get(s.o)!.map(v => Math.max(margin, v))
    return macroFitsInsideDie(
      { ...n.m, polygon: undefined, width: n.w + c[0] + c[2], height: n.h + c[1] + c[3] },
      s.x - c[0], s.y - c[1], 'N', scene,
    )
  }

  const linkLength = (n: Node, l: Link, s: Spot, st: State): number => {
    const [px, py] = applyCenterOrient(l.px, l.py, s.o)
    let { x, y } = l
    if (l.other >= 0) {
      const q = st[l.other]
      if (!q) return 0
      const p = nodes[l.other]
      const [ox, oy] = applyCenterOrient(l.x, l.y, q.o)
      x = q.x + p.w / 2 + ox
      y = q.y + p.h / 2 + oy
    }
    return l.w * (Math.abs(s.x + n.w / 2 + px - x) + Math.abs(s.y + n.h / 2 + py - y))
  }
  const wallTerm = (n: Node, s: Spot) => n.weight * n.wallCost * wallDistance(n.walls, s.x, s.y, n.w, n.h)
  const nodeCost = (i: number, s: Spot, st: State): number => {
    const n = nodes[i]
    let c = wallTerm(n, s)
    for (const l of n.links) c += linkLength(n, l, s, st)
    return c
  }
  const flylineLength = (i: number, st: State) =>
    nodes[i].own.reduce((sum, l) => sum + linkLength(nodes[i], l, st[i]!, st), 0)
  const totalCost = (st: State) => nodes.reduce((sum, n, i) => sum + flylineLength(i, st) + wallTerm(n, st[i]!), 0)

  /** Cheapest legal spot touching a wall or a neighbour, or null when nothing fits. */
  const bestSpot = (i: number, st: State): Spot | null => {
    const n = nodes[i]
    let best: Spot | null = null
    let bestCost = Infinity
    for (const o of n.orients) {
      const c = n.pinClear.get(o)!.map(v => Math.max(margin, v))
      // Position that would align the connected pins with their anchors (weighted median).
      const xs: [number, number][] = []
      const ys: [number, number][] = []
      for (const l of n.links) {
        const [px, py] = applyCenterOrient(l.px, l.py, o)
        let { x, y } = l
        if (l.other >= 0) {
          const q = st[l.other]
          if (!q) continue
          x = q.x + nodes[l.other].w / 2
          y = q.y + nodes[l.other].h / 2
        }
        xs.push([x - px - n.w / 2, l.w])
        ys.push([y - py - n.h / 2, l.w])
      }
      const median = (v: [number, number][], lo: number, hi: number) => {
        if (!v.length) return (lo + hi) / 2
        v.sort((a, b) => a[0] - b[0])
        const half = v.reduce((s, e) => s + e[1], 0) / 2
        let run = 0
        for (const e of v) if ((run += e[1]) >= half) return Math.min(hi, Math.max(lo, e[0]))
        return hi
      }
      const mx = median(xs, dx0 + c[0], dx1 - c[2] - n.w)
      const my = median(ys, dy0 + c[1], dy1 - c[3] - n.h)

      const consider = (x: number, y: number) => {
        const s: Spot = { x: round2(x), y: round2(y), o }
        const cost = nodeCost(i, s, st)
        if (cost < bestCost - 1e-6 && legal(i, s, st)) {
          best = s
          bestCost = cost
        }
      }
      const keepOuts: { k: Sides; box: Sides }[] = obstacles.map(ob => ({
        k: keepOut(n, o, ob.box, ob.halo, ob.gap, 0, ob.isBlockage), box: ob.box,
      }))
      st.forEach((s, j) => {
        if (!s || j === i) return
        const p = nodes[j]
        keepOuts.push({ k: peerKeepOut(n, o, j, s), box: [s.x, s.y, s.x + p.w, s.y + p.h] })
      })
      const alongX = [mx, ...keepOuts.flatMap(({ k }) => [k[0], k[2]])]
      const alongY = [my, ...keepOuts.flatMap(({ k }) => [k[1], k[3]])]
      for (const wl of allWalls) {
        const vert = wl.edge === 'left' || wl.edge === 'right'
        const at = wl.edge === 'left' ? wl.at + c[0]
          : wl.edge === 'right' ? wl.at - c[2] - n.w
            : wl.edge === 'bottom' ? wl.at + c[1]
              : wl.at - c[3] - n.h
        // The ends of the wall matter too: corners are usually the best free slots.
        if (vert) for (const y of [...alongY, wl.lo + c[1], wl.hi - c[3] - n.h]) consider(at, y)
        else for (const x of [...alongX, wl.lo + c[0], wl.hi - c[2] - n.w]) consider(x, at)
      }
      for (const { k, box } of keepOuts) {
        for (const x of [k[0], k[2]]) for (const y of [my, box[1], box[3] - n.h]) consider(x, y)
        for (const y of [k[1], k[3]]) for (const x of [mx, box[0], box[2] - n.w]) consider(x, y)
      }
    }
    return best
  }

  const insertAll = (order: readonly number[], st: State): boolean => {
    for (const i of order) {
      const s = bestSpot(i, st)
      if (!s) return false
      st[i] = s
    }
    return true
  }

  /** Joint cost of two macros, counting a link between them once. */
  const pairCost = (i: number, j: number, st: State) =>
    nodes[i].links.reduce((sum, l) => (l.other === j ? sum - linkLength(nodes[i], l, st[i]!, st) : sum),
      nodeCost(i, st[i]!, st) + nodeCost(j, st[j]!, st))

  const swapPass = (st: State) => {
    for (let round = 0; round < 8; round++) {
      let changed = false
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          if (Math.abs(nodes[i].w - nodes[j].w) > 0.01 || Math.abs(nodes[i].h - nodes[j].h) > 0.01) continue
          const a = st[i]!
          const b = st[j]!
          const before = pairCost(i, j, st)
          st[i] = { ...b, o: a.o }
          st[j] = { ...a, o: b.o }
          let kept = false
          // Try both keeping each macro's orientation and taking over the slot's orientation.
          for (const takeOrient of [false, true]) {
            if (takeOrient) {
              if (!nodes[i].orients.includes(b.o)) break
              st[i] = b
              st[j] = a
            }
            if (pairCost(i, j, st) < before - 1e-6
              && legal(i, st[i]!, st) && legal(j, st[j]!, st)) {
              kept = true
              break
            }
          }
          if (kept) changed = true
          else {
            st[i] = a
            st[j] = b
          }
        }
      }
      if (!changed) return
    }
  }

  let lastYield = performance.now()
  const breathe = async () => {
    if (performance.now() - lastYield < 40) return
    await new Promise(resolve => setTimeout(resolve, 0))
    lastYield = performance.now()
  }

  const toOverrides = (st: State, useHalo: boolean) => {
    const map = new Map(opts.existingOverrides)
    if (!useHalo) {
      for (const m of scene.macros) {
        const prev = map.get(m.inst_name)
        map.set(m.inst_name, {
          inst_name: m.inst_name,
          llx: prev?.llx ?? m.llx,
          lly: prev?.lly ?? m.lly,
          orient: prev?.orient ?? m.orient,
          halo_um: [0, 0, 0, 0],
          locked: prev?.locked ?? false,
          unplaced: prev?.unplaced ?? false,
        })
      }
    }
    nodes.forEach((n, i) => map.set(n.m.inst_name, {
      inst_name: n.m.inst_name, llx: st[i]!.x, lly: st[i]!.y, orient: st[i]!.o,
      halo_um: useHalo ? n.m.halo_um : [0, 0, 0, 0], locked: false, unplaced: false,
    }))
    return map
  }
  const drcClean = (st: State) => {
    if (st.some(s => !s)) return false
    const chk = evaluateSandboxState(scene, toOverrides(st, opts.respectHalo))
    return !nodes.some(n => chk.outOfBounds.has(n.m.inst_name) || chk.overlapping.has(n.m.inst_name))
  }

  const allPlaced = nodes.every(n => !n.m.unplaced)
  const current: State = nodes.map(n => ({ x: n.m.llx, y: n.m.lly, o: n.m.orient }))
  const starts: State[] = allPlaced && drcClean(current) ? [[...current]] : []
  const ids = nodes.map((_, i) => i)
  for (const key of [(n: Node) => n.weight, (n: Node) => n.w * n.h]) {
    const st: State = nodes.map(() => null)
    if (insertAll([...ids].sort((a, b) => key(nodes[b]) - key(nodes[a]) || a - b), st)) starts.push(st)
    await breathe()
  }
  if (!starts.length) {
    // Too tight for corner insertion: seed from the shelf packer, which also spills over all walls.
    const res = computeSmartMacroAutoPlacement(movable, scene, fixed, { ...opts, zonePlan: opts.zonePlan })
    const at = new Map(res.placements.map(p => [p.inst_name, p]))
    if (!res.allPlaced || res.overflowCount > 0) return { ok: false, reason: 'no_space' }
    starts.push(nodes.map(n => {
      const p = at.get(n.m.inst_name)!
      return { x: p.llx, y: p.lly, o: p.orient }
    }))
  }

  let best = starts[0]
  let bestCost = Infinity
  for (const st of starts) {
    swapPass(st)
    const cost = totalCost(st)
    if (cost < bestCost) {
      best = st
      bestCost = cost
    }
    await breathe()
  }

  const rand = mulberry32(nodes.length)
  let budget = Math.min(4000, Math.max(300, Math.round(120_000 / (nodes.length + obstacles.length))))
  while (budget > 0) {
    const size = Math.min(nodes.length, 2 + Math.floor(rand() * Math.min(10, nodes.length)))
    const seed = best[Math.floor(rand() * nodes.length)]!
    const nearby = rand() < 0.5
    const picked = ids
      .map(i => ({ i, key: nearby ? Math.abs(best[i]!.x - seed.x) + Math.abs(best[i]!.y - seed.y) : rand() }))
      .sort((a, b) => a.key - b.key)
      .slice(0, size)
      .map(e => ({ i: e.i, key: rand() }))
      .sort((a, b) => a.key - b.key)
      .map(e => e.i)
    const st = [...best]
    for (const i of picked) st[i] = null
    budget -= size
    if (insertAll(picked, st)) {
      const cost = totalCost(st)
      if (cost < bestCost - 1e-6) {
        best = st
        bestCost = cost
      }
    }
    await breathe()
  }
  swapPass(best)
  if (!drcClean(best)) return { ok: false, reason: 'no_space' }

  const bits = nodes.reduce((s, n) => s + n.own.reduce((t, l) => t + l.w, 0), 0)
  const average = (st: State) => ids.reduce((s, i) => s + flylineLength(i, st), 0) / Math.max(1e-6, bits)
  const beforeUm = allPlaced ? average(current) : null
  const afterUm = average(best)
  const worst = ids
    .filter(i => nodes[i].own.length)
    .map(i => ({
      name: nodes[i].m.inst_name,
      avgUm: flylineLength(i, best) / nodes[i].own.reduce((s, l) => s + l.w, 0),
    }))
    .sort((a, b) => b.avgUm - a.avgUm)
    .slice(0, 3)
  return {
    ok: true,
    placements: nodes.map((n, i) => ({ inst_name: n.m.inst_name, llx: best[i]!.x, lly: best[i]!.y, orient: best[i]!.o })),
    beforeUm,
    afterUm,
    improved: beforeUm === null || !drcClean(current) || afterUm < beforeUm * (1 - MIN_GAIN),
    worst,
  }
}
