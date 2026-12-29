import { clamp, round2 } from '@/lib/math'
import {
  macroWorldPolygon,
  orientedSize,
  polygonArea,
  type MacroBox,
} from '../floorplanApi'
import type { TopSubblockBundle, TopSubblockEntry } from './topCollisionAndEndpoints'

export interface PlacedInternalMacro {
  macro: MacroBox
  /** Placed local LLX inside the sub-block [0..sb.width] */
  lx: number
  /** Placed local LLY inside the sub-block [0..sb.height] */
  ly: number
  /** Strictly fixed physical oriented width (µm) — never scaled or rotated */
  width: number
  /** Strictly fixed physical oriented height (µm) — never scaled or rotated */
  height: number
  /** Exact oriented macro outline polygon in sub-block local coords (preserves L/T/non-rect LEF polygons) */
  localPolygon: [number, number][]
  /** True when shifted away from original DB local coordinates */
  relocated: boolean
  /** True when the macro could not legally fit inside the resized boundary without overlap */
  overflow: boolean
}

export type InternalMacroLayoutMode = 'exact_db' | 'anchored' | 'packed' | 'tight_packed' | 'overflow'

export interface SubblockMacroLayoutResult {
  macros: PlacedInternalMacro[]
  totalCount: number
  relocatedCount: number
  overflowCount: number
  isExactDb: boolean
  mode: InternalMacroLayoutMode
  /** Largest single fixed-orientation macro width (µm) */
  minRequiredWidth: number
  /** Largest single fixed-orientation macro height (µm) */
  minRequiredHeight: number
}

// ---------------------------------------------------------------------------
// Fixed-Size Internal Macro Auto-Layout (No Macro Scaling / No Auto-Rotation)
// ---------------------------------------------------------------------------

type LocalRect = [number, number, number, number]

const MAX_TOP_INTERNAL_MACROS = 320

function scanlineRunsAt(poly: [number, number][], ySample: number): [number, number][] {
  const hits: number[] = []
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    if ((ay <= ySample && ySample < by) || (by <= ySample && ySample < ay)) {
      hits.push(ax + ((ySample - ay) * (bx - ax)) / (by - ay))
    }
  }
  hits.sort((a, b) => a - b)
  const runs: [number, number][] = []
  for (let k = 0; k + 1 < hits.length; k += 2) {
    if (hits[k + 1] - hits[k] > 1e-4) runs.push([hits[k], hits[k + 1]])
  }
  return runs
}

function intersectRunLists(a: [number, number][], b: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) {
      const l = Math.max(a0, b0)
      const r = Math.min(a1, b1)
      if (r - l > 1e-4) out.push([l, r])
    }
  }
  return out
}

function pruneContainedRects(rects: LocalRect[], maxKeep = 220): LocalRect[] {
  const eps = 1e-3
  const n = rects.length
  if (n <= 1) return rects
  const removed = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    if (removed[i]) continue
    const a = rects[i]
    for (let j = i + 1; j < n; j++) {
      if (removed[j]) continue
      const b = rects[j]
      if (a[0] >= b[0] - eps && a[1] >= b[1] - eps && a[2] <= b[2] + eps && a[3] <= b[3] + eps) {
        removed[i] = 1
        break
      }
      if (b[0] >= a[0] - eps && b[1] >= a[1] - eps && b[2] <= a[2] + eps && b[3] <= a[3] + eps) {
        removed[j] = 1
      }
    }
  }
  const kept: LocalRect[] = []
  for (let i = 0; i < n; i++) {
    if (!removed[i]) kept.push(rects[i])
  }
  if (kept.length > maxKeep) {
    kept.sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1]))
    kept.length = maxKeep
  }
  return kept
}

/**
 * Decomposes a sub-block's local boundary (rectangle or L/T/concave polygon) into
 * its maximal axis-aligned interior rectangles, eroded inward by `coreMargin`.
 */
export function extractMaximalInteriorRects(
  width: number,
  height: number,
  polygon: [number, number][] | null | undefined,
  coreMargin = 0,
): LocalRect[] {
  const m = Math.max(0, coreMargin || 0)
  const eps = 1e-3
  if (width <= 2 * m + eps || height <= 2 * m + eps) return []
  if (!polygon || polygon.length < 3) {
    return [[m, m, width - m, height - m]]
  }

  const ys = [...new Set(polygon.map(p => Number(clamp(p[1], 0, height).toFixed(4))))].sort((a, b) => a - b)
  if (ys.length < 2) return [[m, m, width - m, height - m]]

  const slabs: { y0: number; y1: number; runs: [number, number][] }[] = []
  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = ys[si]
    const y1 = ys[si + 1]
    const span = y1 - y0
    if (span <= 1e-4) continue
    const d = Math.min(1e-3, span * 0.05)
    const rLow = scanlineRunsAt(polygon, y0 + d)
    const rMid = scanlineRunsAt(polygon, 0.5 * (y0 + y1))
    const rHi = scanlineRunsAt(polygon, y1 - d)
    const runs = intersectRunLists(intersectRunLists(rLow, rMid), rHi)
      .map(([x0, x1]) => [Math.max(0, x0), Math.min(width, x1)] as [number, number])
      .filter(([x0, x1]) => x1 - x0 > 1e-4)
    if (runs.length > 0) slabs.push({ y0, y1, runs })
  }
  if (slabs.length === 0) return [[m, m, width - m, height - m]]

  const rawRects: LocalRect[] = []
  for (let i = 0; i < slabs.length; i++) {
    const yLo = slabs[i].y0
    for (const run of slabs[i].runs) {
      let active: [number, number][] = [run]
      for (let j = i; j < slabs.length; j++) {
        const nextActive = intersectRunLists(active, slabs[j].runs)
        if (nextActive.length === 0) break
        const yHi = slabs[j].y1
        for (const [rx0, rx1] of nextActive) {
          rawRects.push([rx0, yLo, rx1, yHi])
        }
        active = nextActive
      }
    }
  }

  const maximal = pruneContainedRects(rawRects, 220)
  if (m <= 1e-4) return maximal
  const eroded: LocalRect[] = []
  for (const [x0, y0, x1, y1] of maximal) {
    const nx0 = x0 + m
    const ny0 = y0 + m
    const nx1 = x1 - m
    const ny1 = y1 - m
    if (nx1 - nx0 > eps && ny1 - ny0 > eps) {
      eroded.push([nx0, ny0, nx1, ny1])
    }
  }
  return pruneContainedRects(eroded, 220)
}

function splitFreeRectsByOccupied(
  freeRects: LocalRect[],
  occX0: number,
  occY0: number,
  occX1: number,
  occY1: number,
): LocalRect[] {
  const eps = 1e-3
  const next: LocalRect[] = []
  for (const r of freeRects) {
    const [rx0, ry0, rx1, ry1] = r
    if (occX0 >= rx1 - eps || occX1 <= rx0 + eps || occY0 >= ry1 - eps || occY1 <= ry0 + eps) {
      next.push(r)
      continue
    }
    if (occX0 > rx0 + eps) next.push([rx0, ry0, occX0, ry1])
    if (occX1 < rx1 - eps) next.push([occX1, ry0, rx1, ry1])
    if (occY0 > ry0 + eps) next.push([rx0, ry0, rx1, occY0])
    if (occY1 < ry1 + eps) next.push([rx0, occY1, rx1, ry1])
  }
  return pruneContainedRects(next, 220)
}

interface InternalMacroLayoutItem {
  origIdx: number
  macro: MacroBox
  w: number
  h: number
  /** Origin-relative oriented polygon of this macro in sub-block local space (fixed 1:1 size & orient) */
  relPoly: [number, number][]
  /** Axis-aligned rectilinear parts covering `relPoly` (length 1 for rect, >=2 for L/T/U polygons) */
  parts: LocalRect[]
  /** True physical polygon area (µm²) */
  polyArea: number
  origLx: number
  origLy: number
  tx: number
  ty: number
}

interface PlacedFootprint {
  x0: number
  y0: number
  x1: number
  y1: number
  parts: LocalRect[]
}

interface LayoutAttemptResult {
  placed: PlacedInternalMacro[]
  overflowCount: number
  totalDisp: number
}

function shiftLocalPoly(relPoly: [number, number][], lx: number, ly: number): [number, number][] {
  return relPoly.map(([u, v]) => [round2(u + lx), round2(v + ly)] as [number, number])
}

/**
 * Decomposes an origin-relative oriented macro polygon into axis-aligned covering rectangles.
 * Exact for all rectilinear (L/T/U/stepped) polygons and conservatively covering for slanted edges,
 * leaving concave cutout pockets open for interlocking placement.
 */
function extractMacroFootprintParts(relPoly: [number, number][], w: number, h: number): LocalRect[] {
  if (relPoly.length < 3) return [[0, 0, w, h]]
  const polyA = polygonArea(relPoly)
  if (relPoly.length <= 4 && polyA >= w * h * 0.995) {
    return [[0, 0, w, h]]
  }
  const ys = [...new Set(relPoly.map(p => Number(p[1].toFixed(4))))].sort((a, b) => a - b)
  if (ys.length < 2) return [[0, 0, w, h]]

  const slabParts: LocalRect[] = []
  for (let si = 0; si < ys.length - 1; si++) {
    const y0 = ys[si]
    const y1 = ys[si + 1]
    const span = y1 - y0
    if (span <= 1e-4) continue
    const d = Math.min(1e-3, span * 0.05)
    const rawRuns = [
      ...scanlineRunsAt(relPoly, y0 + d),
      ...scanlineRunsAt(relPoly, 0.5 * (y0 + y1)),
      ...scanlineRunsAt(relPoly, y1 - d),
    ].sort((a, b) => a[0] - b[0])
    const mergedRuns: [number, number][] = []
    for (const [rx0, rx1] of rawRuns) {
      if (mergedRuns.length === 0 || rx0 > mergedRuns[mergedRuns.length - 1][1] + 1e-3) {
        mergedRuns.push([rx0, rx1])
      } else {
        mergedRuns[mergedRuns.length - 1][1] = Math.max(mergedRuns[mergedRuns.length - 1][1], rx1)
      }
    }
    for (const [rx0, rx1] of mergedRuns) {
      if (rx1 - rx0 > 1e-3) slabParts.push([rx0, y0, rx1, y1])
    }
  }
  if (slabParts.length === 0) return [[0, 0, w, h]]

  const coalesced: LocalRect[] = []
  for (const r of slabParts) {
    const prev = coalesced.find(
      c => Math.abs(c[0] - r[0]) <= 1e-2 && Math.abs(c[2] - r[2]) <= 1e-2 && Math.abs(c[3] - r[1]) <= 1e-2,
    )
    if (prev) {
      prev[3] = r[3]
    } else {
      coalesced.push([...r] as LocalRect)
    }
  }
  return coalesced
}

function rectFitsInsideAny(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rects: LocalRect[],
  eps = 1e-2,
): boolean {
  for (const [rx0, ry0, rx1, ry1] of rects) {
    if (x0 >= rx0 - eps && y0 >= ry0 - eps && x1 <= rx1 + eps && y1 <= ry1 + eps) return true
  }
  return false
}

function macroPartsFitInsideSubblock(
  lx: number,
  ly: number,
  parts: LocalRect[],
  initialFreeRects: LocalRect[],
  eps = 1e-2,
): boolean {
  for (const [px0, py0, px1, py1] of parts) {
    if (!rectFitsInsideAny(lx + px0, ly + py0, lx + px1, ly + py1, initialFreeRects, eps)) {
      return false
    }
  }
  return true
}

function distPointToSegLocal(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 <= 1e-12) return Math.hypot(px - ax, py - ay)
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1)
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

function distPointToPolygonBoundary(px: number, py: number, poly: [number, number][]): number {
  let best = Infinity
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    const d = distPointToSegLocal(px, py, ax, ay, bx, by)
    if (d < best) best = d
  }
  return best
}

function polygonPerimeter(poly: [number, number][]): number {
  let sum = 0
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % n]
    sum += Math.hypot(bx - ax, by - ay)
  }
  return sum
}

/**
 * Checks whether two sub-block boundary polygons match within `edgeTol` µm linearly.
 */
function polygonsMatchWithinTol(
  a: [number, number][],
  b: [number, number][],
  edgeTol = 0.5,
): boolean {
  if (a.length < 3 || b.length < 3) return false
  const vertexTol = edgeTol * 1.5
  for (const [ux, uy] of a) {
    if (distPointToPolygonBoundary(ux, uy, b) > vertexTol) return false
  }
  for (const [cx, cy] of b) {
    if (distPointToPolygonBoundary(cx, cy, a) > vertexTol) return false
  }
  const maxPerim = Math.max(polygonPerimeter(a), polygonPerimeter(b))
  const maxAreaDiff = Math.max(1.0, maxPerim * (edgeTol + 0.1))
  return Math.abs(polygonArea(a) - polygonArea(b)) <= maxAreaDiff
}

/**
 * Caps the macro channel gap used during re-layout by the minimum actual clearance already
 * present between macros in the original DB.
 */
function computeOriginalDbClearanceCap(
  items: InternalMacroLayoutItem[],
  preferredGap: number,
): number {
  if (preferredGap <= 0 || items.length < 2) return preferredGap
  let minGap = preferredGap
  for (let i = 0; i < items.length; i++) {
    const a = items[i]
    const ax0 = a.origLx
    const ay0 = a.origLy
    const ax1 = ax0 + a.w
    const ay1 = ay0 + a.h
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]
      const bx0 = b.origLx
      const by0 = b.origLy
      const bx1 = bx0 + b.w
      const by1 = by0 + b.h
      const bdx = Math.max(0, ax0 - bx1, bx0 - ax1)
      const bdy = Math.max(0, ay0 - by1, by0 - ay1)
      const bboxGap = Math.max(bdx, bdy)
      if (bboxGap >= minGap) continue
      if (a.parts.length === 1 && b.parts.length === 1) {
        minGap = bboxGap
      } else {
        let pairGap = minGap
        for (const [apx0, apy0, apx1, apy1] of a.parts) {
          const sax0 = ax0 + apx0
          const say0 = ay0 + apy0
          const sax1 = ax0 + apx1
          const say1 = ay0 + apy1
          for (const [bpx0, bpy0, bpx1, bpy1] of b.parts) {
            const sbx0 = bx0 + bpx0
            const sby0 = by0 + bpy0
            const sbx1 = bx0 + bpx1
            const sby1 = by0 + bpy1
            const pdx = Math.max(0, sax0 - sbx1, sbx0 - sax1)
            const pdy = Math.max(0, say0 - sby1, sby0 - say1)
            const pg = Math.max(pdx, pdy)
            if (pg < pairGap) pairGap = pg
          }
        }
        if (pairGap < minGap) minGap = pairGap
      }
      if (minGap <= 0.05) return 0
    }
  }
  return Math.max(0, Math.floor(minGap * 10) / 10)
}

function macroPartsOverlapPlaced(
  lx: number,
  ly: number,
  w: number,
  h: number,
  parts: LocalRect[],
  placedFootprints: PlacedFootprint[],
  gap: number,
): boolean {
  const eps = 0.05
  const ax0 = lx
  const ay0 = ly
  const ax1 = lx + w
  const ay1 = ly + h
  for (const fp of placedFootprints) {
    if (ax0 >= fp.x1 + gap - eps || ax1 + gap <= fp.x0 + eps || ay0 >= fp.y1 + gap - eps || ay1 + gap <= fp.y0 + eps) {
      continue
    }
    for (const [px0, py0, px1, py1] of parts) {
      const sx0 = lx + px0
      const sy0 = ly + py0
      const sx1 = lx + px1
      const sy1 = ly + py1
      for (const [qx0, qy0, qx1, qy1] of fp.parts) {
        if (sx0 < qx1 + gap - eps && sx1 + gap > qx0 + eps && sy0 < qy1 + gap - eps && sy1 + gap > qy0 + eps) {
          return true
        }
      }
    }
  }
  return false
}

function dedupeSortedNearest(vals: number[], target: number, limit = 28): number[] {
  const sorted = vals.filter(Number.isFinite).sort((a, b) => a - b)
  const uniq: number[] = []
  for (const v of sorted) {
    if (uniq.length === 0 || v - uniq[uniq.length - 1] > 0.25) uniq.push(v)
  }
  if (uniq.length <= limit) return uniq
  return uniq.sort((a, b) => Math.abs(a - target) - Math.abs(b - target)).slice(0, limit)
}

function runMaxRectsAttempt(
  items: InternalMacroLayoutItem[],
  order: number[],
  initialFreeRects: LocalRect[],
  gap: number,
  strategy: 'anchored' | 'packed',
  sbWidth: number,
  sbHeight: number,
): LayoutAttemptResult {
  const eps = 1e-2
  let freeRects: LocalRect[] = initialFreeRects.map(r => [...r] as LocalRect)
  const placedFootprints: PlacedFootprint[] = []
  const placedByIdx: PlacedInternalMacro[] = new Array(items.length)
  let overflowCount = 0
  let totalDisp = 0

  for (const idx of order) {
    const it = items[idx]
    let bestScore = Infinity
    let bestDist = Infinity
    let bestX = 0
    let bestY = 0
    let found = false

    for (const [rx0, ry0, rx1, ry1] of freeRects) {
      const rw = rx1 - rx0
      const rh = ry1 - ry0
      if (rw + eps < it.w || rh + eps < it.h) continue

      const maxX = Math.max(rx0, rx1 - it.w)
      const maxY = Math.max(ry0, ry1 - it.h)

      if (strategy === 'anchored') {
        const cx = clamp(it.tx, rx0, maxX)
        const cy = clamp(it.ty, ry0, maxY)
        const dist = Math.hypot(cx - it.tx, cy - it.ty)
        const ssf = Math.min(Math.max(0, rw - it.w), Math.max(0, rh - it.h))
        const score = dist + ssf * 0.002
        if (score < bestScore - 1e-6 || (Math.abs(score - bestScore) <= 1e-6 && dist < bestDist)) {
          bestScore = score
          bestDist = dist
          bestX = cx
          bestY = cy
          found = true
        }
      } else {
        const ssf = Math.min(Math.max(0, rw - it.w), Math.max(0, rh - it.h))
        const lsf = Math.max(Math.max(0, rw - it.w), Math.max(0, rh - it.h))
        const corners: [number, number][] = [
          [rx0, ry0],
          [maxX, ry0],
          [rx0, maxY],
          [maxX, maxY],
        ]
        for (const [cx, cy] of corners) {
          const dist = Math.hypot(cx - it.tx, cy - it.ty)
          const score = ssf * 1.45 + lsf * 0.06 + dist * 0.42
          if (score < bestScore - 1e-6 || (Math.abs(score - bestScore) <= 1e-6 && dist < bestDist)) {
            bestScore = score
            bestDist = dist
            bestX = cx
            bestY = cy
            found = true
          }
        }
      }
    }

    if (it.parts.length > 1 && initialFreeRects.length > 0) {
      const rawXs: number[] = [it.tx]
      const rawYs: number[] = [it.ty]
      for (const [rx0, ry0, rx1, ry1] of initialFreeRects) {
        for (const [px0, py0, px1, py1] of it.parts) {
          rawXs.push(rx0 - px0, rx1 - px1)
          rawYs.push(ry0 - py0, ry1 - py1)
        }
      }
      for (const fp of placedFootprints) {
        for (const [qx0, qy0, qx1, qy1] of fp.parts) {
          for (const [px0, py0, px1, py1] of it.parts) {
            rawXs.push(qx1 + gap - px0, qx0 - gap - px1, qx0 - px0, qx1 - px1)
            rawYs.push(qy1 + gap - py0, qy0 - gap - py1, qy0 - py0, qy1 - py1)
          }
        }
      }
      const candXs = dedupeSortedNearest(rawXs, it.tx, 26)
      const candYs = dedupeSortedNearest(rawYs, it.ty, 26)

      for (const cx of candXs) {
        for (const cy of candYs) {
          const dist = Math.hypot(cx - it.tx, cy - it.ty)
          const score = strategy === 'anchored' ? dist : dist * 0.48
          if (found && score >= bestScore - 1e-6) continue
          if (!macroPartsFitInsideSubblock(cx, cy, it.parts, initialFreeRects)) continue
          if (macroPartsOverlapPlaced(cx, cy, it.w, it.h, it.parts, placedFootprints, gap)) continue
          bestScore = score
          bestDist = dist
          bestX = cx
          bestY = cy
          found = true
        }
      }
    }

    if (found) {
      const lx = round2(bestX)
      const ly = round2(bestY)
      const disp = Math.hypot(lx - it.tx, ly - it.ty)
      totalDisp += disp
      const shiftedParts: LocalRect[] = it.parts.map(([px0, py0, px1, py1]) => [
        bestX + px0,
        bestY + py0,
        bestX + px1,
        bestY + py1,
      ])
      placedFootprints.push({
        x0: bestX,
        y0: bestY,
        x1: bestX + it.w,
        y1: bestY + it.h,
        parts: shiftedParts,
      })
      placedByIdx[idx] = {
        macro: it.macro,
        lx,
        ly,
        width: it.w,
        height: it.h,
        localPolygon: shiftLocalPoly(it.relPoly, lx, ly),
        relocated: Math.hypot(lx - it.origLx, ly - it.origLy) > 0.5,
        overflow: false,
      }
      for (const [sx0, sy0, sx1, sy1] of shiftedParts) {
        freeRects = splitFreeRectsByOccupied(
          freeRects,
          sx0 - gap,
          sy0 - gap,
          sx1 + gap,
          sy1 + gap,
        )
      }
    } else {
      overflowCount += 1
      const clampedX = sbWidth >= it.w ? clamp(it.tx, 0, sbWidth - it.w) : (sbWidth - it.w) * 0.5
      const clampedY = sbHeight >= it.h ? clamp(it.ty, 0, sbHeight - it.h) : (sbHeight - it.h) * 0.5
      const lx = round2(clampedX)
      const ly = round2(clampedY)
      totalDisp += Math.hypot(lx - it.tx, ly - it.ty) + 1e5
      placedByIdx[idx] = {
        macro: it.macro,
        lx,
        ly,
        width: it.w,
        height: it.h,
        localPolygon: shiftLocalPoly(it.relPoly, lx, ly),
        relocated: Math.hypot(lx - it.origLx, ly - it.origLy) > 0.5,
        overflow: true,
      }
    }
  }

  return { placed: placedByIdx, overflowCount, totalDisp }
}

/**
 * Computes deterministic, strictly fixed-size & fixed-orientation placements for all
 * internal hard macros (SRAM / IP / Macro) inside a resized `real_db` sub-block.
 */
export function layoutInternalMacrosForSubblock(
  sb: TopSubblockEntry,
  bundle: TopSubblockBundle | undefined,
): SubblockMacroLayoutResult {
  if (sb.mode !== 'real_db' || !bundle || bundle.macros.length === 0) {
    return {
      macros: [],
      totalCount: 0,
      relocatedCount: 0,
      overflowCount: 0,
      isExactDb: true,
      mode: 'exact_db',
      minRequiredWidth: 0,
      minRequiredHeight: 0,
    }
  }

  const ox = bundle.die_bbox[0]
  const oy = bundle.die_bbox[1]
  const origDbW = Math.max(1e-6, bundle.die_bbox[2] - bundle.die_bbox[0])
  const origDbH = Math.max(1e-6, bundle.die_bbox[3] - bundle.die_bbox[1])
  const rawMacros = bundle.macros.slice(0, MAX_TOP_INTERNAL_MACROS)

  let minRequiredWidth = 0
  let minRequiredHeight = 0
  const items: InternalMacroLayoutItem[] = rawMacros.map((macro, origIdx) => {
    const [w, h] = orientedSize(macro.width, macro.height, macro.orient)
    if (w > minRequiredWidth) minRequiredWidth = w
    if (h > minRequiredHeight) minRequiredHeight = h
    const relPoly = macroWorldPolygon({ ...macro, llx: 0, lly: 0 })
    const parts = extractMacroFootprintParts(relPoly, w, h)
    const polyArea = parts.reduce((acc, [x0, y0, x1, y1]) => acc + (x1 - x0) * (y1 - y0), 0)
    const origLx = round2(macro.llx - ox)
    const origLy = round2(macro.lly - oy)
    const origSpanX = origDbW - w
    const origSpanY = origDbH - h
    const fx = origSpanX > 1e-3 ? clamp(origLx / origSpanX, 0, 1) : 0.5
    const fy = origSpanY > 1e-3 ? clamp(origLy / origSpanY, 0, 1) : 0.5
    const tx = sb.width >= w ? fx * (sb.width - w) : (sb.width - w) * 0.5
    const ty = sb.height >= h ? fy * (sb.height - h) : (sb.height - h) * 0.5
    return { origIdx, macro, w, h, relPoly, parts, polyArea, origLx, origLy, tx, ty }
  })

  const coreMargin = Math.max(0, sb.core_margin_um || 0)
  const origPolyPts: [number, number][] = bundle.die_polygon && bundle.die_polygon.length >= 3
    ? bundle.die_polygon.map(([px, py]) => [px - ox, py - oy] as [number, number])
    : [[0, 0], [origDbW, 0], [origDbW, origDbH], [0, origDbH]]
  const curPolyPts: [number, number][] = sb.polygon && sb.polygon.length >= 3
    ? sb.polygon
    : [[0, 0], [sb.width, 0], [sb.width, sb.height], [0, sb.height]]
  const polyMatchesOrig = polygonsMatchWithinTol(origPolyPts, curPolyPts, 0.5)
  const isExactDb =
    Math.abs(sb.width - origDbW) <= 0.5 &&
    Math.abs(sb.height - origDbH) <= 0.5 &&
    coreMargin <= 0.01 &&
    polyMatchesOrig

  const buildExactDbResult = (exactBoundary: boolean): SubblockMacroLayoutResult => ({
    macros: items.map(it => ({
      macro: it.macro,
      lx: it.origLx,
      ly: it.origLy,
      width: it.w,
      height: it.h,
      localPolygon: shiftLocalPoly(it.relPoly, it.origLx, it.origLy),
      relocated: false,
      overflow: false,
    })),
    totalCount: items.length,
    relocatedCount: 0,
    overflowCount: 0,
    isExactDb: exactBoundary,
    mode: 'exact_db',
    minRequiredWidth,
    minRequiredHeight,
  })

  if (isExactDb) {
    return buildExactDbResult(true)
  }

  const initialFreeRects = extractMaximalInteriorRects(sb.width, sb.height, sb.polygon, coreMargin)

  const origFitEps = coreMargin <= 0.01 ? 0.1 : 0.01
  if (
    initialFreeRects.length > 0 &&
    items.every(it => macroPartsFitInsideSubblock(it.origLx, it.origLy, it.parts, initialFreeRects, origFitEps))
  ) {
    return buildExactDbResult(false)
  }

  const haloVals = items
    .map(it => Math.max(it.macro.halo_um[0], it.macro.halo_um[1], it.macro.halo_um[2], it.macro.halo_um[3]))
    .filter(v => v > 0)
  const preferredGap = haloVals.length > 0
    ? clamp(Math.round(haloVals.reduce((s, v) => s + v, 0) / haloVals.length), 4, 10)
    : 4
  const effectiveGap = computeOriginalDbClearanceCap(items, preferredGap)

  let directAnchoredValid = initialFreeRects.length > 0
  if (directAnchoredValid) {
    const anchoredFootprints: PlacedFootprint[] = []
    for (let i = 0; i < items.length; i++) {
      const a = items[i]
      if (!macroPartsFitInsideSubblock(a.tx, a.ty, a.parts, initialFreeRects)) {
        directAnchoredValid = false
        break
      }
      if (macroPartsOverlapPlaced(a.tx, a.ty, a.w, a.h, a.parts, anchoredFootprints, effectiveGap)) {
        directAnchoredValid = false
        break
      }
      anchoredFootprints.push({
        x0: a.tx,
        y0: a.ty,
        x1: a.tx + a.w,
        y1: a.ty + a.h,
        parts: a.parts.map(([px0, py0, px1, py1]) => [a.tx + px0, a.ty + py0, a.tx + px1, a.ty + py1]),
      })
    }
  }

  if (directAnchoredValid) {
    const placed: PlacedInternalMacro[] = items.map(it => {
      const lx = round2(it.tx)
      const ly = round2(it.ty)
      return {
        macro: it.macro,
        lx,
        ly,
        width: it.w,
        height: it.h,
        localPolygon: shiftLocalPoly(it.relPoly, lx, ly),
        relocated: Math.hypot(lx - it.origLx, ly - it.origLy) > 0.5,
        overflow: false,
      }
    })
    return {
      macros: placed,
      totalCount: items.length,
      relocatedCount: placed.filter(p => p.relocated).length,
      overflowCount: 0,
      isExactDb: false,
      mode: 'anchored',
      minRequiredWidth,
      minRequiredHeight,
    }
  }

  const areaOrder = items
    .map((_, i) => i)
    .sort((a, b) => {
      const da = items[b].polyArea - items[a].polyArea
      if (Math.abs(da) > 1e-3) return da
      const dp = items[b].parts.length - items[a].parts.length
      if (dp !== 0) return dp
      const dm = Math.max(items[b].w, items[b].h) - Math.max(items[a].w, items[a].h)
      if (Math.abs(dm) > 1e-3) return dm
      return a - b
    })

  const maxSideOrder = items
    .map((_, i) => i)
    .sort((a, b) => {
      const dm = Math.max(items[b].w, items[b].h) - Math.max(items[a].w, items[a].h)
      if (Math.abs(dm) > 1e-3) return dm
      const dp = items[b].parts.length - items[a].parts.length
      if (dp !== 0) return dp
      const da = items[b].polyArea - items[a].polyArea
      if (Math.abs(da) > 1e-3) return da
      return a - b
    })

  const finalize = (res: LayoutAttemptResult, mode: InternalMacroLayoutMode): SubblockMacroLayoutResult => ({
    macros: res.placed,
    totalCount: items.length,
    relocatedCount: res.placed.filter(p => p.relocated).length,
    overflowCount: res.overflowCount,
    isExactDb: false,
    mode: res.overflowCount > 0 ? 'overflow' : mode,
    minRequiredWidth,
    minRequiredHeight,
  })

  const anchoredRes = runMaxRectsAttempt(items, areaOrder, initialFreeRects, effectiveGap, 'anchored', sb.width, sb.height)
  if (anchoredRes.overflowCount === 0) {
    return finalize(anchoredRes, 'anchored')
  }

  let anchoredTightRes: LayoutAttemptResult | null = null
  if (effectiveGap > 0) {
    anchoredTightRes = runMaxRectsAttempt(items, areaOrder, initialFreeRects, 0, 'anchored', sb.width, sb.height)
    if (anchoredTightRes.overflowCount === 0) {
      return finalize(anchoredTightRes, 'anchored')
    }
  }

  let bestPackedGap: LayoutAttemptResult | null = null
  if (effectiveGap > 0) {
    const packedGapA = runMaxRectsAttempt(items, areaOrder, initialFreeRects, effectiveGap, 'packed', sb.width, sb.height)
    const packedGapB = runMaxRectsAttempt(items, maxSideOrder, initialFreeRects, effectiveGap, 'packed', sb.width, sb.height)
    bestPackedGap =
      packedGapB.overflowCount < packedGapA.overflowCount ||
      (packedGapB.overflowCount === packedGapA.overflowCount && packedGapB.totalDisp < packedGapA.totalDisp)
        ? packedGapB
        : packedGapA
    if (bestPackedGap.overflowCount === 0) {
      return finalize(bestPackedGap, 'packed')
    }
  }

  const packedTightA = runMaxRectsAttempt(items, areaOrder, initialFreeRects, 0, 'packed', sb.width, sb.height)
  const packedTightB = runMaxRectsAttempt(items, maxSideOrder, initialFreeRects, 0, 'packed', sb.width, sb.height)
  const bestPackedTight =
    packedTightB.overflowCount < packedTightA.overflowCount ||
    (packedTightB.overflowCount === packedTightA.overflowCount && packedTightB.totalDisp < packedTightA.totalDisp)
      ? packedTightB
      : packedTightA
  if (bestPackedTight.overflowCount === 0) {
    return finalize(bestPackedTight, 'tight_packed')
  }

  const candidates = [bestPackedTight, bestPackedGap, anchoredTightRes, anchoredRes].filter(
    (c): c is LayoutAttemptResult => c !== null,
  )
  let best = candidates[0]
  for (let i = 1; i < candidates.length; i++) {
    if (
      candidates[i].overflowCount < best.overflowCount ||
      (candidates[i].overflowCount === best.overflowCount && candidates[i].totalDisp < best.totalDisp)
    ) {
      best = candidates[i]
    }
  }
  return finalize(best, 'overflow')
}
