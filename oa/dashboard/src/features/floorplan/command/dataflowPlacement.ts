/**
 * Dataflow-driven macro placement. Each macro group becomes a rigid grid block (1..N deep against a die
 * wall, pins facing a routing channel) and the blocks are placed by weighted link distance to ports,
 * fixed macros and each other. Current locations of the moved macros and of std cells are not read, so
 * the same netlist always yields the same placement. Search is deterministic.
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
  type Orient,
} from '../floorplanApi'
import type { PinPackStore } from '../pinPack'
import { extractMacroPinProfiles } from './macroPlacementAnalysis'
import { dieWalls, mulberry32, type Obstacle, type Sides, type Wall } from './flylinePlacement'
import {
  buildPlacementObstacles,
  clusterKeyOf,
  macroFitsInsideDie,
  matchZonePlanEntry,
  type AutoPlaceEdge,
  type ZonePlanEntry,
} from './macroPlacementSolver'
import type { FlowGroup, PlacementFlow } from './macroDataflow'
import { outlineDistance } from './outlineDistance'

/** Provisional spacing rules; every value can be overridden per request until site rules are known. */
export const MACRO_GRID_DEFAULTS = {
  /** Most macros allowed between the die wall and the core. */
  maxStack: 3,
  /** Between macro sides without pins. */
  abutGapUm: 2,
  /** Between macros whose pin side is unknown. */
  channelGapUm: 10,
  /** Channel width = pins x track pitch / (layers x utilisation), kept inside [min, max]. */
  trackPitchUm: 0.08,
  channelLayers: 2,
  trackUtil: 0.5,
  minPinChannelUm: 8,
  maxPinChannelUm: 24,
} as const

/** Costs are um per unit of link weight. */
const WALL_COST = 1.2
const FORCED_WALL_COST = 3
const DEPTH_COST = 0.3
/** Reaching deeper into the core than `maxStack` macros; high enough to happen only when the walls are full. */
const EXCESS_DEPTH_COST = 12
const HOLE_COST = 0.3
/** Free gaps narrower than this between blocks trap cells; charged by the gap area they waste. */
const POCKET_UM = 25
const POCKET_COST = 1.5
/** A re-placement may cost this much more than the current one before it is considered not worth it. */
const KEEP_RATIO = 1.1

interface Slot { dx: number; dy: number; o: Orient; px: number; py: number }

interface Layout {
  edge: AutoPlaceEdge
  stack: number
  w: number
  h: number
  slots: Slot[]
  /** Channel needed outside the block on each side because of pins there. */
  clear: Sides
  shapeCost: number
  /** Distance from the wall to the core side of the block, and the most it should be. */
  depth: number
  depthLimit: number
}

interface BlockLink { member: number; w: number; stages: number; other: string }

interface Block {
  label: string
  members: EffectiveMacroBox[]
  layouts: Layout[]
  links: BlockLink[]
  weight: number
  area: number
  halo: Sides
  walls: Record<AutoPlaceEdge, Wall[]>
  wallCost: number
}

interface Spot { x: number; y: number; layout: Layout; /** Slot index of each member. */ perm: number[] }
type State = (Spot | null)[]

export interface DataflowPlacementOptions {
  channelGapUm?: number
  pinChannelUm?: number
  pairGapUm?: number
  edgeMarginUm?: number
  maxStack?: number
  respectHalo: boolean
  respectBlockages?: boolean
  edges?: AutoPlaceEdge[]
  zonePlan?: readonly ZonePlanEntry[]
  userBlockages?: readonly EditableBlockage[]
  existingOverrides: Map<string, MacroOverride>
  pinPackStore?: PinPackStore | null
}

export type DataflowPlacementResult =
  | { ok: false; reason: 'no_links' | 'no_space' }
  | {
      ok: true
      placements: { inst_name: string; llx: number; lly: number; orient: Orient }[]
      /** Weighted average length of the real links; `before` is null when a target was not placed. */
      beforeUm: number | null
      afterUm: number
      improved: boolean
      blocks: { label: string; count: number; edge: AutoPlaceEdge; stack: number }[]
      /** Macros without any link, placed only by grouping and free space. */
      unlinked: number
      /** False when nothing with a fixed location is connected: only relative positions are meaningful. */
      anchored: boolean
    }

const EDGES: AutoPlaceEdge[] = ['left', 'right', 'bottom', 'top']
/** Side order used by `Sides`. */
const SIDE: Record<AutoPlaceEdge, number> = { left: 0, bottom: 1, right: 2, top: 3 }
const OPPOSITE: Record<AutoPlaceEdge, AutoPlaceEdge> = { left: 'right', right: 'left', bottom: 'top', top: 'bottom' }

/** Orientations by [mirror x][mirror y] relative to the first one; poly direction is never changed. */
const UPRIGHT: Orient[][] = [['N', 'FS'], ['FN', 'S']]
const ROTATED: Orient[][] = [['W', 'FE'], ['FW', 'E']]
const orientSet = (o: Orient) => (o === 'N' || o === 'S' || o === 'FN' || o === 'FS' ? UPRIGHT : ROTATED)

function pinPoint(w: number, h: number, side: AutoPlaceEdge | null): [number, number] {
  return [side === 'left' ? 0 : side === 'right' ? w : w / 2, side === 'bottom' ? 0 : side === 'top' ? h : h / 2]
}

interface GridRules {
  abut: number
  open: number
  channel: (pins: number) => number
  halo: Sides
}

/** All grids of `n` equal macros against `edge`, `stack` macros deep, pins of neighbouring columns facing. */
function buildLayout(
  n: number, w: number, h: number, set: Orient[][], pinSide: AutoPlaceEdge | null, pins: number,
  edge: AutoPlaceEdge, stack: number, maxStack: number, rules: GridRules,
): Layout {
  const vertical = edge === 'left' || edge === 'right'
  const [depthDim, runDim] = vertical ? [w, h] : [h, w]
  const runs = Math.ceil(n / stack)
  const pinAlongX = pinSide === 'left' || pinSide === 'right'
  const pinOnDepth = pinSide !== null && pinAlongX === vertical
  const pinOnRun = pinSide !== null && !pinOnDepth
  const away = OPPOSITE[edge]
  const runUp: AutoPlaceEdge = vertical ? 'top' : 'right'
  const [hl, hb, hr, ht] = rules.halo
  const depthHalo = vertical ? hl + hr : hb + ht
  const runHalo = vertical ? hb + ht : hl + hr

  // Even columns turn their pins towards the core, odd ones back towards them, so two columns share a channel.
  const positions = (count: number, dim: number, paired: boolean, haloSum: number) => {
    const at = [0]
    for (let i = 1; i < count; i++) {
      const gap = pinSide === null ? rules.open : paired && i % 2 === 1 ? rules.channel(pins * 2) : rules.abut
      at.push(at[i - 1] + dim + Math.max(gap, haloSum))
    }
    return at
  }
  const us = positions(stack, depthDim, pinOnDepth, depthHalo)
  const vs = positions(runs, runDim, pinOnRun, runHalo)
  const depth = us[stack - 1] + depthDim
  const run = vs[runs - 1] + runDim
  const [bw, bh] = vertical ? [depth, run] : [run, depth]

  const clear: Sides = [0, 0, 0, 0]
  const slots: Slot[] = []
  for (let i = 0; i < n; i++) {
    const col = i % stack
    const row = Math.floor(i / stack)
    const facing: AutoPlaceEdge | null = pinOnDepth
      ? (col % 2 === 0 ? away : edge)
      : pinOnRun ? (row % 2 === 0 ? runUp : OPPOSITE[runUp]) : null
    const flip = facing !== null && facing !== pinSide ? 1 : 0
    const u = us[col]
    const dx = vertical ? (edge === 'left' ? u : bw - u - w) : vs[row]
    const dy = vertical ? vs[row] : (edge === 'bottom' ? u : bh - u - h)
    const [px, py] = pinPoint(w, h, facing)
    slots.push({ dx, dy, o: pinAlongX ? set[flip][0] : set[0][flip], px: dx + px, py: dy + py })
    if (facing) {
      const reach = facing === 'left' ? dx : facing === 'right' ? bw - dx - w : facing === 'bottom' ? dy : bh - dy - h
      if (reach < 0.01) clear[SIDE[facing]] = rules.channel(pins)
    }
  }
  if (pinSide === null) clear.fill(rules.open)
  const holes = stack * runs - n
  return {
    edge, stack, w: bw, h: bh, slots, clear,
    shapeCost: DEPTH_COST * (depth - depthDim) + HOLE_COST * holes * runDim,
    depth,
    depthLimit: maxStack * (depthDim + Math.max(pinSide === null ? rules.open : rules.channel(pins * 2), depthHalo)),
  }
}

function weightedMedian(v: [number, number][]): number {
  v.sort((a, b) => a[0] - b[0])
  const half = v.reduce((s, e) => s + e[1], 0) / 2
  let run = 0
  for (const e of v) if ((run += e[1]) >= half) return e[0]
  return v[v.length - 1][0]
}

function weightedMean(v: readonly [number, number][]): number {
  return v.reduce((s, e) => s + e[0] * e[1], 0) / v.reduce((s, e) => s + e[1], 0)
}

/** Distance to the closest wall plus the length of the block side that this wall does not cover. */
function offWall(walls: readonly Wall[], x: number, y: number, w: number, h: number): number {
  let best = Infinity
  for (const wall of walls) {
    const vert = wall.edge === 'left' || wall.edge === 'right'
    const depth = wall.edge === 'left' ? x - wall.at
      : wall.edge === 'right' ? wall.at - x - w
        : wall.edge === 'bottom' ? y - wall.at : wall.at - y - h
    if (depth < -0.01) continue
    const lo = vert ? y : x
    const hi = lo + (vert ? h : w)
    best = Math.min(best, depth + (hi - lo) - (Math.min(hi, wall.hi) - Math.max(lo, wall.lo)))
  }
  return best
}

export async function computeDataflowMacroPlacement(
  targets: EffectiveMacroBox[],
  scene: FloorplanScene,
  allMacros: EffectiveMacroBox[],
  flow: PlacementFlow,
  opts: DataflowPlacementOptions,
): Promise<DataflowPlacementResult> {
  const D = MACRO_GRID_DEFAULTS
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const margin = opts.edgeMarginUm ?? round2(Math.min(10, Math.max(2, Math.min(dx1 - dx0, dy1 - dy0) * 0.005)))
  const abut = opts.pairGapUm ?? D.abutGapUm
  const open = opts.channelGapUm ?? D.channelGapUm
  const channel = (pins: number) => opts.pinChannelUm
    ?? round2(Math.min(D.maxPinChannelUm, Math.max(D.minPinChannelUm, (pins * D.trackPitchUm) / (D.channelLayers * D.trackUtil))))
  const maxStack = opts.maxStack ?? D.maxStack
  const stageSpan = (dx1 - dx0 + dy1 - dy0) / 4

  const moving = new Set(targets.map(m => m.inst_name))
  const fixed = allMacros.filter(m => !moving.has(m.inst_name) && !m.unplaced)
  const outline = outlineDistance(scene)
  const points = new Map(Array.from(flow.points, ([k, p]) => [k, outline.inside(p)] as const))
  for (const m of fixed) {
    const [w, h] = orientedSize(m.width, m.height, m.orient)
    points.set(`m:${m.inst_name}`, [m.llx + w / 2, m.lly + h / 2])
  }
  const linksOf = new Map<string, { w: number; stages: number; other: string }[]>()
  for (const l of flow.links) {
    for (const [me, other] of [[l.a, l.b], [l.b, l.a]]) {
      const list = linksOf.get(me)
      const link = { w: l.w, stages: l.stages, other }
      if (list) list.push(link)
      else linksOf.set(me, [link])
    }
  }
  const wires = flow.links.filter(l => l.wire && l.w > 0)
  if (!flow.links.some(l => l.wire || l.b.startsWith('mod:'))) return { ok: false, reason: 'no_links' }

  // Pin sides are read in the reference orientation, never in the current one.
  const profileOf = extractMacroPinProfiles(scene, targets.map(m => ({ ...m, orient: orientSet(m.orient)[0][0] })), opts.pinPackStore)
  const pinSideOf = (m: EffectiveMacroBox): AutoPlaceEdge | null => {
    const side = profileOf.get(m.inst_name)?.primaryPinSide
    return side === 'left' || side === 'right' || side === 'bottom' || side === 'top' ? side : null
  }
  const allWalls = dieWalls(scene)

  const forcedEdge = (m: EffectiveMacroBox) => matchZonePlanEntry(m, clusterKeyOf(m), opts.zonePlan || [])?.edge
  // A zone that covers only part of a group splits it.
  const groups = flow.groups.flatMap(g => [undefined, ...EDGES]
    .map(e => ({ ...g, members: g.members.filter(m => forcedEdge(m) === e) }))
    .filter(part => part.members.length))

  const makeBlock = (g: FlowGroup, members: EffectiveMacroBox[]): Block => {
    const m0 = members[0]
    const [w, h] = orientedSize(m0.width, m0.height, m0.orient)
    const pinSide = pinSideOf(m0)
    const pins = profileOf.get(m0.inst_name)?.totalPins ?? 0
    const halo: Sides = opts.respectHalo
      ? [0, 1, 2, 3].map(i => Math.max(...members.map(m => m.halo_um[i]))) as Sides
      : [0, 0, 0, 0]
    const forced = forcedEdge(m0)
    const wanted = forced ? [forced] : opts.edges?.length ? opts.edges : null
    const layouts: Layout[] = []
    for (const edge of wanted || EDGES) {
      for (let k = 1; k <= Math.min(maxStack, members.length); k++) {
        const l = buildLayout(members.length, w, h, orientSet(m0.orient), pinSide, pins, edge, k, maxStack, { abut, open, channel, halo })
        if (l.w <= dx1 - dx0 && l.h <= dy1 - dy0) layouts.push(l)
      }
    }
    const links = members.flatMap((m, member) => (linksOf.get(`m:${m.inst_name}`) || []).map(l => ({ member, ...l })))
    return {
      label: g.label, members, layouts, links, halo,
      weight: Math.max(members.length, links.reduce((s, l) => s + l.w, 0)),
      area: members.length * w * h,
      walls: Object.fromEntries(EDGES.map(e => [e, allWalls.filter(wl => wl.edge === e)])) as Block['walls'],
      wallCost: wanted ? FORCED_WALL_COST : WALL_COST,
    }
  }

  const fixedProfiles = extractMacroPinProfiles(scene, fixed, opts.pinPackStore)
  const obstacles: Obstacle[] = buildPlacementObstacles(
    scene,
    fixed,
    opts.userBlockages,
    opts.respectHalo,
    fixedProfiles,
    Boolean(opts.respectBlockages),
  )
    .flatMap(ob => {
      const isBlockage = ob.source !== 'macro'
      const p = ob.pinProfile
      const gapOn = (side: AutoPlaceEdge) => {
        if (isBlockage) return 0
        if (!p?.totalPins) return open
        return p.pinCounts[side] / p.totalPins >= 0.2 ? channel(p.pinCounts[side]) : abut
      }
      const gap: Sides = [gapOn('left'), gapOn('bottom'), gapOn('right'), gapOn('top')]
      const halo: Sides = isBlockage ? [0, 0, 0, 0] : [ob.bx0 - ob.hx0, ob.by0 - ob.hy0, ob.hx1 - ob.bx1, ob.hy1 - ob.by1]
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

  let lastYield = performance.now()
  const breathe = async () => {
    if (performance.now() - lastYield < 40) return
    await new Promise(resolve => setTimeout(resolve, 0))
    lastYield = performance.now()
  }

  const solve = async (blocks: Block[]): Promise<State | null> => {
    const homeOf = new Map<string, [number, number]>()
    blocks.forEach((b, i) => b.members.forEach((m, k) => homeOf.set(`m:${m.inst_name}`, [i, k])))
    const pinAt = (s: Spot, member: number): [number, number] => {
      const slot = s.layout.slots[s.perm[member]]
      return [s.x + slot.px, s.y + slot.py]
    }

    /** Best location of every free point (logic module, group centre) for the blocks placed so far. */
    const settle = (st: State) => {
      const xs = new Map<string, [number, number][]>()
      const ys = new Map<string, [number, number][]>()
      blocks.forEach((b, i) => {
        const s = st[i]
        if (!s) return
        for (const l of b.links) {
          if (homeOf.has(l.other) || points.has(l.other)) continue
          const [x, y] = pinAt(s, l.member)
          if (!xs.has(l.other)) {
            xs.set(l.other, [])
            ys.set(l.other, [])
          }
          xs.get(l.other)!.push([x, l.w])
          ys.get(l.other)!.push([y, l.w])
        }
      })
      const free = new Map<string, [number, number]>()
      for (const [k, v] of xs) free.set(k, outline.inside([weightedMedian(v), weightedMedian(ys.get(k)!)]))
      return free
    }
    const locate = (key: string, st: State, free: Map<string, [number, number]>, self = -1): [number, number] | null => {
      const home = homeOf.get(key)
      if (home) return home[0] !== self && st[home[0]] ? pinAt(st[home[0]]!, home[1]) : null
      return points.get(key) || free.get(key) || null
    }

    const keepOut = (b: Block, l: Layout, box: Sides, halo: Sides, gap: Sides, base: number, isBlockage = false): Sides => {
      if (isBlockage) {
        return [box[0] - l.w, box[1] - l.h, box[2], box[3]]
      }
      const sep = (mine: number, theirs: number) => Math.max(base, l.clear[mine], gap[theirs], b.halo[mine] + halo[theirs])
      return [box[0] - sep(2, 0) - l.w, box[1] - sep(3, 1) - l.h, box[2] + sep(0, 2), box[3] + sep(1, 3)]
    }
    const boxOf = (s: Spot): Sides => [s.x, s.y, s.x + s.layout.w, s.y + s.layout.h]
    const inside = (k: Sides, x: number, y: number) =>
      x > k[0] + 0.01 && x < k[2] - 0.01 && y > k[1] + 0.01 && y < k[3] - 0.01

    interface Around { k: Sides; box: Sides; poly?: [number, number][] }
    const surroundings = (i: number, l: Layout, st: State): Around[] => [
      ...obstacles.map(ob => ({ k: keepOut(blocks[i], l, ob.box, ob.halo, ob.gap, 0, ob.isBlockage), box: ob.box, poly: ob.poly })),
      ...st.flatMap((s, j) => (s && j !== i
        ? [{ k: keepOut(blocks[i], l, boxOf(s), blocks[j].halo, s.layout.clear, abut), box: boxOf(s) }] : [])),
    ]
    const legal = (b: Block, l: Layout, x: number, y: number, around: Around[]): boolean => {
      for (const { k, box, poly } of around) {
        if (!inside(k, x, y)) continue
        if (!poly) return false
        const pl = box[0] - k[0] - l.w, pb = box[1] - k[1] - l.h, pr = k[2] - box[2], pt = k[3] - box[3]
        if (polygonsOverlap([
          [x - pr, y - pt], [x + l.w + pl, y - pt], [x + l.w + pl, y + l.h + pb], [x - pr, y + l.h + pb],
        ], poly, 0.01)) return false
      }
      if (b.members.length === 1 && b.members[0].polygon && b.members[0].polygon.length >= 3) {
        return macroFitsInsideDie(b.members[0], x, y, l.slots[0]?.o ?? b.members[0].orient, scene)
      }
      const c = l.clear.map(v => Math.max(margin, v))
      return macroFitsInsideDie(
        { ...targets[0], polygon: undefined, width: l.w + c[0] + c[2], height: l.h + c[1] + c[3] },
        x - c[0], y - c[1], 'N', scene,
      )
    }
    /** Area of the unusable slivers this position leaves next to neighbours and die walls, per um of block side. */
    const pocket = (l: Layout, x: number, y: number, around: Around[]): number => {
      let cost = 0
      const sliver = (gap: number, need: number, len: number, side: number) => {
        if (len > 0 && gap > need + 0.5 && gap < need + POCKET_UM) cost += ((gap - need) * len) / side
      }
      const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.min(a1, b1) - Math.max(a0, b0)
      for (const { k, box } of around) {
        const oy = overlap(y, y + l.h, box[1], box[3])
        const ox = overlap(x, x + l.w, box[0], box[2])
        sliver(x - box[2], k[2] - box[2], oy, l.h)
        sliver(box[0] - x - l.w, box[0] - l.w - k[0], oy, l.h)
        sliver(y - box[3], k[3] - box[3], ox, l.w)
        sliver(box[1] - y - l.h, box[1] - l.h - k[1], ox, l.w)
      }
      const c = l.clear.map(v => Math.max(margin, v))
      for (const wl of allWalls) {
        const vert = wl.edge === 'left' || wl.edge === 'right'
        const len = vert ? overlap(y, y + l.h, wl.lo, wl.hi) : overlap(x, x + l.w, wl.lo, wl.hi)
        const gap = wl.edge === 'left' ? x - wl.at : wl.edge === 'right' ? wl.at - x - l.w
          : wl.edge === 'bottom' ? y - wl.at : wl.at - y - l.h
        sliver(gap, c[SIDE[wl.edge]], len, vert ? l.h : l.w)
      }
      return cost
    }
    const wallTerm = (b: Block, l: Layout, x: number, y: number) => {
      // Only the wall the grid was built for counts; a row touching a side wall would be a deep stack.
      const off = offWall(b.walls[l.edge], x, y, l.w, l.h)
      return b.weight * (b.wallCost * off + l.shapeCost
        + EXCESS_DEPTH_COST * Math.max(0, off - margin + l.depth - l.depthLimit))
    }
    /** Linear in distance, plus a term that spreads a chain evenly over the flop stages it crosses. */
    const costAt = (l: BlockLink, d: number) => l.w * d * (1 + d / (stageSpan * (l.stages + 1)))
    const linkCost = (l: BlockLink, a: [number, number], b: [number, number]) => costAt(l, outline.between(a, b))

    /** Links between members of the same block; listed from both ends, hence the half. */
    const innerCost = (i: number, s: Spot) => {
      let c = 0
      for (const l of blocks[i].links) {
        const home = homeOf.get(l.other)
        if (home?.[0] !== i) continue
        const [ax, ay] = pinAt(s, l.member)
        const [bx, by] = pinAt(s, home[1])
        c += costAt(l, Math.abs(ax - bx) + Math.abs(ay - by)) / 2
      }
      return c
    }
    const wireCost = (i: number, s: Spot, st: State, free: Map<string, [number, number]>) => {
      let c = innerCost(i, s)
      for (const l of blocks[i].links) {
        const at = locate(l.other, st, free, i)
        if (at) c += linkCost(l, pinAt(s, l.member), at)
      }
      return c
    }

    const bestSpot = (i: number, st: State, free: Map<string, [number, number]>): Spot | null => {
      const b = blocks[i]
      const n = b.members.length
      const forward = b.members.map((_, k) => k)
      const orders = n > 1 ? [forward, forward.map(k => n - 1 - k)] : [forward]
      let best: Spot | null = null
      let bestCost = Infinity
      const tx: [number, number][] = []
      const ty: [number, number][] = []
      const outside: { l: BlockLink; at: [number, number] }[] = []
      for (const l of b.links) {
        const at = locate(l.other, st, free, i)
        if (!at) continue
        outside.push({ l, at })
        tx.push([at[0], l.w])
        ty.push([at[1], l.w])
      }
      const centres = tx.length
        ? [[weightedMedian(tx), weightedMedian(ty)], [weightedMean(tx), weightedMean(ty)]]
        : [[(dx0 + dx1) / 2, (dy0 + dy1) / 2]]
      for (const l of b.layouts) {
        const around = surroundings(i, l, st)
        const inner = orders.map(perm => innerCost(i, { x: 0, y: 0, layout: l, perm }))
        const c = l.clear.map(v => Math.max(margin, v))
        const vert = l.edge === 'left' || l.edge === 'right'
        const mids = centres.map(([cx, cy]) => (vert
          ? Math.min(dy1 - c[3] - l.h, Math.max(dy0 + c[1], cy - l.h / 2))
          : Math.min(dx1 - c[2] - l.w, Math.max(dx0 + c[0], cx - l.w / 2))))
        const consider = (px: number, py: number) => {
          const x = round2(px)
          const y = round2(py)
          // Cheapest checks first: most positions are already worse on the wall term alone.
          const base = wallTerm(b, l, x, y)
          if (base >= bestCost) return
          let slivers: number | null = null
          for (const [k, perm] of orders.entries()) {
            const s: Spot = { x, y, layout: l, perm }
            let cost = base + inner[k]
            for (const { l: link, at } of outside) {
              cost += linkCost(link, pinAt(s, link.member), at)
              if (cost >= bestCost) break
            }
            if (cost >= bestCost - 1e-6) continue
            slivers ??= b.weight * POCKET_COST * pocket(l, x, y, around)
            cost += slivers
            if (cost >= bestCost - 1e-6) continue
            if (!legal(b, l, x, y, around)) return
            best = s
            bestCost = cost
          }
        }
        const along = [...mids, ...around.flatMap(({ k }) => (vert ? [k[1], k[3]] : [k[0], k[2]]))]
        for (const wl of allWalls) {
          if (wl.edge !== l.edge) continue
          const at = wl.edge === 'left' ? wl.at + c[0] : wl.edge === 'right' ? wl.at - c[2] - l.w
            : wl.edge === 'bottom' ? wl.at + c[1] : wl.at - c[3] - l.h
          const ends = vert ? [wl.lo + c[1], wl.hi - c[3] - l.h] : [wl.lo + c[0], wl.hi - c[2] - l.w]
          for (const v of [...along, ...ends]) {
            if (vert) consider(at, v)
            else consider(v, at)
          }
        }
        // In front of a neighbour, when the walls are full or the link to it is worth the depth.
        for (const { k, box } of around) {
          if (vert) for (const y of [...mids, box[1], box[3] - l.h]) consider(l.edge === 'left' ? k[2] : k[0], y)
          else for (const x of [...mids, box[0], box[2] - l.w]) consider(x, l.edge === 'bottom' ? k[3] : k[1])
        }
      }
      return best
    }

    const insertAll = (order: readonly number[], st: State): boolean => {
      for (const i of order) {
        const s = bestSpot(i, st, settle(st))
        if (!s) return false
        st[i] = s
      }
      return true
    }
    const totalCost = (st: State) => {
      const free = settle(st)
      let c = 0
      blocks.forEach((b, i) => {
        const s = st[i]!
        c += wallTerm(b, s.layout, s.x, s.y)
          + b.weight * POCKET_COST * pocket(s.layout, s.x, s.y, surroundings(i, s.layout, st))
        for (const l of b.links) {
          const at = locate(l.other, st, free)
          if (!at) continue
          c += linkCost(l, pinAt(s, l.member), at) * (homeOf.has(l.other) ? 0.5 : 1)
        }
      })
      return c
    }

    const ids = blocks.map((_, i) => i)
    let best: State | null = null
    let bestCost = Infinity
    for (const key of [(b: Block) => b.weight, (b: Block) => b.area]) {
      const st: State = blocks.map(() => null)
      const order = [...ids].sort((a, b) => key(blocks[b]) - key(blocks[a]) || a - b)
      if (!insertAll(order, st)) continue
      const cost = totalCost(st)
      if (cost < bestCost) {
        best = st
        bestCost = cost
      }
      await breathe()
    }
    if (!best) return null

    const rand = mulberry32(blocks.length)
    let budget = Math.min(1500, Math.max(120, Math.round(60_000 / (blocks.length + obstacles.length))))
    let stale = blocks.length === 1 ? Infinity : 0
    while (budget > 0 && stale++ < 60 + 6 * blocks.length) {
      const base: State = best
      const size = Math.min(blocks.length, 1 + Math.floor(rand() * 5))
      const seed = base[Math.floor(rand() * blocks.length)]!
      const nearby = rand() < 0.5
      const picked = ids
        .map(i => ({ i, key: nearby ? Math.abs(base[i]!.x - seed.x) + Math.abs(base[i]!.y - seed.y) : rand() }))
        .sort((a, b) => a.key - b.key)
        .slice(0, size)
        .map(e => ({ i: e.i, key: rand() }))
        .sort((a, b) => a.key - b.key)
        .map(e => e.i)
      const st = [...base]
      for (const i of picked) st[i] = null
      budget -= size
      if (insertAll(picked, st)) {
        const cost = totalCost(st)
        if (cost < bestCost - 1e-6) {
          best = st
          bestCost = cost
          stale = 0
        }
      }
      await breathe()
    }

    // Last look at every block on its own, so none stays where only an earlier neighbour made sense.
    for (let round = 0; round < 3; round++) {
      let changed = false
      for (const i of ids) {
        const st: State = [...best]
        st[i] = null
        if (!insertAll([i], st)) continue
        const cost = totalCost(st)
        if (cost < bestCost - 1e-6) {
          best = st
          bestCost = cost
          changed = true
        }
        await breathe()
      }
      if (!changed) break
    }

    // Members of a block are interchangeable: reorder them only where the bit order costs real distance.
    for (let round = 0; round < 3; round++) {
      let changed = false
      const free = settle(best)
      for (const i of ids) {
        const n = blocks[i].members.length
        for (let a = 0; a < n; a++) {
          for (let b = a + 1; b < n; b++) {
            const s: Spot = best[i]!
            const perm = [...s.perm]
            ;[perm[a], perm[b]] = [perm[b], perm[a]]
            const next = { ...s, perm }
            if (wireCost(i, next, best, free) < wireCost(i, s, best, free) * 0.995 - 1e-6) {
              best = best.map((v, j) => (j === i ? next : v))
              changed = true
            }
          }
        }
        await breathe()
      }
      if (!changed) break
    }
    return best
  }

  // A block must not claim more than about half a die side; larger groups are cut in name (bit) order.
  let solved: State | null = null
  let blocks: Block[] = []
  for (const share of [0.5, 0.25, 0.1, 0]) {
    const next = groups.flatMap(g => {
      const [w, h] = orientedSize(g.members[0].width, g.members[0].height, g.members[0].orient)
      const perRun = Math.floor((share * Math.min(dx1 - dx0, dy1 - dy0)) / (Math.max(w, h) + open))
      const cap = Math.max(1, perRun * maxStack)
      const parts = Math.ceil(g.members.length / cap)
      return Array.from({ length: parts }, (_, p) => makeBlock(g, g.members.slice(
        Math.round((p * g.members.length) / parts), Math.round(((p + 1) * g.members.length) / parts))))
    })
    if (next.length === blocks.length) continue
    blocks = next
    if (blocks.every(b => b.layouts.length)) solved = await solve(blocks)
    if (solved) break
  }
  if (!solved) return { ok: false, reason: 'no_space' }

  const placed = new Map<string, Spot & { m: EffectiveMacroBox; o: Orient }>()
  blocks.forEach((b, i) => {
    const s = solved![i]!
    b.members.forEach((m, k) => {
      const slot = s.layout.slots[s.perm[k]]
      placed.set(m.inst_name, { ...s, m, x: round2(s.x + slot.dx), y: round2(s.y + slot.dy), o: slot.o })
    })
  })
  const placements = Array.from(placed.values(), p => ({ inst_name: p.m.inst_name, llx: p.x, lly: p.y, orient: p.o }))

  const clean = (list: readonly { inst_name: string; llx: number; lly: number; orient: Orient }[]) => {
    if (list.length < targets.length) return false
    const map = new Map(opts.existingOverrides)
    if (!opts.respectHalo) {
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
    for (const p of list) {
      map.set(p.inst_name, {
        ...p,
        halo_um: opts.respectHalo ? placed.get(p.inst_name)!.m.halo_um : [0, 0, 0, 0],
        locked: false,
        unplaced: false,
      })
    }
    const chk = evaluateSandboxState(scene, map)
    return !list.some(p => chk.outOfBounds.has(p.inst_name) || chk.overlapping.has(p.inst_name))
  }
  if (!clean(placements)) return { ok: false, reason: 'no_space' }

  /** Average wire length, and the same plus the distance kept from the wall. */
  const measure = (list: readonly { inst_name: string; llx: number; lly: number; orient: Orient }[]) => {
    const at = new Map(points)
    let wall = 0
    for (const p of list) {
      const { m } = placed.get(p.inst_name)!
      const [w, h] = orientedSize(m.width, m.height, p.orient)
      at.set(`m:${p.inst_name}`, [p.llx + w / 2, p.lly + h / 2])
      wall += WALL_COST * offWall(allWalls, p.llx, p.lly, w, h)
    }
    // Two groups of a diagram meet in a free point: both halves of the way together are one link.
    const meets = new Map<string, { xs: [number, number][]; ys: [number, number][] }>()
    for (const l of wires) {
      const a = at.get(l.a)
      if (!a || !l.b.startsWith('edge:')) continue
      const e = meets.get(l.b) || { xs: [], ys: [] }
      e.xs.push([a[0], l.w])
      e.ys.push([a[1], l.w])
      meets.set(l.b, e)
    }
    for (const [k, e] of meets) at.set(k, outline.inside([weightedMedian(e.xs), weightedMedian(e.ys)]))
    let sum = 0
    let weight = 0
    for (const l of wires) {
      const a = at.get(l.a)
      const b = at.get(l.b)
      if (!a || !b) continue
      sum += l.w * outline.between(a, b)
      weight += meets.has(l.b) ? l.w / 2 : l.w
    }
    const avg = sum / Math.max(1e-6, weight)
    return { avg, score: avg + wall / Math.max(1, list.length) }
  }
  const current = targets.map(m => ({ inst_name: m.inst_name, llx: m.llx, lly: m.lly, orient: m.orient }))
  const allPlaced = targets.every(m => !m.unplaced)
  const before = allPlaced ? measure(current) : null
  const after = measure(placements)
  const same = allPlaced && current.every(c => {
    const p = placed.get(c.inst_name)!
    return Math.abs(p.x - c.llx) < 0.02 && Math.abs(p.y - c.lly) < 0.02 && p.o === c.orient
  })
  return {
    ok: true,
    placements,
    beforeUm: before?.avg ?? null,
    afterUm: after.avg,
    improved: !same && (!before || !clean(current) || after.score <= before.score * KEEP_RATIO),
    blocks: blocks.map((b, i) => ({
      label: b.label, count: b.members.length, edge: solved![i]!.layout.edge, stack: solved![i]!.layout.stack,
    })),
    unlinked: targets.filter(m => !linksOf.get(`m:${m.inst_name}`)?.some(l => !/^(bus|cluster):/.test(l.other))).length,
    anchored: flow.links.some(l => points.has(l.a) || points.has(l.b)),
  }
}
