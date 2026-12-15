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
}

const MAX_GRID_CELLS = 65536
const segGridCache = new WeakMap<Float32Array, SegGrid>()

function buildSegGrid(segFloats: Float32Array, segCount: number): SegGrid {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < segCount; i++) {
    const o = i * 6
    const hw = segFloats[o + 4] * 0.5
    minX = Math.min(minX, segFloats[o] - hw, segFloats[o + 2] - hw)
    maxX = Math.max(maxX, segFloats[o] + hw, segFloats[o + 2] + hw)
    minY = Math.min(minY, segFloats[o + 1] - hw, segFloats[o + 3] - hw)
    maxY = Math.max(maxY, segFloats[o + 1] + hw, segFloats[o + 3] + hw)
  }
  if (!Number.isFinite(minX)) {
    return { x0: 0, y0: 0, cell: 1, cols: 1, rows: 1, offsets: new Uint32Array(2), items: new Uint32Array(0) }
  }
  const w = Math.max(1e-3, maxX - minX)
  const h = Math.max(1e-3, maxY - minY)
  const target = Math.max(64, Math.min(MAX_GRID_CELLS, segCount))
  const cell = Math.max(1e-3, Math.sqrt((w * h) / target))
  const cols = Math.max(1, Math.min(4096, Math.ceil(w / cell)))
  const rows = Math.max(1, Math.min(4096, Math.ceil(h / cell)))
  const cellIdx = (v: number, origin: number, n: number) => Math.max(0, Math.min(n - 1, Math.floor((v - origin) / cell)))

  const counts = new Uint32Array(cols * rows + 1)
  const forEachCell = (i: number, fn: (c: number) => void) => {
    const o = i * 6
    const hw = segFloats[o + 4] * 0.5
    const cx0 = cellIdx(Math.min(segFloats[o], segFloats[o + 2]) - hw, minX, cols)
    const cx1 = cellIdx(Math.max(segFloats[o], segFloats[o + 2]) + hw, minX, cols)
    const cy0 = cellIdx(Math.min(segFloats[o + 1], segFloats[o + 3]) - hw, minY, rows)
    const cy1 = cellIdx(Math.max(segFloats[o + 1], segFloats[o + 3]) + hw, minY, rows)
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) fn(cy * cols + cx)
    }
  }
  for (let i = 0; i < segCount; i++) forEachCell(i, c => { counts[c + 1]++ })
  for (let c = 0; c < cols * rows; c++) counts[c + 1] += counts[c]
  const items = new Uint32Array(counts[cols * rows])
  const cursor = counts.slice(0, cols * rows)
  for (let i = 0; i < segCount; i++) forEachCell(i, c => { items[cursor[c]++] = i })
  return { x0: minX, y0: minY, cell, cols, rows, offsets: counts, items }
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
  for (let cy = Math.max(0, cy0); cy <= Math.min(grid.rows - 1, cy1); cy++) {
    for (let cx = Math.max(0, cx0); cx <= Math.min(grid.cols - 1, cx1); cx++) {
      const c = cy * grid.cols + cx
      for (let k = grid.offsets[c]; k < grid.offsets[c + 1]; k++) {
        const i = grid.items[k]
        const o = i * 6
        const packed = segFloats[o + 5] | 0
        const layerIdx = packed & 0xff
        const tag = (packed >> 8) & 0xff
        if ((opts.layerMask & (1 << Math.min(23, layerIdx))) === 0) continue
        if (opts.diffMode && tag === 0 && !opts.showDiffContext) continue
        const ax = segFloats[o]
        const ay = segFloats[o + 1]
        const dx = segFloats[o + 2] - ax
        const dy = segFloats[o + 3] - ay
        const ll = dx * dx + dy * dy
        const t = ll <= 0 ? 0 : Math.max(0, Math.min(1, ((xUm - ax) * dx + (yUm - ay) * dy) / ll))
        const qx = ax + t * dx
        const qy = ay + t * dy
        const d = Math.hypot(xUm - qx, yUm - qy)
        const edge = Math.max(0, d - segFloats[o + 4] * 0.5)
        if (edge > tolUm) continue
        if (edge < bestEdge || (edge === bestEdge && (layerIdx > bestLayer || (layerIdx === bestLayer && d < bestD)))) {
          best = i
          bestEdge = edge
          bestLayer = layerIdx
          bestD = d
          bestPx = qx
          bestPy = qy
        }
      }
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
