/**
 * Ruler snap targets for standard cells and physical pins.
 *
 * Cell / pin geometry lives in lazily decoded packs, so snap candidates are collected on demand around the cursor
 * (decoded chunks only; whatever is on screen is already decoded). The returned obstacles are only meant for
 * snapping (`snapRulerPoint` / `constrainRulerEndOnAxis`); Auto-Chop keeps using Die / Macro / Blockage only.
 */
import type { CellPackStore } from '../cellPack'
import { orientedSize, type EffectiveMacroBox } from '../floorplanApi'
import type { PinPackStore, ResolvedInstancePins } from '../pinPack'
import { polygonBbox, type Pt, type RulerObstacle } from '../rulerGeometry'

const MAX_CELLS_PER_QUERY = 600

export interface RulerSnapObstacleOptions {
  cellPackStore: CellPackStore | null
  pinPackStore: PinPackStore | null
  /** Node-id sets the cell query runs over (all cells when pins are snapped, since pins draw independent of cell layers). */
  nodeIdLayers: ReadonlyArray<ReadonlySet<number>>
  /** When set, only cells whose module node is in this set produce `cell` outline targets (visible cell layers). */
  cellRectNodeFilter?: ReadonlySet<number> | null
  kindMask: number
  effectiveMacros: readonly EffectiveMacroBox[]
  /** Snap to std-cell outlines (cells distinguishable on screen). */
  cells: boolean
  /** Snap to std-cell physical pins (physical pin layer ON and drawn at this zoom). */
  cellPins: boolean
  /** Snap to Hard Macro physical pins. */
  macroPins: boolean
}

function rectPoints(x0: number, y0: number, x1: number, y1: number): Pt[] {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
}

function pushPinTargets(
  out: RulerObstacle[],
  info: ResolvedInstancePins,
  qx0: number,
  qy0: number,
  qx1: number,
  qy1: number,
): void {
  for (const pin of info.pins) {
    const [px0, py0, px1, py1] = pin.bbox
    if (px1 < qx0 || px0 > qx1 || py1 < qy0 || py0 > qy1) continue
    for (const sh of pin.shapes) {
      const [sx0, sy0, sx1, sy1] = sh.bbox
      if (sx1 < qx0 || sx0 > qx1 || sy1 < qy0 || sy0 > qy1) continue
      let points: Pt[]
      if (sh.isPolygon) {
        points = []
        for (let i = 0; i + 1 < sh.coordsUm.length; i += 2) points.push([sh.coordsUm[i], sh.coordsUm[i + 1]])
        if (points.length < 3) points = rectPoints(sx0, sy0, sx1, sy1)
      } else {
        points = rectPoints(sx0, sy0, sx1, sy1)
      }
      out.push({ kind: 'pin', name: `Pin ${pin.name}`, points, bbox: polygonBbox(points) })
    }
  }
}

/** Cell / pin snap targets within `radiusUm` of any of `centers` (µm). */
export function collectRulerSnapObstacles(
  centers: ReadonlyArray<readonly [number, number]>,
  radiusUm: number,
  opts: RulerSnapObstacleOptions,
): RulerObstacle[] {
  const { cellPackStore, pinPackStore } = opts
  const wantPins = Boolean(pinPackStore)
  const out: RulerObstacle[] = []
  const seen = new Set<string>()

  for (const [cx, cy] of centers) {
    const qx0 = cx - radiusUm
    const qy0 = cy - radiusUm
    const qx1 = cx + radiusUm
    const qy1 = cy + radiusUm

    if (opts.macroPins && wantPins && pinPackStore) {
      const macroTemplates = pinPackStore.index.macro_templates
      for (let mi = 0; mi < opts.effectiveMacros.length && mi < macroTemplates.length; mi++) {
        if (macroTemplates[mi] < 0) continue
        const m = opts.effectiveMacros[mi]
        const [ow, oh] = orientedSize(m.width, m.height, m.orient)
        if (m.llx + ow < qx0 || m.llx > qx1 || m.lly + oh < qy0 || m.lly > qy1) continue
        const info = pinPackStore.getMacroPinInfo(mi, m)
        if (info) pushPinTargets(out, info, qx0, qy0, qx1, qy1)
      }
    }

    if (!cellPackStore || (!opts.cells && !opts.cellPins) || opts.nodeIdLayers.length === 0) continue
    const res = cellPackStore.findCellsInRect(qx0, qy0, qx1, qy1, {
      nodeIdLayers: opts.nodeIdLayers,
      kindMask: opts.kindMask,
      enclose: false,
      maxCells: MAX_CELLS_PER_QUERY,
    })
    for (const hit of res.hits) {
      if (seen.has(hit.key)) continue
      seen.add(hit.key)
      if (opts.cells && (!opts.cellRectNodeFilter || opts.cellRectNodeFilter.has(hit.nodeId))) {
        const x1 = hit.llx + hit.width
        const y1 = hit.lly + hit.height
        out.push({ kind: 'cell', name: 'Cell', points: rectPoints(hit.llx, hit.lly, x1, y1), bbox: [hit.llx, hit.lly, x1, y1] })
      }
      if (opts.cellPins && wantPins && pinPackStore && pinPackStore.getChunk(hit.chunkIndex)) {
        const info = pinPackStore.getCellPinInfo(hit)
        if (info) pushPinTargets(out, info, qx0, qy0, qx1, qy1)
      }
    }
  }
  return out
}
