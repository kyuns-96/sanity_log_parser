/**
 * High-resolution Floorplan Cell Density Map engine.
 *
 * Computes real spatial std-cell utilization directly from loaded `DAFPCELL`
 * high-res coverage rasters (falling back cleanly to coarse `scene.density_grid`
 * when no cell pack is present) and renders crisp per-bin thermal tiles without blur.
 */

import type { FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'

export type DensityMapMode = 'off' | 'cell_fc'

export function normalizeDensityMapMode(raw: unknown): DensityMapMode {
  return raw === 'cell_fc' ? 'cell_fc' : 'off'
}

export interface DensityMapMeta {
  mode: DensityMapMode
  label: string
  shortLabel: string
  ticks: string[]
  gradientCss: string
}

export const DENSITY_MAP_META: Record<DensityMapMode, DensityMapMeta> = {
  off: {
    mode: 'off',
    label: '끄기 (전체 셀 윤곽만)',
    shortLabel: '끔',
    ticks: [],
    gradientCss: '',
  },
  cell_fc: {
    mode: 'cell_fc',
    label: 'Cell Density',
    shortLabel: 'Cell Density',
    ticks: ['0%', '25%', '50%', '70%', '85%', '100%'],
    gradientCss: 'linear-gradient(90deg, #1d4ed8 0%, #06b6d4 25%, #10b981 50%, #facc15 70%, #f97316 85%, #dc2626 100%)',
  },
}

export interface ComputedDensityMap {
  mode: DensityMapMode
  dataUrl: string
  cols: number
  rows: number
  /** Row-major from bottom CAD y0 (row 0) to top CAD y1 (row rows - 1), normalized [0, 1]. */
  grid: Float32Array
  binUmW: number
  binUmH: number
  peakPct: number
  meanPct: number
  hotspotBins: number
  source: 'cell_pack' | 'density_grid'
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function sampleRamp(t: number, stops: [number, number, number, number][]): [number, number, number] {
  const c = Math.max(0, Math.min(1, t))
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, r0, g0, b0] = stops[i]
    const [t1, r1, g1, b1] = stops[i + 1]
    if (c <= t1 || i === stops.length - 2) {
      const f = t1 > t0 ? Math.max(0, Math.min(1, (c - t0) / (t1 - t0))) : 0
      return [Math.round(lerp(r0, r1, f)), Math.round(lerp(g0, g1, f)), Math.round(lerp(b0, b1, f))]
    }
  }
  const last = stops[stops.length - 1]
  return [last[1], last[2], last[3]]
}

const CELL_DENSITY_STOPS: [number, number, number, number][] = [
  [0.0, 29, 78, 216],   // deep blue
  [0.25, 6, 182, 212],  // cyan
  [0.50, 16, 185, 129], // green
  [0.70, 250, 204, 21], // yellow
  [0.85, 249, 115, 22], // orange
  [1.0, 220, 38, 38],   // red
]

function mapValueToRgba(v: number): [number, number, number, number] {
  if (v < 0.03) return [0, 0, 0, 0]
  const [r, g, b] = sampleRamp(v, CELL_DENSITY_STOPS)
  const a = Math.round((0.24 + Math.pow(Math.min(1, v), 0.72) * 0.56) * 255)
  return [r, g, b, a]
}

export function computeDensityMap(
  mode: DensityMapMode,
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
): ComputedDensityMap | null {
  if (mode !== 'cell_fc' || typeof document === 'undefined') return null
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  // Aspect-ratio matched square bins (~60 bins on longer axis, ~15-25µm window)
  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

  // 1. Build exact physical std-cell utilization grid [0..1] without spatial blurring
  const cellUtil = new Float32Array(totalBins)
  let source: 'cell_pack' | 'density_grid' = 'density_grid'

  if (cellPackStore && allCellNodeIds.length > 0) {
    const idx = cellPackStore.index
    const [rw, rh] = idx.coverage.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)

    // Sum all disjoint node coverage rasters directly into a full-raster Float32 buffer first (exact physical area!)
    const rasterSum = new Float32Array(rw * rh)
    let anyCov = false
    for (const nid of allCellNodeIds) {
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) continue
      anyCov = true
      for (let py = 0; py < cov.bh; py++) {
        const gy = cov.by + py
        if (gy < 0 || gy >= rh) continue
        const srcRow = py * cov.bw
        const dstRow = gy * rw
        for (let px = 0; px < cov.bw; px++) {
          const gx = cov.bx + px
          if (gx < 0 || gx >= rw) continue
          const v = cov.data[srcRow + px]
          if (v > 0) rasterSum[dstRow + gx] += v / 255
        }
      }
    }

    if (anyCov) {
      source = 'cell_pack'
      const binCounts = new Uint32Array(totalBins)
      for (let ry = 0; ry < rh; ry++) {
        const wy = pDieY0 + ((ry + 0.5) / rh) * pDieH
        const by = Math.floor(((wy - y0) / dh) * rows)
        if (by < 0 || by >= rows) continue
        const rRow = ry * rw
        const bRow = by * cols
        for (let rx = 0; rx < rw; rx++) {
          const wx = pDieX0 + ((rx + 0.5) / rw) * pDieW
          const bx = Math.floor(((wx - x0) / dw) * cols)
          if (bx < 0 || bx >= cols) continue
          const bi = bRow + bx
          cellUtil[bi] += Math.min(1.15, rasterSum[rRow + rx])
          binCounts[bi] += 1
        }
      }
      for (let i = 0; i < totalBins; i++) {
        if (binCounts[i] > 0) cellUtil[i] = Math.min(1.0, cellUtil[i] / binCounts[i])
      }
    }
  }

  // Fallback to scene.density_grid using exact nearest-bin lookup (never bleeds into empty cells)
  if (source === 'density_grid' && scene.density_grid_size > 0 && scene.density_grid.length === scene.density_grid_size * scene.density_grid_size) {
    const g = scene.density_grid_size
    for (let by = 0; by < rows; by++) {
      const gy = Math.max(0, Math.min(g - 1, Math.floor(((by + 0.5) / rows) * g)))
      for (let bx = 0; bx < cols; bx++) {
        const gx = Math.max(0, Math.min(g - 1, Math.floor(((bx + 0.5) / cols) * g)))
        const v = Number(scene.density_grid[gy * g + gx]) || 0
        cellUtil[by * cols + bx] = Math.max(0, Math.min(1, v / 100))
      }
    }
  }

  // 2. Compute real summary KPIs directly from unblurred per-bin utilization
  let peak = 0
  let sumActive = 0
  let activeCount = 0
  let hotspotBins = 0
  for (let i = 0; i < totalBins; i++) {
    const v = cellUtil[i]
    if (v > peak) peak = v
    if (v >= 0.04) {
      sumActive += v
      activeCount += 1
    }
    if (v >= 0.85) hotspotBins += 1
  }

  // 3. Render crisp per-bin RGBA tiles without bilinear smoothing so empty bins remain completely transparent
  const cellPx = 8
  const outW = cols * cellPx
  const outH = rows * cellPx
  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.imageSmoothingEnabled = false

  for (let by = 0; by < rows; by++) {
    const py = (rows - 1 - by) * cellPx
    const srcRow = by * cols
    for (let bx = 0; bx < cols; bx++) {
      const [r, g, b, a] = mapValueToRgba(cellUtil[srcRow + bx])
      if (a <= 0) continue
      ctx.fillStyle = `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`
      ctx.fillRect(bx * cellPx, py, cellPx, cellPx)
    }
  }

  return {
    mode,
    dataUrl: canvas.toDataURL('image/png'),
    cols,
    rows,
    grid: cellUtil,
    binUmW,
    binUmH,
    peakPct: Math.round(peak * 100),
    meanPct: activeCount > 0 ? Math.round((sumActive / activeCount) * 100) : 0,
    hotspotBins,
    source,
  }
}

export function sampleDensityAtUm(
  map: ComputedDensityMap | null,
  dieBbox: [number, number, number, number],
  xUm: number,
  yUm: number,
): number | null {
  if (!map) return null
  const [x0, y0, x1, y1] = dieBbox
  if (xUm < x0 || xUm > x1 || yUm < y0 || yUm > y1) return null
  const bx = Math.max(0, Math.min(map.cols - 1, Math.floor(((xUm - x0) / Math.max(1e-6, x1 - x0)) * map.cols)))
  const by = Math.max(0, Math.min(map.rows - 1, Math.floor(((yUm - y0) / Math.max(1e-6, y1 - y0)) * map.rows)))
  return Math.round(map.grid[by * map.cols + bx] * 100)
}
