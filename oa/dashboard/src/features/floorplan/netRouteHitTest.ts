import type { NetRouteRenderBuffer } from './netRoutePack'

/** A visible wire segment under the cursor, resolved locally from the DAFPNRB1 render buffer. */
export interface NetRouteSegmentHit {
  segIndex: number
  layerIdx: number
  layer: string
  tag: number
  widthUm: number
  x0: number
  y0: number
  x1: number
  y1: number
  lengthUm: number
  orientation: 'H' | 'V' | 'D'
  /** Closest point on the wire centerline to the cursor (sent to the server pick so it lands on this wire). */
  px: number
  py: number
  edgeDistUm: number
}

interface SegGrid {
  x0: number
  y0: number
  cell: number
  cols: number
  rows: number
  offsets: Uint32Array
  items: Uint32Array
  /** Long spanning segments whose grid footprint exceeds MAX_CELLS_PER_SEG (prevents O(N*grid) blowup). */
  longSegs: Uint32Array
  longMinX: number
  longMinY: number
  longMaxX: number
  longMaxY: number
}

const MAX_GRID_CELLS = 16384
const MAX_CELLS_PER_SEG = 32
const segGridCache = new WeakMap<Float32Array, SegGrid>()

function buildSegGrid(segFloats: Float32Array, segCount: number): SegGrid {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < segCount; i++) {
    const o = i * 6
    const hw = segFloats[o + 4] * 0.5
    const x0 = segFloats[o]
    const y0 = segFloats[o + 1]
    const x1 = segFloats[o + 2]
    const y1 = segFloats[o + 3]
    const lx0 = (x0 < x1 ? x0 : x1) - hw
    const lx1 = (x0 > x1 ? x0 : x1) + hw
    const ly0 = (y0 < y1 ? y0 : y1) - hw
    const ly1 = (y0 > y1 ? y0 : y1) + hw
    if (lx0 < minX) minX = lx0
    if (lx1 > maxX) maxX = lx1
    if (ly0 < minY) minY = ly0
    if (ly1 > maxY) maxY = ly1
  }
  if (!Number.isFinite(minX)) {
    return {
      x0: 0,
      y0: 0,
      cell: 1,
      cols: 1,
      rows: 1,
      offsets: new Uint32Array(2),
      items: new Uint32Array(0),
      longSegs: new Uint32Array(0),
      longMinX: Infinity,
      longMinY: Infinity,
      longMaxX: -Infinity,
      longMaxY: -Infinity,
    }
  }
  const w = Math.max(1e-3, maxX - minX)
  const h = Math.max(1e-3, maxY - minY)
  const target = Math.max(64, Math.min(MAX_GRID_CELLS, segCount))
  const cell = Math.max(1e-3, Math.sqrt((w * h) / target))
  const invCell = 1 / cell
  const cols = Math.max(1, Math.min(2048, Math.ceil(w / cell)))
  const rows = Math.max(1, Math.min(2048, Math.ceil(h / cell)))
  const maxCol = cols - 1
  const maxRow = rows - 1

  const counts = new Uint32Array(cols * rows + 1)
  let longCount = 0
  for (let i = 0; i < segCount; i++) {
    const o = i * 6
    const hw = segFloats[o + 4] * 0.5
    const x0 = segFloats[o]
    const y0 = segFloats[o + 1]
    const x1 = segFloats[o + 2]
    const y1 = segFloats[o + 3]
    const cx0 = Math.max(0, Math.min(maxCol, Math.floor(((x0 < x1 ? x0 : x1) - hw - minX) * invCell)))
    const cx1 = Math.max(0, Math.min(maxCol, Math.floor(((x0 > x1 ? x0 : x1) + hw - minX) * invCell)))
    const cy0 = Math.max(0, Math.min(maxRow, Math.floor(((y0 < y1 ? y0 : y1) - hw - minY) * invCell)))
    const cy1 = Math.max(0, Math.min(maxRow, Math.floor(((y0 > y1 ? y0 : y1) + hw - minY) * invCell)))
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_CELLS_PER_SEG) {
      longCount++
      continue
    }
    for (let cy = cy0; cy <= cy1; cy++) {
      const rowOff = cy * cols
      for (let cx = cx0; cx <= cx1; cx++) counts[rowOff + cx + 1]++
    }
  }
  for (let c = 0; c < cols * rows; c++) counts[c + 1] += counts[c]
  const items = new Uint32Array(counts[cols * rows])
  const cursor = counts.slice(0, cols * rows)
  const longSegs = new Uint32Array(longCount)
  let longWrite = 0
  let longMinX = Infinity
  let longMinY = Infinity
  let longMaxX = -Infinity
  let longMaxY = -Infinity
  for (let i = 0; i < segCount; i++) {
    const o = i * 6
    const hw = segFloats[o + 4] * 0.5
    const x0 = segFloats[o]
    const y0 = segFloats[o + 1]
    const x1 = segFloats[o + 2]
    const y1 = segFloats[o + 3]
    const lx0 = (x0 < x1 ? x0 : x1) - hw
    const lx1 = (x0 > x1 ? x0 : x1) + hw
    const ly0 = (y0 < y1 ? y0 : y1) - hw
    const ly1 = (y0 > y1 ? y0 : y1) + hw
    const cx0 = Math.max(0, Math.min(maxCol, Math.floor((lx0 - minX) * invCell)))
    const cx1 = Math.max(0, Math.min(maxCol, Math.floor((lx1 - minX) * invCell)))
    const cy0 = Math.max(0, Math.min(maxRow, Math.floor((ly0 - minY) * invCell)))
    const cy1 = Math.max(0, Math.min(maxRow, Math.floor((ly1 - minY) * invCell)))
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_CELLS_PER_SEG) {
      longSegs[longWrite++] = i
      if (lx0 < longMinX) longMinX = lx0
      if (lx1 > longMaxX) longMaxX = lx1
      if (ly0 < longMinY) longMinY = ly0
      if (ly1 > longMaxY) longMaxY = ly1
      continue
    }
    for (let cy = cy0; cy <= cy1; cy++) {
      const rowOff = cy * cols
      for (let cx = cx0; cx <= cx1; cx++) items[cursor[rowOff + cx]++] = i
    }
  }
  return { x0: minX, y0: minY, cell, cols, rows, offsets: counts, items, longSegs, longMinX, longMinY, longMaxX, longMaxY }
}

/**
 * Nearest visible wire to (xUm, yUm): the smallest distance from the cursor to the wire's physical edge
 * (centerline distance minus half width) within `tolUm`; ties prefer the upper metal (drawn on top).
 * Applies the same layer mask / diff-context visibility rules as the WebGL renderer.
 */
export function pickNetRouteSegment(
  buf: NetRouteRenderBuffer,
  xUm: number,
  yUm: number,
  tolUm: number,
  opts: { layerMask: number; diffMode: boolean; showDiffContext: boolean },
): NetRouteSegmentHit | null {
  const { segFloats, segCount } = buf
  if (!segCount) return null
  let grid = segGridCache.get(segFloats)
  if (!grid) {
    grid = buildSegGrid(segFloats, segCount)
    segGridCache.set(segFloats, grid)
  }
  const cx0 = Math.floor((xUm - tolUm - grid.x0) / grid.cell)
  const cx1 = Math.floor((xUm + tolUm - grid.x0) / grid.cell)
  const cy0 = Math.floor((yUm - tolUm - grid.y0) / grid.cell)
  const cy1 = Math.floor((yUm + tolUm - grid.y0) / grid.cell)
  if (cx1 < 0 || cy1 < 0 || cx0 >= grid.cols || cy0 >= grid.rows) return null

  let best = -1
  let bestEdge = Infinity
  let bestLayer = -1
  let bestD = Infinity
  let bestPx = 0
  let bestPy = 0
  const testSeg = (i: number) => {
    const o = i * 6
    const packed = segFloats[o + 5] | 0
    const layerIdx = packed & 0xff
    const tag = (packed >> 8) & 0xff
    if ((opts.layerMask & (1 << Math.min(23, layerIdx))) === 0) return
    if (opts.diffMode && tag === 0 && !opts.showDiffContext) return
    const ax = segFloats[o]
    const ay = segFloats[o + 1]
    const bx = segFloats[o + 2]
    const by = segFloats[o + 3]
    const hw = segFloats[o + 4] * 0.5
    const pad = tolUm + hw
    if ((ax < bx ? ax : bx) - pad > xUm || (ax > bx ? ax : bx) + pad < xUm ||
        (ay < by ? ay : by) - pad > yUm || (ay > by ? ay : by) + pad < yUm) return
    const dx = bx - ax
    const dy = by - ay
    const ll = dx * dx + dy * dy
    const t = ll <= 0 ? 0 : Math.max(0, Math.min(1, ((xUm - ax) * dx + (yUm - ay) * dy) / ll))
    const qx = ax + t * dx
    const qy = ay + t * dy
    const rx = xUm - qx
    const ry = yUm - qy
    const dSq = rx * rx + ry * ry
    if (dSq > pad * pad) return
    const d = Math.sqrt(dSq)
    const edge = Math.max(0, d - hw)
    if (edge > tolUm) return
    if (edge < bestEdge || (edge === bestEdge && (layerIdx > bestLayer || (layerIdx === bestLayer && d < bestD)))) {
      best = i
      bestEdge = edge
      bestLayer = layerIdx
      bestD = d
      bestPx = qx
      bestPy = qy
    }
  }
  for (let cy = Math.max(0, cy0); cy <= Math.min(grid.rows - 1, cy1); cy++) {
    for (let cx = Math.max(0, cx0); cx <= Math.min(grid.cols - 1, cx1); cx++) {
      const c = cy * grid.cols + cx
      for (let k = grid.offsets[c]; k < grid.offsets[c + 1]; k++) {
        testSeg(grid.items[k])
      }
    }
  }
  const longSegs = grid.longSegs
  if (
    longSegs.length > 0
    && xUm + tolUm >= grid.longMinX
    && xUm - tolUm <= grid.longMaxX
    && yUm + tolUm >= grid.longMinY
    && yUm - tolUm <= grid.longMaxY
  ) {
    for (let k = 0; k < longSegs.length; k++) {
      testSeg(longSegs[k])
    }
  }
  if (best < 0) return null
  const o = best * 6
  const packed = segFloats[o + 5] | 0
  const x0 = segFloats[o]
  const y0 = segFloats[o + 1]
  const x1 = segFloats[o + 2]
  const y1 = segFloats[o + 3]
  return {
    segIndex: best,
    layerIdx: packed & 0xff,
    layer: buf.meta.metal_layers[packed & 0xff] ?? `L${packed & 0xff}`,
    tag: (packed >> 8) & 0xff,
    widthUm: segFloats[o + 4],
    x0,
    y0,
    x1,
    y1,
    lengthUm: Math.hypot(x1 - x0, y1 - y0),
    orientation: y0 === y1 ? 'H' : x0 === x1 ? 'V' : 'D',
    px: bestPx,
    py: bestPy,
    edgeDistUm: bestEdge,
  }
}
