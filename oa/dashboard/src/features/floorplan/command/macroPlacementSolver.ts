/** DRC-free Unplace Staging Tray & Multi-Candidate QoR-Driven Smart Macro Auto-Placement Solver. */
import { clamp, round2 } from '@/lib/math'
import {
  evaluateSandboxState,
  macroWorldBodyRects,
  macroWorldHaloRects,
  macroWorldPolygon,
  offsetPolygonHalo,
  orientedSize,
  pointInPolygon,
  polygonsOverlap,
  rectInsidePolygonExact,
  type EditableBlockage,
  type EffectiveMacroBox,
  type FloorplanScene,
  type MacroOverride,
  type Orient,
} from '../floorplanApi'
import type { PinPackStore } from '../pinPack'
import type { RoutingPackStore } from '../routingPack'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'
import { compileWildcardMatcher } from './engineTypesAndMatchers'
import {
  evaluatePlacementQoR,
  extractCongestionZones,
  extractMacroPinProfiles,
  findModuleAffinityPoint,
  type CongestionZone,
  type MacroPinProfile,
  type PlacementOptimizeTarget,
  type PlacementQoRMetrics,
} from './macroPlacementAnalysis'

export type UnplaceTraySide = 'bottom' | 'right' | 'top' | 'left'
export type AutoPlaceEdge = 'left' | 'right' | 'top' | 'bottom'
export type AutoPlaceStrategy = 'perimeter' | 'affinity' | 'bist_grouped' | 'corners'

export interface ZonePlanEntry {
  target: string
  edge: AutoPlaceEdge
  priority?: number
}

export interface SolvedMacroPlacement {
  inst_name: string
  llx: number
  lly: number
  ow: number
  oh: number
  orient: Orient
  halo_um: [number, number, number, number]
  unplaced: boolean
  assignedEdge?: AutoPlaceEdge
  clusterKey?: string
}

export interface UnplaceStagingResult {
  placements: SolvedMacroPlacement[]
  side: UnplaceTraySide
  trayBbox: [number, number, number, number]
  unionWithDieBbox: [number, number, number, number]
}

export interface SmartAutoPlaceResult {
  placements: SolvedMacroPlacement[]
  overflowUnplaced: SolvedMacroPlacement[]
  /** True only when 100% of target macros are legally placed inside the die outline with 0 overlaps & 0 OOB. */
  allPlaced: boolean
  strategy: AutoPlaceStrategy
  usedEdges: AutoPlaceEdge[]
  placedCount: number
  overflowCount: number
  drcOverlaps: number
  drcOutOfBounds: number
  avoidedBlockages: number
  avoidedFixedMacros: number
  coreOpenPct: number
  bbox: [number, number, number, number]
  qor: PlacementQoRMetrics
  candidatesEvaluated: number
  winningProfile: string
  zonePlanAppliedCount: number
  sliversCleaned: number
}

export interface ObstacleBox {
  source: 'macro' | 'hard_blockage' | 'soft_blockage'
  key: string
  bx0: number
  by0: number
  bx1: number
  by1: number
  hx0: number
  hy0: number
  hx1: number
  hy1: number
  isPoly: boolean
  poly?: [number, number][]
  /** Exact rectilinear decomposition of the obstacle body (null if non-rectilinear). */
  bodyRects?: [number, number, number, number][] | null
  /** Exact rectilinear decomposition of the obstacle halo footprint (null if non-rectilinear). */
  haloRects?: [number, number, number, number][] | null
  pinProfile?: MacroPinProfile
}

interface MacroItem {
  m: EffectiveMacroBox
  ow: number
  oh: number
  hl: number
  hb: number
  hr: number
  ht: number
  isPoly: boolean
  /** Exact oriented body sub-rectangles relative to (llx=0, lly=0), or null if diagonal polygon. */
  localBodyRects?: [number, number, number, number][] | null
  clusterKey: string
  isAnchor: boolean
  pinProfile?: MacroPinProfile
  forcedEdge?: AutoPlaceEdge
  forcedPriority?: number
}

interface MacroCluster {
  key: string
  items: MacroItem[]
  totalArea: number
  maxW: number
  maxH: number
  sumW: number
  sumH: number
  isAnchor: boolean
  isBist: boolean
  affinityPoint: [number, number] | null
  idealPinWall: AutoPlaceEdge | null
  forcedEdge: AutoPlaceEdge | null
  forcedPriority: number
}

interface CandidateProfile {
  name: string
  edges: AutoPlaceEdge[]
  strategy: AutoPlaceStrategy
  depthCap: number
  pinWeight: number
  affinityWeight: number
  balanceWeight: number
  intrusionWeight: number
  primCornerFlip: boolean
}

function segIntersectStrict(
  a1: [number, number],
  a2: [number, number],
  b1: [number, number],
  b2: [number, number],
  eps = 1e-4,
): boolean {
  const ori = (p: [number, number], q: [number, number], r: [number, number]) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  const o1 = ori(a1, a2, b1)
  const o2 = ori(a1, a2, b2)
  const o3 = ori(b1, b2, a1)
  const o4 = ori(b1, b2, a2)
  return ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))
}

/** Exact containment test for rectangular or rectilinear-polygon macros inside arbitrary rectilinear Die polygons. */
export function macroFitsInsideDie(
  m: EffectiveMacroBox,
  llx: number,
  lly: number,
  orient: Orient,
  scene: FloorplanScene,
  marginX = 0,
  marginY = 0,
): boolean {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const [ow, oh] = orientedSize(m.width, m.height, orient)
  if (llx < dx0 + marginX - 0.01 || llx + ow > dx1 - marginX + 0.01) return false
  if (lly < dy0 + marginY - 0.01 || lly + oh > dy1 - marginY + 0.01) return false

  const diePoly = scene.die_polygon
  if (!diePoly || diePoly.length <= 4) return true

  // Exact rectilinear sub-rectangle containment (handles 30~40-vertex Analog IPs flush-fitting into notched dies!)
  const bodyRects = macroWorldBodyRects({ ...m, llx, lly, orient })
  if (bodyRects && bodyRects.length > 0) {
    return bodyRects.every(r => rectInsidePolygonExact(r, diePoly, 0.02))
  }

  const worldPoly = macroWorldPolygon({ ...m, llx, lly, orient })
  for (let i = 0; i < worldPoly.length; i++) {
    const [ax, ay] = worldPoly[i]
    if (!pointInPolygon(ax, ay, diePoly, true, 0.02)) return false
    const [bx, by] = worldPoly[(i + 1) % worldPoly.length]
    if (!pointInPolygon((ax + bx) * 0.5, (ay + by) * 0.5, diePoly, true, 0.02)) return false
  }
  for (const [px, py] of diePoly) {
    if (pointInPolygon(px, py, worldPoly, false, 0.02)) return false
  }
  const nW = worldPoly.length
  const nD = diePoly.length
  for (let i = 0; i < nW; i++) {
    const a1 = worldPoly[i]
    const a2 = worldPoly[(i + 1) % nW]
    for (let j = 0; j < nD; j++) {
      if (segIntersectStrict(a1, a2, diePoly[j], diePoly[(j + 1) % nD], 1e-3)) return false
    }
  }
  return true
}

function macroToObstacle(
  m: EffectiveMacroBox,
  llx: number,
  lly: number,
  orient: Orient,
  respectHalo: boolean,
  pinProfile?: MacroPinProfile,
): ObstacleBox {
  const [ow, oh] = orientedSize(m.width, m.height, orient)
  const [hl, hb, hr, ht] = respectHalo ? m.halo_um : [0, 0, 0, 0]
  const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
  const placedM = { ...m, llx, lly, orient }
  const worldPoly = isPoly ? macroWorldPolygon(placedM) : undefined
  const haloPoly = isPoly && worldPoly
    ? (respectHalo && (hl > 0 || hb > 0 || hr > 0 || ht > 0) ? offsetPolygonHalo(worldPoly, m.halo_um) : worldPoly)
    : undefined
  const bodyRects = macroWorldBodyRects(placedM)
  const haloRects = macroWorldHaloRects(placedM, respectHalo)
  return {
    source: 'macro',
    key: `m:${m.inst_name}`,
    bx0: llx,
    by0: lly,
    bx1: llx + ow,
    by1: lly + oh,
    hx0: llx - hl,
    hy0: lly - hb,
    hx1: llx + ow + hr,
    hy1: lly + oh + ht,
    isPoly,
    poly: haloPoly,
    bodyRects,
    haloRects,
    pinProfile,
  }
}

export function buildPlacementObstacles(
  scene: FloorplanScene,
  fixedMacros: EffectiveMacroBox[],
  userBlockages: readonly EditableBlockage[] | undefined,
  respectHalo: boolean,
  pinProfiles?: Map<string, MacroPinProfile>,
  respectBlockages = false,
): ObstacleBox[] {
  const obs: ObstacleBox[] = []
  for (const m of fixedMacros) {
    if (m.unplaced) continue
    obs.push(macroToObstacle(m, m.llx, m.lly, m.orient, respectHalo, pinProfiles?.get(m.inst_name)))
  }
  // By default, placement blockages (DEF hard/soft/partial) are std-cell keepouts around prior
  // macro locations and MUST NOT obstruct macro auto-placement unless explicitly requested.
  if (!respectBlockages) return obs

  const { active } = resolveEffectiveBlockages(scene.regions, userBlockages)
  for (const blk of active) {
    if (blk.kind !== 'blockage') continue
    if (!blk.points || blk.points.length < 3) continue
    let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity
    for (const [px, py] of blk.points) {
      if (px < rx0) rx0 = px
      if (py < ry0) ry0 = py
      if (px > rx1) rx1 = px
      if (py > ry1) ry1 = py
    }
    if (rx1 - rx0 < 0.05 || ry1 - ry0 < 0.05) continue
    const isPoly = blk.points.length > 4
    obs.push({
      source: 'hard_blockage',
      key: `b:${blk.id}`,
      bx0: rx0,
      by0: ry0,
      bx1: rx1,
      by1: ry1,
      hx0: rx0,
      hy0: ry0,
      hx1: rx1,
      hy1: ry1,
      isPoly,
      poly: isPoly ? blk.points : undefined,
    })
  }
  return obs
}

function findBlockingObstacle(
  llx: number,
  lly: number,
  it: MacroItem,
  obstacles: readonly ObstacleBox[],
  gapX: number,
  gapY: number,
  respectSoft: boolean,
): { ob: ObstacleBox; leftWall: number; bottomWall: number; rightWall: number; topWall: number } | null {
  const cx0 = llx
  const cy0 = lly
  const cx1 = llx + it.ow
  const cy1 = lly + it.oh
  for (const ob of obstacles) {
    if (ob.source === 'soft_blockage' && !respectSoft) continue
    const isMacroOb = ob.source === 'macro'
    const effGapX = isMacroOb ? gapX : 0
    const effGapY = isMacroOb ? gapY : 0
    const leftWall = isMacroOb ? Math.min(ob.bx0 - effGapX, ob.hx0 - it.hr) : ob.bx0
    const rightWall = isMacroOb ? Math.max(ob.bx1 + effGapX, ob.hx1 + it.hl) : ob.bx1
    const bottomWall = isMacroOb ? Math.min(ob.by0 - effGapY, ob.hy0 - it.ht) : ob.by0
    const topWall = isMacroOb ? Math.max(ob.by1 + effGapY, ob.hy1 + it.hb) : ob.by1

    if (cx0 < rightWall - 0.01 && cx1 > leftWall + 0.01 && cy0 < topWall - 0.01 && cy1 > bottomWall + 0.01) {
      // Exact rectilinear sub-rectangle collision check:
      // Allows SRAMs to fit inside concave cavities of 30~40-vertex Analog IP polygons AND returns
      // the colliding sub-rect's exact wall so strip sweep steps cleanly into the next bay!
      const obBodyRects = ob.bodyRects
      const obHaloRects = isMacroOb ? ob.haloRects : ob.bodyRects
      const candLocalRects = it.localBodyRects
      if ((ob.isPoly || it.isPoly) && obBodyRects && obHaloRects && candLocalRects) {
        let hitWall: { leftWall: number; bottomWall: number; rightWall: number; topWall: number } | null = null
        for (let oi = 0; oi < obBodyRects.length && !hitWall; oi++) {
          const obB = obBodyRects[oi]
          const obH = obHaloRects[oi]
          const subL = isMacroOb ? Math.min(obB[0] - effGapX, obH[0] - it.hr) : obB[0]
          const subR = isMacroOb ? Math.max(obB[2] + effGapX, obH[2] + it.hl) : obB[2]
          const subB = isMacroOb ? Math.min(obB[1] - effGapY, obH[1] - it.ht) : obB[1]
          const subT = isMacroOb ? Math.max(obB[3] + effGapY, obH[3] + it.hb) : obB[3]
          for (const cr of candLocalRects) {
            const r0 = llx + cr[0]
            const r1 = lly + cr[1]
            const r2 = llx + cr[2]
            const r3 = lly + cr[3]
            if (r0 < subR - 0.01 && r2 > subL + 0.01 && r1 < subT - 0.01 && r3 > subB + 0.01) {
              hitWall = { leftWall: subL, bottomWall: subB, rightWall: subR, topWall: subT }
              break
            }
          }
        }
        if (!hitWall) continue
        return { ob, ...hitWall }
      }
      if (ob.isPoly && ob.poly) {
        const padL = isMacroOb ? Math.max(effGapX, it.hl) : 0
        const padB = isMacroOb ? Math.max(effGapY, it.hb) : 0
        const padR = isMacroOb ? Math.max(effGapX, it.hr) : 0
        const padT = isMacroOb ? Math.max(effGapY, it.ht) : 0
        const candPoly: [number, number][] = [
          [cx0 - padL, cy0 - padB],
          [cx1 + padR, cy0 - padB],
          [cx1 + padR, cy1 + padT],
          [cx0 - padL, cy1 + padT],
        ]
        if (!polygonsOverlap(candPoly, ob.poly, 0.01)) continue
      } else if (it.isPoly) {
        const candWorld = macroWorldPolygon({ ...it.m, llx, lly, orient: it.m.orient })
        const hasHalo = isMacroOb && (it.hl > 0 || it.hb > 0 || it.hr > 0 || it.ht > 0)
        const candHalo = hasHalo ? offsetPolygonHalo(candWorld, [it.hl, it.hb, it.hr, it.ht]) : candWorld
        const obRect: [number, number][] = isMacroOb
          ? [
              [ob.hx0 - effGapX, ob.hy0 - effGapY],
              [ob.hx1 + effGapX, ob.hy0 - effGapY],
              [ob.hx1 + effGapX, ob.hy1 + effGapY],
              [ob.hx0 - effGapX, ob.hy1 + effGapY],
            ]
          : [
              [ob.bx0, ob.by0],
              [ob.bx1, ob.by0],
              [ob.bx1, ob.by1],
              [ob.bx0, ob.by1],
            ]
        if (!polygonsOverlap(candHalo, obRect, 0.01)) continue
      }
      return { ob, leftWall, bottomWall, rightWall, topWall }
    }
  }
  return null
}

export function clusterKeyOf(m: EffectiveMacroBox): string {
  if (m.bist_group) return `bist:${m.bist_group}`
  const raw = m.hier_prefix || (() => {
    const idx = m.inst_name.lastIndexOf('/')
    return idx > 0 ? m.inst_name.slice(0, idx) : ''
  })()
  if (raw) {
    const segs = raw.split('/').filter(Boolean)
    return `hier:${segs.slice(0, 2).join('/')}`
  }
  return `master:${m.master}`
}

export function matchZonePlanEntry(
  m: EffectiveMacroBox,
  cKey: string,
  zonePlan: readonly ZonePlanEntry[],
): ZonePlanEntry | null {
  for (const zp of zonePlan) {
    const raw = zp.target.trim()
    if (!raw) continue
    if (raw.toLowerCase() === cKey.toLowerCase()) return zp
    if (raw.toLowerCase().startsWith('bist:')) {
      const grp = raw.slice(5).trim()
      if (m.bist_group && compileWildcardMatcher(grp)(m.bist_group)) return zp
    } else if (raw.toLowerCase().startsWith('hier:')) {
      const pref = raw.slice(5).trim()
      const hm = compileWildcardMatcher(`${pref}*`)
      if (hm(m.hier_prefix || m.inst_name)) return zp
    } else {
      const matcher = compileWildcardMatcher(raw)
      if (
        matcher(m.inst_name)
        || matcher(m.master)
        || (m.bist_group && matcher(m.bist_group))
        || (m.hier_prefix && matcher(m.hier_prefix))
      ) {
        return zp
      }
    }
  }
  return null
}

function buildClusters(
  macros: EffectiveMacroBox[],
  scene: FloorplanScene,
  respectHalo: boolean,
  strategy: AutoPlaceStrategy,
  pinProfiles: Map<string, MacroPinProfile>,
  zonePlan: readonly ZonePlanEntry[],
): { clusters: MacroCluster[]; zonePlanAppliedCount: number } {
  const byKey = new Map<string, MacroItem[]>()
  let zonePlanAppliedCount = 0

  for (const m of macros) {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const [hl, hb, hr, ht] = respectHalo ? m.halo_um : [0, 0, 0, 0]
    const isAnchor = m.kind === 'subblock'
    const baseKey = isAnchor ? `anchor:${m.inst_name}` : clusterKeyOf(m)
    const zp = zonePlan.length ? matchZonePlanEntry(m, baseKey, zonePlan) : null
    if (zp) zonePlanAppliedCount++
    // If a zonePlan splits part of a cluster to a specific edge, keep that slice grouped cleanly
    const cKey = zp ? `${baseKey}@${zp.edge}` : baseKey
    const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
    const localBodyRects = macroWorldBodyRects({ ...m, llx: 0, lly: 0 })
    const item: MacroItem = {
      m,
      ow,
      oh,
      hl,
      hb,
      hr,
      ht,
      isPoly,
      localBodyRects,
      clusterKey: cKey,
      isAnchor,
      pinProfile: pinProfiles.get(m.inst_name),
      forcedEdge: zp?.edge,
      forcedPriority: zp?.priority ?? 0,
    }
    const list = byKey.get(cKey)
    if (list) list.push(item)
    else byKey.set(cKey, [item])
  }

  const origByName = new Map(scene.macros.map(m => [m.inst_name, m]))
  const [dx0, dy0, dx1, dy1] = scene.die_bbox

  const findAffinityForCluster = (items: MacroItem[]): [number, number] | null => {
    let sumX = 0
    let sumY = 0
    let cnt = 0
    for (const it of items) {
      const pt = findModuleAffinityPoint(it.m, scene)
      if (pt) {
        sumX += pt[0]
        sumY += pt[1]
        cnt++
      }
    }
    if (cnt > 0) return [sumX / cnt, sumY / cnt]

    if (strategy === 'affinity') {
      let sx = 0
      let sy = 0
      let ocnt = 0
      for (const it of items) {
        const orig = origByName.get(it.m.inst_name)
        if (!orig) continue
        const [oow, ooh] = orientedSize(orig.width, orig.height, orig.orient)
        const ocx = orig.llx + oow * 0.5
        const ocy = orig.lly + ooh * 0.5
        if (ocx >= dx0 && ocx <= dx1 && ocy >= dy0 && ocy <= dy1) {
          sx += ocx
          sy += ocy
          ocnt++
        }
      }
      if (ocnt > 0) return [sx / ocnt, sy / ocnt]
    }
    return null
  }

  const clusters: MacroCluster[] = []
  for (const [key, items] of byKey.entries()) {
    items.sort((a, b) => {
      const mCmp = a.m.master.localeCompare(b.m.master)
      if (mCmp !== 0) {
        const areaDiff = b.ow * b.oh - a.ow * a.oh
        if (Math.abs(areaDiff) > 1) return areaDiff
        return mCmp
      }
      return a.m.inst_name.localeCompare(b.m.inst_name, undefined, { numeric: true })
    })
    let totalArea = 0
    let maxW = 0
    let maxH = 0
    let sumW = 0
    let sumH = 0
    const pinWallVotes: Record<AutoPlaceEdge, number> = { left: 0, right: 0, top: 0, bottom: 0 }
    let pinVoted = 0
    for (const it of items) {
      totalArea += it.ow * it.oh
      if (it.ow > maxW) maxW = it.ow
      if (it.oh > maxH) maxH = it.oh
      sumW += it.ow
      sumH += it.oh
      const ideal = it.pinProfile?.idealWall
      if (ideal) {
        pinWallVotes[ideal]++
        pinVoted++
      }
    }
    let idealPinWall: AutoPlaceEdge | null = null
    if (pinVoted > 0) {
      const topWall = (['left', 'right', 'top', 'bottom'] as AutoPlaceEdge[])
        .sort((a, b) => pinWallVotes[b] - pinWallVotes[a])[0]
      if (pinWallVotes[topWall] / pinVoted >= 0.5) idealPinWall = topWall
    }

    clusters.push({
      key,
      items,
      totalArea,
      maxW,
      maxH,
      sumW,
      sumH,
      isAnchor: items[0].isAnchor,
      isBist: key.startsWith('bist:'),
      affinityPoint: findAffinityForCluster(items),
      idealPinWall,
      forcedEdge: items[0].forcedEdge ?? null,
      forcedPriority: items[0].forcedPriority ?? 0,
    })
  }

  clusters.sort((a, b) => {
    if (a.forcedEdge !== null && b.forcedEdge === null) return -1
    if (a.forcedEdge === null && b.forcedEdge !== null) return 1
    if (a.forcedPriority !== b.forcedPriority) return b.forcedPriority - a.forcedPriority
    if (a.isAnchor !== b.isAnchor) return a.isAnchor ? -1 : 1
    if (strategy === 'bist_grouped' && a.isBist !== b.isBist) return a.isBist ? -1 : 1
    const areaDiff = b.totalArea - a.totalArea
    if (Math.abs(areaDiff) > 1) return areaDiff
    return a.key.localeCompare(b.key)
  })
  return { clusters, zonePlanAppliedCount }
}

/** Determine whether the boundary between adjacent macros along a strip/tier has facing pins. */
function pairHasFacingPins(
  a: MacroPinProfile | undefined,
  b: MacroPinProfile | undefined,
  axis: 'x' | 'y',
  aBeforeB: boolean,
): boolean {
  if (!a && !b) return false
  const sideA: AutoPlaceEdge = axis === 'x' ? (aBeforeB ? 'right' : 'left') : (aBeforeB ? 'top' : 'bottom')
  const sideB: AutoPlaceEdge = axis === 'x' ? (aBeforeB ? 'left' : 'right') : (aBeforeB ? 'bottom' : 'top')
  const aHas = Boolean(a && a.totalPins > 0 && a.pinCounts[sideA] / a.totalPins >= 0.2)
  const bHas = Boolean(b && b.totalPins > 0 && b.pinCounts[sideB] / b.totalPins >= 0.2)
  return aHas || bHas
}

function congestionOverlapScore(
  llx: number,
  lly: number,
  ow: number,
  oh: number,
  congZones: readonly CongestionZone[],
): number {
  if (!congZones.length) return 0
  const area = Math.max(1, ow * oh)
  let hit = 0
  for (const cz of congZones) {
    const ix = Math.max(0, Math.min(llx + ow, cz.bbox[2]) - Math.max(llx, cz.bbox[0]))
    const iy = Math.max(0, Math.min(lly + oh, cz.bbox[3]) - Math.max(lly, cz.bbox[1]))
    hit += (ix * iy) * (cz.peakPct / 100)
  }
  return hit / area
}

/* -------------------------------------------------------------------------- */
/* 1. Macro Unplace Staging Tray Solver (`sandbox.unplace`)                   */
/* -------------------------------------------------------------------------- */

export function computeUnplaceStaging(
  targets: EffectiveMacroBox[],
  scene: FloorplanScene,
  opts?: {
    side?: UnplaceTraySide
    gapUm?: number
    trayOffsetUm?: number
    existingUnplaced?: EffectiveMacroBox[]
  },
): UnplaceStagingResult {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dieW = Math.max(10, dx1 - dx0)
  const dieH = Math.max(10, dy1 - dy0)
  const side: UnplaceTraySide = opts?.side ?? 'bottom'
  const gapUm = Math.max(2, opts?.gapUm ?? clamp(Math.min(dieW, dieH) * 0.012, 6, 16))
  const trayOffsetUm = Math.max(12, opts?.trayOffsetUm ?? clamp(Math.min(dieW, dieH) * 0.055, 20, 80))

  if (!targets.length) {
    return {
      placements: [],
      side,
      trayBbox: [...scene.die_bbox] as [number, number, number, number],
      unionWithDieBbox: [...scene.die_bbox] as [number, number, number, number],
    }
  }

  const items: MacroItem[] = targets.map(m => {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const [hl, hb, hr, ht] = m.halo_um
    return {
      m,
      ow,
      oh,
      hl,
      hb,
      hr,
      ht,
      isPoly: Boolean(m.polygon && m.polygon.length >= 3),
      clusterKey: clusterKeyOf(m),
      isAnchor: m.kind === 'subblock',
    }
  })

  items.sort((a, b) => {
    if (a.isAnchor !== b.isAnchor) return a.isAnchor ? -1 : 1
    const gCmp = a.clusterKey.localeCompare(b.clusterKey)
    if (gCmp !== 0) return gCmp
    const mCmp = a.m.master.localeCompare(b.m.master)
    if (mCmp !== 0) return mCmp
    const hDiff = b.oh - a.oh
    if (Math.abs(hDiff) > 0.5) return hDiff
    return a.m.inst_name.localeCompare(b.m.inst_name, undefined, { numeric: true })
  })

  const existing = (opts?.existingUnplaced || []).filter(e => e.unplaced)
  let existMinY = dy0 - trayOffsetUm
  let existMaxY = dy1 + trayOffsetUm
  let existMinX = dx0 - trayOffsetUm
  let existMaxX = dx1 + trayOffsetUm
  for (const e of existing) {
    const [eow, eoh] = orientedSize(e.width, e.height, e.orient)
    const [ehl, ehb, ehr, eht] = e.halo_um
    if (side === 'bottom' && e.lly + eoh + eht <= dy0) {
      existMinY = Math.min(existMinY, e.lly - ehb - gapUm)
    } else if (side === 'top' && e.lly - ehb >= dy1) {
      existMaxY = Math.max(existMaxY, e.lly + eoh + eht + gapUm)
    } else if (side === 'right' && e.llx - ehl >= dx1) {
      existMaxX = Math.max(existMaxX, e.llx + eow + ehr + gapUm)
    } else if (side === 'left' && e.llx + eow + ehr <= dx0) {
      existMinX = Math.min(existMinX, e.llx - ehl - gapUm)
    }
  }

  const maxItemFootW = Math.max(...items.map(i => i.ow + i.hl + i.hr))
  const maxItemFootH = Math.max(...items.map(i => i.oh + i.hb + i.ht))
  const horizontalTray = side === 'bottom' || side === 'top'
  const traySpan = horizontalTray
    ? Math.max(dieW, maxItemFootW * 1.1)
    : Math.max(dieH, maxItemFootH * 1.1)

  const placements: SolvedMacroPlacement[] = []
  let prevCluster = ''

  if (horizontalTray) {
    let cursorX = dx0
    let rowAnchorY = side === 'bottom' ? existMinY : existMaxY
    let rowMaxFootH = 0
    for (const it of items) {
      const footW = it.ow + it.hl + it.hr
      const footH = it.oh + it.hb + it.ht
      const groupGap = prevCluster && prevCluster !== it.clusterKey ? gapUm * 1.8 : gapUm
      const nextX = cursorX === dx0 ? dx0 : cursorX + groupGap
      if (cursorX > dx0 && nextX + footW > dx0 + traySpan + 0.01) {
        rowAnchorY = side === 'bottom'
          ? rowAnchorY - rowMaxFootH - gapUm * 1.35
          : rowAnchorY + rowMaxFootH + gapUm * 1.35
        cursorX = dx0
        rowMaxFootH = 0
      }
      const startX = cursorX === dx0 ? dx0 : cursorX + groupGap
      const llx = round2(startX + it.hl)
      const lly = side === 'bottom'
        ? round2(rowAnchorY - it.ht - it.oh)
        : round2(rowAnchorY + it.hb)
      placements.push({
        inst_name: it.m.inst_name,
        llx,
        lly,
        ow: it.ow,
        oh: it.oh,
        orient: it.m.orient,
        halo_um: it.m.halo_um,
        unplaced: true,
        clusterKey: it.clusterKey,
      })
      cursorX = startX + footW
      if (footH > rowMaxFootH) rowMaxFootH = footH
      prevCluster = it.clusterKey
    }
  } else {
    let cursorY = dy0
    let colAnchorX = side === 'right' ? existMaxX : existMinX
    let colMaxFootW = 0
    for (const it of items) {
      const footW = it.ow + it.hl + it.hr
      const footH = it.oh + it.hb + it.ht
      const groupGap = prevCluster && prevCluster !== it.clusterKey ? gapUm * 1.8 : gapUm
      const nextY = cursorY === dy0 ? dy0 : cursorY + groupGap
      if (cursorY > dy0 && nextY + footH > dy0 + traySpan + 0.01) {
        colAnchorX = side === 'right'
          ? colAnchorX + colMaxFootW + gapUm * 1.35
          : colAnchorX - colMaxFootW - gapUm * 1.35
        cursorY = dy0
        colMaxFootW = 0
      }
      const startY = cursorY === dy0 ? dy0 : cursorY + groupGap
      const llx = side === 'right'
        ? round2(colAnchorX + it.hl)
        : round2(colAnchorX - it.hr - it.ow)
      const lly = round2(startY + it.hb)
      placements.push({
        inst_name: it.m.inst_name,
        llx,
        lly,
        ow: it.ow,
        oh: it.oh,
        orient: it.m.orient,
        halo_um: it.m.halo_um,
        unplaced: true,
        clusterKey: it.clusterKey,
      })
      cursorY = startY + footH
      if (footW > colMaxFootW) colMaxFootW = footW
      prevCluster = it.clusterKey
    }
  }

  let tx0 = Infinity, ty0 = Infinity, tx1 = -Infinity, ty1 = -Infinity
  for (const p of placements) {
    const [hl, hb, hr, ht] = p.halo_um
    if (p.llx - hl < tx0) tx0 = p.llx - hl
    if (p.lly - hb < ty0) ty0 = p.lly - hb
    if (p.llx + p.ow + hr > tx1) tx1 = p.llx + p.ow + hr
    if (p.lly + p.oh + ht > ty1) ty1 = p.lly + p.oh + ht
  }
  const trayBbox: [number, number, number, number] = [tx0, ty0, tx1, ty1]
  const unionWithDieBbox: [number, number, number, number] = [
    Math.min(dx0, tx0),
    Math.min(dy0, ty0),
    Math.max(dx1, tx1),
    Math.max(dy1, ty1),
  ]
  return { placements, side, trayBbox, unionWithDieBbox }
}

/* -------------------------------------------------------------------------- */
/* 2. Single-Candidate Solver & Wall-Sliver Polish Pass                       */
/* -------------------------------------------------------------------------- */

interface SingleCandidateOutcome {
  profileName: string
  placements: SolvedMacroPlacement[]
  overflowCount: number
  usedEdges: AutoPlaceEdge[]
  avoidedBlockages: number
  avoidedFixedMacros: number
  qor: PlacementQoRMetrics
  sliversCleaned: number
}

function runSinglePlacementCandidate(
  profile: CandidateProfile,
  clusters: MacroCluster[],
  scene: FloorplanScene,
  _fixedMacros: EffectiveMacroBox[],
  baseObstacles: readonly ObstacleBox[],
  pinProfiles: Map<string, MacroPinProfile>,
  congestionZones: readonly CongestionZone[],
  cfg: {
    channelGapUm: number
    pinChannelUm: number
    pairGapUm: number
    marginX: number
    marginY: number
    respectHalo: boolean
    respectBlockages: boolean
    avoidCongestion: boolean
    optimizeFor: PlacementOptimizeTarget
    userBlockages?: readonly EditableBlockage[]
    existingOverrides?: Map<string, MacroOverride>
  },
): SingleCandidateOutcome {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dieW = Math.max(10, dx1 - dx0)
  const dieH = Math.max(10, dy1 - dy0)
  const dieArea = dieW * dieH
  const usableMinX = dx0 + cfg.marginX
  const usableMaxX = dx1 - cfg.marginX
  const usableMinY = dy0 + cfg.marginY
  const usableMaxY = dy1 - cfg.marginY
  const allowedEdges = profile.edges

  const obstacles: ObstacleBox[] = [...baseObstacles]
  const initialObstacleCount = baseObstacles.length
  const avoidedBlockageKeys = new Set<string>()
  const avoidedMacroKeys = new Set<string>()

  // Edge capacity & existing fixed load
  const edgeLoadLen: Record<AutoPlaceEdge, number> = { left: 0, right: 0, top: 0, bottom: 0 }
  const edgeLoadArea: Record<AutoPlaceEdge, number> = { left: 0, right: 0, top: 0, bottom: 0 }
  const edgeCapLen: Record<AutoPlaceEdge, number> = {
    left: Math.max(1, usableMaxY - usableMinY),
    right: Math.max(1, usableMaxY - usableMinY),
    top: Math.max(1, usableMaxX - usableMinX),
    bottom: Math.max(1, usableMaxX - usableMinX),
  }
  for (const ob of baseObstacles) {
    if (ob.source === 'soft_blockage') continue
    const cx = (ob.bx0 + ob.bx1) * 0.5
    const cy = (ob.by0 + ob.by1) * 0.5
    const dl = Math.abs(cx - dx0) / dieW
    const dr = Math.abs(dx1 - cx) / dieW
    const db = Math.abs(cy - dy0) / dieH
    const dt = Math.abs(dy1 - cy) / dieH
    const minD = Math.min(dl, dr, db, dt)
    if (minD < 0.28) {
      const area = (ob.bx1 - ob.bx0) * (ob.by1 - ob.by0)
      if (minD === dl) { edgeLoadLen.left += (ob.by1 - ob.by0) * 0.85; edgeLoadArea.left += area }
      else if (minD === dr) { edgeLoadLen.right += (ob.by1 - ob.by0) * 0.85; edgeLoadArea.right += area }
      else if (minD === db) { edgeLoadLen.bottom += (ob.bx1 - ob.bx0) * 0.85; edgeLoadArea.bottom += area }
      else { edgeLoadLen.top += (ob.bx1 - ob.bx0) * 0.85; edgeLoadArea.top += area }
    }
  }

  // Assign clusters to edges (respecting AI zonePlan first, then Pin-Facing + Affinity + Intrusion + Balance)
  const edgeQueues: Record<AutoPlaceEdge, MacroCluster[]> = { left: [], right: [], top: [], bottom: [] }
  for (const cl of clusters) {
    let chosenEdge: AutoPlaceEdge = allowedEdges[0]
    if (cl.forcedEdge) {
      chosenEdge = cl.forcedEdge
    } else {
      let bestScore = Infinity
      for (const edge of allowedEdges) {
        const isVert = edge === 'left' || edge === 'right'
        const intrusion = isVert ? cl.maxW / dieW : cl.maxH / dieH
        const spanNeeded = isVert ? cl.sumH : cl.sumW
        const projectedRatio = (edgeLoadLen[edge] + spanNeeded) / edgeCapLen[edge]
        const areaBalance = edgeLoadArea[edge] / Math.max(1, dieArea * 0.25)

        let pinPenalty = 0
        if (cl.idealPinWall) {
          const worstWall: AutoPlaceEdge =
            cl.idealPinWall === 'left' ? 'right'
              : cl.idealPinWall === 'right' ? 'left'
                : cl.idealPinWall === 'top' ? 'bottom'
                  : 'top'
          if (edge === cl.idealPinWall) pinPenalty = -1.35 * profile.pinWeight
          else if (edge === worstWall) pinPenalty = 2.1 * profile.pinWeight
          else pinPenalty = 0.25 * profile.pinWeight
        }

        let affinityPenalty = 0
        if (cl.affinityPoint) {
          const [ax, ay] = cl.affinityPoint
          const distNorm = edge === 'left'
            ? (ax - dx0) / dieW
            : edge === 'right'
              ? (dx1 - ax) / dieW
              : edge === 'bottom'
                ? (ay - dy0) / dieH
                : (dy1 - ay) / dieH
          affinityPenalty = clamp(distNorm, 0, 1) * profile.affinityWeight
        }

        const overflowPenalty = projectedRatio > 0.92 ? (projectedRatio - 0.92) * 3.0 : 0
        const score =
          intrusion * profile.intrusionWeight
          + projectedRatio * profile.balanceWeight
          + areaBalance * 0.6
          + overflowPenalty
          + affinityPenalty
          + pinPenalty
        if (score < bestScore) {
          bestScore = score
          chosenEdge = edge
        }
      }
    }
    edgeQueues[chosenEdge].push(cl)
    const isVert = chosenEdge === 'left' || chosenEdge === 'right'
    edgeLoadLen[chosenEdge] += (isVert ? cl.sumH : cl.sumW) + cl.items.length * cfg.pairGapUm
    edgeLoadArea[chosenEdge] += cl.totalArea
  }

  const placed: SolvedMacroPlacement[] = []
  const placedItemByName = new Map<string, MacroItem>()
  const placedByCluster = new Map<string, [number, number][]>()
  const usedEdgesSet = new Set<AutoPlaceEdge>()

  const commitPlacement = (it: MacroItem, llx: number, lly: number, edge: AutoPlaceEdge) => {
    const rllx = round2(llx)
    const rlly = round2(lly)
    placed.push({
      inst_name: it.m.inst_name,
      llx: rllx,
      lly: rlly,
      ow: it.ow,
      oh: it.oh,
      orient: it.m.orient,
      halo_um: it.m.halo_um,
      unplaced: false,
      assignedEdge: edge,
      clusterKey: it.clusterKey,
    })
    placedItemByName.set(it.m.inst_name, it)
    usedEdgesSet.add(edge)
    obstacles.push(macroToObstacle(it.m, rllx, rlly, it.m.orient, cfg.respectHalo, it.pinProfile))
    const list = placedByCluster.get(it.clusterKey) || []
    list.push([rllx + it.ow * 0.5, rlly + it.oh * 0.5])
    placedByCluster.set(it.clusterKey, list)
  }

  const recordHit = (ob: ObstacleBox) => {
    if (ob.source === 'macro') avoidedMacroKeys.add(ob.key)
    else avoidedBlockageKeys.add(ob.key)
  }

  const hasPolyDie = scene.die_polygon.length > 4
  const diePolyXs = hasPolyDie ? Array.from(new Set(scene.die_polygon.map(p => p[0]))).sort((a, b) => a - b) : []
  const diePolyYs = hasPolyDie ? Array.from(new Set(scene.die_polygon.map(p => p[1]))).sort((a, b) => a - b) : []

  const nextDieCoord = (coords: number[], cur: number, dir: 1 | -1, pad: number): number | null => {
    let best: number | null = null
    for (const v of coords) {
      for (const cand of [v, v + dir * pad]) {
        if (dir === 1 && cand > cur + 0.5 && (best === null || cand < best)) best = cand
        if (dir === -1 && cand < cur - 0.5 && (best === null || cand > best)) best = cand
      }
    }
    return best
  }

  const packStripOnEdge = (
    itemsToPlace: MacroItem[],
    edge: AutoPlaceEdge,
    maxDepthFraction: number,
    respectSoft: boolean,
  ): MacroItem[] => {
    if (!itemsToPlace.length) return []
    const isVert = edge === 'left' || edge === 'right'
    const secDir: 1 | -1 = edge === 'left' || edge === 'bottom' ? 1 : -1
    const primDir: 1 | -1 = (profile.primCornerFlip && (edge === 'right' || edge === 'top')) ? -1 : 1
    const secStart = edge === 'left'
      ? usableMinX
      : edge === 'right'
        ? usableMaxX
        : edge === 'bottom'
          ? usableMinY
          : usableMaxY
    const depthLimit = isVert
      ? (secDir === 1 ? dx0 + dieW * maxDepthFraction : dx1 - dieW * maxDepthFraction)
      : (secDir === 1 ? dy0 + dieH * maxDepthFraction : dy1 - dieH * maxDepthFraction)

    const unplacedHere: MacroItem[] = []
    let queue = [...itemsToPlace]
    let tierEdge = secStart
    let emptyShifts = 0

    for (let tierIdx = 0; tierIdx < 8 && queue.length > 0 && emptyShifts < 14; tierIdx++) {
      let primCursor = isVert
        ? (primDir === 1 ? usableMinY : usableMaxY)
        : (primDir === 1 ? usableMinX : usableMaxX)
      let prevItem: MacroItem | null = null
      let prevPrimHalo = 0
      let placedInTier = 0
      let tierMaxBody = -Infinity
      let tierMinBody = Infinity
      let tierMaxHalo = -Infinity
      let tierMinHalo = Infinity
      let tierHasInwardPins = false
      const tierHits: ReturnType<typeof findBlockingObstacle>[] = []
      let hadNotch = false
      const deferred: MacroItem[] = []

      for (const it of queue) {
        const projEdge = isVert
          ? (secDir === 1 ? tierEdge + it.ow : tierEdge - it.ow)
          : (secDir === 1 ? tierEdge + it.oh : tierEdge - it.oh)
        if (secDir === 1 ? projEdge > depthLimit + 0.01 : projEdge < depthLimit - 0.01) {
          deferred.push(it)
          continue
        }

        let candPrim = primCursor
        if (placedInTier > 0 && prevItem) {
          const sameGroup = prevItem.clusterKey === it.clusterKey
          const facingPins = pairHasFacingPins(
            prevItem.pinProfile,
            it.pinProfile,
            isVert ? 'y' : 'x',
            primDir === 1,
          )
          // Pin-aware differential spacing: back-to-back stays compact; facing pins get wider channel!
          const stepGap = facingPins
            ? cfg.pinChannelUm
            : sameGroup
              ? cfg.pairGapUm
              : cfg.channelGapUm
          const haloStep = isVert
            ? prevPrimHalo + (primDir === 1 ? it.hb : it.ht)
            : prevPrimHalo + (primDir === 1 ? it.hl : it.hr)
          candPrim = primCursor + primDir * Math.max(stepGap, haloStep)
        }

        let placedOne = false
        for (let guard = 0; guard < 256; guard++) {
          const llx = isVert
            ? (secDir === 1 ? tierEdge : tierEdge - it.ow)
            : (primDir === 1 ? candPrim : candPrim - it.ow)
          const lly = isVert
            ? (primDir === 1 ? candPrim : candPrim - it.oh)
            : (secDir === 1 ? tierEdge : tierEdge - it.oh)

          if (llx < usableMinX - 0.01 || llx + it.ow > usableMaxX + 0.01) break
          if (lly < usableMinY - 0.01 || lly + it.oh > usableMaxY + 0.01) break

          const obsGap = placedInTier > 0 && prevItem?.clusterKey === it.clusterKey ? cfg.pairGapUm : cfg.channelGapUm
          const hit = findBlockingObstacle(llx, lly, it, obstacles, obsGap, obsGap, respectSoft)
          if (hit) {
            recordHit(hit.ob)
            tierHits.push(hit)
            if (isVert) {
              if (primDir === 1) {
                candPrim = Math.max(candPrim + 0.5, hit.topWall)
              } else {
                candPrim = Math.min(candPrim - 0.5, hit.bottomWall)
              }
            } else {
              if (primDir === 1) {
                candPrim = Math.max(candPrim + 0.5, hit.rightWall)
              } else {
                candPrim = Math.min(candPrim - 0.5, hit.leftWall)
              }
            }
            continue
          }

          if (!macroFitsInsideDie(it.m, llx, lly, it.m.orient, scene, cfg.marginX, cfg.marginY)) {
            hadNotch = true
            const stepFallback = Math.max(8, (isVert ? it.oh : it.ow) * 0.25)
            const nextC = isVert
              ? nextDieCoord(diePolyYs, candPrim, primDir, cfg.marginY)
              : nextDieCoord(diePolyXs, candPrim, primDir, cfg.marginX)
            candPrim = nextC !== null ? nextC : (candPrim + primDir * stepFallback)
            continue
          }

          if (findBlockingObstacle(llx, lly, it, obstacles, 0, 0, false)) {
            candPrim += primDir * Math.max(4, (isVert ? it.oh : it.ow) * 0.15)
            continue
          }

          commitPlacement(it, llx, lly, edge)
          const inwardDir: AutoPlaceEdge =
            edge === 'left' ? 'right' : edge === 'right' ? 'left' : edge === 'bottom' ? 'top' : 'bottom'
          if (it.pinProfile && it.pinProfile.totalPins > 0 && it.pinProfile.pinCounts[inwardDir] / it.pinProfile.totalPins >= 0.25) {
            tierHasInwardPins = true
          }
          if (isVert) {
            primCursor = primDir === 1 ? lly + it.oh : lly
            prevPrimHalo = primDir === 1 ? it.ht : it.hb
            tierMaxBody = Math.max(tierMaxBody, llx + it.ow)
            tierMinBody = Math.min(tierMinBody, llx)
            tierMaxHalo = Math.max(tierMaxHalo, llx + it.ow + it.hr)
            tierMinHalo = Math.min(tierMinHalo, llx - it.hl)
          } else {
            primCursor = primDir === 1 ? llx + it.ow : llx
            prevPrimHalo = primDir === 1 ? it.hr : it.hl
            tierMaxBody = Math.max(tierMaxBody, lly + it.oh)
            tierMinBody = Math.min(tierMinBody, lly)
            tierMaxHalo = Math.max(tierMaxHalo, lly + it.oh + it.ht)
            tierMinHalo = Math.min(tierMinHalo, lly - it.hb)
          }
          prevItem = it
          placedInTier++
          placedOne = true
          break
        }

        if (!placedOne) deferred.push(it)
      }

      if (placedInTier > 0) {
        emptyShifts = 0
        queue = deferred
        if (queue.length > 0) {
          // Use wider pinChannelUm between tiers when inward-facing pins need routing access
          const tierStepGap = tierHasInwardPins ? cfg.pinChannelUm : cfg.channelGapUm
          if (isVert) {
            if (secDir === 1) {
              const maxNextHl = Math.max(...queue.map(q => q.hl))
              tierEdge = Math.max(tierMaxBody + tierStepGap, tierMaxHalo + maxNextHl)
            } else {
              const maxNextHr = Math.max(...queue.map(q => q.hr))
              tierEdge = Math.min(tierMinBody - tierStepGap, tierMinHalo - maxNextHr)
            }
          } else {
            if (secDir === 1) {
              const maxNextHb = Math.max(...queue.map(q => q.hb))
              tierEdge = Math.max(tierMaxBody + tierStepGap, tierMaxHalo + maxNextHb)
            } else {
              const maxNextHt = Math.max(...queue.map(q => q.ht))
              tierEdge = Math.min(tierMinBody - tierStepGap, tierMinHalo - maxNextHt)
            }
          }
        }
      } else {
        emptyShifts++
        const nextIt = deferred[0]
        if (!nextIt) break
        const jumps: number[] = []
        for (const h of tierHits) {
          if (!h) continue
          const j = isVert
            ? (secDir === 1 ? h.rightWall : h.leftWall)
            : (secDir === 1 ? h.topWall : h.bottomWall)
          if (secDir === 1 ? j > tierEdge + 0.5 : j < tierEdge - 0.5) jumps.push(j)
        }
        if (hadNotch && hasPolyDie) {
          const pj = isVert
            ? nextDieCoord(diePolyXs, tierEdge, secDir, cfg.marginX)
            : nextDieCoord(diePolyYs, tierEdge, secDir, cfg.marginY)
          if (pj !== null) jumps.push(pj)
        }
        if (jumps.length > 0) {
          tierEdge = secDir === 1 ? Math.min(...jumps) : Math.max(...jumps)
        } else {
          tierEdge += secDir * Math.max(12, (isVert ? nextIt.ow : nextIt.oh) * 0.4)
        }
        const beyondLimit = secDir === 1
          ? tierEdge + (isVert ? nextIt.ow : nextIt.oh) > depthLimit + 0.01
          : tierEdge - (isVert ? nextIt.ow : nextIt.oh) < depthLimit - 0.01
        if (beyondLimit) {
          unplacedHere.push(...deferred)
          queue = []
          break
        }
        queue = deferred
      }
    }

    if (queue.length > 0) unplacedHere.push(...queue)
    return unplacedHere
  }

  // Stage 1: Assigned edges (including forced zonePlan edges) with core depth cap
  const stageEdges: AutoPlaceEdge[] = Array.from(new Set([
    ...clusters.filter(c => c.forcedEdge).map(c => c.forcedEdge!),
    ...allowedEdges,
  ]))
  const remaining: MacroItem[] = []
  for (const edge of stageEdges) {
    const itemsForEdge = edgeQueues[edge].flatMap(c => c.items)
    if (!itemsForEdge.length) continue
    remaining.push(...packStripOnEdge(itemsForEdge, edge, profile.depthCap, true))
  }

  // Stage 2: Spillover across remaining allowed edges, then all 4 edges with deeper cap
  let stillRemaining = remaining
  if (stillRemaining.length > 0) {
    const fallbackEdges: AutoPlaceEdge[] = Array.from(new Set([...allowedEdges, 'left', 'right', 'top', 'bottom']))
    for (const edge of fallbackEdges) {
      if (!stillRemaining.length) break
      stillRemaining = packStripOnEdge(stillRemaining, edge, 0.68, true)
    }
  }

  // Stage 3: Event-Coordinate + Grid Candidate Search (strict DRC=0, Pin/Congestion/Periphery/Peer aware)
  const findBestFreeSpot = (
    it: MacroItem,
    gap: number,
    allowZeroMargin: boolean,
    respectSoft: boolean,
  ): { llx: number; lly: number; edge: AutoPlaceEdge } | null => {
    const mX = allowZeroMargin ? 0 : cfg.marginX
    const mY = allowZeroMargin ? 0 : cfg.marginY
    const minX = dx0 + mX
    const maxX = dx1 - mX - it.ow
    const minY = dy0 + mY
    const maxY = dy1 - mY - it.oh
    if (maxX < minX - 0.01 || maxY < minY - 0.01) return null
    const effMaxX = Math.max(minX, maxX)
    const effMaxY = Math.max(minY, maxY)

    const xsSet = new Set<number>([round2(minX), round2(maxX)])
    const ysSet = new Set<number>([round2(minY), round2(maxY)])
    // Preserve exact-fit original coordinates as candidates for complex polygon macros
    if (it.isPoly && !it.m.unplaced) {
      if (it.m.llx >= minX - 0.01 && it.m.llx <= maxX + 0.01) xsSet.add(round2(it.m.llx))
      if (it.m.lly >= minY - 0.01 && it.m.lly <= maxY + 0.01) ysSet.add(round2(it.m.lly))
    }
    for (const ob of obstacles) {
      if (ob.source === 'soft_blockage' && !respectSoft) continue
      const isMacroOb = ob.source === 'macro'
      const eg = isMacroOb ? gap : 0
      const subBodies = ob.bodyRects && ob.bodyRects.length > 0 ? ob.bodyRects : [[ob.bx0, ob.by0, ob.bx1, ob.by1] as [number, number, number, number]]
      const subHalos = isMacroOb && ob.haloRects && ob.haloRects.length === subBodies.length ? ob.haloRects : subBodies
      for (let si = 0; si < subBodies.length; si++) {
        const sb = subBodies[si]
        const sh = subHalos[si]
        const rx = isMacroOb ? Math.max(sb[2] + eg, sh[2] + it.hl) : sb[2]
        const lx = (isMacroOb ? Math.min(sb[0] - eg, sh[0] - it.hr) : sb[0]) - it.ow
        const ty = isMacroOb ? Math.max(sb[3] + eg, sh[3] + it.hb) : sb[3]
        const by = (isMacroOb ? Math.min(sb[1] - eg, sh[1] - it.ht) : sb[1]) - it.oh
        if (rx >= minX - 0.01 && rx <= maxX + 0.01) xsSet.add(round2(clamp(rx, minX, effMaxX)))
        if (lx >= minX - 0.01 && lx <= maxX + 0.01) xsSet.add(round2(clamp(lx, minX, effMaxX)))
        if (ty >= minY - 0.01 && ty <= maxY + 0.01) ysSet.add(round2(clamp(ty, minY, effMaxY)))
        if (by >= minY - 0.01 && by <= maxY + 0.01) ysSet.add(round2(clamp(by, minY, effMaxY)))
        if (sb[0] >= minX && sb[0] <= maxX) xsSet.add(round2(sb[0]))
        if (sb[1] >= minY && sb[1] <= maxY) ysSet.add(round2(sb[1]))
      }
    }
    if (hasPolyDie) {
      for (const px of diePolyXs) {
        if (px >= minX && px <= maxX) xsSet.add(round2(px))
        if (px - it.ow >= minX && px - it.ow <= maxX) xsSet.add(round2(px - it.ow))
        if (it.isPoly && it.localBodyRects) {
          for (const rb of it.localBodyRects) {
            if (px - rb[0] >= minX - 0.01 && px - rb[0] <= maxX + 0.01) xsSet.add(round2(clamp(px - rb[0], minX, effMaxX)))
            if (px - rb[2] >= minX - 0.01 && px - rb[2] <= maxX + 0.01) xsSet.add(round2(clamp(px - rb[2], minX, effMaxX)))
          }
        }
      }
      for (const py of diePolyYs) {
        if (py >= minY && py <= maxY) ysSet.add(round2(py))
        if (py - it.oh >= minY && py - it.oh <= maxY) ysSet.add(round2(py - it.oh))
        if (it.isPoly && it.localBodyRects) {
          for (const rb of it.localBodyRects) {
            if (py - rb[1] >= minY - 0.01 && py - rb[1] <= maxY + 0.01) ysSet.add(round2(clamp(py - rb[1], minY, effMaxY)))
            if (py - rb[3] >= minY - 0.01 && py - rb[3] <= maxY + 0.01) ysSet.add(round2(clamp(py - rb[3], minY, effMaxY)))
          }
        }
      }
    }
    const gridSteps = 12
    for (let s = 1; s < gridSteps; s++) {
      xsSet.add(round2(minX + ((maxX - minX) * s) / gridSteps))
      ysSet.add(round2(minY + ((maxY - minY) * s) / gridSteps))
    }

    const xs = Array.from(xsSet).sort((a, b) => a - b)
    const ys = Array.from(ysSet).sort((a, b) => a - b)
    const maxAxis = 240
    const pickXs = xs.length > maxAxis ? xs.filter((_, i) => i % Math.ceil(xs.length / maxAxis) === 0 || i === xs.length - 1) : xs
    const pickYs = ys.length > maxAxis ? ys.filter((_, i) => i % Math.ceil(ys.length / maxAxis) === 0 || i === ys.length - 1) : ys

    const peers = placedByCluster.get(it.clusterKey) || []
    const peerCx = peers.length ? peers.reduce((a, p) => a + p[0], 0) / peers.length : null
    const peerCy = peers.length ? peers.reduce((a, p) => a + p[1], 0) / peers.length : null
    const idealWall = it.forcedEdge ?? it.pinProfile?.idealWall ?? null

    let best: { llx: number; lly: number; edge: AutoPlaceEdge; score: number } | null = null

    for (const cx of pickXs) {
      for (const cy of pickYs) {
        if (!macroFitsInsideDie(it.m, cx, cy, it.m.orient, scene, mX, mY)) continue
        if (findBlockingObstacle(cx, cy, it, obstacles, gap, gap, respectSoft)) continue
        if (gap > 0 && findBlockingObstacle(cx, cy, it, obstacles, 0, 0, false)) continue

        const dLeft = (cx - dx0) / dieW
        const dRight = (dx1 - (cx + it.ow)) / dieW
        const dBottom = (cy - dy0) / dieH
        const dTop = (dy1 - (cy + it.oh)) / dieH
        const edgeDists: [AutoPlaceEdge, number][] = [
          ['left', dLeft],
          ['right', dRight],
          ['bottom', dBottom],
          ['top', dTop],
        ]
        edgeDists.sort((a, b) => a[1] - b[1])
        const nearestEdge = edgeDists[0][0]
        const wallDist = edgeDists[0][1]

        let pinPenalty = 0
        if (idealWall) {
          pinPenalty = nearestEdge === idealWall ? -0.45 : 0.35
        }
        const peerDist = (peerCx !== null && peerCy !== null)
          ? (Math.abs((cx + it.ow * 0.5) - peerCx) / dieW + Math.abs((cy + it.oh * 0.5) - peerCy) / dieH) * 0.65
          : 0
        const congPen = cfg.avoidCongestion ? congestionOverlapScore(cx, cy, it.ow, it.oh, congestionZones) * 1.4 : 0
        const softPenalty = !respectSoft && findBlockingObstacle(cx, cy, it, obstacles, 0, 0, true) ? 0.5 : 0
        const score = wallDist * 2.1 + peerDist + pinPenalty + congPen + softPenalty
        if (!best || score < best.score) {
          best = { llx: cx, lly: cy, edge: nearestEdge, score }
        }
      }
    }
    return best ? { llx: best.llx, lly: best.lly, edge: best.edge } : null
  }

  const finalOverflowItems: MacroItem[] = []
  if (stillRemaining.length > 0) {
    stillRemaining.sort((a, b) => b.ow * b.oh - a.ow * a.oh)
    for (const it of stillRemaining) {
      const spot =
        findBestFreeSpot(it, cfg.pairGapUm, false, true)
        || findBestFreeSpot(it, Math.min(cfg.pairGapUm, 2), false, true)
        || findBestFreeSpot(it, 0, false, true)
        || findBestFreeSpot(it, 0, true, true)
        || findBestFreeSpot(it, 0, true, false)
      if (spot) commitPlacement(it, spot.llx, spot.lly, spot.edge)
      else finalOverflowItems.push(it)
    }
  }

  // Stage 4: Wall-Sliver Compaction & Flush Alignment Polish Pass (eliminates awkward 11..22um wall gaps)
  let sliversCleaned = 0
  if (placed.length > 0) {
    const prePolishCoords = placed.map(p => ({ llx: p.llx, lly: p.lly }))
    for (let pi = 0; pi < placed.length; pi++) {
      const p = placed[pi]
      const it = placedItemByName.get(p.inst_name)
      if (!it) continue

      const dL = p.llx - usableMinX
      const dR = usableMaxX - (p.llx + p.ow)
      const dB = p.lly - usableMinY
      const dT = usableMaxY - (p.lly + p.oh)
      const sliverMax = Math.max(22, Math.min(dieW, dieH) * 0.028)

      let targetX = p.llx
      let targetY = p.lly
      if (dL > 0.5 && dL < sliverMax) targetX = usableMinX
      else if (dR > 0.5 && dR < sliverMax) targetX = usableMaxX - p.ow
      if (dB > 0.5 && dB < sliverMax) targetY = usableMinY
      else if (dT > 0.5 && dT < sliverMax) targetY = usableMaxY - p.oh

      if (Math.abs(targetX - p.llx) < 0.1 && Math.abs(targetY - p.lly) < 0.1) continue

      // Check against all OTHER obstacles (excluding self)
      const otherObs = obstacles.filter(o => o.key !== `m:${p.inst_name}`)
      const candX = round2(targetX)
      const candY = round2(targetY)
      if (
        macroFitsInsideDie(it.m, candX, candY, it.m.orient, scene, cfg.marginX, cfg.marginY)
        && !findBlockingObstacle(candX, candY, it, otherObs, 0, 0, false)
      ) {
        p.llx = candX
        p.lly = candY
        const obIdx = obstacles.findIndex(o => o.key === `m:${p.inst_name}`)
        if (obIdx >= 0) {
          obstacles[obIdx] = macroToObstacle(it.m, candX, candY, it.m.orient, cfg.respectHalo, it.pinProfile)
        }
        sliversCleaned++
      }
    }

    // Safety guard: if polish somehow caused any DRC issue, roll back cleanly
    const checkMap = new Map<string, MacroOverride>(cfg.existingOverrides || [])
    for (const p of placed) {
      const prev = checkMap.get(p.inst_name)
      checkMap.set(p.inst_name, {
        inst_name: p.inst_name,
        llx: p.llx,
        lly: p.lly,
        orient: p.orient,
        halo_um: prev?.halo_um ?? p.halo_um,
        locked: false,
        unplaced: false,
      })
    }
    const postCheck = evaluateSandboxState(scene, checkMap)
    if (postCheck.overlapping.size > 0 || postCheck.outOfBounds.size > 0) {
      for (let pi = 0; pi < placed.length; pi++) {
        placed[pi].llx = prePolishCoords[pi].llx
        placed[pi].lly = prePolishCoords[pi].lly
      }
      sliversCleaned = 0
    }
  }

  // Never dump overflowing macros outside the die outline.
  // Evaluate exact QoR for this candidate (with body-only halo check when !respectHalo).
  const verifyOverrides = new Map<string, MacroOverride>(cfg.existingOverrides || [])
  if (!cfg.respectHalo) {
    for (const m of scene.macros) {
      const prev = verifyOverrides.get(m.inst_name)
      verifyOverrides.set(m.inst_name, {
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
  for (const p of placed) {
    const prev = verifyOverrides.get(p.inst_name)
    verifyOverrides.set(p.inst_name, {
      inst_name: p.inst_name,
      llx: p.llx,
      lly: p.lly,
      orient: p.orient,
      halo_um: cfg.respectHalo ? (prev?.halo_um ?? p.halo_um) : [0, 0, 0, 0],
      locked: false,
      unplaced: false,
    })
  }

  const qor = evaluatePlacementQoR(scene, verifyOverrides, {
    pinProfiles,
    congestionZones: cfg.avoidCongestion ? congestionZones : [],
    userBlockages: cfg.userBlockages,
    respectBlockages: cfg.respectBlockages,
    optimizeFor: cfg.optimizeFor,
    overflowCount: finalOverflowItems.length,
  })

  return {
    profileName: profile.name,
    placements: placed,
    overflowCount: finalOverflowItems.length,
    usedEdges: Array.from(usedEdgesSet),
    avoidedBlockages: avoidedBlockageKeys.size,
    avoidedFixedMacros: Math.min(avoidedMacroKeys.size, initialObstacleCount),
    qor,
    sliversCleaned,
  }
}

/* -------------------------------------------------------------------------- */
/* 2b. Full-Die Maximal Free Rectangles Compact Repack Fallback               */
/* -------------------------------------------------------------------------- */

function decomposeDieToFreeRects(scene: FloorplanScene, mX: number, mY: number): [number, number, number, number][] {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const baseRect: [number, number, number, number] = [dx0 + mX, dy0 + mY, dx1 - mX, dy1 - mY]
  if (baseRect[2] <= baseRect[0] + 0.1 || baseRect[3] <= baseRect[1] + 0.1) return []
  const poly = scene.die_polygon
  if (!poly || poly.length <= 4) return [baseRect]

  const ys = Array.from(new Set(poly.map(p => round2(p[1])))).sort((a, b) => a - b)
  if (ys.length < 2) return [baseRect]
  const slabs: { y0: number; y1: number; runs: [number, number][] }[] = []
  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = Math.max(ys[si], baseRect[1])
    const y1 = Math.min(ys[si + 1], baseRect[3])
    if (y1 - y0 <= 0.1) continue
    const ym = 0.5 * (y0 + y1)
    const hits: number[] = []
    for (let i = 0; i < poly.length; i++) {
      const [ax, ay] = poly[i]
      const [bx, by] = poly[(i + 1) % poly.length]
      if ((ay <= ym && ym < by) || (by <= ym && ym < ay)) {
        hits.push(ax + ((ym - ay) * (bx - ax)) / (by - ay))
      }
    }
    hits.sort((a, b) => a - b)
    const runs: [number, number][] = []
    for (let k = 0; k + 1 < hits.length; k += 2) {
      const rx0 = Math.max(hits[k], baseRect[0])
      const rx1 = Math.min(hits[k + 1], baseRect[2])
      if (rx1 - rx0 > 0.1) runs.push([round2(rx0), round2(rx1)])
    }
    if (runs.length) slabs.push({ y0: round2(y0), y1: round2(y1), runs })
  }
  const rects: [number, number, number, number][] = []
  for (let i = 0; i < slabs.length; i++) {
    const yLo = slabs[i].y0
    for (const [xa, xb] of slabs[i].runs) {
      let curL = xa
      let curR = xb
      for (let j = i; j < slabs.length; j++) {
        let bestW = 0
        let bestOv: [number, number] | null = null
        for (const [rx0, rx1] of slabs[j].runs) {
          const ol = Math.max(curL, rx0)
          const orr = Math.min(curR, rx1)
          if (orr - ol > bestW) { bestW = orr - ol; bestOv = [ol, orr] }
        }
        if (!bestOv || bestW <= 0.1) break
        curL = bestOv[0]
        curR = bestOv[1]
        rects.push([curL, yLo, curR, slabs[j].y1])
      }
    }
  }
  return rects.length ? pruneFreeRects(rects) : [baseRect]
}

function pruneFreeRects(rects: [number, number, number, number][]): [number, number, number, number][] {
  const keep = new Uint8Array(rects.length).fill(1)
  for (let i = 0; i < rects.length; i++) {
    if (!keep[i]) continue
    const a = rects[i]
    if (a[2] - a[0] < 0.1 || a[3] - a[1] < 0.1) { keep[i] = 0; continue }
    for (let j = 0; j < rects.length; j++) {
      if (i === j || !keep[j]) continue
      const b = rects[j]
      if (a[0] >= b[0] - 0.01 && a[1] >= b[1] - 0.01 && a[2] <= b[2] + 0.01 && a[3] <= b[3] + 0.01) {
        keep[i] = 0
        break
      }
    }
  }
  const out = rects.filter((_, i) => keep[i] === 1)
  if (out.length > 480) {
    out.sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1]))
    out.length = 480
  }
  return out
}

function subtractFreeRect(
  freeRects: [number, number, number, number][],
  cut: [number, number, number, number],
): [number, number, number, number][] {
  const next: [number, number, number, number][] = []
  for (const r of freeRects) {
    if (r[0] >= cut[2] - 0.01 || r[2] <= cut[0] + 0.01 || r[1] >= cut[3] - 0.01 || r[3] <= cut[1] + 0.01) {
      next.push(r)
      continue
    }
    if (cut[0] > r[0] + 0.1) next.push([r[0], r[1], cut[0], r[3]])
    if (cut[2] < r[2] - 0.1) next.push([cut[2], r[1], r[2], r[3]])
    if (cut[1] > r[1] + 0.1) next.push([r[0], r[1], r[2], cut[1]])
    if (cut[3] < r[3] - 0.1) next.push([r[0], cut[3], r[2], r[3]])
  }
  return pruneFreeRects(next)
}

function runMaxRectsCompactFallback(
  clusters: MacroCluster[],
  scene: FloorplanScene,
  baseObstacles: readonly ObstacleBox[],
  pinProfiles: Map<string, MacroPinProfile>,
  congestionZones: readonly CongestionZone[],
  cfg: {
    pairGapUm: number
    marginX: number
    marginY: number
    respectHalo: boolean
    respectBlockages: boolean
    avoidCongestion: boolean
    optimizeFor: PlacementOptimizeTarget
    userBlockages?: readonly EditableBlockage[]
    existingOverrides?: Map<string, MacroOverride>
  },
): SingleCandidateOutcome | null {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dieW = Math.max(10, dx1 - dx0)
  const dieH = Math.max(10, dy1 - dy0)
  const allItems: MacroItem[] = clusters.flatMap(c => c.items)
  if (!allItems.length) return null

  const gapMarginTiers: Array<[number, number, number]> = [
    [cfg.pairGapUm, cfg.marginX, cfg.marginY],
    [0, cfg.marginX, cfg.marginY],
    [0, 0, 0],
  ]
  const sorters: Array<(a: MacroItem, b: MacroItem) => number> = [
    (a, b) => (Number(b.isPoly) - Number(a.isPoly)) || (b.ow * b.oh - a.ow * a.oh) || a.m.inst_name.localeCompare(b.m.inst_name),
    (a, b) => (Number(b.isPoly) - Number(a.isPoly)) || (Math.max(b.ow, b.oh) - Math.max(a.ow, a.oh)) || (b.ow * b.oh - a.ow * a.oh),
    (a, b) => (Number(b.isPoly) - Number(a.isPoly)) || (b.oh - a.oh) || (b.ow - a.ow),
  ]

  const subtractObstacleFromFree = (
    rects: [number, number, number, number][],
    ob: ObstacleBox,
    gap: number,
  ): [number, number, number, number][] => {
    let cur = rects
    if (ob.source === 'macro') {
      const subHalos = ob.haloRects && ob.haloRects.length > 0
        ? ob.haloRects
        : [[ob.hx0, ob.hy0, ob.hx1, ob.hy1] as [number, number, number, number]]
      for (const hr of subHalos) {
        cur = subtractFreeRect(cur, [hr[0] - gap, hr[1] - gap, hr[2] + gap, hr[3] + gap])
      }
    } else {
      const subBodies = ob.bodyRects && ob.bodyRects.length > 0
        ? ob.bodyRects
        : [[ob.bx0, ob.by0, ob.bx1, ob.by1] as [number, number, number, number]]
      for (const br of subBodies) {
        cur = subtractFreeRect(cur, br)
      }
    }
    return cur
  }

  for (const [gap, mX, mY] of gapMarginTiers) {
    let baseFree = decomposeDieToFreeRects(scene, mX, mY)
    for (const ob of baseObstacles) {
      baseFree = subtractObstacleFromFree(baseFree, ob, gap)
    }
    if (!baseFree.length) continue

    for (const cmp of sorters) {
      for (const scoringMode of ['perimeter', 'bottom_left'] as const) {
        const ordered = [...allItems].sort(cmp)
        let freeRects = [...baseFree]
        const obstacles: ObstacleBox[] = [...baseObstacles]
        const placed: SolvedMacroPlacement[] = []
        const usedEdgesSet = new Set<AutoPlaceEdge>()
        let okAll = true

        for (const it of ordered) {
          let best: { llx: number; lly: number; edge: AutoPlaceEdge; score: number } | null = null
          const tryCandidate = (cxRaw: number, cyRaw: number, fr: [number, number, number, number] | null, mXUse: number, mYUse: number) => {
            const cx = round2(cxRaw)
            const cy = round2(cyRaw)
            if (cx < dx0 + mXUse - 0.01 || cx + it.ow > dx1 - mXUse + 0.01) return
            if (cy < dy0 + mYUse - 0.01 || cy + it.oh > dy1 - mYUse + 0.01) return
            if (!macroFitsInsideDie(it.m, cx, cy, it.m.orient, scene, mXUse, mYUse)) return
            if (findBlockingObstacle(cx, cy, it, obstacles, gap, gap, false)) return

            const dL = (cx - dx0) / dieW
            const dR = (dx1 - (cx + it.ow)) / dieW
            const dB = (cy - dy0) / dieH
            const dT = (dy1 - (cy + it.oh)) / dieH
            const edgeDists: [AutoPlaceEdge, number][] = [['left', dL], ['right', dR], ['bottom', dB], ['top', dT]]
            edgeDists.sort((a, b) => a[1] - b[1])
            const shortFit = fr ? Math.min(fr[2] - fr[0] - it.ow, fr[3] - fr[1] - it.oh) / Math.max(dieW, dieH) : 0
            const score = scoringMode === 'perimeter'
              ? edgeDists[0][1] * 2.0 + Math.max(0, shortFit) * 0.35
              : dB * 2.0 + dL * 1.0 + Math.max(0, shortFit) * 0.1
            if (!best || score < best.score) {
              best = { llx: cx, lly: cy, edge: edgeDists[0][0], score }
            }
          }

          // For complex rectilinear polygon macros (e.g., 30~40-vertex exact-fit Analog IP),
          // their bounding box may span multiple cavities/notches so no single freeRect holds (ow, oh).
          // Always test their exact original position (including pre-unplace scene coord) and die-vertex alignments directly!
          if (it.isPoly) {
            if (!it.m.unplaced) {
              tryCandidate(it.m.llx, it.m.lly, null, 0, 0)
            }
            if (!best) {
              const origSceneM = scene.macros.find(sm => sm.inst_name === it.m.inst_name)
              if (origSceneM) {
                tryCandidate(origSceneM.llx, origSceneM.lly, null, 0, 0)
              }
            }
            if (!best && scene.die_polygon.length >= 3) {
              const pxs = Array.from(new Set(scene.die_polygon.map(p => round2(p[0])))).slice(0, 32)
              const pys = Array.from(new Set(scene.die_polygon.map(p => round2(p[1])))).slice(0, 32)
              const xOffs = new Set<number>([0, it.ow])
              const yOffs = new Set<number>([0, it.oh])
              if (it.localBodyRects) {
                for (const rb of it.localBodyRects) {
                  xOffs.add(rb[0]); xOffs.add(rb[2])
                  yOffs.add(rb[1]); yOffs.add(rb[3])
                }
              }
              const xsPoly = new Set<number>()
              const ysPoly = new Set<number>()
              for (const vx of pxs) for (const xo of xOffs) xsPoly.add(round2(vx - xo))
              for (const vy of pys) for (const yo of yOffs) ysPoly.add(round2(vy - yo))
              for (const cx of xsPoly) {
                if (best) break
                for (const cy of ysPoly) {
                  tryCandidate(cx, cy, null, 0, 0)
                  if (best) break
                }
              }
            }
          }

          for (const fr of freeRects) {
            if (fr[2] - fr[0] + 0.02 < it.ow || fr[3] - fr[1] + 0.02 < it.oh) continue
            const xCands = [fr[0], fr[0] + it.hl, fr[0] + it.hl + 0.02, fr[2] - it.ow, fr[2] - it.ow - it.hr, fr[2] - it.ow - it.hr - 0.02]
            const yCands = [fr[1], fr[1] + it.hb, fr[1] + it.hb + 0.02, fr[3] - it.oh, fr[3] - it.oh - it.ht, fr[3] - it.oh - it.ht - 0.02]
            for (const rawX of xCands) {
              for (const rawY of yCands) {
                tryCandidate(rawX, rawY, fr, mX, mY)
              }
            }
          }
          if (!best) {
            okAll = false
            break
          }
          const picked = best as { llx: number; lly: number; edge: AutoPlaceEdge; score: number }
          placed.push({
            inst_name: it.m.inst_name,
            llx: picked.llx,
            lly: picked.lly,
            ow: it.ow,
            oh: it.oh,
            orient: it.m.orient,
            halo_um: it.m.halo_um,
            unplaced: false,
            assignedEdge: picked.edge,
            clusterKey: it.clusterKey,
          })
          usedEdgesSet.add(picked.edge)
          const ob = macroToObstacle(it.m, picked.llx, picked.lly, it.m.orient, cfg.respectHalo, it.pinProfile)
          obstacles.push(ob)
          freeRects = subtractObstacleFromFree(freeRects, ob, gap)
        }

        if (!okAll || placed.length !== allItems.length) continue

        const verifyOverrides = new Map<string, MacroOverride>(cfg.existingOverrides || [])
        if (!cfg.respectHalo) {
          for (const m of scene.macros) {
            const prev = verifyOverrides.get(m.inst_name)
            verifyOverrides.set(m.inst_name, {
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
        for (const p of placed) {
          const prev = verifyOverrides.get(p.inst_name)
          verifyOverrides.set(p.inst_name, {
            inst_name: p.inst_name,
            llx: p.llx,
            lly: p.lly,
            orient: p.orient,
            halo_um: cfg.respectHalo ? (prev?.halo_um ?? p.halo_um) : [0, 0, 0, 0],
            locked: false,
            unplaced: false,
          })
        }
        const qor = evaluatePlacementQoR(scene, verifyOverrides, {
          pinProfiles,
          congestionZones: cfg.avoidCongestion ? congestionZones : [],
          userBlockages: cfg.userBlockages,
          respectBlockages: cfg.respectBlockages,
          optimizeFor: cfg.optimizeFor,
          overflowCount: 0,
        })
        if (qor.drcOverlaps === 0 && qor.drcOutOfBounds === 0) {
          return {
            profileName: 'compact_maxrects',
            placements: placed,
            overflowCount: 0,
            usedEdges: Array.from(usedEdgesSet),
            avoidedBlockages: 0,
            avoidedFixedMacros: baseObstacles.filter(o => o.source === 'macro').length,
            qor,
            sliversCleaned: 0,
          }
        }
      }
    }
  }
  return null
}

/* -------------------------------------------------------------------------- */
/* 3. Multi-Candidate QoR-Driven Smart Auto-Placement (`sandbox.auto_place`)  */
/* -------------------------------------------------------------------------- */

export function computeSmartMacroAutoPlacement(
  targets: EffectiveMacroBox[],
  scene: FloorplanScene,
  fixedMacros: EffectiveMacroBox[],
  opts?: {
    strategy?: AutoPlaceStrategy
    edges?: AutoPlaceEdge[]
    channelGapUm?: number
    pinChannelUm?: number
    pairGapUm?: number
    edgeMarginUm?: number
    respectHalo?: boolean
    /** Default false: DEF hard/soft blockages are std-cell keepouts and do not block macro placement. */
    respectBlockages?: boolean
    userBlockages?: readonly EditableBlockage[]
    unplaceSide?: UnplaceTraySide
    existingOverrides?: Map<string, MacroOverride>
    pinPackStore?: PinPackStore | null
    routingPackStore?: RoutingPackStore | null
    zonePlan?: readonly ZonePlanEntry[]
    avoidCongestion?: boolean
    optimizeFor?: PlacementOptimizeTarget
    candidates?: number
  },
): SmartAutoPlaceResult {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dieW = Math.max(10, dx1 - dx0)
  const dieH = Math.max(10, dy1 - dy0)
  const strategy: AutoPlaceStrategy = opts?.strategy ?? 'perimeter'
  const allowedEdges: AutoPlaceEdge[] = opts?.edges?.length
    ? Array.from(new Set(opts.edges))
    : ['left', 'right', 'top', 'bottom']
  const respectHalo = opts?.respectHalo !== false
  const respectBlockages = Boolean(opts?.respectBlockages)
  const channelGapUm = Math.max(0, opts?.channelGapUm ?? round2(clamp(Math.min(dieW, dieH) * 0.018, 8, 20)))
  const pinChannelUm = Math.max(channelGapUm, opts?.pinChannelUm ?? round2(channelGapUm * 1.35))
  const pairGapUm = Math.max(0, opts?.pairGapUm ?? round2(clamp(channelGapUm * 0.35, 2, 8)))
  const explicitMargin = opts?.edgeMarginUm !== undefined
  const baseMargin = explicitMargin
    ? Math.max(0, opts!.edgeMarginUm!)
    : round2(clamp(Math.min(dieW, dieH) * 0.012, 2, 10))
  const optimizeFor: PlacementOptimizeTarget = opts?.optimizeFor ?? 'balanced'
  const avoidCongestion = opts?.avoidCongestion !== false
  const zonePlan = opts?.zonePlan || []

  if (!targets.length) {
    const emptyQoR = evaluatePlacementQoR(scene, opts?.existingOverrides || new Map(), {
      userBlockages: opts?.userBlockages,
      respectBlockages,
      optimizeFor,
    })
    return {
      placements: [],
      overflowUnplaced: [],
      allPlaced: true,
      strategy,
      usedEdges: [],
      placedCount: 0,
      overflowCount: 0,
      drcOverlaps: emptyQoR.drcOverlaps,
      drcOutOfBounds: emptyQoR.drcOutOfBounds,
      avoidedBlockages: 0,
      avoidedFixedMacros: 0,
      coreOpenPct: emptyQoR.coreOpenPct,
      bbox: [...scene.die_bbox] as [number, number, number, number],
      qor: emptyQoR,
      candidatesEvaluated: 0,
      winningProfile: 'none',
      zonePlanAppliedCount: 0,
      sliversCleaned: 0,
    }
  }

  const allPool = [...fixedMacros, ...targets]
  const pinProfiles = extractMacroPinProfiles(scene, allPool, opts?.pinPackStore)
  const congestionZones = avoidCongestion ? extractCongestionZones(opts?.routingPackStore, 4) : []
  const baseObstacles = buildPlacementObstacles(
    scene,
    fixedMacros,
    opts?.userBlockages,
    respectHalo,
    pinProfiles,
    respectBlockages,
  )
  const { clusters, zonePlanAppliedCount } = buildClusters(
    targets,
    scene,
    respectHalo,
    strategy,
    pinProfiles,
    zonePlan,
  )

  const maxItemW = Math.max(...clusters.map(c => c.maxW))
  const maxItemH = Math.max(...clusters.map(c => c.maxH))
  const marginX = explicitMargin ? baseMargin : Math.min(baseMargin, Math.max(0, (dieW - maxItemW) * 0.4))
  const marginY = explicitMargin ? baseMargin : Math.min(baseMargin, Math.max(0, (dieH - maxItemH) * 0.4))

  // Build diverse candidate profiles (respecting explicit edges & zonePlan)
  const profiles: CandidateProfile[] = [
    {
      name: 'pin_affinity',
      edges: allowedEdges,
      strategy,
      depthCap: 0.44,
      pinWeight: 1.5,
      affinityWeight: strategy === 'affinity' ? 2.4 : 1.15,
      balanceWeight: 1.1,
      intrusionWeight: 1.85,
      primCornerFlip: false,
    },
    {
      name: 'core_perimeter',
      edges: allowedEdges,
      strategy: 'perimeter',
      depthCap: 0.36,
      pinWeight: 1.0,
      affinityWeight: 0.65,
      balanceWeight: 1.55,
      intrusionWeight: 2.35,
      primCornerFlip: false,
    },
    {
      name: 'bist_cohesive',
      edges: allowedEdges,
      strategy: 'bist_grouped',
      depthCap: 0.46,
      pinWeight: 1.25,
      affinityWeight: 1.0,
      balanceWeight: 1.0,
      intrusionWeight: 1.65,
      primCornerFlip: false,
    },
    {
      name: 'corners_symmetric',
      edges: allowedEdges,
      strategy: 'corners',
      depthCap: 0.44,
      pinWeight: 1.15,
      affinityWeight: 0.85,
      balanceWeight: 1.25,
      intrusionWeight: 1.85,
      primCornerFlip: true,
    },
  ]

  // When 4 walls are open and no forced edge restricts them, also test clean 2-wall L/R and T/B layouts!
  const lrEdges = allowedEdges.filter(e => e === 'left' || e === 'right')
  if (lrEdges.length === 2 && allowedEdges.length > 2) {
    profiles.push({
      name: 'two_wall_lr',
      edges: lrEdges,
      strategy: 'perimeter',
      depthCap: 0.42,
      pinWeight: 1.35,
      affinityWeight: 0.9,
      balanceWeight: 1.3,
      intrusionWeight: 2.1,
      primCornerFlip: true,
    })
  }
  const tbEdges = allowedEdges.filter(e => e === 'top' || e === 'bottom')
  if (tbEdges.length === 2 && allowedEdges.length > 2) {
    profiles.push({
      name: 'two_wall_tb',
      edges: tbEdges,
      strategy: 'perimeter',
      depthCap: 0.42,
      pinWeight: 1.35,
      affinityWeight: 0.9,
      balanceWeight: 1.3,
      intrusionWeight: 2.1,
      primCornerFlip: true,
    })
  }

  const maxCandidates = clamp(Math.trunc(opts?.candidates ?? 6), 1, 12)
  const selectedProfiles = profiles.slice(0, maxCandidates)

  const sharedCfg = {
    channelGapUm,
    pinChannelUm,
    pairGapUm,
    marginX,
    marginY,
    respectHalo,
    respectBlockages,
    avoidCongestion,
    optimizeFor,
    userBlockages: opts?.userBlockages,
    existingOverrides: opts?.existingOverrides,
  }

  let bestOutcome: SingleCandidateOutcome | null = null
  for (const prof of selectedProfiles) {
    const outcome = runSinglePlacementCandidate(
      prof,
      clusters,
      scene,
      fixedMacros,
      baseObstacles,
      pinProfiles,
      congestionZones,
      sharedCfg,
    )
    if (!bestOutcome) {
      bestOutcome = outcome
      continue
    }
    // Strictly prefer zero DRC & zero overflows first, then highest QoR score
    const curDrc = outcome.qor.drcOverlaps + outcome.qor.drcOutOfBounds
    const bestDrc = bestOutcome.qor.drcOverlaps + bestOutcome.qor.drcOutOfBounds
    if (curDrc < bestDrc) {
      bestOutcome = outcome
    } else if (curDrc === bestDrc) {
      if (outcome.overflowCount < bestOutcome.overflowCount) {
        bestOutcome = outcome
      } else if (
        outcome.overflowCount === bestOutcome.overflowCount
        && outcome.qor.overallScore > bestOutcome.qor.overallScore
      ) {
        bestOutcome = outcome
      }
    }
  }

  // If perimeter strip candidates could not place 100% of macros legally inside the die,
  // invoke deterministic full-die MaxRects compact repack fallback so valid inside-die layouts succeed.
  let candidatesEvaluated = selectedProfiles.length
  const bestIsLegalComplete = Boolean(
    bestOutcome
    && bestOutcome.overflowCount === 0
    && bestOutcome.qor.drcOverlaps === 0
    && bestOutcome.qor.drcOutOfBounds === 0
    && bestOutcome.placements.length === targets.length,
  )
  if (!bestIsLegalComplete) {
    candidatesEvaluated += 1
    const compact = runMaxRectsCompactFallback(
      clusters,
      scene,
      baseObstacles,
      pinProfiles,
      congestionZones,
      sharedCfg,
    )
    if (compact) bestOutcome = compact
  }

  const win = bestOutcome!
  const allPlaced = (
    win.overflowCount === 0
    && win.qor.drcOverlaps === 0
    && win.qor.drcOutOfBounds === 0
    && win.placements.length === targets.length
  )
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
  for (const p of win.placements) {
    if (p.llx < bx0) bx0 = p.llx
    if (p.lly < by0) by0 = p.lly
    if (p.llx + p.ow > bx1) bx1 = p.llx + p.ow
    if (p.lly + p.oh > by1) by1 = p.lly + p.oh
  }
  const bbox: [number, number, number, number] = Number.isFinite(bx0) ? [bx0, by0, bx1, by1] : [...scene.die_bbox] as [number, number, number, number]

  return {
    placements: win.placements,
    overflowUnplaced: [],
    allPlaced,
    strategy,
    usedEdges: win.usedEdges,
    placedCount: win.placements.length,
    overflowCount: win.overflowCount,
    drcOverlaps: win.qor.drcOverlaps,
    drcOutOfBounds: win.qor.drcOutOfBounds,
    avoidedBlockages: win.avoidedBlockages,
    avoidedFixedMacros: win.avoidedFixedMacros,
    coreOpenPct: win.qor.coreOpenPct,
    bbox,
    qor: win.qor,
    candidatesEvaluated,
    winningProfile: win.profileName,
    zonePlanAppliedCount,
    sliversCleaned: win.sliversCleaned,
  }
}
