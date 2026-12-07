/** DRC-free Unplace Staging Tray & Periphery-First Smart Macro Auto-Placement Solver. */
import {
  evaluateSandboxState,
  macroWorldPolygon,
  offsetPolygonHalo,
  orientedSize,
  pointInPolygon,
  polygonsOverlap,
  type EditableBlockage,
  type EffectiveMacroBox,
  type FloorplanScene,
  type MacroOverride,
  type Orient,
} from '../floorplanApi'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'

export type UnplaceTraySide = 'bottom' | 'right' | 'top' | 'left'
export type AutoPlaceEdge = 'left' | 'right' | 'top' | 'bottom'
export type AutoPlaceStrategy = 'perimeter' | 'affinity' | 'bist_grouped' | 'corners'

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
}

interface ObstacleBox {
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
  clusterKey: string
  isAnchor: boolean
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
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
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

  const worldPoly = macroWorldPolygon({ ...m, llx, lly, orient })
  // 1. All vertices & edge midpoints of macro must lie inside die polygon.
  for (let i = 0; i < worldPoly.length; i++) {
    const [ax, ay] = worldPoly[i]
    if (!pointInPolygon(ax, ay, diePoly, true, 0.02)) return false
    const [bx, by] = worldPoly[(i + 1) % worldPoly.length]
    if (!pointInPolygon((ax + bx) * 0.5, (ay + by) * 0.5, diePoly, true, 0.02)) return false
  }
  // 2. No die polygon notch vertex may intrude strictly inside the macro polygon.
  for (const [px, py] of diePoly) {
    if (pointInPolygon(px, py, worldPoly, false, 0.02)) return false
  }
  // 3. No macro edge may strictly cross a die polygon boundary edge.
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
): ObstacleBox {
  const [ow, oh] = orientedSize(m.width, m.height, orient)
  const [hl, hb, hr, ht] = respectHalo ? m.halo_um : [0, 0, 0, 0]
  const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
  const worldPoly = isPoly ? macroWorldPolygon({ ...m, llx, lly, orient }) : undefined
  const haloPoly = isPoly && worldPoly
    ? (respectHalo && (hl > 0 || hb > 0 || hr > 0 || ht > 0) ? offsetPolygonHalo(worldPoly, m.halo_um) : worldPoly)
    : undefined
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
  }
}

export function buildPlacementObstacles(
  scene: FloorplanScene,
  fixedMacros: EffectiveMacroBox[],
  userBlockages: readonly EditableBlockage[] | undefined,
  respectHalo: boolean,
): ObstacleBox[] {
  const obs: ObstacleBox[] = []
  for (const m of fixedMacros) {
    if (m.unplaced) continue
    obs.push(macroToObstacle(m, m.llx, m.lly, m.orient, respectHalo))
  }
  const { active } = resolveEffectiveBlockages(scene.regions, userBlockages)
  for (const blk of active) {
    if (blk.kind !== 'blockage' && blk.kind !== 'soft_blockage') continue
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
      source: blk.kind === 'blockage' ? 'hard_blockage' : 'soft_blockage',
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
    const effGapX = ob.source === 'macro' ? gapX : 0
    const effGapY = ob.source === 'macro' ? gapY : 0
    const leftWall = Math.min(ob.bx0 - effGapX, ob.hx0 - it.hr)
    const rightWall = Math.max(ob.bx1 + effGapX, ob.hx1 + it.hl)
    const bottomWall = Math.min(ob.by0 - effGapY, ob.hy0 - it.ht)
    const topWall = Math.max(ob.by1 + effGapY, ob.hy1 + it.hb)

    if (cx0 < rightWall - 0.01 && cx1 > leftWall + 0.01 && cy0 < topWall - 0.01 && cy1 > bottomWall + 0.01) {
      if (ob.isPoly && ob.poly) {
        const padL = Math.max(effGapX, it.hl)
        const padB = Math.max(effGapY, it.hb)
        const padR = Math.max(effGapX, it.hr)
        const padT = Math.max(effGapY, it.ht)
        const candPoly: [number, number][] = [
          [cx0 - padL, cy0 - padB],
          [cx1 + padR, cy0 - padB],
          [cx1 + padR, cy1 + padT],
          [cx0 - padL, cy1 + padT],
        ]
        if (!polygonsOverlap(candPoly, ob.poly, 0.01)) continue
      } else if (it.isPoly) {
        const candWorld = macroWorldPolygon({ ...it.m, llx, lly, orient: it.m.orient })
        const hasHalo = it.hl > 0 || it.hb > 0 || it.hr > 0 || it.ht > 0
        const candHalo = hasHalo ? offsetPolygonHalo(candWorld, [it.hl, it.hb, it.hr, it.ht]) : candWorld
        const obRect: [number, number][] = [
          [ob.hx0 - effGapX, ob.hy0 - effGapY],
          [ob.hx1 + effGapX, ob.hy0 - effGapY],
          [ob.hx1 + effGapX, ob.hy1 + effGapY],
          [ob.hx0 - effGapX, ob.hy1 + effGapY],
        ]
        if (!polygonsOverlap(candHalo, obRect, 0.01)) continue
      }
      return { ob, leftWall, bottomWall, rightWall, topWall }
    }
  }
  return null
}

function clusterKeyOf(m: EffectiveMacroBox): string {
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

function buildClusters(
  macros: EffectiveMacroBox[],
  scene: FloorplanScene,
  respectHalo: boolean,
  strategy: AutoPlaceStrategy,
): MacroCluster[] {
  const byKey = new Map<string, MacroItem[]>()
  for (const m of macros) {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const [hl, hb, hr, ht] = respectHalo ? m.halo_um : [0, 0, 0, 0]
    const isAnchor = m.kind === 'ip' || m.kind === 'subblock'
    const cKey = isAnchor ? `anchor:${m.inst_name}` : clusterKeyOf(m)
    const item: MacroItem = {
      m,
      ow,
      oh,
      hl,
      hb,
      hr,
      ht,
      isPoly: Boolean(m.polygon && m.polygon.length >= 3),
      clusterKey: cKey,
      isAnchor,
    }
    const list = byKey.get(cKey)
    if (list) list.push(item)
    else byKey.set(cKey, [item])
  }

  const origByName = new Map(scene.macros.map(m => [m.inst_name, m]))
  const [dx0, dy0, dx1, dy1] = scene.die_bbox

  const findAffinityForCluster = (items: MacroItem[]): [number, number] | null => {
    // 1. Match module_regions by hier_prefix (longest prefix match)
    if (scene.module_regions?.length) {
      let sumX = 0
      let sumY = 0
      let sumW = 0
      for (const it of items) {
        const pref = it.m.hier_prefix || (() => {
          const sl = it.m.inst_name.lastIndexOf('/')
          return sl > 0 ? it.m.inst_name.slice(0, sl) : ''
        })()
        if (!pref) continue
        let bestReg: (typeof scene.module_regions)[number] | null = null
        let bestLen = 0
        for (const mr of scene.module_regions) {
          if (pref === mr.hier_path || pref.startsWith(`${mr.hier_path}/`) || mr.hier_path.startsWith(`${pref}/`)) {
            const scoreLen = Math.min(pref.length, mr.hier_path.length)
            if (scoreLen > bestLen) {
              bestLen = scoreLen
              bestReg = mr
            }
          }
        }
        if (bestReg && bestReg.cell_count > 0) {
          const w = Math.max(1, bestReg.cell_count)
          sumX += bestReg.cx * w
          sumY += bestReg.cy * w
          sumW += w
        }
      }
      if (sumW > 0) {
        return [sumX / sumW, sumY / sumW]
      }
    }
    // 2. For affinity strategy, fall back to original DEF centroid if macros originally lived inside die.
    if (strategy === 'affinity') {
      let sx = 0
      let sy = 0
      let cnt = 0
      for (const it of items) {
        const orig = origByName.get(it.m.inst_name)
        if (!orig) continue
        const [oow, ooh] = orientedSize(orig.width, orig.height, orig.orient)
        const ocx = orig.llx + oow * 0.5
        const ocy = orig.lly + ooh * 0.5
        if (ocx >= dx0 && ocx <= dx1 && ocy >= dy0 && ocy <= dy1) {
          sx += ocx
          sy += ocy
          cnt++
        }
      }
      if (cnt > 0) return [sx / cnt, sy / cnt]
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
    for (const it of items) {
      totalArea += it.ow * it.oh
      if (it.ow > maxW) maxW = it.ow
      if (it.oh > maxH) maxH = it.oh
      sumW += it.ow
      sumH += it.oh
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
    })
  }

  // Anchors (Hard IP/Sub-blocks) first, then largest clusters (BIST / SRAM banks) first
  clusters.sort((a, b) => {
    if (a.isAnchor !== b.isAnchor) return a.isAnchor ? -1 : 1
    if (strategy === 'bist_grouped' && a.isBist !== b.isBist) return a.isBist ? -1 : 1
    const areaDiff = b.totalArea - a.totalArea
    if (Math.abs(areaDiff) > 1) return areaDiff
    return a.key.localeCompare(b.key)
  })
  return clusters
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
      isAnchor: m.kind === 'ip' || m.kind === 'subblock',
    }
  })

  // Sort neatly by BIST/hier group -> kind -> master -> height/width desc -> natural name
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

  // Respect any already-unplaced macros on the same tray side so we never stack on top of them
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
/* 2. Periphery-First DRC=0 Smart Auto-Placement Solver (`sandbox.auto_place`)*/
/* -------------------------------------------------------------------------- */

function estimateCoreOpenPct(
  scene: FloorplanScene,
  placedObstacles: readonly ObstacleBox[],
): number {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dw = Math.max(1, dx1 - dx0)
  const dh = Math.max(1, dy1 - dy0)
  const cols = 32
  const rows = 32
  const bw = dw / cols
  const bh = dh / rows
  const free = new Uint8Array(cols * rows)
  let validCells = 0
  const hasPolyDie = scene.die_polygon.length > 4

  for (let r = 0; r < rows; r++) {
    const cy = dy0 + (r + 0.5) * bh
    for (let c = 0; c < cols; c++) {
      const cx = dx0 + (c + 0.5) * bw
      if (hasPolyDie && !pointInPolygon(cx, cy, scene.die_polygon, true, 0.01)) continue
      validCells++
      let blocked = false
      for (const ob of placedObstacles) {
        if (ob.source === 'soft_blockage') continue
        if (cx >= ob.hx0 && cx <= ob.hx1 && cy >= ob.hy0 && cy <= ob.hy1) {
          blocked = true
          break
        }
      }
      if (!blocked) free[r * cols + c] = 1
    }
  }
  if (!validCells) return 0

  // Largest empty rectangle via histogram DP
  const heights = new Int32Array(cols)
  let maxRectCells = 0
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      heights[c] = free[r * cols + c] ? heights[c] + 1 : 0
    }
    for (let c = 0; c < cols; c++) {
      let minH = heights[c]
      for (let k = c; k < cols && minH > 0; k++) {
        if (heights[k] < minH) minH = heights[k]
        const area = minH * (k - c + 1)
        if (area > maxRectCells) maxRectCells = area
      }
    }
  }
  return Number(((maxRectCells / validCells) * 100).toFixed(1))
}

export function computeSmartMacroAutoPlacement(
  targets: EffectiveMacroBox[],
  scene: FloorplanScene,
  fixedMacros: EffectiveMacroBox[],
  opts?: {
    strategy?: AutoPlaceStrategy
    edges?: AutoPlaceEdge[]
    channelGapUm?: number
    pairGapUm?: number
    edgeMarginUm?: number
    respectHalo?: boolean
    userBlockages?: readonly EditableBlockage[]
    unplaceSide?: UnplaceTraySide
    existingOverrides?: Map<string, MacroOverride>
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
  const channelGapUm = Math.max(0, opts?.channelGapUm ?? round2(clamp(Math.min(dieW, dieH) * 0.018, 8, 20)))
  const pairGapUm = Math.max(0, opts?.pairGapUm ?? round2(clamp(channelGapUm * 0.35, 2, 8)))
  const explicitMargin = opts?.edgeMarginUm !== undefined
  const baseMargin = explicitMargin
    ? Math.max(0, opts!.edgeMarginUm!)
    : round2(clamp(Math.min(dieW, dieH) * 0.012, 2, 10))

  if (!targets.length) {
    return {
      placements: [],
      overflowUnplaced: [],
      strategy,
      usedEdges: [],
      placedCount: 0,
      overflowCount: 0,
      drcOverlaps: 0,
      drcOutOfBounds: 0,
      avoidedBlockages: 0,
      avoidedFixedMacros: 0,
      coreOpenPct: 100,
      bbox: [...scene.die_bbox] as [number, number, number, number],
    }
  }

  const obstacles = buildPlacementObstacles(scene, fixedMacros, opts?.userBlockages, respectHalo)
  const initialObstacleCount = obstacles.length
  const avoidedBlockageKeys = new Set<string>()
  const avoidedMacroKeys = new Set<string>()

  const clusters = buildClusters(targets, scene, respectHalo, strategy)
  const maxItemW = Math.max(...clusters.map(c => c.maxW))
  const maxItemH = Math.max(...clusters.map(c => c.maxH))
  const marginX = explicitMargin ? baseMargin : Math.min(baseMargin, Math.max(0, (dieW - maxItemW) * 0.4))
  const marginY = explicitMargin ? baseMargin : Math.min(baseMargin, Math.max(0, (dieH - maxItemH) * 0.4))
  const usableMinX = dx0 + marginX
  const usableMaxX = dx1 - marginX
  const usableMinY = dy0 + marginY
  const usableMaxY = dy1 - marginY

  // Step 1: Assign each cluster to the most sensible edge (balancing intrusion depth, capacity, and affinity).
  const edgeLoadLen: Record<AutoPlaceEdge, number> = { left: 0, right: 0, top: 0, bottom: 0 }
  const edgeLoadArea: Record<AutoPlaceEdge, number> = { left: 0, right: 0, top: 0, bottom: 0 }
  const edgeCapLen: Record<AutoPlaceEdge, number> = {
    left: Math.max(1, usableMaxY - usableMinY),
    right: Math.max(1, usableMaxY - usableMinY),
    top: Math.max(1, usableMaxX - usableMinX),
    bottom: Math.max(1, usableMaxX - usableMinX),
  }

  // Account for existing fixed macros near each edge so we naturally prefer emptier edges!
  for (const ob of obstacles) {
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

  const edgeQueues: Record<AutoPlaceEdge, MacroCluster[]> = { left: [], right: [], top: [], bottom: [] }
  const dieArea = dieW * dieH

  for (const cl of clusters) {
    let bestEdge: AutoPlaceEdge = allowedEdges[0]
    let bestScore = Infinity
    for (const edge of allowedEdges) {
      const isVerticalEdge = edge === 'left' || edge === 'right'
      // Intrusion depth into core if placed along this edge (smaller = leaves a cleaner core!)
      const intrusion = isVerticalEdge ? cl.maxW / dieW : cl.maxH / dieH
      const spanNeeded = isVerticalEdge ? cl.sumH : cl.sumW
      const projectedRatio = (edgeLoadLen[edge] + spanNeeded) / edgeCapLen[edge]
      const areaBalance = edgeLoadArea[edge] / Math.max(1, dieArea * 0.25)

      let affinityPenalty = 0
      if (cl.affinityPoint && (strategy === 'affinity' || strategy === 'perimeter' || strategy === 'bist_grouped')) {
        const [ax, ay] = cl.affinityPoint
        const distNorm = edge === 'left'
          ? (ax - dx0) / dieW
          : edge === 'right'
            ? (dx1 - ax) / dieW
            : edge === 'bottom'
              ? (ay - dy0) / dieH
              : (dy1 - ay) / dieH
        const affWeight = strategy === 'affinity' ? 2.4 : 0.85
        affinityPenalty = clamp(distNorm, 0, 1) * affWeight
      }

      // Strongly penalize over-filling one edge into multi-tier overflow when other edges are free
      const overflowPenalty = projectedRatio > 0.92 ? (projectedRatio - 0.92) * 3.2 : 0
      // Prefer placing wide macros on top/bottom and tall macros on left/right (even without rotating!)
      const score = intrusion * 1.85 + projectedRatio * 1.15 + areaBalance * 0.65 + overflowPenalty + affinityPenalty
      if (score < bestScore) {
        bestScore = score
        bestEdge = edge
      }
    }
    edgeQueues[bestEdge].push(cl)
    const isVert = bestEdge === 'left' || bestEdge === 'right'
    edgeLoadLen[bestEdge] += (isVert ? cl.sumH : cl.sumW) + cl.items.length * pairGapUm
    edgeLoadArea[bestEdge] += cl.totalArea
  }

  // Step 2: Per-edge perimeter strip packer with real-time obstacle updates & core protection
  const placed: SolvedMacroPlacement[] = []
  const placedByCluster = new Map<string, [number, number][]>()
  const placedNames = new Set<string>()
  const usedEdgesSet = new Set<AutoPlaceEdge>()
  const remainingItems: MacroItem[] = []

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
    placedNames.add(it.m.inst_name)
    usedEdgesSet.add(edge)
    obstacles.push(macroToObstacle(it.m, rllx, rlly, it.m.orient, respectHalo))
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
    tierGapX: number,
    tierGapY: number,
    intraGap: number,
  ): MacroItem[] => {
    if (!itemsToPlace.length) return []
    const isVert = edge === 'left' || edge === 'right'
    const secDir: 1 | -1 = edge === 'left' || edge === 'bottom' ? 1 : -1
    const primDir: 1 | -1 = (strategy === 'corners' && (edge === 'right' || edge === 'top')) ? -1 : 1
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
      let prevCluster = ''
      let prevPrimHalo = 0
      let placedInTier = 0
      let tierMaxBody = -Infinity
      let tierMinBody = Infinity
      let tierMaxHalo = -Infinity
      let tierMinHalo = Infinity
      const tierHits: ReturnType<typeof findBlockingObstacle>[] = []
      let hadNotch = false
      const deferred: MacroItem[] = []

      for (const it of queue) {
        // Check depth limit for core reservation
        const projEdge = isVert
          ? (secDir === 1 ? tierEdge + it.ow : tierEdge - it.ow)
          : (secDir === 1 ? tierEdge + it.oh : tierEdge - it.oh)
        if (secDir === 1 ? projEdge > depthLimit + 0.01 : projEdge < depthLimit - 0.01) {
          deferred.push(it)
          continue
        }

        let candPrim = primCursor
        if (placedInTier > 0) {
          const sameGroup = prevCluster === it.clusterKey
          const stepGap = sameGroup ? intraGap : Math.max(intraGap, isVert ? tierGapY : tierGapX)
          const haloStep = isVert
            ? prevPrimHalo + (primDir === 1 ? it.hb : it.ht)
            : prevPrimHalo + (primDir === 1 ? it.hl : it.hr)
          candPrim = primCursor + primDir * Math.max(stepGap, haloStep)
        }

        let placedOne = false
        for (let guard = 0; guard < 48; guard++) {
          const llx = isVert
            ? (secDir === 1 ? tierEdge : tierEdge - it.ow)
            : (primDir === 1 ? candPrim : candPrim - it.ow)
          const lly = isVert
            ? (primDir === 1 ? candPrim : candPrim - it.oh)
            : (secDir === 1 ? tierEdge : tierEdge - it.oh)

          // Out of die bbox along primary or secondary axis
          if (llx < usableMinX - 0.01 || llx + it.ow > usableMaxX + 0.01) break
          if (lly < usableMinY - 0.01 || lly + it.oh > usableMaxY + 0.01) break

          const sameAsPrevGap = placedInTier > 0 && prevCluster === it.clusterKey ? intraGap : Math.min(tierGapX, tierGapY)
          const hit = findBlockingObstacle(llx, lly, it, obstacles, sameAsPrevGap, sameAsPrevGap, respectSoft)
          if (hit) {
            recordHit(hit.ob)
            tierHits.push(hit)
            if (isVert) {
              const stepFallback = Math.max(8, it.oh * 0.2)
              if (primDir === 1) {
                const targetY = hit.ob.isPoly ? Math.min(hit.topWall, candPrim + stepFallback) : hit.topWall
                candPrim = Math.max(candPrim + 0.5, targetY)
              } else {
                const targetY = hit.ob.isPoly ? Math.max(hit.bottomWall, candPrim - stepFallback) : hit.bottomWall
                candPrim = Math.min(candPrim - 0.5, targetY)
              }
            } else {
              const stepFallback = Math.max(8, it.ow * 0.2)
              if (primDir === 1) {
                const targetX = hit.ob.isPoly ? Math.min(hit.rightWall, candPrim + stepFallback) : hit.rightWall
                candPrim = Math.max(candPrim + 0.5, targetX)
              } else {
                const targetX = hit.ob.isPoly ? Math.max(hit.leftWall, candPrim - stepFallback) : hit.leftWall
                candPrim = Math.min(candPrim - 0.5, targetX)
              }
            }
            continue
          }

          if (!macroFitsInsideDie(it.m, llx, lly, it.m.orient, scene, marginX, marginY)) {
            hadNotch = true
            const stepFallback = Math.max(8, (isVert ? it.oh : it.ow) * 0.25)
            const nextC = isVert
              ? nextDieCoord(diePolyYs, candPrim, primDir, marginY)
              : nextDieCoord(diePolyXs, candPrim, primDir, marginX)
            candPrim = nextC !== null ? nextC : (candPrim + primDir * stepFallback)
            continue
          }

          // Final zero-overlap sanity check against ALL obstacles (strict halo)
          if (findBlockingObstacle(llx, lly, it, obstacles, 0, 0, false)) {
            candPrim += primDir * Math.max(4, (isVert ? it.oh : it.ow) * 0.15)
            continue
          }

          commitPlacement(it, llx, lly, edge)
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
          prevCluster = it.clusterKey
          placedInTier++
          placedOne = true
          break
        }

        if (!placedOne) {
          deferred.push(it)
        }
      }

      if (placedInTier > 0) {
        emptyShifts = 0
        queue = deferred
        if (queue.length > 0) {
          if (isVert) {
            if (secDir === 1) {
              const maxNextHl = Math.max(...queue.map(q => q.hl))
              tierEdge = Math.max(tierMaxBody + tierGapX, tierMaxHalo + maxNextHl)
            } else {
              const maxNextHr = Math.max(...queue.map(q => q.hr))
              tierEdge = Math.min(tierMinBody - tierGapX, tierMinHalo - maxNextHr)
            }
          } else {
            if (secDir === 1) {
              const maxNextHb = Math.max(...queue.map(q => q.hb))
              tierEdge = Math.max(tierMaxBody + tierGapY, tierMaxHalo + maxNextHb)
            } else {
              const maxNextHt = Math.max(...queue.map(q => q.ht))
              tierEdge = Math.min(tierMinBody - tierGapY, tierMinHalo - maxNextHt)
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
            ? nextDieCoord(diePolyXs, tierEdge, secDir, marginX)
            : nextDieCoord(diePolyYs, tierEdge, secDir, marginY)
          if (pj !== null) jumps.push(pj)
        }
        if (jumps.length > 0) {
          tierEdge = secDir === 1 ? Math.min(...jumps) : Math.max(...jumps)
        } else {
          const step = Math.max(12, (isVert ? nextIt.ow : nextIt.oh) * 0.4)
          tierEdge += secDir * step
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

  // Run Pass 1: Assigned edges with core reservation (42% depth cap) & soft blockage avoidance
  for (const edge of allowedEdges) {
    const itemsForEdge = edgeQueues[edge].flatMap(c => c.items)
    if (!itemsForEdge.length) continue
    const leftover = packStripOnEdge(itemsForEdge, edge, 0.44, true, channelGapUm, channelGapUm, pairGapUm)
    remainingItems.push(...leftover)
  }

  // Run Pass 2: Try other allowed edges (then any edge) with relaxed depth for remaining items
  let stillRemaining = remainingItems
  if (stillRemaining.length > 0) {
    const tryEdges: AutoPlaceEdge[] = Array.from(new Set([...allowedEdges, 'left', 'right', 'top', 'bottom']))
    for (const edge of tryEdges) {
      if (!stillRemaining.length) break
      stillRemaining = packStripOnEdge(stillRemaining, edge, 0.68, true, channelGapUm, channelGapUm, pairGapUm)
    }
  }

  // Run Pass 3: Event-Coordinate + Grid Candidate Search (strict DRC=0, periphery-preferring, cluster-cohesive)
  const findBestFreeSpot = (
    it: MacroItem,
    gap: number,
    allowZeroMargin: boolean,
    respectSoft: boolean,
  ): { llx: number; lly: number; edge: AutoPlaceEdge } | null => {
    const mX = allowZeroMargin ? 0 : marginX
    const mY = allowZeroMargin ? 0 : marginY
    const minX = dx0 + mX
    const maxX = dx1 - mX - it.ow
    const minY = dy0 + mY
    const maxY = dy1 - mY - it.oh
    if (maxX < minX - 0.01 || maxY < minY - 0.01) return null

    const xsSet = new Set<number>([round2(minX), round2(maxX)])
    const ysSet = new Set<number>([round2(minY), round2(maxY)])
    for (const ob of obstacles) {
      if (ob.source === 'soft_blockage' && !respectSoft) continue
      const eg = ob.source === 'macro' ? gap : 0
      const rx = Math.max(ob.bx1 + eg, ob.hx1 + it.hl)
      const lx = Math.min(ob.bx0 - eg, ob.hx0 - it.hr) - it.ow
      const ty = Math.max(ob.by1 + eg, ob.hy1 + it.hb)
      const by = Math.min(ob.by0 - eg, ob.hy0 - it.ht) - it.oh
      if (rx >= minX - 0.01 && rx <= maxX + 0.01) xsSet.add(round2(clamp(rx, minX, maxX)))
      if (lx >= minX - 0.01 && lx <= maxX + 0.01) xsSet.add(round2(clamp(lx, minX, maxX)))
      if (ty >= minY - 0.01 && ty <= maxY + 0.01) ysSet.add(round2(clamp(ty, minY, maxY)))
      if (by >= minY - 0.01 && by <= maxY + 0.01) ysSet.add(round2(clamp(by, minY, maxY)))
      // Alignment candidates with existing macro edges
      if (ob.bx0 >= minX && ob.bx0 <= maxX) xsSet.add(round2(ob.bx0))
      if (ob.by0 >= minY && ob.by0 <= maxY) ysSet.add(round2(ob.by0))
    }
    if (hasPolyDie) {
      for (const px of diePolyXs) {
        if (px >= minX && px <= maxX) xsSet.add(round2(px))
        if (px - it.ow >= minX && px - it.ow <= maxX) xsSet.add(round2(px - it.ow))
      }
      for (const py of diePolyYs) {
        if (py >= minY && py <= maxY) ysSet.add(round2(py))
        if (py - it.oh >= minY && py - it.oh <= maxY) ysSet.add(round2(py - it.oh))
      }
    }
    const gridSteps = 14
    for (let s = 1; s < gridSteps; s++) {
      xsSet.add(round2(minX + ((maxX - minX) * s) / gridSteps))
      ysSet.add(round2(minY + ((maxY - minY) * s) / gridSteps))
    }

    const xs = Array.from(xsSet).sort((a, b) => a - b)
    const ys = Array.from(ysSet).sort((a, b) => a - b)
    // Cap candidate pairs for responsiveness on very dense designs
    const maxAxis = 44
    const pickXs = xs.length > maxAxis ? xs.filter((_, i) => i % Math.ceil(xs.length / maxAxis) === 0 || i === xs.length - 1) : xs
    const pickYs = ys.length > maxAxis ? ys.filter((_, i) => i % Math.ceil(ys.length / maxAxis) === 0 || i === ys.length - 1) : ys

    const peers = placedByCluster.get(it.clusterKey) || []
    let peerCx: number | null = null
    let peerCy: number | null = null
    if (peers.length > 0) {
      peerCx = peers.reduce((a, p) => a + p[0], 0) / peers.length
      peerCy = peers.reduce((a, p) => a + p[1], 0) / peers.length
    }

    let best: { llx: number; lly: number; edge: AutoPlaceEdge; score: number } | null = null

    for (const cx of pickXs) {
      for (const cy of pickYs) {
        if (!macroFitsInsideDie(it.m, cx, cy, it.m.orient, scene, mX, mY)) continue
        if (findBlockingObstacle(cx, cy, it, obstacles, gap, gap, respectSoft)) continue
        // Strict DRC halo check even when gap=0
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
        const notAllowedPenalty = allowedEdges.includes(nearestEdge) ? 0 : 0.35

        let peerDist = 0
        if (peerCx !== null && peerCy !== null) {
          peerDist = (Math.abs((cx + it.ow * 0.5) - peerCx) / dieW + Math.abs((cy + it.oh * 0.5) - peerCy) / dieH) * 0.65
        }
        // Soft blockage tie-breaker if soft avoidance was relaxed
        const softPenalty = !respectSoft && findBlockingObstacle(cx, cy, it, obstacles, 0, 0, true) ? 0.5 : 0
        const score = wallDist * 2.2 + peerDist + notAllowedPenalty + softPenalty
        if (!best || score < best.score) {
          best = { llx: cx, lly: cy, edge: nearestEdge, score }
        }
      }
    }
    return best ? { llx: best.llx, lly: best.lly, edge: best.edge } : null
  }

  const finalOverflowItems: MacroItem[] = []
  if (stillRemaining.length > 0) {
    // Largest remaining macros first so big blocks claim scarce pockets before smaller ones
    stillRemaining.sort((a, b) => b.ow * b.oh - a.ow * a.oh)
    for (const it of stillRemaining) {
      const spot =
        findBestFreeSpot(it, pairGapUm, false, true)
        || findBestFreeSpot(it, Math.min(pairGapUm, 2), false, true)
        || findBestFreeSpot(it, 0, false, true)
        || findBestFreeSpot(it, 0, true, true)
        || findBestFreeSpot(it, 0, true, false)
      if (spot) {
        commitPlacement(it, spot.llx, spot.lly, spot.edge)
      } else {
        finalOverflowItems.push(it)
      }
    }
  }

  // Step 3: Stage any physically-impossible overflow macros cleanly outside die as UNPLACED (never force overlaps!)
  let overflowUnplaced: SolvedMacroPlacement[] = []
  if (finalOverflowItems.length > 0) {
    const existingUnplaced = fixedMacros.filter(m => m.unplaced)
    const staged = computeUnplaceStaging(
      finalOverflowItems.map(i => i.m),
      scene,
      { side: opts?.unplaceSide ?? 'bottom', existingUnplaced },
    )
    overflowUnplaced = staged.placements
  }

  // Step 4: Post-placement DRC verification against the exact Sandbox DRC evaluator
  const verifyOverrides = new Map<string, MacroOverride>(opts?.existingOverrides || [])
  for (const p of placed) {
    const prev = verifyOverrides.get(p.inst_name)
    verifyOverrides.set(p.inst_name, {
      inst_name: p.inst_name,
      llx: p.llx,
      lly: p.lly,
      orient: p.orient,
      halo_um: prev?.halo_um ?? p.halo_um,
      locked: false,
      unplaced: false,
    })
  }
  for (const u of overflowUnplaced) {
    const prev = verifyOverrides.get(u.inst_name)
    verifyOverrides.set(u.inst_name, {
      inst_name: u.inst_name,
      llx: u.llx,
      lly: u.lly,
      orient: u.orient,
      halo_um: prev?.halo_um ?? u.halo_um,
      locked: false,
      unplaced: true,
    })
  }
  const drc = evaluateSandboxState(scene, verifyOverrides)

  // Compute bounding box of placed macros (or union with die)
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
  for (const p of placed) {
    if (p.llx < bx0) bx0 = p.llx
    if (p.lly < by0) by0 = p.lly
    if (p.llx + p.ow > bx1) bx1 = p.llx + p.ow
    if (p.lly + p.oh > by1) by1 = p.lly + p.oh
  }
  const bbox: [number, number, number, number] = Number.isFinite(bx0) ? [bx0, by0, bx1, by1] : [...scene.die_bbox] as [number, number, number, number]
  const coreOpenPct = estimateCoreOpenPct(scene, obstacles)

  return {
    placements: placed,
    overflowUnplaced,
    strategy,
    usedEdges: Array.from(usedEdgesSet),
    placedCount: placed.length,
    overflowCount: overflowUnplaced.length,
    drcOverlaps: drc.overlapping.size,
    drcOutOfBounds: drc.outOfBounds.size,
    avoidedBlockages: avoidedBlockageKeys.size,
    avoidedFixedMacros: Math.min(avoidedMacroKeys.size, initialObstacleCount),
    coreOpenPct,
    bbox,
  }
}
