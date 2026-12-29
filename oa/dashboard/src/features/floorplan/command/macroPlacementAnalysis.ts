/** Macro Pin-Facing extraction, Congestion hotspot extraction, PnR QoR scoring, and AI Placement Brief builder. */
import {
  evaluateSandboxState,
  macroWorldHaloRects,
  orientedSize,
  pointInPolygon,
  type EditableBlockage,
  type EffectiveMacroBox,
  type FloorplanScene,
  type MacroOverride,
} from '../floorplanApi'
import type { PinPackStore } from '../pinPack'
import type { RoutingPackStore } from '../routingPack'
import { resolveEffectiveBlockages } from '../canvas/blockageModel'
import { findGridHotspots } from './packingAndHotspots'

export type CardinalEdge = 'left' | 'right' | 'top' | 'bottom'
export type MacroPinSide = CardinalEdge | 'all' | 'unknown'
export type PlacementOptimizeTarget = 'balanced' | 'core_area' | 'wirelength' | 'pin_facing' | 'bist_compact'

export interface MacroPinProfile {
  inst_name: string
  primaryPinSide: MacroPinSide
  idealWall: CardinalEdge | null
  pinCounts: Record<CardinalEdge, number>
  totalPins: number
  /** True if pins are strongly concentrated on a single edge (>= 55% of edge pins). */
  isOneSided: boolean
}

export interface CongestionZone {
  bbox: [number, number, number, number]
  peakPct: number
  layerName: string
}

export interface PlacementQoRMetrics {
  overallScore: number
  coreOpenPct: number
  coreAspectRatio: number
  pinFacingPct: number | null
  pinEvaluatedCount: number
  estimatedHpwlUm: number
  bistMaxSpanRatio: number
  bistDispersedCount: number
  sliverCount: number
  congestionOverlapPct: number
  drcOverlaps: number
  drcOutOfBounds: number
  overflowCount: number
}

export interface PlacementBriefCluster {
  cluster_key: string
  kind: string
  count: number
  sample_pattern: string
  masters: string[]
  total_area_um2: number
  typical_size_um: [number, number]
  dominant_pin_side: MacroPinSide
  recommended_wall: CardinalEdge
  module_affinity_center: [number, number] | null
  bist_group: string | null
  unplaced_count: number
  locked_count: number
}

export interface FloorplanPlacementBrief {
  die: {
    bbox: [number, number, number, number]
    width_um: number
    height_um: number
    has_notch: boolean
  }
  macro_summary: {
    total: number
    placed: number
    unplaced: number
    locked: number
    macro_area_pct: number
    has_pin_pack: boolean
    has_routing_pack: boolean
  }
  clusters: PlacementBriefCluster[]
  io_port_distribution: Record<CardinalEdge, number>
  hard_blockages: Array<{ name: string; bbox: [number, number, number, number] }>
  soft_blockage_count: number
  congestion_hotspots: CongestionZone[]
  current_qor: PlacementQoRMetrics
}

const OPPOSITE_EDGE: Record<CardinalEdge, CardinalEdge> = {
  left: 'right',
  right: 'left',
  top: 'bottom',
  bottom: 'top',
}

export function idealWallForPinSide(pinSide: MacroPinSide): CardinalEdge | null {
  if (pinSide === 'left' || pinSide === 'right' || pinSide === 'top' || pinSide === 'bottom') {
    return OPPOSITE_EDGE[pinSide]
  }
  return null
}

/** Extract dominant pin edge for every macro using physical PinPack templates at its current orientation. */
export function extractMacroPinProfiles(
  scene: FloorplanScene,
  effectiveMacros: readonly EffectiveMacroBox[],
  pinPackStore?: PinPackStore | null,
): Map<string, MacroPinProfile> {
  const out = new Map<string, MacroPinProfile>()
  if (!pinPackStore) return out

  const sceneIndexByName = new Map<string, number>()
  for (let i = 0; i < scene.macros.length; i++) {
    sceneIndexByName.set(scene.macros[i].inst_name, i)
  }

  for (const m of effectiveMacros) {
    const mi = sceneIndexByName.get(m.inst_name)
    if (mi === undefined) continue
    const info = pinPackStore.getMacroPinInfo(mi, { llx: 0, lly: 0, orient: m.orient })
    if (!info || !info.pins.length) continue

    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    if (ow <= 0.1 || oh <= 0.1) continue

    const counts: Record<CardinalEdge, number> = { left: 0, right: 0, top: 0, bottom: 0 }
    let total = 0
    for (const p of info.pins) {
      if (p.use === 'ANALOG') continue
      const rx = p.cx / ow
      const ry = p.cy / oh
      const dL = Math.abs(rx)
      const dR = Math.abs(1 - rx)
      const dB = Math.abs(ry)
      const dT = Math.abs(1 - ry)
      const minD = Math.min(dL, dR, dB, dT)
      if (minD > 0.35) continue
      total++
      if (minD === dL) counts.left++
      else if (minD === dR) counts.right++
      else if (minD === dB) counts.bottom++
      else counts.top++
    }

    if (total === 0) continue
    const ranked = (['left', 'right', 'top', 'bottom'] as CardinalEdge[])
      .map(e => ({ edge: e, count: counts[e] }))
      .sort((a, b) => b.count - a.count)

    const topRatio = ranked[0].count / total
    const isOneSided = topRatio >= 0.52
    const primaryPinSide: MacroPinSide = isOneSided
      ? ranked[0].edge
      : topRatio >= 0.38 && ranked[0].count >= ranked[1].count * 1.45
        ? ranked[0].edge
        : 'all'

    out.set(m.inst_name, {
      inst_name: m.inst_name,
      primaryPinSide,
      idealWall: idealWallForPinSide(primaryPinSide),
      pinCounts: counts,
      totalPins: total,
      isOneSided,
    })
  }
  return out
}

/** Extract top routing congestion hotspot bounding boxes if a RoutingPack is loaded. */
export function extractCongestionZones(
  routingPackStore?: RoutingPackStore | null,
  topN = 4,
): CongestionZone[] {
  if (!routingPackStore) return []
  const layers = routingPackStore.index.layers || []
  if (!layers.length) return []
  // Prefer total / aggregate layer (usually id=0 or highest peak_pct)
  const sorted = [...layers].sort((a, b) => {
    const aTot = a.kind === 'all' || a.name.toLowerCase() === 'all' ? 1 : 0
    const bTot = b.kind === 'all' || b.name.toLowerCase() === 'all' ? 1 : 0
    if (aTot !== bTot) return bTot - aTot
    return (b.peak_pct || 0) - (a.peak_pct || 0)
  })
  const layer = sorted[0]
  const grid = routingPackStore.getGrid(layer.id)
  if (!grid) return []
  const regions = findGridHotspots(
    grid,
    routingPackStore.overviewCols,
    routingPackStore.overviewRows,
    routingPackStore.index.die_bbox_um,
    { thresholdPct: 78, topN, layerName: layer.name },
  )
  return regions
    .filter(r => r.peakPct >= 65)
    .map(r => ({ bbox: r.bbox, peakPct: r.peakPct, layerName: r.layerName || layer.name }))
}

export function findModuleAffinityPoint(
  m: Pick<EffectiveMacroBox, 'inst_name' | 'hier_prefix'>,
  scene: FloorplanScene,
): [number, number] | null {
  if (!scene.module_regions?.length) return null
  const pref = m.hier_prefix || (() => {
    const sl = m.inst_name.lastIndexOf('/')
    return sl > 0 ? m.inst_name.slice(0, sl) : ''
  })()
  if (!pref) return null
  let bestReg: (typeof scene.module_regions)[number] | null = null
  let bestLen = 0
  for (const mr of scene.module_regions) {
    if (pref === mr.hier_path || pref.startsWith(`${mr.hier_path}/`) || mr.hier_path.startsWith(`${pref}/`)) {
      const len = Math.min(pref.length, mr.hier_path.length)
      if (len > bestLen) {
        bestLen = len
        bestReg = mr
      }
    }
  }
  return bestReg && bestReg.cell_count > 0 ? [bestReg.cx, bestReg.cy] : null
}

/** Measure largest empty core rectangle (% of die area + aspect ratio) and narrow slivers. */
function measureCoreAndSlivers(
  scene: FloorplanScene,
  placedMacros: readonly EffectiveMacroBox[],
  hardBlockages: readonly [number, number, number, number][],
): { coreOpenPct: number; coreAspectRatio: number; sliverCount: number } {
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

  const boxes: [number, number, number, number][] = []
  for (const m of placedMacros) {
    const hRects = macroWorldHaloRects(m, true)
    if (hRects && hRects.length > 0) {
      for (const hr of hRects) boxes.push(hr)
    } else {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const [hl, hb, hr, ht] = m.halo_um
      boxes.push([m.llx - hl, m.lly - hb, m.llx + ow + hr, m.lly + oh + ht])
    }
  }
  for (const b of hardBlockages) boxes.push(b)

  for (let r = 0; r < rows; r++) {
    const cy = dy0 + (r + 0.5) * bh
    for (let c = 0; c < cols; c++) {
      const cx = dx0 + (c + 0.5) * bw
      if (hasPolyDie && !pointInPolygon(cx, cy, scene.die_polygon, true, 0.01)) continue
      validCells++
      let blocked = false
      for (const [bx0, by0, bx1, by1] of boxes) {
        if (cx >= bx0 && cx <= bx1 && cy >= by0 && cy <= by1) {
          blocked = true
          break
        }
      }
      if (!blocked) free[r * cols + c] = 1
    }
  }

  let coreOpenPct = 0
  let coreAspectRatio = 1
  if (validCells > 0) {
    const heights = new Int32Array(cols)
    let bestArea = 0
    let bestW = 1
    let bestH = 1
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        heights[c] = free[r * cols + c] ? heights[c] + 1 : 0
      }
      for (let c = 0; c < cols; c++) {
        let minH = heights[c]
        for (let k = c; k < cols && minH > 0; k++) {
          if (heights[k] < minH) minH = heights[k]
          const wCells = k - c + 1
          const area = minH * wCells
          if (area > bestArea) {
            bestArea = area
            bestW = wCells * bw
            bestH = minH * bh
          }
        }
      }
    }
    coreOpenPct = Number(((bestArea / validCells) * 100).toFixed(1))
    coreAspectRatio = bestArea > 0 ? Number((Math.min(bestW, bestH) / Math.max(bestW, bestH, 1e-3)).toFixed(2)) : 0
  }

  // Count dead wall slivers: macro is near a die wall (10..26um? no: awkward 2..15um unusable gap after edge margin)
  const minUsableGap = Math.max(12, Math.min(dw, dh) * 0.016)
  let sliverCount = 0
  for (const m of placedMacros) {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const dL = m.llx - dx0
    const dR = dx1 - (m.llx + ow)
    const dB = m.lly - dy0
    const dT = dy1 - (m.lly + oh)
    // A small clean wall margin (<=10um) is fine; awkward sliver between 11um and minUsableGap+14um wastes std-cell space
    for (const d of [dL, dR, dB, dT]) {
      if (d > 10.5 && d < Math.max(22, minUsableGap + 10)) {
        sliverCount++
        break
      }
    }
  }

  return { coreOpenPct, coreAspectRatio, sliverCount }
}

/** Deterministic PnR Floorplan QoR Evaluator (0..100 overallScore + engineering sub-metrics). */
export function evaluatePlacementQoR(
  scene: FloorplanScene,
  overrideMap: Map<string, MacroOverride>,
  opts?: {
    pinProfiles?: Map<string, MacroPinProfile>
    congestionZones?: readonly CongestionZone[]
    userBlockages?: readonly EditableBlockage[]
    respectBlockages?: boolean
    optimizeFor?: PlacementOptimizeTarget
    overflowCount?: number
  },
): PlacementQoRMetrics {
  const state = evaluateSandboxState(scene, overrideMap)
  const placed = state.effectiveMacros.filter(m => !m.unplaced)
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dw = Math.max(1, dx1 - dx0)
  const dh = Math.max(1, dy1 - dy0)
  const diag = dw + dh
  const coreCx = (dx0 + dx1) * 0.5
  const coreCy = (dy0 + dy1) * 0.5

  const hardBlkBoxes: [number, number, number, number][] = []
  if (opts?.respectBlockages) {
    const activeBlks = resolveEffectiveBlockages(scene.regions, opts?.userBlockages).active
    for (const b of activeBlks) {
      if (b.kind !== 'blockage' || !b.points.length) continue
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
      for (const [px, py] of b.points) {
        if (px < x0) x0 = px
        if (py < y0) y0 = py
        if (px > x1) x1 = px
        if (py > y1) y1 = py
      }
      hardBlkBoxes.push([x0, y0, x1, y1])
    }
  }

  const { coreOpenPct, coreAspectRatio, sliverCount } = measureCoreAndSlivers(scene, placed, hardBlkBoxes)

  // 1. Pin-facing alignment (does a one-sided macro's pin side face inward toward core, NOT jammed against die wall?)
  let pinGood = 0
  let pinEval = 0
  const pinProfiles = opts?.pinProfiles
  if (pinProfiles && pinProfiles.size > 0) {
    for (const m of placed) {
      const prof = pinProfiles.get(m.inst_name)
      if (!prof || !prof.idealWall) continue
      pinEval++
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const cx = m.llx + ow * 0.5
      const cy = m.lly + oh * 0.5
      const dL = m.llx - dx0
      const dR = dx1 - (m.llx + ow)
      const dB = m.lly - dy0
      const dT = dy1 - (m.lly + oh)
      const pinSide = prof.primaryPinSide as CardinalEdge
      // Bad if pin face is facing directly into the nearest die boundary with < 18um clearance
      const clearanceInPinDir =
        pinSide === 'left' ? dL
          : pinSide === 'right' ? dR
            : pinSide === 'bottom' ? dB
              : dT
      const facesCore =
        (pinSide === 'right' && cx <= coreCx + dw * 0.15)
        || (pinSide === 'left' && cx >= coreCx - dw * 0.15)
        || (pinSide === 'top' && cy <= coreCy + dh * 0.15)
        || (pinSide === 'bottom' && cy >= coreCy - dh * 0.15)
      if (clearanceInPinDir >= Math.min(20, Math.min(dw, dh) * 0.04) && facesCore) {
        pinGood += 1
      } else if (clearanceInPinDir >= Math.min(24, Math.min(dw, dh) * 0.06)) {
        pinGood += 0.55
      }
    }
  }
  const pinFacingPct = pinEval > 0 ? Number(((pinGood / pinEval) * 100).toFixed(1)) : null

  // 2. Estimated HPWL (macro -> module affinity centroid + BIST controller/group cohesion)
  let totalHpwl = 0
  let hpwlSamples = 0
  const macroCenterByName = new Map<string, [number, number]>()
  for (const m of placed) {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    macroCenterByName.set(m.inst_name, [m.llx + ow * 0.5, m.lly + oh * 0.5])
  }
  for (const m of placed) {
    const mc = macroCenterByName.get(m.inst_name)!
    const modPt = findModuleAffinityPoint(m, scene)
    if (modPt) {
      totalHpwl += Math.abs(mc[0] - modPt[0]) + Math.abs(mc[1] - modPt[1])
      hpwlSamples++
    }
    if (m.bist_controller) {
      const ctrlPt = macroCenterByName.get(m.bist_controller)
      if (ctrlPt) {
        totalHpwl += (Math.abs(mc[0] - ctrlPt[0]) + Math.abs(mc[1] - ctrlPt[1])) * 0.6
        hpwlSamples++
      }
    }
  }
  const avgNormHpwl = hpwlSamples > 0 ? (totalHpwl / hpwlSamples) / Math.max(1, diag) : 0.25

  // 3. BIST group compactness (only counting placed members)
  let maxBistRatio = 0
  let bistDispersedCount = 0
  const bistMembers = new Map<string, [number, number][]>()
  for (const m of placed) {
    if (!m.bist_group) continue
    const list = bistMembers.get(m.bist_group) || []
    list.push(macroCenterByName.get(m.inst_name)!)
    bistMembers.set(m.bist_group, list)
  }
  for (const pts of bistMembers.values()) {
    if (pts.length < 2) continue
    let maxSpan = 0
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const d = Math.abs(pts[i][0] - pts[j][0]) + Math.abs(pts[i][1] - pts[j][1])
        if (d > maxSpan) maxSpan = d
      }
    }
    const ratio = maxSpan / Math.max(1, diag)
    if (ratio > maxBistRatio) maxBistRatio = ratio
    if (ratio > 0.45) bistDispersedCount++
  }

  // 4. Congestion hotspot overlap %
  let totalMacroArea = 0
  let congestedMacroArea = 0
  const congZones = opts?.congestionZones || []
  for (const m of placed) {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    totalMacroArea += ow * oh
    if (congZones.length) {
      for (const cz of congZones) {
        const ix = Math.max(0, Math.min(m.llx + ow, cz.bbox[2]) - Math.max(m.llx, cz.bbox[0]))
        const iy = Math.max(0, Math.min(m.lly + oh, cz.bbox[3]) - Math.max(m.lly, cz.bbox[1]))
        congestedMacroArea += ix * iy
      }
    }
  }
  const congestionOverlapPct = totalMacroArea > 0
    ? Number(Math.min(100, (congestedMacroArea / totalMacroArea) * 100).toFixed(1))
    : 0

  // 5. Weighted overall QoR score (0..100)
  const target: PlacementOptimizeTarget = opts?.optimizeFor ?? 'balanced'
  const wCore = target === 'core_area' ? 0.44 : target === 'balanced' ? 0.30 : 0.22
  const wPin = target === 'pin_facing' ? 0.36 : target === 'balanced' ? 0.22 : 0.16
  const wWire = target === 'wirelength' ? 0.36 : target === 'balanced' ? 0.20 : 0.15
  const wBist = target === 'bist_compact' ? 0.32 : target === 'balanced' ? 0.16 : 0.14
  const wClean = Math.max(0.10, 1 - (wCore + wPin + wWire + wBist))

  const coreScore = Math.min(100, coreOpenPct * 1.45) * (0.68 + 0.32 * coreAspectRatio)
  const pinScore = pinFacingPct !== null ? pinFacingPct : 75
  const wireScore = Math.max(0, Math.min(100, (1 - avgNormHpwl * 1.45) * 100))
  const bistScore = Math.max(0, Math.min(100, (1 - maxBistRatio * 1.35) * 100 - bistDispersedCount * 14))
  const cleanScore = Math.max(0, 100 - sliverCount * 9 - congestionOverlapPct * 1.2)

  let overall = wCore * coreScore + wPin * pinScore + wWire * wireScore + wBist * bistScore + wClean * cleanScore
  // Hard penalties for DRC violations or unplaced overflow
  const overflowCount = opts?.overflowCount ?? 0
  overall -= state.overlapping.size * 22
  overall -= state.outOfBounds.size * 22
  overall -= overflowCount * 15
  overall = Number(Math.max(0, Math.min(100, overall)).toFixed(1))

  return {
    overallScore: overall,
    coreOpenPct,
    coreAspectRatio,
    pinFacingPct,
    pinEvaluatedCount: pinEval,
    estimatedHpwlUm: Math.round(totalHpwl),
    bistMaxSpanRatio: Number(maxBistRatio.toFixed(3)),
    bistDispersedCount,
    sliverCount,
    congestionOverlapPct,
    drcOverlaps: state.overlapping.size,
    drcOutOfBounds: state.outOfBounds.size,
    overflowCount,
  }
}

/** Build a compact, high-signal Floorplan Placement Brief so the LLM can reason before issuing `sandbox.auto_place`. */
export function buildPlacementBrief(
  scene: FloorplanScene,
  overrides: Map<string, MacroOverride>,
  opts?: {
    pinPackStore?: PinPackStore | null
    routingPackStore?: RoutingPackStore | null
    userBlockages?: readonly EditableBlockage[]
  },
): FloorplanPlacementBrief {
  const state = evaluateSandboxState(scene, overrides)
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dw = Math.max(1, dx1 - dx0)
  const dh = Math.max(1, dy1 - dy0)
  const pinProfiles = extractMacroPinProfiles(scene, state.effectiveMacros, opts?.pinPackStore)
  const congestionZones = extractCongestionZones(opts?.routingPackStore, 4)

  // Group macros into clusters matching the solver
  const groups = new Map<string, EffectiveMacroBox[]>()
  let totalMacroArea = 0
  for (const m of state.effectiveMacros) {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    totalMacroArea += ow * oh
    const key = m.kind === 'subblock'
      ? `anchor:${m.inst_name}`
      : m.bist_group
        ? `bist:${m.bist_group}`
        : m.hier_prefix
          ? `hier:${m.hier_prefix.split('/').filter(Boolean).slice(0, 2).join('/')}`
          : `master:${m.master}`
    const arr = groups.get(key)
    if (arr) arr.push(m)
    else groups.set(key, [m])
  }

  const clusters: PlacementBriefCluster[] = []
  for (const [key, list] of groups.entries()) {
    let areaSum = 0
    let sumW = 0
    let sumH = 0
    let unpCnt = 0
    let lockCnt = 0
    const masterSet = new Set<string>()
    const pinSideVotes: Record<CardinalEdge, number> = { left: 0, right: 0, top: 0, bottom: 0 }
    let pinVoted = 0
    let affX = 0, affY = 0, affN = 0

    for (const m of list) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      areaSum += ow * oh
      sumW += ow
      sumH += oh
      if (m.unplaced) unpCnt++
      if (m.locked) lockCnt++
      masterSet.add(m.master)
      const prof = pinProfiles.get(m.inst_name)
      if (prof && prof.primaryPinSide !== 'all' && prof.primaryPinSide !== 'unknown') {
        pinSideVotes[prof.primaryPinSide]++
        pinVoted++
      }
      const ap = findModuleAffinityPoint(m, scene)
      if (ap) {
        affX += ap[0]
        affY += ap[1]
        affN++
      }
    }

    const avgW = Number((sumW / list.length).toFixed(1))
    const avgH = Number((sumH / list.length).toFixed(1))
    let domPin: MacroPinSide = 'unknown'
    if (pinVoted > 0) {
      const best = (['left', 'right', 'top', 'bottom'] as CardinalEdge[])
        .sort((a, b) => pinSideVotes[b] - pinSideVotes[a])[0]
      domPin = pinSideVotes[best] / pinVoted >= 0.5 ? best : 'all'
    }
    const affCenter: [number, number] | null = affN > 0
      ? [Number((affX / affN).toFixed(1)), Number((affY / affN).toFixed(1))]
      : null

    // Recommend wall combining Pin-Facing (strongest), Module Affinity, and Aspect Ratio
    let recWall: CardinalEdge = avgW > avgH * 1.15 ? 'bottom' : 'left'
    const pinIdeal = idealWallForPinSide(domPin)
    if (pinIdeal) {
      recWall = pinIdeal
    } else if (affCenter) {
      const dL = (affCenter[0] - dx0) / dw
      const dR = (dx1 - affCenter[0]) / dw
      const dB = (affCenter[1] - dy0) / dh
      const dT = (dy1 - affCenter[1]) / dh
      const edges: [CardinalEdge, number][] = [['left', dL], ['right', dR], ['bottom', dB], ['top', dT]]
      edges.sort((a, b) => a[1] - b[1])
      recWall = edges[0][0]
    }

    const samplePattern = key.startsWith('anchor:')
      ? list[0].inst_name
      : key.startsWith('bist:')
        ? key
        : key.startsWith('hier:')
          ? `${key.slice(5)}/*`
          : list[0].master

    clusters.push({
      cluster_key: key,
      kind: list[0].kind,
      count: list.length,
      sample_pattern: samplePattern,
      masters: Array.from(masterSet).slice(0, 4),
      total_area_um2: Math.round(areaSum),
      typical_size_um: [avgW, avgH],
      dominant_pin_side: domPin,
      recommended_wall: recWall,
      module_affinity_center: affCenter,
      bist_group: list[0].bist_group || null,
      unplaced_count: unpCnt,
      locked_count: lockCnt,
    })
  }

  clusters.sort((a, b) => b.total_area_um2 - a.total_area_um2)

  // IO Port distribution across 4 edges
  const ioDist: Record<CardinalEdge, number> = { left: 0, right: 0, top: 0, bottom: 0 }
  for (const p of scene.pins || []) {
    if (p.side === 'L') ioDist.left++
    else if (p.side === 'R') ioDist.right++
    else if (p.side === 'B') ioDist.bottom++
    else if (p.side === 'T') ioDist.top++
  }

  const activeBlks = resolveEffectiveBlockages(scene.regions, opts?.userBlockages).active
  const hardBlks: Array<{ name: string; bbox: [number, number, number, number] }> = []
  let softBlkCount = 0
  for (const b of activeBlks) {
    if (b.kind === 'soft_blockage') {
      softBlkCount++
      continue
    }
    if (b.kind !== 'blockage' || !b.points.length) continue
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const [px, py] of b.points) {
      if (px < x0) x0 = px
      if (py < y0) y0 = py
      if (px > x1) x1 = px
      if (py > y1) y1 = py
    }
    hardBlks.push({
      name: b.name,
      bbox: [Number(x0.toFixed(1)), Number(y0.toFixed(1)), Number(x1.toFixed(1)), Number(y1.toFixed(1))],
    })
  }

  const currentQoR = evaluatePlacementQoR(scene, overrides, {
    pinProfiles,
    congestionZones,
    userBlockages: opts?.userBlockages,
  })

  return {
    die: {
      bbox: [Number(dx0.toFixed(1)), Number(dy0.toFixed(1)), Number(dx1.toFixed(1)), Number(dy1.toFixed(1))],
      width_um: Number(dw.toFixed(1)),
      height_um: Number(dh.toFixed(1)),
      has_notch: scene.die_polygon.length > 4,
    },
    macro_summary: {
      total: state.effectiveMacros.length,
      placed: state.effectiveMacros.length - state.unplacedCount,
      unplaced: state.unplacedCount,
      locked: state.lockedCount,
      macro_area_pct: Number(((totalMacroArea / (dw * dh)) * 100).toFixed(1)),
      has_pin_pack: Boolean(opts?.pinPackStore),
      has_routing_pack: Boolean(opts?.routingPackStore),
    },
    clusters: clusters.slice(0, 16),
    io_port_distribution: ioDist,
    hard_blockages: hardBlks.slice(0, 12),
    soft_blockage_count: softBlkCount,
    congestion_hotspots: congestionZones,
    current_qor: currentQoR,
  }
}
