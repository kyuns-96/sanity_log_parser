/**
 * EDA Floorplan Ruler & Chop geometry engine.
 *
 * Supports:
 * - Smart snapping to Hard Macro polygon vertices/edges (rect & polygonal L/T shapes),
 *   Halo boundaries, Blockage polygons, Die boundary, and existing ruler endpoints/lines.
 * - Orthogonal (H/V) & free-angle ruler constraint with axis-aligned edge snapping.
 * - Auto-Chop: exact polygon-boundary intersection splitting a ruler into labeled
 *   open-channel gaps vs. macro/blockage interior spans.
 * - Interactive Manual Chop:
 *   1) Click-Split: splits any placed ruler into 2 independent rulers at a clicked point.
 *   2) Box/Range-Chop (Virtuoso-style): cuts out the dragged region from intersected rulers,
 *      trimming endpoints or splitting into 2 remaining segments.
 * - One-click Channel Expand: double-click open space to shoot a ruler to the nearest edges.
 */
import {
  macroWorldPolygon,
  offsetPolygonHalo,
  pointInPolygon,
  type EffectiveMacroBox,
  type FloorplanScene,
} from './floorplanApi'

export type Pt = [number, number]

export interface RulerItem {
  id: string
  x1: number
  y1: number
  x2: number
  y2: number
  /** Automatically split at intersected Hard Macro / Blockage / Die boundaries */
  autoChop: boolean
  /** When autoChop is true, hide macro/blockage interior spans so only open channels display */
  channelsOnly: boolean
  /** Optional origin kind (set when exploded or manually chopped) */
  segmentKind?: 'channel' | 'macro' | 'blockage'
}

export interface RulerObstacle {
  kind: 'macro' | 'blockage' | 'die' | 'halo'
  name: string
  points: Pt[]
  bbox: [number, number, number, number]
}

export interface RulerSnapResult {
  x: number
  y: number
  snapped: boolean
  kind: 'corner' | 'edge' | 'die' | 'halo' | 'blockage' | 'ruler' | 'none'
  label?: string
}

export interface ChopSegment {
  x1: number
  y1: number
  x2: number
  y2: number
  lengthUm: number
  kind: 'channel' | 'macro' | 'blockage'
  obstacleName?: string
  t0: number
  t1: number
}

const EPS = 1e-6

function round2(v: number): number {
  return Number(v.toFixed(2))
}

function polyBbox(pts: Pt[]): [number, number, number, number] {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const [x, y] of pts) {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return [minX, minY, maxX, maxY]
}

/** Build obstacle polygons (Hard Macros, optional Halos, Blockages, Die) for snapping & Auto-Chop. */
export function buildRulerObstacles(
  scene: FloorplanScene,
  effectiveMacros: EffectiveMacroBox[],
  opts?: { includeHalo?: boolean; includeBlockages?: boolean },
): RulerObstacle[] {
  const out: RulerObstacle[] = []
  if (scene.die_polygon.length >= 3) {
    const pts = scene.die_polygon as Pt[]
    out.push({ kind: 'die', name: 'DIE', points: pts, bbox: polyBbox(pts) })
  }
  for (const m of effectiveMacros) {
    const pts = macroWorldPolygon(m) as Pt[]
    if (pts.length < 3) continue
    const shortName = m.inst_name.split('/').pop() || m.inst_name
    out.push({ kind: 'macro', name: shortName, points: pts, bbox: polyBbox(pts) })
    if (opts?.includeHalo && m.halo_um.some(v => v > 0)) {
      const hPts = offsetPolygonHalo(pts, m.halo_um) as Pt[]
      if (hPts.length >= 3) {
        out.push({ kind: 'halo', name: `${shortName} halo`, points: hPts, bbox: polyBbox(hPts) })
      }
    }
  }
  if (opts?.includeBlockages !== false) {
    for (const reg of scene.regions) {
      if (reg.kind !== 'blockage' && reg.kind !== 'soft_blockage') continue
      if (reg.points.length < 3) continue
      const pts = reg.points as Pt[]
      out.push({ kind: 'blockage', name: reg.name, points: pts, bbox: polyBbox(pts) })
    }
  }
  return out
}

function closestPointOnSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): { x: number; y: number; t: number; dist: number } {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 <= 1e-12) {
    return { x: ax, y: ay, t: 0, dist: Math.hypot(px - ax, py - ay) }
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
  const x = ax + t * dx
  const y = ay + t * dy
  return { x, y, t, dist: Math.hypot(px - x, py - y) }
}

/** Snap a cursor position (µm) to nearest macro/die/blockage/halo corner or edge, or existing ruler endpoint. */
export function snapRulerPoint(
  rawX: number,
  rawY: number,
  obstacles: RulerObstacle[],
  rulers: RulerItem[],
  thresholdUm: number,
  enabled = true,
): RulerSnapResult {
  if (!enabled || !(thresholdUm > 0)) {
    return { x: round2(rawX), y: round2(rawY), snapped: false, kind: 'none' }
  }
  let bestCorner: { x: number; y: number; dist: number; kind: RulerSnapResult['kind']; label: string } | null = null
  let bestEdge: { x: number; y: number; dist: number; kind: RulerSnapResult['kind']; label: string } | null = null

  const cornerLimit = thresholdUm * 1.15

  for (const ob of obstacles) {
    const [bx0, by0, bx1, by1] = ob.bbox
    if (rawX < bx0 - cornerLimit || rawX > bx1 + cornerLimit || rawY < by0 - cornerLimit || rawY > by1 + cornerLimit) continue
    const pts = ob.points
    const n = pts.length
    const edgeKind: RulerSnapResult['kind'] = ob.kind === 'die' ? 'die' : ob.kind === 'halo' ? 'halo' : ob.kind === 'blockage' ? 'blockage' : 'edge'
    for (let i = 0; i < n; i++) {
      const [ax, ay] = pts[i]
      const [bx, by] = pts[(i + 1) % n]
      const cd = Math.hypot(rawX - ax, rawY - ay)
      if (cd <= cornerLimit && (!bestCorner || cd < bestCorner.dist)) {
        bestCorner = { x: ax, y: ay, dist: cd, kind: 'corner', label: ob.name }
      }
      const hit = closestPointOnSegment(rawX, rawY, ax, ay, bx, by)
      if (hit.dist <= thresholdUm && (!bestEdge || hit.dist < bestEdge.dist)) {
        bestEdge = { x: hit.x, y: hit.y, dist: hit.dist, kind: edgeKind, label: ob.name }
      }
    }
  }

  for (const r of rulers) {
    for (const [rx, ry] of [[r.x1, r.y1], [r.x2, r.y2]] as Pt[]) {
      const cd = Math.hypot(rawX - rx, rawY - ry)
      if (cd <= cornerLimit && (!bestCorner || cd < bestCorner.dist)) {
        bestCorner = { x: rx, y: ry, dist: cd, kind: 'ruler', label: 'Ruler 끝점' }
      }
    }
  }

  if (bestCorner) {
    return { x: round2(bestCorner.x), y: round2(bestCorner.y), snapped: true, kind: bestCorner.kind, label: bestCorner.label }
  }
  if (bestEdge) {
    return { x: round2(bestEdge.x), y: round2(bestEdge.y), snapped: true, kind: bestEdge.kind, label: bestEdge.label }
  }
  return { x: round2(rawX), y: round2(rawY), snapped: false, kind: 'none' }
}

/**
 * Constrain ruler end-point relative to start-point:
 * - In orthogonal mode, locks to H or V axis and snaps the moving axis cleanly to intersecting edges.
 * - In free-angle mode, uses general 2D corner/edge snapping.
 */
export function constrainRulerEnd(
  x1: number,
  y1: number,
  rawX: number,
  rawY: number,
  ortho: boolean,
  snapOn: boolean,
  obstacles: RulerObstacle[],
  rulers: RulerItem[],
  thresholdUm: number,
): RulerSnapResult {
  if (!ortho) {
    return snapRulerPoint(rawX, rawY, obstacles, rulers, thresholdUm, snapOn)
  }
  const horiz = Math.abs(rawX - x1) >= Math.abs(rawY - y1)
  const candX = horiz ? rawX : x1
  const candY = horiz ? y1 : rawY
  if (!snapOn || !(thresholdUm > 0)) {
    return { x: round2(candX), y: round2(candY), snapped: false, kind: 'none' }
  }

  // Axis-locked snap: find any obstacle edge that crosses the locked line near the cursor
  let best: { val: number; dist: number; kind: RulerSnapResult['kind']; label: string } | null = null
  const consider = (val: number, kind: RulerSnapResult['kind'], label: string) => {
    const dist = Math.abs(val - (horiz ? rawX : rawY))
    if (dist <= thresholdUm * 1.15 && (!best || dist < best.dist)) {
      best = { val, dist, kind, label }
    }
  }

  for (const ob of obstacles) {
    const [bx0, by0, bx1, by1] = ob.bbox
    if (horiz && (y1 < by0 - thresholdUm || y1 > by1 + thresholdUm)) continue
    if (!horiz && (x1 < bx0 - thresholdUm || x1 > bx1 + thresholdUm)) continue
    const pts = ob.points
    const n = pts.length
    const kind: RulerSnapResult['kind'] = ob.kind === 'die' ? 'die' : ob.kind === 'halo' ? 'halo' : ob.kind === 'blockage' ? 'blockage' : 'edge'
    for (let i = 0; i < n; i++) {
      const [ax, ay] = pts[i]
      const [bx, by] = pts[(i + 1) % n]
      if (horiz) {
        const minEy = Math.min(ay, by)
        const maxEy = Math.max(ay, by)
        if (y1 >= minEy - 0.05 && y1 <= maxEy + 0.05) {
          if (Math.abs(by - ay) < 1e-6) {
            consider(ax, 'corner', ob.name)
            consider(bx, 'corner', ob.name)
          } else {
            const t = (y1 - ay) / (by - ay)
            consider(ax + t * (bx - ax), kind, ob.name)
          }
        } else if (Math.abs(ay - y1) <= thresholdUm) {
          consider(ax, 'corner', ob.name)
        }
      } else {
        const minEx = Math.min(ax, bx)
        const maxEx = Math.max(ax, bx)
        if (x1 >= minEx - 0.05 && x1 <= maxEx + 0.05) {
          if (Math.abs(bx - ax) < 1e-6) {
            consider(ay, 'corner', ob.name)
            consider(by, 'corner', ob.name)
          } else {
            const t = (x1 - ax) / (bx - ax)
            consider(ay + t * (by - ay), kind, ob.name)
          }
        } else if (Math.abs(ax - x1) <= thresholdUm) {
          consider(ay, 'corner', ob.name)
        }
      }
    }
  }

  for (const r of rulers) {
    for (const [rx, ry] of [[r.x1, r.y1], [r.x2, r.y2]] as Pt[]) {
      if (horiz && Math.abs(ry - y1) <= thresholdUm) consider(rx, 'ruler', 'Ruler')
      if (!horiz && Math.abs(rx - x1) <= thresholdUm) consider(ry, 'ruler', 'Ruler')
    }
  }

  if (best) {
    const hit = best as { val: number; dist: number; kind: RulerSnapResult['kind']; label: string }
    return horiz
      ? { x: round2(hit.val), y: round2(y1), snapped: true, kind: hit.kind, label: hit.label }
      : { x: round2(x1), y: round2(hit.val), snapped: true, kind: hit.kind, label: hit.label }
  }
  return { x: round2(candX), y: round2(candY), snapped: false, kind: 'none' }
}

/** Exact parameter t in [0, 1] where segment P0->P1 intersects segment A->B (including collinear overlap endpoints). */
function segmentIntersectionParams(
  x1: number, y1: number, x2: number, y2: number,
  ax: number, ay: number, bx: number, by: number,
): number[] {
  const rdx = x2 - x1
  const rdy = y2 - y1
  const sdx = bx - ax
  const sdy = by - ay
  const denom = rdx * sdy - rdy * sdx
  const qpx = ax - x1
  const qpy = ay - y1

  if (Math.abs(denom) <= 1e-9) {
    // Parallel / collinear check
    const cross = qpx * rdy - qpy * rdx
    const rLen2 = rdx * rdx + rdy * rdy
    if (rLen2 <= 1e-12 || Math.abs(cross) > 1e-4 * Math.sqrt(rLen2)) return []
    const tA = (qpx * rdx + qpy * rdy) / rLen2
    const tB = ((bx - x1) * rdx + (by - y1) * rdy) / rLen2
    const out: number[] = []
    if (tA > EPS && tA < 1 - EPS) out.push(tA)
    if (tB > EPS && tB < 1 - EPS) out.push(tB)
    return out
  }

  const t = (qpx * sdy - qpy * sdx) / denom
  const u = (qpx * rdy - qpy * rdx) / denom
  if (t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS) {
    return [Math.max(0, Math.min(1, t))]
  }
  return []
}

/**
 * Auto-Chop: split a ruler at every exact boundary intersection with Hard Macros (including L/T polygons),
 * Blockages, and Die boundaries, classifying each resulting segment as open channel vs. macro/blockage.
 */
export function computeChopSegments(ruler: RulerItem, obstacles: RulerObstacle[]): ChopSegment[] {
  const dx = ruler.x2 - ruler.x1
  const dy = ruler.y2 - ruler.y1
  const totalLen = Math.hypot(dx, dy)
  if (totalLen < 0.05) return []

  if (!ruler.autoChop) {
    return [{
      x1: ruler.x1,
      y1: ruler.y1,
      x2: ruler.x2,
      y2: ruler.y2,
      lengthUm: round2(totalLen),
      kind: ruler.segmentKind || 'channel',
      t0: 0,
      t1: 1,
    }]
  }

  const rMinX = Math.min(ruler.x1, ruler.x2) - 0.1
  const rMaxX = Math.max(ruler.x1, ruler.x2) + 0.1
  const rMinY = Math.min(ruler.y1, ruler.y2) - 0.1
  const rMaxY = Math.max(ruler.y1, ruler.y2) + 0.1

  const cutParams: number[] = [0, 1]
  const activeMacros: RulerObstacle[] = []
  const activeBlockages: RulerObstacle[] = []

  for (const ob of obstacles) {
    if (ob.kind === 'halo') continue
    const [bx0, by0, bx1, by1] = ob.bbox
    if (bx1 < rMinX || bx0 > rMaxX || by1 < rMinY || by0 > rMaxY) continue
    if (ob.kind === 'macro') activeMacros.push(ob)
    else if (ob.kind === 'blockage') activeBlockages.push(ob)

    const pts = ob.points
    const n = pts.length
    for (let i = 0; i < n; i++) {
      const [ax, ay] = pts[i]
      const [bx, by] = pts[(i + 1) % n]
      const hits = segmentIntersectionParams(ruler.x1, ruler.y1, ruler.x2, ruler.y2, ax, ay, bx, by)
      for (const t of hits) cutParams.push(t)
    }
  }

  cutParams.sort((a, b) => a - b)
  const minDeltaT = Math.min(0.001, 0.05 / Math.max(totalLen, 1))
  const uniqueT: number[] = [cutParams[0]]
  for (let i = 1; i < cutParams.length; i++) {
    if (cutParams[i] - uniqueT[uniqueT.length - 1] > minDeltaT) {
      uniqueT.push(cutParams[i])
    }
  }
  if (uniqueT[uniqueT.length - 1] < 1 - minDeltaT) uniqueT.push(1)
  else uniqueT[uniqueT.length - 1] = 1

  const rawSegs: ChopSegment[] = []
  for (let i = 0; i < uniqueT.length - 1; i++) {
    const t0 = uniqueT[i]
    const t1 = uniqueT[i + 1]
    const segLen = (t1 - t0) * totalLen
    if (segLen < 0.05) continue
    const tm = (t0 + t1) * 0.5
    const mx = ruler.x1 + dx * tm
    const my = ruler.y1 + dy * tm

    let kind: ChopSegment['kind'] = 'channel'
    let obstacleName: string | undefined

    for (const m of activeMacros) {
      const [bx0, by0, bx1, by1] = m.bbox
      if (mx >= bx0 && mx <= bx1 && my >= by0 && my <= by1 && pointInPolygon(mx, my, m.points, false)) {
        kind = 'macro'
        obstacleName = m.name
        break
      }
    }
    if (kind === 'channel') {
      for (const b of activeBlockages) {
        const [bx0, by0, bx1, by1] = b.bbox
        if (mx >= bx0 && mx <= bx1 && my >= by0 && my <= by1 && pointInPolygon(mx, my, b.points, false)) {
          kind = 'blockage'
          obstacleName = b.name
          break
        }
      }
    }

    const sx1 = round2(ruler.x1 + dx * t0)
    const sy1 = round2(ruler.y1 + dy * t0)
    const sx2 = round2(ruler.x1 + dx * t1)
    const sy2 = round2(ruler.y1 + dy * t1)

    const prev = rawSegs[rawSegs.length - 1]
    if (prev && prev.kind === kind && prev.obstacleName === obstacleName) {
      prev.x2 = sx2
      prev.y2 = sy2
      prev.t1 = t1
      prev.lengthUm = round2((prev.t1 - prev.t0) * totalLen)
    } else {
      rawSegs.push({
        x1: sx1,
        y1: sy1,
        x2: sx2,
        y2: sy2,
        lengthUm: round2(segLen),
        kind,
        obstacleName,
        t0,
        t1,
      })
    }
  }

  return rawSegs
}

/** Find the closest placed ruler to a cursor point (µm) within hitRadiusUm, with projection param t. */
export function findClosestRulerHit(
  px: number,
  py: number,
  rulers: RulerItem[],
  hitRadiusUm: number,
): { ruler: RulerItem; t: number; x: number; y: number; dist: number } | null {
  let best: { ruler: RulerItem; t: number; x: number; y: number; dist: number } | null = null
  for (const r of rulers) {
    const hit = closestPointOnSegment(px, py, r.x1, r.y1, r.x2, r.y2)
    if (hit.dist <= hitRadiusUm && (!best || hit.dist < best.dist)) {
      best = { ruler: r, t: hit.t, x: round2(hit.x), y: round2(hit.y), dist: hit.dist }
    }
  }
  return best
}

/**
 * Manual Click-Chop (Split): splits a ruler into 2 independent rulers at parameter t (snapping t
 * to any nearby obstacle boundary intersection along the ruler if within snapThresholdUm).
 */
export function splitRulerAtParam(
  ruler: RulerItem,
  rawT: number,
  obstacles: RulerObstacle[],
  snapThresholdUm: number,
  makeId: () => string,
): RulerItem[] {
  const totalLen = Math.hypot(ruler.x2 - ruler.x1, ruler.y2 - ruler.y1)
  if (totalLen < 0.2) return [ruler]

  let t = rawT
  if (snapThresholdUm > 0) {
    const segs = computeChopSegments({ ...ruler, autoChop: true }, obstacles)
    let bestT = t
    let bestDist = snapThresholdUm
    for (const s of segs) {
      for (const cand of [s.t0, s.t1]) {
        if (cand <= 0.01 || cand >= 0.99) continue
        const d = Math.abs(cand - rawT) * totalLen
        if (d < bestDist) {
          bestDist = d
          bestT = cand
        }
      }
    }
    t = bestT
  }

  const marginT = Math.min(0.05, 0.2 / Math.max(totalLen, 1))
  if (t <= marginT || t >= 1 - marginT) return [ruler]

  const cx = round2(ruler.x1 + (ruler.x2 - ruler.x1) * t)
  const cy = round2(ruler.y1 + (ruler.y2 - ruler.y1) * t)
  return [
    { ...ruler, id: makeId(), x2: cx, y2: cy },
    { ...ruler, id: makeId(), x1: cx, y1: cy },
  ]
}

/**
 * Liang-Barsky clip: returns [t0, t1] where segment P0->P1 lies inside axis-aligned box [bx0..bx1] x [by0..by1],
 * or null if disjoint.
 */
function clipSegmentToBox(
  x1: number, y1: number, x2: number, y2: number,
  bx0: number, by0: number, bx1: number, by1: number,
): [number, number] | null {
  const dx = x2 - x1
  const dy = y2 - y1
  let t0 = 0
  let t1 = 1
  const checks: [number, number][] = [
    [-dx, x1 - bx0],
    [dx, bx1 - x1],
    [-dy, y1 - by0],
    [dy, by1 - y1],
  ]
  for (const [p, q] of checks) {
    if (Math.abs(p) <= 1e-12) {
      if (q < 0) return null
    } else {
      const r = q / p
      if (p < 0) {
        if (r > t1) return null
        if (r > t0) t0 = r
      } else {
        if (r < t0) return null
        if (r < t1) t1 = r
      }
    }
  }
  return t1 >= t0 ? [t0, t1] : null
}

/**
 * Interactive Box-Chop (Virtuoso-style Cut/Trim): removes the portion of every ruler that falls
 * inside the dragged chop rectangle [rx0..rx1] x [ry0..ry1], keeping 0, 1, or 2 remaining rulers.
 */
export function chopRulersByBox(
  rulers: RulerItem[],
  ax: number, ay: number, bx: number, by: number,
  makeId: () => string,
): { next: RulerItem[]; affected: number } {
  const rx0 = Math.min(ax, bx)
  const rx1 = Math.max(ax, bx)
  const ry0 = Math.min(ay, by)
  const ry1 = Math.max(ay, by)
  const out: RulerItem[] = []
  let affected = 0

  for (const r of rulers) {
    const clip = clipSegmentToBox(r.x1, r.y1, r.x2, r.y2, rx0, ry0, rx1, ry1)
    if (!clip) {
      out.push(r)
      continue
    }
    const [t0, t1] = clip
    const totalLen = Math.hypot(r.x2 - r.x1, r.y2 - r.y1)
    if (totalLen < 0.05 || (t1 - t0) * totalLen < 0.05) {
      out.push(r)
      continue
    }
    affected += 1
    const keepLeft = t0 * totalLen >= 0.1
    const keepRight = (1 - t1) * totalLen >= 0.1
    if (keepLeft) {
      out.push({
        ...r,
        id: keepRight ? makeId() : r.id,
        x2: round2(r.x1 + (r.x2 - r.x1) * t0),
        y2: round2(r.y1 + (r.y2 - r.y1) * t0),
      })
    }
    if (keepRight) {
      out.push({
        ...r,
        id: keepLeft ? makeId() : r.id,
        x1: round2(r.x1 + (r.x2 - r.x1) * t1),
        y1: round2(r.y1 + (r.y2 - r.y1) * t1),
      })
    }
  }
  return { next: out, affected }
}

/** Explode auto-chopped ruler segments into independent editable/deletable RulerItems. */
export function explodeRulerSegments(
  ruler: RulerItem,
  obstacles: RulerObstacle[],
  makeId: () => string,
): RulerItem[] {
  const segs = computeChopSegments(ruler, obstacles)
  const kept = ruler.channelsOnly ? segs.filter(s => s.kind === 'channel') : segs
  if (kept.length <= 1 && !ruler.channelsOnly) return [{ ...ruler, autoChop: false }]
  return kept.map(s => ({
    id: makeId(),
    x1: s.x1,
    y1: s.y1,
    x2: s.x2,
    y2: s.y2,
    autoChop: false,
    channelsOnly: false,
    segmentKind: s.kind,
  }))
}

/**
 * Double-click in open space (or inside a channel) to cast a horizontal or vertical ray
 * to the nearest Hard Macro / Blockage / Die boundaries on both sides!
 */
export function expandChannelRuler(
  x: number,
  y: number,
  axis: 'x' | 'y',
  dieBbox: [number, number, number, number],
  obstacles: RulerObstacle[],
  makeId: () => string,
): RulerItem | null {
  const [dx0, dy0, dx1, dy1] = dieBbox
  const spanX = Math.max(dx1 - dx0, 1)
  const spanY = Math.max(dy1 - dy0, 1)
  const fullLine: RulerItem = axis === 'x'
    ? { id: 'probe', x1: dx0 - spanX * 0.05, y1: y, x2: dx1 + spanX * 0.05, y2: y, autoChop: true, channelsOnly: false }
    : { id: 'probe', x1: x, y1: dy0 - spanY * 0.05, x2: x, y2: dy1 + spanY * 0.05, autoChop: true, channelsOnly: false }

  const segs = computeChopSegments(fullLine, obstacles)
  const targetCoord = axis === 'x' ? x : y
  const hit = segs.find(s => {
    const a = axis === 'x' ? Math.min(s.x1, s.x2) : Math.min(s.y1, s.y2)
    const b = axis === 'x' ? Math.max(s.x1, s.x2) : Math.max(s.y1, s.y2)
    return targetCoord >= a - 0.05 && targetCoord <= b + 0.05
  })
  if (!hit || hit.lengthUm < 0.1) return null
  return {
    id: makeId(),
    x1: hit.x1,
    y1: hit.y1,
    x2: hit.x2,
    y2: hit.y2,
    autoChop: false,
    channelsOnly: false,
    segmentKind: hit.kind,
  }
}

export function formatRulerDim(um: number): string {
  if (um >= 1000) return `${(um / 1000).toFixed(2)} mm`
  if (um >= 100) return `${um.toFixed(1)} µm`
  return `${um.toFixed(2).replace(/\.00$/, '.0')} µm`
}
