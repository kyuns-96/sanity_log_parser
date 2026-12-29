/**
 * Ruler Chop obstacles for standard cells and physical pins.
 *
 * The base Auto-Chop obstacles (Die / Hard Macro / Halo / Blockage) are cheap static polygons. Std cells and pins live in
 * lazily decoded packs, so they are collected per ruler leg: only cells/pins that actually touch the leg are returned.
 * Missing (not yet decoded) chunks are reported so the caller can fetch them and recompute.
 */
import type { CellPackStore, ChunkBlockMeta } from '../cellPack'
import { orientedSize, type EffectiveMacroBox } from '../floorplanApi'
import type { PinPackStore, ResolvedInstancePins } from '../pinPack'
import { polygonBbox, type Pt, type RulerObstacle } from '../rulerGeometry'

export const MAX_RULER_CELL_OBSTACLES = 30_000
/** Upper bound of undecoded chunks requested for one recompute so a die-spanning ruler never loads the whole pack. */
export const MAX_RULER_CHUNK_FETCH = 48
const DIAGONAL_PIECE_UM = 25
const MAX_DIAGONAL_PIECES = 400
const CELL_QUERY_CAP = 20_000

export interface RulerLegLine {
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface RulerCellObstacleOptions {
  cellPackStore: CellPackStore | null
  pinPackStore: PinPackStore | null
  /** Node-id sets the cell query runs over (all cells when pins are chopped, since pins draw independent of cell layers). */
  nodeIdLayers: ReadonlyArray<ReadonlySet<number>>
  /** When set, only cells whose module node is in this set produce `cell` outline obstacles (visible cell layers). */
  cellRectNodeFilter?: ReadonlySet<number> | null
  kindMask: number
  effectiveMacros: readonly EffectiveMacroBox[]
  /** Chop at std-cell outlines. */
  cells: boolean
  /** Chop at std-cell physical pins (physical pin layer ON and zoomed in far enough to be drawn). */
  cellPins: boolean
  /** Chop at Hard Macro physical pins. */
  macroPins: boolean
}

export interface RulerCellObstacleResult {
  obstacles: RulerObstacle[]
  missingCellChunks: ChunkBlockMeta[]
  missingPinChunks: number[]
  truncated: boolean
}

export const EMPTY_RULER_CELL_RESULT: RulerCellObstacleResult = {
  obstacles: [],
  missingCellChunks: [],
  missingPinChunks: [],
  truncated: false,
}

/** Liang–Barsky: does segment (x1,y1)-(x2,y2) touch the axis-aligned rect [rx0..rx1]×[ry0..ry1]? */
export function segmentTouchesRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rx0: number,
  ry0: number,
  rx1: number,
  ry1: number,
): boolean {
  let t0 = 0
  let t1 = 1
  const dx = x2 - x1
  const dy = y2 - y1
  const p = [-dx, dx, -dy, dy]
  const q = [x1 - rx0, rx1 - x1, y1 - ry0, ry1 - y1]
  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-12) {
      if (q[i] < 0) return false
      continue
    }
    const r = q[i] / p[i]
    if (p[i] < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
  }
  return true
}

function rectPoints(x0: number, y0: number, x1: number, y1: number): Pt[] {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
}

function pushPinObstacles(
  out: RulerObstacle[],
  info: ResolvedInstancePins,
  ownerLabel: string,
  leg: RulerLegLine,
): void {
  for (const pin of info.pins) {
    const [px0, py0, px1, py1] = pin.bbox
    if (!segmentTouchesRect(leg.x1, leg.y1, leg.x2, leg.y2, px0, py0, px1, py1)) continue
    for (const sh of pin.shapes) {
      const [sx0, sy0, sx1, sy1] = sh.bbox
      if (!segmentTouchesRect(leg.x1, leg.y1, leg.x2, leg.y2, sx0, sy0, sx1, sy1)) continue
      let points: Pt[]
      if (sh.isPolygon) {
        points = []
        for (let i = 0; i + 1 < sh.coordsUm.length; i += 2) points.push([sh.coordsUm[i], sh.coordsUm[i + 1]])
        if (points.length < 3) points = rectPoints(sx0, sy0, sx1, sy1)
      } else {
        points = rectPoints(sx0, sy0, sx1, sy1)
      }
      out.push({ kind: 'pin', name: `${ownerLabel}:${pin.name}`, points, bbox: polygonBbox(points) })
    }
  }
}

/** Collect cell / pin chop obstacles that touch any of `legs`. */
export function collectRulerCellObstacles(
  legs: readonly RulerLegLine[],
  opts: RulerCellObstacleOptions,
): RulerCellObstacleResult {
  const { cellPackStore, pinPackStore } = opts
  const wantCellRects = opts.cells
  const wantCellPins = opts.cellPins && Boolean(pinPackStore)
  const wantMacroPins = opts.macroPins && Boolean(pinPackStore)
  if (!wantCellRects && !wantCellPins && !wantMacroPins) return EMPTY_RULER_CELL_RESULT

  const obstacles: RulerObstacle[] = []
  const missingCells = new Map<string, ChunkBlockMeta>()
  const missingPins = new Set<number>()
  const seen = new Set<string>()
  let truncated = false

  for (const leg of legs) {
    if (Math.hypot(leg.x2 - leg.x1, leg.y2 - leg.y1) < 0.05) continue

    if (wantMacroPins && pinPackStore) {
      const lx0 = Math.min(leg.x1, leg.x2)
      const lx1 = Math.max(leg.x1, leg.x2)
      const ly0 = Math.min(leg.y1, leg.y2)
      const ly1 = Math.max(leg.y1, leg.y2)
      const macroTemplates = pinPackStore.index.macro_templates
      for (let mi = 0; mi < opts.effectiveMacros.length && mi < macroTemplates.length; mi++) {
        if (macroTemplates[mi] < 0) continue
        const m = opts.effectiveMacros[mi]
        const [ow, oh] = orientedSize(m.width, m.height, m.orient)
        if (m.llx + ow < lx0 || m.llx > lx1 || m.lly + oh < ly0 || m.lly > ly1) continue
        const info = pinPackStore.getMacroPinInfo(mi, m)
        if (info) pushPinObstacles(obstacles, info, m.inst_name.split('/').pop() || m.inst_name, leg)
      }
    }

    if (!cellPackStore || (!wantCellRects && !wantCellPins) || opts.nodeIdLayers.length === 0) continue

    const dx = leg.x2 - leg.x1
    const dy = leg.y2 - leg.y1
    const len = Math.hypot(dx, dy)
    const diagonal = Math.abs(dx) > 5 && Math.abs(dy) > 5
    const pieces = diagonal ? Math.min(MAX_DIAGONAL_PIECES, Math.ceil(len / DIAGONAL_PIECE_UM)) : 1
    const pad = 0.05
    for (let pi = 0; pi < pieces; pi++) {
      const ta = pi / pieces
      const tb = (pi + 1) / pieces
      const ax = leg.x1 + dx * ta
      const ay = leg.y1 + dy * ta
      const bx = leg.x1 + dx * tb
      const by = leg.y1 + dy * tb
      const res = cellPackStore.findCellsInRect(
        Math.min(ax, bx) - pad,
        Math.min(ay, by) - pad,
        Math.max(ax, bx) + pad,
        Math.max(ay, by) + pad,
        { nodeIdLayers: opts.nodeIdLayers, kindMask: opts.kindMask, enclose: false, maxCells: CELL_QUERY_CAP },
      )
      for (const m of res.missingChunks) missingCells.set(m.key, m)
      if (res.truncated) truncated = true
      for (const hit of res.hits) {
        if (seen.has(hit.key)) continue
        const x0 = hit.llx
        const y0 = hit.lly
        const x1 = x0 + hit.width
        const y1 = y0 + hit.height
        if (!segmentTouchesRect(leg.x1, leg.y1, leg.x2, leg.y2, x0, y0, x1, y1)) continue
        seen.add(hit.key)
        if (obstacles.length >= MAX_RULER_CELL_OBSTACLES) {
          truncated = true
          break
        }
        if (wantCellRects && (!opts.cellRectNodeFilter || opts.cellRectNodeFilter.has(hit.nodeId))) {
          const points = rectPoints(x0, y0, x1, y1)
          obstacles.push({ kind: 'cell', name: hit.key, points, bbox: [x0, y0, x1, y1] })
        }
        if (wantCellPins && pinPackStore) {
          if (!pinPackStore.getChunk(hit.chunkIndex)) {
            missingPins.add(hit.chunkIndex)
          } else {
            const info = pinPackStore.getCellPinInfo(hit)
            if (info) pushPinObstacles(obstacles, info, hit.key, leg)
          }
        }
      }
    }
  }

  return {
    obstacles,
    missingCellChunks: [...missingCells.values()],
    missingPinChunks: [...missingPins],
    truncated,
  }
}
