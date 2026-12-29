/**
 * Core types, palette constants, and polygon/bounding-box geometry helpers
 * for Floorplan Bound Tcl commands (Fusion Compiler / ICC2 & Cadence Innovus).
 */

import { round2, round3 } from '@/lib/math'
import { pointInPolygon, polygonArea } from '../floorplanApi'
import type { ChunkBlockMeta } from '../cellPack'

export type BoundSourceTool = 'fusion_compiler' | 'innovus'
export type UserBoundType = 'fence' | 'guide' | 'soft' | 'exclusive' | 'movebound' | 'region'

export interface UserFloorplanBound {
  id: string
  name: string
  source_tool: BoundSourceTool
  bound_type: UserBoundType
  points: [number, number][]
  extra_polygons?: [number, number][][]
  member_patterns: string[]
  /** When true, bound targets only sequential cells (FF + Latch), excluding combinational std-cells and hard macros. */
  ff_only?: boolean
  command: string
  color?: string
  visible?: boolean
  note?: string
}

export interface BoundCommandDiagnostic {
  line: number
  severity: 'error' | 'warning'
  message: string
}

export interface ParseBoundCommandsResult {
  bounds: UserFloorplanBound[]
  diagnostics: BoundCommandDiagnostic[]
  detectedTool: BoundSourceTool | null
  commandCount: number
}

export interface OutOfBoundZone {
  x0: number
  y0: number
  x1: number
  y1: number
  intensity: number
}

export interface BoundContainmentSummary {
  boundId: string
  matchedNodePaths: string[]
  matchedMacroNames: string[]
  totalCells: number
  insidePct: number | null
  outsidePct: number | null
  estimatedInsideCells: number
  estimatedOutsideCells: number
  outsideMacros: string[]
  outsideZones: OutOfBoundZone[]
  boundBbox: [number, number, number, number]
  boundAreaUm2: number
  targetCentroid: [number, number] | null
  status: 'ok' | 'warn' | 'fail' | 'unmatched'
  inferredFromName: boolean
  isApproximate: boolean
  needsCoverageNodeIds: number[]
  needsChunks: ChunkBlockMeta[]
  ffOnly: boolean
  ffDataUnavailable: boolean
}

export type BoundResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

export const USER_BOUND_PALETTE = [
  '#f59e0b', // amber
  '#06b6d4', // cyan
  '#a855f7', // purple
  '#10b981', // emerald
  '#ec4899', // pink
  '#3b82f6', // blue
  '#f97316', // orange
  '#14b8a6', // teal
] as const

export const USER_BOUND_TYPE_LABELS: Record<UserBoundType, string> = {
  fence: 'HARD/FENCE',
  exclusive: 'EXCLUSIVE',
  guide: 'GUIDE',
  soft: 'SOFT',
  movebound: 'MOVEBOUND',
  region: 'REGION',
}

export const FC_FF_ONLY_FILTER = 'is_sequential==true && is_integrated_clock_gating_cell==false && is_hard_macro==false'

export function userBoundToolLabel(tool: BoundSourceTool): string {
  return tool === 'fusion_compiler' ? 'FC' : 'Innovus'
}

export function pickUserBoundColor(usedColors: Iterable<string>, idx = 0): string {
  const used = new Set(Array.from(usedColors, c => c.toLowerCase()))
  const hit = USER_BOUND_PALETTE.find(c => !used.has(c.toLowerCase()))
  return hit || USER_BOUND_PALETTE[idx % USER_BOUND_PALETTE.length]
}

export function fmtCoord(v: number): string {
  const r = round2(v)
  return Number.isInteger(r) ? `${r}.00` : r.toFixed(2)
}

export function dedupStrings(items: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

export function rectToPolygon(x0: number, y0: number, x1: number, y1: number): [number, number][] {
  const llx = round3(Math.min(x0, x1))
  const lly = round3(Math.min(y0, y1))
  const urx = round3(Math.max(x0, x1))
  const ury = round3(Math.max(y0, y1))
  return [
    [llx, lly],
    [urx, lly],
    [urx, ury],
    [llx, ury],
  ]
}

export function isAxisAlignedRect(pts: [number, number][]): [number, number, number, number] | null {
  if (pts.length !== 4) return null
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const [x, y] of pts) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  const w = maxX - minX
  const h = maxY - minY
  if (w <= 1e-6 || h <= 1e-6) return null
  const eps = 1e-3
  for (const [x, y] of pts) {
    const onX = Math.abs(x - minX) <= eps || Math.abs(x - maxX) <= eps
    const onY = Math.abs(y - minY) <= eps || Math.abs(y - maxY) <= eps
    if (!onX || !onY) return null
  }
  const area = polygonArea(pts)
  if (Math.abs(area - w * h) > Math.max(1e-2, w * h * 1e-3)) return null
  return [round3(minX), round3(minY), round3(maxX), round3(maxY)]
}

export function allBoundPolygons(bound: Pick<UserFloorplanBound, 'points' | 'extra_polygons'>): [number, number][][] {
  const polys: [number, number][][] = []
  if (bound.points.length >= 3) polys.push(bound.points)
  if (bound.extra_polygons?.length) {
    for (const ep of bound.extra_polygons) {
      if (ep.length >= 3) polys.push(ep)
    }
  }
  return polys
}

export function boundBbox(bound: Pick<UserFloorplanBound, 'points' | 'extra_polygons'>): [number, number, number, number] {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const poly of allBoundPolygons(bound)) {
    for (const [x, y] of poly) {
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  if (!Number.isFinite(minX)) return [0, 0, 0, 0]
  return [round3(minX), round3(minY), round3(maxX), round3(maxY)]
}

export function boundAreaUm2(bound: Pick<UserFloorplanBound, 'points' | 'extra_polygons'>): number {
  let total = 0
  for (const poly of allBoundPolygons(bound)) total += polygonArea(poly)
  return total
}

export function pointInBound(x: number, y: number, bound: Pick<UserFloorplanBound, 'points' | 'extra_polygons'>): boolean {
  for (const poly of allBoundPolygons(bound)) {
    if (pointInPolygon(x, y, poly, true, 0.02)) return true
  }
  return false
}

export function translateBoundPoints(pts: [number, number][], dx: number, dy: number): [number, number][] {
  return pts.map(([x, y]) => [round3(x + dx), round3(y + dy)])
}

export function resizeRectFromHandle(
  origBbox: [number, number, number, number],
  handle: BoundResizeHandle,
  ux: number,
  uy: number,
  minSizeUm = 2,
): [number, number][] {
  let [x0, y0, x1, y1] = origBbox
  if (handle.includes('w')) x0 = Math.min(ux, x1 - minSizeUm)
  if (handle.includes('e')) x1 = Math.max(ux, x0 + minSizeUm)
  if (handle.includes('s')) y0 = Math.min(uy, y1 - minSizeUm)
  if (handle.includes('n')) y1 = Math.max(uy, y0 + minSizeUm)
  return rectToPolygon(x0, y0, x1, y1)
}
