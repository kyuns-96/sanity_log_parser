/**
 * Diverging Step/Version Cell-Utilization Delta Heatmap (`computeDensityDeltaMap`)
 * and Cursor Readout (`sampleDensityDeltaAtUm`).
 */

import type { CellPackStore } from '../cellPack'
import type { FloorplanScene } from '../floorplanApi'
import {
  buildRasterSum,
  buildSat,
  computeHeatmapGridDims,
  computeMaskedRasterDims,
  computePhysicalSatHalfPx,
  rasterToBins,
  rasterizeUpsampledCoarseToDataUrl,
  renderRgbaCanvasToDataUrl,
  sampleCoarseUtil,
  sampleColorRamp,
} from '../heatmapRasterCommon'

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
  const [r, g, b] = sampleColorRamp(norm, deltaFrac >= 0 ? DELTA_INC_STOPS : DELTA_DEC_STOPS)
  const a = Math.round((0.36 + Math.pow(norm, 0.65) * 0.56) * 255)
  return [r, g, b, a]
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

  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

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

  let dataUrl: string | null = null
  if (usePack && curR && cmpR) {
    const satCur = buildSat(curR.buf, curR.rw, curR.rh)
    const satCmp = buildSat(cmpR.buf, cmpR.rw, cmpR.rh)
    const { halfW: halfWCur, halfH: halfHCur } = computePhysicalSatHalfPx(curR.w, curR.h, curR.rw, curR.rh, 28)
    const { halfW: halfWCmp, halfH: halfHCmp } = computePhysicalSatHalfPx(cmpR.w, cmpR.h, cmpR.rw, cmpR.rh, 28)

    const { outW, outH } = computeMaskedRasterDims(curR.rw, curR.rh)
    const invOutW = dw / outW
    const invOutH = dh / outH
    const satWCur = curR.rw + 1
    const satWCmp = cmpR.rw + 1

    dataUrl = renderRgbaCanvasToDataUrl(outW, outH, data => {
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
    })
  } else {
    dataUrl = rasterizeUpsampledCoarseToDataUrl(cols, rows, (nx, ny, _bx, _by, bi) => {
      if (curBins[bi] < 0.03 && cmpBins[bi] < 0.03) return null
      const fx = nx * cols - 0.5
      const fy = ny * rows - 0.5
      const xA = Math.max(0, Math.min(cols - 1, Math.floor(fx)))
      const xB = Math.max(0, Math.min(cols - 1, xA + 1))
      const yA = Math.max(0, Math.min(rows - 1, Math.floor(fy)))
      const yB = Math.max(0, Math.min(rows - 1, yA + 1))
      const tx = Math.max(0, Math.min(1, fx - xA))
      const ty = Math.max(0, Math.min(1, fy - yA))

      const d00 = curBins[yA * cols + xA] - cmpBins[yA * cols + xA]
      const d10 = curBins[yA * cols + xB] - cmpBins[yA * cols + xB]
      const d01 = curBins[yB * cols + xA] - cmpBins[yB * cols + xA]
      const d11 = curBins[yB * cols + xB] - cmpBins[yB * cols + xB]
      const delta = d00 * (1 - tx) * (1 - ty) + d10 * tx * (1 - ty) + d01 * (1 - tx) * ty + d11 * tx * ty
      return mapDeltaToRgba(delta)
    })
  }
  if (!dataUrl) return null

  return {
    dataUrl,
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
