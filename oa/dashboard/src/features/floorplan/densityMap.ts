/**
 * High-resolution Fusion Compiler & Innovus style Floorplan Density Map engine.
 *
 * Computes real spatial utilization / pin density / total placement occupancy directly
 * from loaded `DAFPCELL` high-res coverage rasters + chunk counts + macros + IO pins
 * (falling back cleanly to coarse `scene.density_grid` when no cell pack is present).
 */

import { macroWorldPolygon, orientedSize, pointInPolygon, type EffectiveMacroBox, type FloorplanScene } from './floorplanApi'
import type { CellPackStore } from './cellPack'

export type DensityMapMode = 'off' | 'cell_fc' | 'cell_innovus' | 'pin' | 'macro_cell'

export interface DensityMapMeta {
  mode: DensityMapMode
  label: string
  shortLabel: string
  toolRef: string
  discrete: boolean
  ticks: string[]
  gradientCss: string
  stops?: { color: string; label: string }[]
}

export const DENSITY_MAP_META: Record<DensityMapMode, DensityMapMeta> = {
  off: {
    mode: 'off',
    label: '끄기 (전체 셀 윤곽만)',
    shortLabel: '끔',
    toolRef: '',
    discrete: false,
    ticks: [],
    gradientCss: '',
  },
  cell_fc: {
    mode: 'cell_fc',
    label: 'Cell Density · Fusion Compiler',
    shortLabel: 'Cell Density (FC)',
    toolRef: 'Fusion Compiler Thermal',
    discrete: false,
    ticks: ['0%', '25%', '50%', '70%', '85%', '100%'],
    gradientCss: 'linear-gradient(90deg, #1d4ed8 0%, #06b6d4 25%, #10b981 50%, #facc15 70%, #f97316 85%, #dc2626 100%)',
  },
  cell_innovus: {
    mode: 'cell_innovus',
    label: 'Cell Density · Innovus (구간별)',
    shortLabel: 'Cell Density (Innovus)',
    toolRef: 'Innovus Threshold Bins',
    discrete: true,
    ticks: ['<40', '40-60', '60-75', '75-85', '85-95', '95%+'],
    gradientCss: '',
    stops: [
      { color: '#3b82f6', label: '<40%' },
      { color: '#06b6d4', label: '40-60' },
      { color: '#22c55e', label: '60-75' },
      { color: '#eab308', label: '75-85' },
      { color: '#ef4444', label: '85-95' },
      { color: '#d946ef', label: '95%+' },
    ],
  },
  pin: {
    mode: 'pin',
    label: 'Pin Density (FC · Innovus)',
    shortLabel: 'Pin Density',
    toolRef: 'Cell + Macro Edge + IO Pins',
    discrete: false,
    ticks: ['Low', '25%', '50%', '75%', 'Hotspot'],
    gradientCss: 'linear-gradient(90deg, #4f46e5 0%, #0ea5e9 30%, #22d3ee 52%, #facc15 78%, #ec4899 100%)',
  },
  macro_cell: {
    mode: 'macro_cell',
    label: 'Macro + Cell 전체 점유율',
    shortLabel: 'Macro + Cell 점유율',
    toolRef: 'Total Placement Occupancy',
    discrete: false,
    ticks: ['0%', '30%', '60%', '80%', '100%'],
    gradientCss: 'linear-gradient(90deg, #16a34a 0%, #84cc16 35%, #f59e0b 70%, #dc2626 100%)',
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
  pixelated: boolean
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

const FC_CELL_STOPS: [number, number, number, number][] = [
  [0.0, 29, 78, 216],   // deep blue
  [0.25, 6, 182, 212],  // cyan
  [0.50, 16, 185, 129], // green
  [0.70, 250, 204, 21], // yellow
  [0.85, 249, 115, 22], // orange
  [1.0, 220, 38, 38],   // red
]

const PIN_STOPS: [number, number, number, number][] = [
  [0.0, 79, 70, 229],   // indigo
  [0.30, 14, 165, 233], // sky
  [0.52, 34, 211, 238], // cyan
  [0.78, 250, 204, 21], // yellow
  [1.0, 236, 72, 153],  // hot magenta
]

const MACRO_CELL_STOPS: [number, number, number, number][] = [
  [0.0, 22, 163, 74],   // emerald
  [0.35, 132, 204, 22], // lime
  [0.70, 245, 158, 11], // amber
  [1.0, 220, 38, 38],   // crimson
]

function mapValueToRgba(mode: DensityMapMode, v: number): [number, number, number, number] {
  if (mode === 'cell_innovus') {
    if (v < 0.04) return [0, 0, 0, 0]
    if (v < 0.40) return [59, 130, 246, 86]   // cool blue
    if (v < 0.60) return [6, 182, 212, 126]   // cyan
    if (v < 0.75) return [34, 197, 94, 146]   // green
    if (v < 0.85) return [234, 179, 8, 168]   // amber-yellow
    if (v < 0.95) return [239, 68, 68, 190]   // red
    return [217, 70, 239, 214]                // magenta hotspot (>=95%)
  }
  if (mode === 'cell_fc') {
    if (v < 0.03) return [0, 0, 0, 0]
    const [r, g, b] = sampleRamp(v, FC_CELL_STOPS)
    const a = Math.round((0.24 + Math.pow(Math.min(1, v), 0.72) * 0.56) * 255)
    return [r, g, b, a]
  }
  if (mode === 'pin') {
    if (v < 0.04) return [0, 0, 0, 0]
    const [r, g, b] = sampleRamp(v, PIN_STOPS)
    const a = Math.round((0.22 + Math.pow(Math.min(1, v), 0.78) * 0.60) * 255)
    return [r, g, b, a]
  }
  // macro_cell
  if (v < 0.04) return [0, 0, 0, 0]
  const [r, g, b] = sampleRamp(v, MACRO_CELL_STOPS)
  const a = Math.round((0.22 + Math.min(1, v) * 0.52) * 255)
  return [r, g, b, a]
}

function boxSmooth3x3(src: Float32Array, cols: number, rows: number, centerWeight = 4): Float32Array {
  const out = new Float32Array(src.length)
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let sum = 0
      let wSum = 0
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= rows) continue
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx
          if (xx < 0 || xx >= cols) continue
          const w = dx === 0 && dy === 0 ? centerWeight : (dx === 0 || dy === 0 ? 2 : 1)
          sum += src[yy * cols + xx] * w
          wSum += w
        }
      }
      out[y * cols + x] = wSum > 0 ? sum / wSum : 0
    }
  }
  return out
}

export function computeDensityMap(
  mode: DensityMapMode,
  scene: FloorplanScene,
  macros: EffectiveMacroBox[],
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
): ComputedDensityMap | null {
  if (mode === 'off' || typeof document === 'undefined') return null
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  // Aspect-ratio matched square bins (~60 bins on longer axis, matching ~15-25µm FC/Innovus window)
  const targetLong = 60
  const cols = dw >= dh ? targetLong : Math.max(24, Math.round((dw / dh) * targetLong))
  const rows = dh > dw ? targetLong : Math.max(24, Math.round((dh / dw) * targetLong))
  const binUmW = dw / cols
  const binUmH = dh / rows
  const totalBins = cols * rows

  // 1. Build true physical std-cell utilization grid [0..1]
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

  // Fallback to scene.density_grid when cell pack coverage is unavailable
  if (source === 'density_grid' && scene.density_grid_size > 0 && scene.density_grid.length === scene.density_grid_size * scene.density_grid_size) {
    const g = scene.density_grid_size
    for (let by = 0; by < rows; by++) {
      const fy = ((by + 0.5) / rows) * g - 0.5
      const yA = Math.max(0, Math.min(g - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(g - 1, yA + 1))
      const ty = Math.max(0, Math.min(1, fy - yA))
      for (let bx = 0; bx < cols; bx++) {
        const fx = ((bx + 0.5) / cols) * g - 0.5
        const xA = Math.max(0, Math.min(g - 1, Math.floor(fx)))
        const xB = Math.max(0, Math.min(g - 1, xA + 1))
        const tx = Math.max(0, Math.min(1, fx - xA))
        const v00 = Number(scene.density_grid[yA * g + xA]) || 0
        const v10 = Number(scene.density_grid[yA * g + xB]) || 0
        const v01 = Number(scene.density_grid[yB * g + xA]) || 0
        const v11 = Number(scene.density_grid[yB * g + xB]) || 0
        const top = lerp(v00, v10, tx)
        const bot = lerp(v01, v11, tx)
        cellUtil[by * cols + bx] = Math.max(0, Math.min(1, lerp(top, bot, ty) / 100))
      }
    }
  }

  // 2. Derive mode-specific metric grid
  let metricGrid: Float32Array
  if (mode === 'cell_fc') {
    // Fusion Compiler Cell Density: light 3x3 sliding window smoothing preserving local peaks
    metricGrid = boxSmooth3x3(cellUtil, cols, rows, 5)
  } else if (mode === 'cell_innovus') {
    // Innovus Density Map: crisp per-bin utilization without blurring across bin edges
    metricGrid = cellUtil
  } else if (mode === 'pin') {
    // Pin Density: std-cell density + Hard Macro perimeter pin demand + Die IO pin load
    const rawPin = new Float32Array(totalBins)
    for (let i = 0; i < totalBins; i++) {
      // Std-cell core pin contribution (boosted slightly where cells are packed tightly)
      rawPin[i] = cellUtil[i] * 0.85
    }
    // Hard macro perimeter edges add pin-access pressure into the adjacent 1-bin channel
    for (const m of macros) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const bx0 = Math.max(0, Math.floor(((m.llx - x0) / dw) * cols) - 1)
      const bx1 = Math.min(cols - 1, Math.floor(((m.llx + ow - x0) / dw) * cols) + 1)
      const by0 = Math.max(0, Math.floor(((m.lly - y0) / dh) * rows) - 1)
      const by1 = Math.min(rows - 1, Math.floor(((m.lly + oh - y0) / dh) * rows) + 1)
      const pinBoost = m.kind === 'sram' ? 0.36 : 0.24
      for (let by = by0; by <= by1; by++) {
        for (let bx = bx0; bx <= bx1; bx++) {
          const isEdge = bx === bx0 || bx === bx1 || by === by0 || by === by1
          if (isEdge) rawPin[by * cols + bx] += pinBoost
        }
      }
    }
    // Die IO pins add boundary routing/pin pressure
    for (const pin of scene.pins) {
      const bx = Math.max(0, Math.min(cols - 1, Math.floor(((pin.x - x0) / dw) * cols)))
      const by = Math.max(0, Math.min(rows - 1, Math.floor(((pin.y - y0) / dh) * rows)))
      rawPin[by * cols + bx] += 0.32
    }
    const smoothed = boxSmooth3x3(rawPin, cols, rows, 4)
    // Normalize smoothly against max(1.0, p98) so real pin hotspots light up cleanly
    let maxVal = 1.0
    for (let i = 0; i < totalBins; i++) if (smoothed[i] > maxVal) maxVal = smoothed[i]
    for (let i = 0; i < totalBins; i++) smoothed[i] = Math.min(1, smoothed[i] / maxVal)
    metricGrid = smoothed
  } else {
    // macro_cell: std-cell utilization + exact hard macro & hard blockage area occupancy
    const occ = new Float32Array(cellUtil)
    for (const m of macros) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
      const worldPoly = isPoly ? macroWorldPolygon(m) : null
      const bx0 = Math.max(0, Math.floor(((m.llx - x0) / dw) * cols))
      const bx1 = Math.min(cols - 1, Math.floor(((m.llx + ow - x0) / dw) * cols))
      const by0 = Math.max(0, Math.floor(((m.lly - y0) / dh) * rows))
      const by1 = Math.min(rows - 1, Math.floor(((m.lly + oh - y0) / dh) * rows))
      for (let by = by0; by <= by1; by++) {
        const wy = y0 + (by + 0.5) * binUmH
        for (let bx = bx0; bx <= bx1; bx++) {
          const wx = x0 + (bx + 0.5) * binUmW
          if (worldPoly) {
            if (!pointInPolygon(wx, wy, worldPoly)) continue
            occ[by * cols + bx] = 1.0
          } else {
            const ovX = Math.max(0, Math.min(x0 + (bx + 1) * binUmW, m.llx + ow) - Math.max(x0 + bx * binUmW, m.llx))
            const ovY = Math.max(0, Math.min(y0 + (by + 1) * binUmH, m.lly + oh) - Math.max(y0 + by * binUmH, m.lly))
            const frac = (ovX * ovY) / (binUmW * binUmH)
            if (frac > 0) occ[by * cols + bx] = Math.min(1.0, occ[by * cols + bx] + frac)
          }
        }
      }
    }
    for (const r of scene.regions) {
      if (r.kind !== 'blockage' || r.points.length < 3) continue
      let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity
      for (const [px, py] of r.points) {
        if (px < rx0) rx0 = px
        if (py < ry0) ry0 = py
        if (px > rx1) rx1 = px
        if (py > ry1) ry1 = py
      }
      const bx0 = Math.max(0, Math.floor(((rx0 - x0) / dw) * cols))
      const bx1 = Math.min(cols - 1, Math.floor(((rx1 - x0) / dw) * cols))
      const by0 = Math.max(0, Math.floor(((ry0 - y0) / dh) * rows))
      const by1 = Math.min(rows - 1, Math.floor(((ry1 - y0) / dh) * rows))
      for (let by = by0; by <= by1; by++) {
        const wy = y0 + (by + 0.5) * binUmH
        for (let bx = bx0; bx <= bx1; bx++) {
          const wx = x0 + (bx + 0.5) * binUmW
          if (pointInPolygon(wx, wy, r.points)) occ[by * cols + bx] = 1.0
        }
      }
    }
    metricGrid = occ
  }

  // 3. Compute real summary KPIs (peak %, mean % over non-empty bins, hotspot bins >= 85%)
  let peak = 0
  let sumActive = 0
  let activeCount = 0
  let hotspotBins = 0
  for (let i = 0; i < totalBins; i++) {
    const v = metricGrid[i]
    if (v > peak) peak = v
    if (v >= 0.04) {
      sumActive += v
      activeCount += 1
    }
    if (v >= 0.85) hotspotBins += 1
  }

  // 4. Render crisp RGBA texture (Innovus draws crisp discrete bins + hair-thin grid lines; FC/Pin render smooth high-res)
  const isInnovus = mode === 'cell_innovus'
  const cellPx = isInnovus ? 12 : 4
  const outW = cols * cellPx
  const outH = rows * cellPx
  const canvas = document.createElement('canvas')
  canvas.width = outW
  canvas.height = outH
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  if (isInnovus) {
    for (let by = 0; by < rows; by++) {
      const py = (rows - 1 - by) * cellPx
      for (let bx = 0; bx < cols; bx++) {
        const v = metricGrid[by * cols + bx]
        const [r, g, b, a] = mapValueToRgba(mode, v)
        if (a <= 0) continue
        ctx.fillStyle = `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`
        ctx.fillRect(bx * cellPx, py, cellPx, cellPx)
        ctx.strokeStyle = v >= 0.85 ? 'rgba(127,29,29,0.38)' : 'rgba(15,23,42,0.12)'
        ctx.lineWidth = 1
        ctx.strokeRect(bx * cellPx + 0.5, py + 0.5, cellPx - 1, cellPx - 1)
      }
    }
  } else {
    // Render exact bin pixels into a tiny canvas then smoothly upscale to outW x outH for silky FC thermal map
    const raw = document.createElement('canvas')
    raw.width = cols
    raw.height = rows
    const rctx = raw.getContext('2d')
    if (!rctx) return null
    const img = rctx.createImageData(cols, rows)
    for (let by = 0; by < rows; by++) {
      const dstRow = (rows - 1 - by) * cols
      const srcRow = by * cols
      for (let bx = 0; bx < cols; bx++) {
        const [r, g, b, a] = mapValueToRgba(mode, metricGrid[srcRow + bx])
        const o = (dstRow + bx) * 4
        img.data[o] = r
        img.data[o + 1] = g
        img.data[o + 2] = b
        img.data[o + 3] = a
      }
    }
    rctx.putImageData(img, 0, 0)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(raw, 0, 0, outW, outH)
  }

  return {
    mode,
    dataUrl: canvas.toDataURL('image/png'),
    cols,
    rows,
    grid: metricGrid,
    binUmW,
    binUmH,
    peakPct: Math.round(peak * 100),
    meanPct: activeCount > 0 ? Math.round((sumActive / activeCount) * 100) : 0,
    hotspotBins,
    source,
    pixelated: isInnovus,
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
