/**
 * High-resolution Floorplan Cell Density Map engine.
 *
 * Computes real spatial std-cell utilization directly from loaded `DAFPCELL`
 * high-res coverage rasters using an exact sliding-window integral image masked
 * strictly to occupied std-cell pixels (preserving the true cell footprint/outline
 * with smooth thermal coloring and zero bleed into empty space), falling back
 * cleanly to `scene.density_grid` when no cell pack is present.
 */

import type { FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'

export type DensityMapMode = 'off' | 'cell_fc' | 'routing_density'

export function normalizeDensityMapMode(raw: unknown): DensityMapMode {
  if (raw === 'cell_fc') return 'cell_fc'
  if (raw === 'routing_density') return 'routing_density'
  return 'off'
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
  routing_density: {
    mode: 'routing_density',
    label: 'Routing Density (512×512)',
    shortLabel: 'Routing Density',
    ticks: ['0%', '25%', '50%', '75%', '90%', '100%+'],
    gradientCss: 'linear-gradient(90deg, #1d4ed8 0%, #06b6d4 25%, #10b981 50%, #facc15 72%, #f97316 88%, #dc2626 96%, #c026d3 100%)',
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

function mapGridValueToRgba(v: number): [number, number, number, number] {
  if (v < 0.03) return [0, 0, 0, 0]
  const [r, g, b] = sampleRamp(v, CELL_DENSITY_STOPS)
  const a = Math.round((0.28 + Math.pow(Math.min(1, v), 0.7) * 0.56) * 255)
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

  // Aspect-ratio matched square measurement windows (~60 windows on longer axis, ~15-25µm)
  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

  // 1. Build exact physical std-cell utilization grid [0..1] for KPIs & hover readout
  const cellUtil = new Float32Array(totalBins)
  let source: 'cell_pack' | 'density_grid' = 'density_grid'

  let rasterSum: Float32Array | null = null
  let rw = 0
  let rh = 0
  let pDieX0 = x0
  let pDieY0 = y0
  let pDieW = dw
  let pDieH = dh

  if (cellPackStore && allCellNodeIds.length > 0) {
    const idx = cellPackStore.index
    ;[rw, rh] = idx.coverage.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    pDieX0 = dx0 * invDbu
    pDieY0 = dy0 * invDbu
    pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)

    // Sum all disjoint node coverage rasters directly into a full-raster Float32 buffer (exact physical footprint!)
    const buf = new Float32Array(rw * rh)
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
          if (v > 0) buf[dstRow + gx] += v / 255
        }
      }
    }

    if (anyCov) {
      source = 'cell_pack'
      rasterSum = buf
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
          cellUtil[bi] += Math.min(1.15, buf[rRow + rx])
          binCounts[bi] += 1
        }
      }
      for (let i = 0; i < totalBins; i++) {
        if (binCounts[i] > 0) cellUtil[i] = Math.min(1.0, cellUtil[i] / binCounts[i])
      }
    }
  }

  // Fallback to scene.density_grid when cell pack coverage is unavailable
  const hasCoarseGrid =
    source === 'density_grid' &&
    scene.density_grid_size > 0 &&
    scene.density_grid.length === scene.density_grid_size * scene.density_grid_size

  if (hasCoarseGrid) {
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

  // 2. Compute real summary KPIs directly from per-window utilization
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

  // 3. Render smooth continuous thermal map strictly masked to real occupied cell footprint (zero blur spill)
  const canvas = document.createElement('canvas')
  if (rasterSum && rw > 0 && rh > 0) {
    // High-res sliding-window integral image over exact std-cell coverage:
    // - smooth continuous thermal gradient (no blocky bin squares)
    // - strictly painted ONLY on pixels where std-cells actually exist (preserves true cell contour)
    const satW = rw + 1
    const sat = new Float64Array(satW * (rh + 1))
    for (let ry = 0; ry < rh; ry++) {
      let rowAcc = 0
      const srcRow = ry * rw
      const curSatRow = (ry + 1) * satW
      const prevSatRow = ry * satW
      for (let rx = 0; rx < rw; rx++) {
        rowAcc += Math.min(1.0, rasterSum[srcRow + rx])
        sat[curSatRow + rx + 1] = sat[prevSatRow + rx + 1] + rowAcc
      }
    }

    const winPxW = Math.max(3, Math.round((binUmW / pDieW) * rw))
    const winPxH = Math.max(3, Math.round((binUmH / pDieH) * rh))
    const halfW = Math.floor(winPxW / 2)
    const halfH = Math.floor(winPxH / 2)

    const maxOutLong = 1024
    const scale = Math.max(rw, rh) > maxOutLong ? maxOutLong / Math.max(rw, rh) : 1
    const outW = Math.max(1, Math.round(rw * scale))
    const outH = Math.max(1, Math.round(rh * scale))
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(outW, outH)
    const data = img.data

    const invOutW = dw / outW
    const invOutH = dh / outH
    const invPDieW = rw / pDieW
    const invPDieH = rh / pDieH

    for (let oy = 0; oy < outH; oy++) {
      const wy = y0 + (outH - 0.5 - oy) * invOutH
      const ry = Math.floor((wy - pDieY0) * invPDieH)
      if (ry < 0 || ry >= rh) continue
      const rRow = ry * rw
      const sy0 = Math.max(0, ry - halfH)
      const sy1 = Math.min(rh - 1, ry + halfH)
      const satRow0 = sy0 * satW
      const satRow1 = (sy1 + 1) * satW
      const winH = sy1 - sy0 + 1
      const dstRow = oy * outW

      for (let ox = 0; ox < outW; ox++) {
        const wx = x0 + (ox + 0.5) * invOutW
        const rx = Math.floor((wx - pDieX0) * invPDieW)
        if (rx < 0 || rx >= rw) continue
        const cov = rasterSum[rRow + rx]
        if (cov <= 0.015) continue

        const sx0 = Math.max(0, rx - halfW)
        const sx1 = Math.min(rw - 1, rx + halfW)
        const area = (sx1 - sx0 + 1) * winH
        const sum = sat[satRow1 + sx1 + 1] - sat[satRow0 + sx1 + 1] - sat[satRow1 + sx0] + sat[satRow0 + sx0]
        const localUtil = Math.min(1.0, sum / area)

        const [r, g, b] = sampleRamp(localUtil, CELL_DENSITY_STOPS)
        const cellCov = Math.min(1.0, Math.pow(Math.min(1.0, cov), 0.35))
        const alpha = Math.round(cellCov * (0.76 + 0.22 * Math.pow(localUtil, 0.55)) * 255)
        const o = (dstRow + ox) * 4
        data[o] = r
        data[o + 1] = g
        data[o + 2] = b
        data[o + 3] = alpha
      }
    }
    ctx.putImageData(img, 0, 0)
  } else if (hasCoarseGrid) {
    // Fallback without cell pack: smooth thermal interpolation strictly gated to non-empty density_grid cells
    const g = scene.density_grid_size
    const outW = cols * 4
    const outH = rows * 4
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(outW, outH)
    const data = img.data

    for (let oy = 0; oy < outH; oy++) {
      const fy = ((outH - 0.5 - oy) / outH) * g - 0.5
      const nearY = Math.max(0, Math.min(g - 1, Math.floor(((outH - 0.5 - oy) / outH) * g)))
      const yA = Math.max(0, Math.min(g - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(g - 1, yA + 1))
      const ty = Math.max(0, Math.min(1, fy - yA))
      const dstRow = oy * outW

      for (let ox = 0; ox < outW; ox++) {
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(((ox + 0.5) / outW) * g)))
        const nearVal = (Number(scene.density_grid[nearY * g + nearX]) || 0) / 100
        if (nearVal < 0.03) continue

        const fx = ((ox + 0.5) / outW) * g - 0.5
        const xA = Math.max(0, Math.min(g - 1, Math.floor(fx)))
        const xB = Math.max(0, Math.min(g - 1, xA + 1))
        const tx = Math.max(0, Math.min(1, fx - xA))

        const samples: [number, number][] = [
          [(Number(scene.density_grid[yA * g + xA]) || 0) / 100, (1 - tx) * (1 - ty)],
          [(Number(scene.density_grid[yA * g + xB]) || 0) / 100, tx * (1 - ty)],
          [(Number(scene.density_grid[yB * g + xA]) || 0) / 100, (1 - tx) * ty],
          [(Number(scene.density_grid[yB * g + xB]) || 0) / 100, tx * ty],
        ]
        let wSum = 0
        let vSum = 0
        for (const [sv, w] of samples) {
          if (sv >= 0.03) {
            vSum += sv * w
            wSum += w
          }
        }
        const v = wSum > 0 ? Math.max(0, Math.min(1, vSum / wSum)) : nearVal
        const [r, gCol, b, a] = mapGridValueToRgba(v)
        if (a <= 0) continue
        const o = (dstRow + ox) * 4
        data[o] = r
        data[o + 1] = gCol
        data[o + 2] = b
        data[o + 3] = a
      }
    }
    ctx.putImageData(img, 0, 0)
  } else {
    return null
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

export const DENSITY_DELTA_GRADIENT_CSS =
  'linear-gradient(90deg, #1d4ed8 0%, #38bdf8 28%, #e2e8f0 50%, #fb923c 72%, #dc2626 100%)'
export const DENSITY_DELTA_TICKS = ['-30%p', '-15%p', '0', '+15%p', '+30%p']

export interface ComputedDensityDeltaMap {
  dataUrl: string
  cols: number
  rows: number
  deltaGrid: Float32Array
  binUmW: number
  binUmH: number
  maxIncPct: number
  maxDecPct: number
  meanDeltaPct: number
  incBins: number
  decBins: number
  source: 'cell_pack' | 'density_grid'
}

const DELTA_INC_STOPS: [number, number, number, number][] = [
  [0.0, 253, 224, 71],
  [0.45, 249, 115, 22],
  [1.0, 220, 38, 38],
]

const DELTA_DEC_STOPS: [number, number, number, number][] = [
  [0.0, 125, 211, 252],
  [0.45, 14, 165, 233],
  [1.0, 29, 78, 216],
]

function mapDeltaToRgba(deltaFrac: number): [number, number, number, number] {
  const abs = Math.abs(deltaFrac)
  if (abs < 0.025) return [0, 0, 0, 0]
  const norm = Math.min(1, (abs - 0.025) / 0.275)
  const [r, g, b] = sampleRamp(norm, deltaFrac >= 0 ? DELTA_INC_STOPS : DELTA_DEC_STOPS)
  const a = Math.round((0.36 + Math.pow(norm, 0.65) * 0.56) * 255)
  return [r, g, b, a]
}

function buildRasterSum(
  store: CellPackStore | null,
  nodeIds: number[],
): { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number } | null {
  if (!store || !nodeIds.length) return null
  const idx = store.index
  const [rw, rh] = idx.coverage.raster
  const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
  const invDbu = 1 / idx.dbu
  const buf = new Float32Array(rw * rh)
  let anyCov = false
  for (const nid of nodeIds) {
    const cov = store.getCoverage(nid)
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
        if (v > 0) buf[dstRow + gx] += v / 255
      }
    }
  }
  if (!anyCov) return null
  return {
    buf,
    rw,
    rh,
    x0: dx0 * invDbu,
    y0: dy0 * invDbu,
    w: Math.max(1e-6, (dx1 - dx0) * invDbu),
    h: Math.max(1e-6, (dy1 - dy0) * invDbu),
  }
}

function buildSat(buf: Float32Array, rw: number, rh: number): Float64Array {
  const satW = rw + 1
  const sat = new Float64Array(satW * (rh + 1))
  for (let ry = 0; ry < rh; ry++) {
    let rowAcc = 0
    const srcRow = ry * rw
    const curRow = (ry + 1) * satW
    const prevRow = ry * satW
    for (let rx = 0; rx < rw; rx++) {
      rowAcc += Math.min(1.0, buf[srcRow + rx])
      sat[curRow + rx + 1] = sat[prevRow + rx + 1] + rowAcc
    }
  }
  return sat
}

function sampleCoarseUtil(scene: FloorplanScene, cols: number, rows: number): Float32Array | null {
  const g = scene.density_grid_size
  if (!(g > 0 && scene.density_grid.length === g * g)) return null
  const out = new Float32Array(cols * rows)
  for (let by = 0; by < rows; by++) {
    const gy = Math.max(0, Math.min(g - 1, Math.floor(((by + 0.5) / rows) * g)))
    for (let bx = 0; bx < cols; bx++) {
      const gx = Math.max(0, Math.min(g - 1, Math.floor(((bx + 0.5) / cols) * g)))
      out[by * cols + bx] = Math.max(0, Math.min(1, (Number(scene.density_grid[gy * g + gx]) || 0) / 100))
    }
  }
  return out
}

function rasterToBins(
  r: { buf: Float32Array; rw: number; rh: number; x0: number; y0: number; w: number; h: number },
  dieBbox: [number, number, number, number],
  cols: number,
  rows: number,
): Float32Array {
  const [x0, y0, x1, y1] = dieBbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)
  const out = new Float32Array(cols * rows)
  const cnt = new Uint32Array(cols * rows)
  for (let ry = 0; ry < r.rh; ry++) {
    const wy = r.y0 + ((ry + 0.5) / r.rh) * r.h
    const by = Math.floor(((wy - y0) / dh) * rows)
    if (by < 0 || by >= rows) continue
    const rRow = ry * r.rw
    const bRow = by * cols
    for (let rx = 0; rx < r.rw; rx++) {
      const wx = r.x0 + ((rx + 0.5) / r.rw) * r.w
      const bx = Math.floor(((wx - x0) / dw) * cols)
      if (bx < 0 || bx >= cols) continue
      const bi = bRow + bx
      out[bi] += Math.min(1.15, r.buf[rRow + rx])
      cnt[bi] += 1
    }
  }
  for (let i = 0; i < out.length; i++) {
    if (cnt[i] > 0) out[i] = Math.min(1.0, out[i] / cnt[i])
  }
  return out
}

export function computeDensityDeltaMap(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  compareScene: FloorplanScene | null,
  compareCellPackStore: CellPackStore | null,
  compareAllCellNodeIds: number[],
): ComputedDensityDeltaMap | null {
  if (!compareScene || typeof document === 'undefined') return null
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

  const curR = buildRasterSum(cellPackStore, allCellNodeIds)
  const cmpR = buildRasterSum(compareCellPackStore, compareAllCellNodeIds)
  const usePack = Boolean(curR && cmpR)

  const curBins = usePack && curR ? rasterToBins(curR, scene.die_bbox, cols, rows) : sampleCoarseUtil(scene, cols, rows)
  const cmpBins = usePack && cmpR ? rasterToBins(cmpR, scene.die_bbox, cols, rows) : sampleCoarseUtil(compareScene, cols, rows)
  if (!curBins || !cmpBins) return null

  const deltaGrid = new Float32Array(totalBins)
  let maxInc = 0
  let maxDec = 0
  let sumDelta = 0
  let activeBins = 0
  let incBins = 0
  let decBins = 0
  for (let i = 0; i < totalBins; i++) {
    const d = (curBins[i] - cmpBins[i]) * 100
    deltaGrid[i] = d
    if (curBins[i] >= 0.04 || cmpBins[i] >= 0.04) {
      sumDelta += d
      activeBins += 1
      if (d > maxInc) maxInc = d
      if (d < maxDec) maxDec = d
      if (d >= 8) incBins += 1
      if (d <= -8) decBins += 1
    }
  }

  const canvas = document.createElement('canvas')
  if (usePack && curR && cmpR) {
    const satCur = buildSat(curR.buf, curR.rw, curR.rh)
    const satCmp = buildSat(cmpR.buf, cmpR.rw, cmpR.rh)
    const winWCur = Math.max(3, Math.round((binUmW / curR.w) * curR.rw))
    const winHCur = Math.max(3, Math.round((binUmH / curR.h) * curR.rh))
    const halfWCur = Math.floor(winWCur / 2)
    const halfHCur = Math.floor(winHCur / 2)
    const winWCmp = Math.max(3, Math.round((binUmW / cmpR.w) * cmpR.rw))
    const winHCmp = Math.max(3, Math.round((binUmH / cmpR.h) * cmpR.rh))
    const halfWCmp = Math.floor(winWCmp / 2)
    const halfHCmp = Math.floor(winHCmp / 2)

    const maxOutLong = 1024
    const scale = Math.max(curR.rw, curR.rh) > maxOutLong ? maxOutLong / Math.max(curR.rw, curR.rh) : 1
    const outW = Math.max(1, Math.round(curR.rw * scale))
    const outH = Math.max(1, Math.round(curR.rh * scale))
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(outW, outH)
    const data = img.data

    const invOutW = dw / outW
    const invOutH = dh / outH
    const satWCur = curR.rw + 1
    const satWCmp = cmpR.rw + 1

    for (let oy = 0; oy < outH; oy++) {
      const wy = y0 + (outH - 0.5 - oy) * invOutH
      const ryA = Math.floor(((wy - curR.y0) / curR.h) * curR.rh)
      const ryB = Math.floor(((wy - cmpR.y0) / cmpR.h) * cmpR.rh)
      if (ryA < 0 || ryA >= curR.rh || ryB < 0 || ryB >= cmpR.rh) continue

      const sy0A = Math.max(0, ryA - halfHCur), sy1A = Math.min(curR.rh - 1, ryA + halfHCur)
      const sy0B = Math.max(0, ryB - halfHCmp), sy1B = Math.min(cmpR.rh - 1, ryB + halfHCmp)
      const rRowA = ryA * curR.rw
      const rRowB = ryB * cmpR.rw
      const dstRow = oy * outW

      for (let ox = 0; ox < outW; ox++) {
        const wx = x0 + (ox + 0.5) * invOutW
        const rxA = Math.floor(((wx - curR.x0) / curR.w) * curR.rw)
        const rxB = Math.floor(((wx - cmpR.x0) / cmpR.w) * cmpR.rw)
        if (rxA < 0 || rxA >= curR.rw || rxB < 0 || rxB >= cmpR.rw) continue
        const covA = curR.buf[rRowA + rxA]
        const covB = cmpR.buf[rRowB + rxB]
        const maxCov = Math.max(covA, covB)
        if (maxCov <= 0.015) continue

        const sx0A = Math.max(0, rxA - halfWCur), sx1A = Math.min(curR.rw - 1, rxA + halfWCur)
        const sumA = satCur[(sy1A + 1) * satWCur + sx1A + 1] - satCur[sy0A * satWCur + sx1A + 1] - satCur[(sy1A + 1) * satWCur + sx0A] + satCur[sy0A * satWCur + sx0A]
        const uA = Math.min(1.0, sumA / ((sx1A - sx0A + 1) * (sy1A - sy0A + 1)))

        const sx0B = Math.max(0, rxB - halfWCmp), sx1B = Math.min(cmpR.rw - 1, rxB + halfWCmp)
        const sumB = satCmp[(sy1B + 1) * satWCmp + sx1B + 1] - satCmp[sy0B * satWCmp + sx1B + 1] - satCmp[(sy1B + 1) * satWCmp + sx0B] + satCmp[sy0B * satWCmp + sx0B]
        const uB = Math.min(1.0, sumB / ((sx1B - sx0B + 1) * (sy1B - sy0B + 1)))

        const [r, gCol, b, baseA] = mapDeltaToRgba(uA - uB)
        if (baseA <= 0) continue
        const alpha = Math.round(Math.min(1, Math.pow(Math.min(1, maxCov), 0.35)) * baseA)
        const o = (dstRow + ox) * 4
        data[o] = r
        data[o + 1] = gCol
        data[o + 2] = b
        data[o + 3] = alpha
      }
    }
    ctx.putImageData(img, 0, 0)
  } else {
    const outW = cols * 4
    const outH = rows * 4
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(outW, outH)
    const data = img.data

    for (let oy = 0; oy < outH; oy++) {
      const fy = ((outH - 0.5 - oy) / outH) * rows - 0.5
      const nearY = Math.max(0, Math.min(rows - 1, Math.floor(((outH - 0.5 - oy) / outH) * rows)))
      const yA = Math.max(0, Math.min(rows - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(rows - 1, yA + 1))
      const ty = Math.max(0, Math.min(1, fy - yA))
      const dstRow = oy * outW

      for (let ox = 0; ox < outW; ox++) {
        const nearX = Math.max(0, Math.min(cols - 1, Math.floor(((ox + 0.5) / outW) * cols)))
        const nearIdx = nearY * cols + nearX
        if (curBins[nearIdx] < 0.03 && cmpBins[nearIdx] < 0.03) continue

        const fx = ((ox + 0.5) / outW) * cols - 0.5
        const xA = Math.max(0, Math.min(cols - 1, Math.floor(fx)))
        const xB = Math.max(0, Math.min(cols - 1, xA + 1))
        const tx = Math.max(0, Math.min(1, fx - xA))

        const d00 = curBins[yA * cols + xA] - cmpBins[yA * cols + xA]
        const d10 = curBins[yA * cols + xB] - cmpBins[yA * cols + xB]
        const d01 = curBins[yB * cols + xA] - cmpBins[yB * cols + xA]
        const d11 = curBins[yB * cols + xB] - cmpBins[yB * cols + xB]
        const delta = d00 * (1 - tx) * (1 - ty) + d10 * tx * (1 - ty) + d01 * (1 - tx) * ty + d11 * tx * ty
        const [r, gCol, b, a] = mapDeltaToRgba(delta)
        if (a <= 0) continue
        const o = (dstRow + ox) * 4
        data[o] = r
        data[o + 1] = gCol
        data[o + 2] = b
        data[o + 3] = a
      }
    }
    ctx.putImageData(img, 0, 0)
  }

  return {
    dataUrl: canvas.toDataURL('image/png'),
    cols,
    rows,
    deltaGrid,
    binUmW,
    binUmH,
    maxIncPct: Math.round(maxInc),
    maxDecPct: Math.round(maxDec),
    meanDeltaPct: activeBins > 0 ? Math.round((sumDelta / activeBins) * 10) / 10 : 0,
    incBins,
    decBins,
    source: usePack ? 'cell_pack' : 'density_grid',
  }
}

export function sampleDensityDeltaAtUm(
  map: ComputedDensityDeltaMap | null,
  dieBbox: [number, number, number, number],
  xUm: number,
  yUm: number,
): number | null {
  if (!map) return null
  const [x0, y0, x1, y1] = dieBbox
  if (xUm < x0 || xUm > x1 || yUm < y0 || yUm > y1) return null
  const bx = Math.max(0, Math.min(map.cols - 1, Math.floor(((xUm - x0) / Math.max(1e-6, x1 - x0)) * map.cols)))
  const by = Math.max(0, Math.min(map.rows - 1, Math.floor(((yUm - y0) / Math.max(1e-6, y1 - y0)) * map.rows)))
  return Math.round(map.deltaGrid[by * map.cols + bx])
}
