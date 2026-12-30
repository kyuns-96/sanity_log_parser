/**
 * Vth Spatial Field Preparation & Caching (`getOrPrepareVtSpatialField`)
 * and Real-Time Target-LVT Shaded Heatmap Rasterizer (`computeUnifiedVtMap`).
 */

import type { CellPackKindVtChannelName, CellPackStore } from '../cellPack'
import type { ComputedDensityMap, HeatmapCellScope } from '../densityMap'
import type { FloorplanMetricsData, FloorplanScene } from '../floorplanApi'
import {
  buildCsvVtSixLookup,
  buildRasterSum,
  computeHeatmapGridDims,
  computeMaskedRasterDims,
  computePhysicalSatHalfPx,
  forEachMaskedDieRasterPixel,
  forEachUpsampledCoarsePixel,
  rasterToBins,
  sampleCoarseBilinearChannels,
  sampleCoarseUtil,
} from '../heatmapRasterCommon'
import {
  computeVtTargetThresholds,
  writeVtSixToImageData,
  type VtDetailKey,
  type VtFilterMode,
  type VtFocusClass,
} from './vtMapSpec'

const INV_U16 = 1 / 65535
const VT_SPATIAL_CACHE_LIMIT = 3

export interface PreparedVtSpatialField {
  scene: FloorplanScene
  cellPackStore: CellPackStore | null
  allCellNodeIds: number[]
  allCellNodeIdsLen: number
  coverageRev: number
  loadedVtRasterCount: number
  loadedKindVtRasterCount: number
  cellScope: HeatmapCellScope
  metrics: FloorplanMetricsData | null | undefined
  splitLlpMatters: boolean
  splitLlpPref: boolean
  source: 'cell_pack_vt_raster' | 'def_vt_grid' | 'csv_hierarchy'
  vtRasterPixelUm?: number
  hasLlp: boolean
  cols: number
  rows: number
  binUmW: number
  binUmH: number
  lvtRegBins: Float32Array
  rvtRegBins: Float32Array
  hvtRegBins: Float32Array
  lvtLlpBins: Float32Array
  rvtLlpBins: Float32Array
  hvtLlpBins: Float32Array
  lvtBins: Float32Array
  rvtBins: Float32Array
  hvtBins: Float32Array
  statBinIndices: Uint32Array
  sumLvtReg: number
  sumRvtReg: number
  sumHvtReg: number
  sumLvtLlp: number
  sumRvtLlp: number
  sumHvtLlp: number
  weightTotal: number
  meanLvtRegPct: number
  meanRvtRegPct: number
  meanHvtRegPct: number
  meanLvtLlpPct: number
  meanRvtLlpPct: number
  meanHvtLlpPct: number
  meanLvtPct: number
  meanRvtPct: number
  meanHvtPct: number
  outW: number
  outH: number
  occCount: number
  occByteOff: Uint32Array
  occLvtReg: Uint16Array
  occRvtReg: Uint16Array
  occHvtReg: Uint16Array
  occLvtLlp: Uint16Array
  occRvtLlp: Uint16Array
  occHvtLlp: Uint16Array
  occCellCov: Uint16Array
}

const vtSpatialFieldCache: PreparedVtSpatialField[] = []
let vtScratchCanvas: HTMLCanvasElement | null = null
let vtScratchCtx: CanvasRenderingContext2D | null = null
let vtScratchImg: ImageData | null = null
let vtScratchU32: Uint32Array | null = null
let vtScratchW = 0
let vtScratchH = 0

function acquireVtScratchSurface(outW: number, outH: number): {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  img: ImageData
  u32: Uint32Array
} | null {
  if (!vtScratchCanvas) {
    vtScratchCanvas = document.createElement('canvas')
    vtScratchCtx = vtScratchCanvas.getContext('2d')
  }
  if (!vtScratchCtx) return null
  if (vtScratchW !== outW || vtScratchH !== outH || !vtScratchImg || !vtScratchU32) {
    vtScratchCanvas.width = outW
    vtScratchCanvas.height = outH
    vtScratchImg = vtScratchCtx.createImageData(outW, outH)
    vtScratchU32 = new Uint32Array(vtScratchImg.data.buffer)
    vtScratchW = outW
    vtScratchH = outH
  }
  vtScratchU32.fill(0)
  return { canvas: vtScratchCanvas, ctx: vtScratchCtx, img: vtScratchImg, u32: vtScratchU32 }
}

export function getOrPrepareVtSpatialField(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics: FloorplanMetricsData | null | undefined,
  splitLlp: boolean,
  cellScope: HeatmapCellScope = 'all',
): PreparedVtSpatialField | null {
  const coverageRev = cellPackStore?.coverageRev ?? 0
  const loadedVtRasterCount = cellPackStore?.loadedVtRasterCount ?? 0
  const loadedKindVtRasterCount = cellPackStore?.loadedKindVtRasterCount ?? 0
  for (let i = 0; i < vtSpatialFieldCache.length; i++) {
    const entry = vtSpatialFieldCache[i]
    if (
      entry.scene === scene
      && entry.cellPackStore === cellPackStore
      && entry.allCellNodeIds === allCellNodeIds
      && entry.allCellNodeIdsLen === allCellNodeIds.length
      && entry.coverageRev === coverageRev
      && entry.loadedVtRasterCount === loadedVtRasterCount
      && entry.loadedKindVtRasterCount === loadedKindVtRasterCount
      && entry.cellScope === cellScope
      && entry.metrics === metrics
      && (!entry.splitLlpMatters || entry.splitLlpPref === splitLlp)
    ) {
      if (i > 0) {
        vtSpatialFieldCache.splice(i, 1)
        vtSpatialFieldCache.unshift(entry)
      }
      return entry
    }
  }

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

  const g = scene.density_grid_size
  const expected = g > 0 ? g * g : 0
  const pickDefGrid = (k: VtDetailKey): number[] | null => {
    const arr = scene.vt_density_grids?.[k]
    return g > 0 && Array.isArray(arr) && arr.length === expected ? arr : null
  }
  const rawLvt = pickDefGrid('lvt')
  const rawRvt = pickDefGrid('rvt')
  const rawHvt = pickDefGrid('hvt')
  const rawLvtLlp = pickDefGrid('lvt_llp')
  const rawRvtLlp = pickDefGrid('rvt_llp')
  const rawHvtLlp = pickDefGrid('hvt_llp')
  const hasDefVtGrid = Boolean(
    expected > 0
    && (rawLvt || rawRvt || rawHvt || rawLvtLlp || rawRvtLlp || rawHvtLlp)
    && Array.from(
      { length: expected },
      (_, i) =>
        (rawLvt?.[i] || 0)
        + (rawRvt?.[i] || 0)
        + (rawHvt?.[i] || 0)
        + (rawLvtLlp?.[i] || 0)
        + (rawRvtLlp?.[i] || 0)
        + (rawHvtLlp?.[i] || 0),
    ).some(v => v > 0),
  )
  const hasDefLlpGrid = Boolean(
    hasDefVtGrid
    && (rawLvtLlp || rawRvtLlp || rawHvtLlp)
    && Array.from({ length: expected }, (_, i) => (rawLvtLlp?.[i] || 0) + (rawRvtLlp?.[i] || 0) + (rawHvtLlp?.[i] || 0)).some(v => v > 0),
  )
  const collectDefSamplePaths = (): string[] => {
    const out: string[] = []
    if (cellPackStore && allCellNodeIds.length > 0) {
      for (const nid of allCellNodeIds) {
        const p = cellPackStore.treeById.get(nid)?.node.path
        if (p) out.push(p)
      }
    }
    if (out.length === 0) {
      for (const mr of scene.module_regions || []) {
        if (mr.hier_path) out.push(mr.hier_path)
      }
    }
    return out
  }
  const csv = buildCsvVtSixLookup(metrics, collectDefSamplePaths(), scene.design_name)
  const splitLlpMatters = hasDefVtGrid && !hasDefLlpGrid && csv.hasLlp
  const useDefPath = hasDefVtGrid && !(splitLlp && !hasDefLlpGrid && csv.hasLlp)
  const hasCoarseDensity = expected > 0 && scene.density_grid.length === expected
  const cellPackRaster = buildRasterSum(cellPackStore, allCellNodeIds)

  const lvtRegBins = new Float32Array(totalBins)
  const rvtRegBins = new Float32Array(totalBins)
  const hvtRegBins = new Float32Array(totalBins)
  const lvtLlpBins = new Float32Array(totalBins)
  const rvtLlpBins = new Float32Array(totalBins)
  const hvtLlpBins = new Float32Array(totalBins)
  const lvtBins = new Float32Array(totalBins)
  const rvtBins = new Float32Array(totalBins)
  const hvtBins = new Float32Array(totalBins)
  const statBinBuf = new Uint32Array(totalBins)
  let statBinCount = 0
  let sumLvtReg = 0
  let sumRvtReg = 0
  let sumHvtReg = 0
  let sumLvtLlp = 0
  let sumRvtLlp = 0
  let sumHvtLlp = 0
  let weightTotal = 0

  const recordBin = (
    bi: number,
    lvR: number,
    rvR: number,
    hvR: number,
    lvL: number,
    rvL: number,
    hvL: number,
    includeStats: boolean,
    statWeight: number,
  ) => {
    const totLv = Math.min(1, lvR + lvL)
    const totRv = Math.min(1, rvR + rvL)
    const totHv = Math.min(1, hvR + hvL)
    lvtRegBins[bi] = lvR
    rvtRegBins[bi] = rvR
    hvtRegBins[bi] = hvR
    lvtLlpBins[bi] = lvL
    rvtLlpBins[bi] = rvL
    hvtLlpBins[bi] = hvL
    lvtBins[bi] = totLv
    rvtBins[bi] = totRv
    hvtBins[bi] = totHv
    if (includeStats) {
      statBinBuf[statBinCount++] = bi
      sumLvtReg += lvR * statWeight
      sumRvtReg += rvR * statWeight
      sumHvtReg += hvR * statWeight
      sumLvtLlp += lvL * statWeight
      sumRvtLlp += rvL * statWeight
      sumHvtLlp += hvL * statWeight
      weightTotal += statWeight
    }
  }

  const commitField = (
    source: 'cell_pack_vt_raster' | 'def_vt_grid' | 'csv_hierarchy',
    hasLlp: boolean,
    outW: number,
    outH: number,
    occCount: number,
    occByteOff: Uint32Array,
    occLvtReg: Uint16Array,
    occRvtReg: Uint16Array,
    occHvtReg: Uint16Array,
    occLvtLlp: Uint16Array,
    occRvtLlp: Uint16Array,
    occHvtLlp: Uint16Array,
    occCellCov: Uint16Array,
    vtRasterPixelUm?: number,
  ): PreparedVtSpatialField => {
    const invW = weightTotal > 0 ? 100 / weightTotal : 0
    const meanLvtRegPct = Math.round(sumLvtReg * invW)
    const meanRvtRegPct = Math.round(sumRvtReg * invW)
    const meanHvtRegPct = Math.round(sumHvtReg * invW)
    const meanLvtLlpPct = Math.round(sumLvtLlp * invW)
    const meanRvtLlpPct = Math.round(sumRvtLlp * invW)
    const meanHvtLlpPct = Math.round(sumHvtLlp * invW)
    const meanLvtPct = Math.min(100, Math.round((sumLvtReg + sumLvtLlp) * invW))
    const meanRvtPct = Math.min(100, Math.round((sumRvtReg + sumRvtLlp) * invW))
    const meanHvtPct = Math.min(100, Math.round((sumHvtReg + sumHvtLlp) * invW))
    const field: PreparedVtSpatialField = {
      scene,
      cellPackStore,
      allCellNodeIds,
      allCellNodeIdsLen: allCellNodeIds.length,
      coverageRev,
      loadedVtRasterCount,
      loadedKindVtRasterCount,
      cellScope,
      metrics,
      splitLlpMatters,
      splitLlpPref: splitLlp,
      source,
      vtRasterPixelUm,
      hasLlp,
      cols,
      rows,
      binUmW,
      binUmH,
      lvtRegBins,
      rvtRegBins,
      hvtRegBins,
      lvtLlpBins,
      rvtLlpBins,
      hvtLlpBins,
      lvtBins,
      rvtBins,
      hvtBins,
      statBinIndices: statBinBuf.slice(0, statBinCount),
      sumLvtReg,
      sumRvtReg,
      sumHvtReg,
      sumLvtLlp,
      sumRvtLlp,
      sumHvtLlp,
      weightTotal,
      meanLvtRegPct,
      meanRvtRegPct,
      meanHvtRegPct,
      meanLvtLlpPct,
      meanRvtLlpPct,
      meanHvtLlpPct,
      meanLvtPct,
      meanRvtPct,
      meanHvtPct,
      outW,
      outH,
      occCount,
      occByteOff: occByteOff.slice(0, occCount),
      occLvtReg: occLvtReg.slice(0, occCount),
      occRvtReg: occRvtReg.slice(0, occCount),
      occHvtReg: occHvtReg.slice(0, occCount),
      occLvtLlp: occLvtLlp.slice(0, occCount),
      occRvtLlp: occRvtLlp.slice(0, occCount),
      occHvtLlp: occHvtLlp.slice(0, occCount),
      occCellCov: occCellCov.slice(0, occCount),
    }
    vtSpatialFieldCache.unshift(field)
    if (vtSpatialFieldCache.length > VT_SPATIAL_CACHE_LIMIT) {
      vtSpatialFieldCache.length = VT_SPATIAL_CACHE_LIMIT
    }
    return field
  }

  const commitVtOccField = (
    source: 'cell_pack_vt_raster' | 'def_vt_grid' | 'csv_hierarchy',
    hasLlp: boolean,
    outW: number,
    outH: number,
    populate: (
      pushOcc: (
        byteOff: number,
        lvR: number,
        rvR: number,
        hvR: number,
        lvL: number,
        rvL: number,
        hvL: number,
        cellCov: number,
      ) => void,
    ) => void,
    vtRasterPixelUm?: number,
  ): PreparedVtSpatialField => {
    const cap = outW * outH
    const occByteOff = new Uint32Array(cap)
    const occLvtReg = new Uint16Array(cap)
    const occRvtReg = new Uint16Array(cap)
    const occHvtReg = new Uint16Array(cap)
    const occLvtLlp = new Uint16Array(cap)
    const occRvtLlp = new Uint16Array(cap)
    const occHvtLlp = new Uint16Array(cap)
    const occCellCov = new Uint16Array(cap)
    let occCount = 0
    populate((byteOff, lvR, rvR, hvR, lvL, rvL, hvL, cellCov) => {
      if (Math.min(1, lvR + lvL) + Math.min(1, rvR + rvL) + Math.min(1, hvR + hvL) < 0.01) return
      occByteOff[occCount] = byteOff
      occLvtReg[occCount] = Math.round(lvR * 65535)
      occRvtReg[occCount] = Math.round(rvR * 65535)
      occHvtReg[occCount] = Math.round(hvR * 65535)
      occLvtLlp[occCount] = Math.round(lvL * 65535)
      occRvtLlp[occCount] = Math.round(rvL * 65535)
      occHvtLlp[occCount] = Math.round(hvL * 65535)
      occCellCov[occCount] = Math.round(cellCov * 65535)
      occCount += 1
    })
    return commitField(
      source,
      hasLlp,
      outW,
      outH,
      occCount,
      occByteOff,
      occLvtReg,
      occRvtReg,
      occHvtReg,
      occLvtLlp,
      occRvtLlp,
      occHvtLlp,
      occCellCov,
      vtRasterPixelUm,
    )
  }

  // Path 0 (v3 priority): Native square-physical-pixel Vth raster from `DAFPCELL` v3 (`index.vt_raster` or scoped `index.kind_vt_raster`).
  const wantKindVtPrefix: 'comb' | 'ff' | null =
    cellScope === 'comb' ? 'comb' : (cellScope === 'ff' || cellScope === 'seq') ? 'ff' : null
  const useKindVtRaster = Boolean(wantKindVtPrefix && cellPackStore?.isKindVtRasterReady && cellPackStore.index.kind_vt_raster)
  const vtRasterIndex = useKindVtRaster
    ? (cellPackStore?.index.kind_vt_raster ?? null)
    : (cellPackStore?.index.vt_raster ?? null)
  if ((useKindVtRaster || cellPackStore?.isVtRasterReady) && vtRasterIndex) {
    const idx = cellPackStore!.index
    const [vw, vh] = vtRasterIndex.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)
    const nPix = vw * vh
    const chLvt = new Float32Array(nPix)
    const chLvtLlp = new Float32Array(nPix)
    const chRvt = new Float32Array(nPix)
    const chRvtLlp = new Float32Array(nPix)
    const chHvt = new Float32Array(nPix)
    const chHvtLlp = new Float32Array(nPix)
    const chTotOcc = new Float32Array(nPix)

    const splatChannel = (
      chName: 'lvt' | 'lvt_llp' | 'rvt' | 'rvt_llp' | 'hvt' | 'hvt_llp' | 'slvt' | 'slvt_llp' | 'other',
      dst: Float32Array | null,
    ): boolean => {
      const blk = useKindVtRaster && wantKindVtPrefix
        ? cellPackStore!.getKindVtRasterChannel(`${wantKindVtPrefix}_${chName}` as CellPackKindVtChannelName)
        : cellPackStore!.getVtRasterChannel(chName)
      if (!blk) return false
      let anyNonZero = false
      for (let py = 0; py < blk.bh; py++) {
        const gy = blk.by + py
        if (gy < 0 || gy >= vh) continue
        const srcRow = py * blk.bw
        const dstRow = gy * vw
        for (let px = 0; px < blk.bw; px++) {
          const gx = blk.bx + px
          if (gx < 0 || gx >= vw) continue
          const v = blk.data[srcRow + px]
          if (v > 0) {
            anyNonZero = true
            const f = v / 255
            const di = dstRow + gx
            chTotOcc[di] += f
            if (dst) dst[di] += f
          }
        }
      }
      return anyNonZero
    }

    const hasLvtR = splatChannel('lvt', chLvt)
    const hasSlvt = splatChannel('slvt', chLvt)
    const hasLvtL = splatChannel('lvt_llp', chLvtLlp)
    const hasSlvtL = splatChannel('slvt_llp', chLvtLlp)
    const hasRvtR = splatChannel('rvt', chRvt)
    const hasRvtL = splatChannel('rvt_llp', chRvtLlp)
    const hasHvtR = splatChannel('hvt', chHvt)
    const hasHvtL = splatChannel('hvt_llp', chHvtLlp)
    splatChannel('other', null)

    const hasAnyVt = hasLvtR || hasSlvt || hasLvtL || hasSlvtL || hasRvtR || hasRvtL || hasHvtR || hasHvtL
    const hasVrLlp = hasLvtL || hasSlvtL || hasRvtL || hasHvtL
    if (hasAnyVt) {
      const binOcc = new Float32Array(totalBins)
      const binCls = new Float32Array(totalBins)
      const binL = new Float32Array(totalBins)
      const binLL = new Float32Array(totalBins)
      const binR = new Float32Array(totalBins)
      const binRL = new Float32Array(totalBins)
      const binH = new Float32Array(totalBins)
      const binHL = new Float32Array(totalBins)
      const binPx = new Uint32Array(totalBins)

      for (let ry = 0; ry < vh; ry++) {
        const wy = pDieY0 + ((ry + 0.5) / vh) * pDieH
        const by = Math.floor(((wy - y0) / dh) * rows)
        if (by < 0 || by >= rows) continue
        const rRow = ry * vw
        const bRow = by * cols
        for (let rx = 0; rx < vw; rx++) {
          const wx = pDieX0 + ((rx + 0.5) / vw) * pDieW
          const bx = Math.floor(((wx - x0) / dw) * cols)
          if (bx < 0 || bx >= cols) continue
          const ri = rRow + rx
          const bi = bRow + bx
          binPx[bi] += 1
          const occ = Math.min(1, chTotOcc[ri])
          if (occ <= 0) continue
          binOcc[bi] += occ
          const lv = chLvt[ri], ll = chLvtLlp[ri], rv = chRvt[ri], rl = chRvtLlp[ri], hv = chHvt[ri], hl = chHvtLlp[ri]
          const cls = lv + ll + rv + rl + hv + hl
          if (cls > 0) {
            binCls[bi] += cls
            binL[bi] += lv
            binLL[bi] += ll
            binR[bi] += rv
            binRL[bi] += rl
            binH[bi] += hv
            binHL[bi] += hl
          }
        }
      }
      for (let i = 0; i < totalBins; i++) {
        if (binCls[i] <= 0 || binPx[i] === 0) continue
        const util = Math.min(1, binOcc[i] / binPx[i])
        const invC = 1 / binCls[i]
        recordBin(
          i,
          Math.max(0, Math.min(1, binL[i] * invC)),
          Math.max(0, Math.min(1, binR[i] * invC)),
          Math.max(0, Math.min(1, binH[i] * invC)),
          Math.max(0, Math.min(1, binLL[i] * invC)),
          Math.max(0, Math.min(1, binRL[i] * invC)),
          Math.max(0, Math.min(1, binHL[i] * invC)),
          util >= 0.04,
          Math.max(0.04, util),
        )
      }

      const { outW, outH } = computeMaskedRasterDims(vw, vh)
      const pixelUm = vtRasterIndex.pixel_um > 0
        ? vtRasterIndex.pixel_um
        : Math.max(pDieW, pDieH) / Math.max(vw, vh)
      const halfPx = pixelUm < 8.0 ? Math.min(3, Math.max(1, Math.floor(4.5 / Math.max(0.25, pixelUm)))) : 0
      if (halfPx > 0) {
        const satW = vw + 1
        const satCls = new Float64Array(satW * (vh + 1))
        const satL = new Float64Array(satW * (vh + 1))
        const satR = new Float64Array(satW * (vh + 1))
        const satH = new Float64Array(satW * (vh + 1))
        const satLL = new Float64Array(satW * (vh + 1))
        const satRL = new Float64Array(satW * (vh + 1))
        const satHL = new Float64Array(satW * (vh + 1))
        for (let ry = 0; ry < vh; ry++) {
          let accC = 0, accL = 0, accR = 0, accH = 0, accLL = 0, accRL = 0, accHL = 0
          const srcRow = ry * vw
          const curRow = (ry + 1) * satW
          const prevRow = ry * satW
          for (let rx = 0; rx < vw; rx++) {
            const ri = srcRow + rx
            const lv = chLvt[ri], ll = chLvtLlp[ri], rv = chRvt[ri], rl = chRvtLlp[ri], hv = chHvt[ri], hl = chHvtLlp[ri]
            accC += lv + ll + rv + rl + hv + hl
            accL += lv
            accR += rv
            accH += hv
            accLL += ll
            accRL += rl
            accHL += hl
            satCls[curRow + rx + 1] = satCls[prevRow + rx + 1] + accC
            satL[curRow + rx + 1] = satL[prevRow + rx + 1] + accL
            satR[curRow + rx + 1] = satR[prevRow + rx + 1] + accR
            satH[curRow + rx + 1] = satH[prevRow + rx + 1] + accH
            satLL[curRow + rx + 1] = satLL[prevRow + rx + 1] + accLL
            satRL[curRow + rx + 1] = satRL[prevRow + rx + 1] + accRL
            satHL[curRow + rx + 1] = satHL[prevRow + rx + 1] + accHL
          }
        }
        return commitVtOccField('cell_pack_vt_raster', hasVrLlp, outW, outH, pushOcc => {
          forEachMaskedDieRasterPixel(
            { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw: vw, rh: vh, maskBuf: chTotOcc },
            (byteOff, rx, ry, _nx, _ny, _wx, _wy, _cov, cellCov) => {
              const sy0 = Math.max(0, ry - halfPx)
              const sy1 = Math.min(vh - 1, ry + halfPx)
              const satRow0 = sy0 * satW
              const satRow1 = (sy1 + 1) * satW
              const sx0 = Math.max(0, rx - halfPx)
              const sx1 = Math.min(vw - 1, rx + halfPx)
              const c11 = satRow1 + sx1 + 1
              const c01 = satRow0 + sx1 + 1
              const c10 = satRow1 + sx0
              const c00 = satRow0 + sx0
              const sumC = satCls[c11] - satCls[c01] - satCls[c10] + satCls[c00]
              if (sumC <= 1e-6) return
              const invC = 1 / sumC
              const lv = Math.max(0, Math.min(1, (satL[c11] - satL[c01] - satL[c10] + satL[c00]) * invC))
              const rv = Math.max(0, Math.min(1, (satR[c11] - satR[c01] - satR[c10] + satR[c00]) * invC))
              const hv = Math.max(0, Math.min(1, (satH[c11] - satH[c01] - satH[c10] + satH[c00]) * invC))
              const ll = Math.max(0, Math.min(1, (satLL[c11] - satLL[c01] - satLL[c10] + satLL[c00]) * invC))
              const rl = Math.max(0, Math.min(1, (satRL[c11] - satRL[c01] - satRL[c10] + satRL[c00]) * invC))
              const hl = Math.max(0, Math.min(1, (satHL[c11] - satHL[c01] - satHL[c10] + satHL[c00]) * invC))
              pushOcc(byteOff, lv, rv, hv, ll, rl, hl, cellCov)
            },
          )
        }, pixelUm)
      }

      return commitVtOccField('cell_pack_vt_raster', hasVrLlp, outW, outH, pushOcc => {
        forEachMaskedDieRasterPixel(
          { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw: vw, rh: vh, maskBuf: chTotOcc },
          (byteOff, rx, ry, _nx, _ny, _wx, _wy, _cov, cellCov) => {
            const ri = ry * vw + rx
            const lv = chLvt[ri], ll = chLvtLlp[ri], rv = chRvt[ri], rl = chRvtLlp[ri], hv = chHvt[ri], hl = chHvtLlp[ri]
            const cls = lv + ll + rv + rl + hv + hl
            if (cls <= 1e-6) return
            const invC = 1 / cls
            pushOcc(byteOff, lv * invC, rv * invC, hv * invC, ll * invC, rl * invC, hl * invC, cellCov)
          },
        )
      }, pixelUm)
    }
  }

  // Path A: Exact spatial std-cell-only VT grids extracted from DEF/LEF, masked to high-res cell_pack footprint
  if (useDefPath) {
    const vtChannels = [rawLvt, rawRvt, rawHvt, rawLvtLlp, rawRvtLlp, rawHvtLlp] as const
    const coarseDensityRef = hasCoarseDensity ? scene.density_grid : null
    const sampleVtSixAtNorm = (nx: number, ny: number): [number, number, number, number, number, number] =>
      sampleCoarseBilinearChannels(vtChannels, g, nx, ny, coarseDensityRef, 100, [0, 0, 0, 0, 0, 0])

    const binUtil = cellPackRaster
      ? rasterToBins(cellPackRaster, scene.die_bbox, cols, rows)
      : sampleCoarseUtil(scene, cols, rows)

    for (let by = 0; by < rows; by++) {
      const ny = (by + 0.5) / rows
      const rowOff = by * cols
      for (let bx = 0; bx < cols; bx++) {
        const nx = (bx + 0.5) / cols
        const bi = rowOff + bx
        const util = binUtil ? binUtil[bi] : 1
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
        const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
        const nti = nearY * g + nearX
        const nearVtSum = (
          (Number(rawLvt?.[nti]) || 0)
          + (Number(rawRvt?.[nti]) || 0)
          + (Number(rawHvt?.[nti]) || 0)
          + (Number(rawLvtLlp?.[nti]) || 0)
          + (Number(rawRvtLlp?.[nti]) || 0)
          + (Number(rawHvtLlp?.[nti]) || 0)
        ) / 100
        if (binUtil && util < 0.03 && nearVtSum <= 0) continue
        const [lvR, rvR, hvR, lvL, rvL, hvL] = sampleVtSixAtNorm(nx, ny)
        const totSum = Math.min(1, lvR + lvL) + Math.min(1, rvR + rvL) + Math.min(1, hvR + hvL)
        recordBin(
          bi,
          lvR, rvR, hvR, lvL, rvL, hvL,
          util >= 0.04 || (!binUtil && totSum >= 0.01),
          Math.max(0.04, util),
        )
      }
    }

    if (cellPackRaster) {
      const { buf, rw, rh, x0: pDieX0, y0: pDieY0, w: pDieW, h: pDieH } = cellPackRaster
      const { outW, outH } = computeMaskedRasterDims(rw, rh)
      return commitVtOccField('def_vt_grid', hasDefLlpGrid, outW, outH, pushOcc => {
        forEachMaskedDieRasterPixel(
          { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: buf },
          (byteOff, _rx, _ry, nx, ny, _wx, _wy, _cov, cellCov) => {
            const [lvR, rvR, hvR, lvL, rvL, hvL] = sampleVtSixAtNorm(nx, ny)
            pushOcc(byteOff, lvR, rvR, hvR, lvL, rvL, hvL, cellCov)
          },
        )
      })
    }

    return commitVtOccField('def_vt_grid', hasDefLlpGrid, cols * 4, rows * 4, pushOcc => {
      forEachUpsampledCoarsePixel(cols, rows, (byteOff, nx, ny) => {
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
        const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
        const ti = nearY * g + nearX
        const nearDens = hasCoarseDensity ? (Number(scene.density_grid[ti]) || 0) / 100 : 1
        const nearVtSum = (
          (Number(rawLvt?.[ti]) || 0)
          + (Number(rawRvt?.[ti]) || 0)
          + (Number(rawHvt?.[ti]) || 0)
          + (Number(rawLvtLlp?.[ti]) || 0)
          + (Number(rawRvtLlp?.[ti]) || 0)
          + (Number(rawHvtLlp?.[ti]) || 0)
        ) / 100
        if (nearDens < 0.03 && nearVtSum < 0.01) return
        const [lvR, rvR, hvR, lvL, rvL, hvL] = sampleVtSixAtNorm(nx, ny)
        pushOcc(byteOff, lvR, rvR, hvR, lvL, rvL, hvL, 1.0)
      })
    })
  }

  // Path B: Fallback using linked Area/Power CSV hierarchy Vth
  if (!csv.hasAny) return null

  if (cellPackStore && allCellNodeIds.length > 0) {
    const idx = cellPackStore.index
    const [rw, rh] = idx.coverage.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)

    const totBuf = new Float32Array(rw * rh)
    const lvtBuf = new Float32Array(rw * rh)
    const rvtBuf = new Float32Array(rw * rh)
    const hvtBuf = new Float32Array(rw * rh)
    const lvtLlpBuf = new Float32Array(rw * rh)
    const rvtLlpBuf = new Float32Array(rw * rh)
    const hvtLlpBuf = new Float32Array(rw * rh)
    let anyCov = false
    for (const nid of allCellNodeIds) {
      const cov = cellPackStore.getCoverage(nid)
      if (!cov) continue
      const nodePath = cellPackStore.treeById.get(nid)?.node.path || ''
      const six = csv.lookup(nodePath)
      if (!six) continue
      anyCov = true
      const [lvF, rvF, hvF, llF, rlF, hlF] = six
      for (let py = 0; py < cov.bh; py++) {
        const gy = cov.by + py
        if (gy < 0 || gy >= rh) continue
        const srcRow = py * cov.bw
        const dstRow = gy * rw
        for (let px = 0; px < cov.bw; px++) {
          const gx = cov.bx + px
          if (gx < 0 || gx >= rw) continue
          const v = cov.data[srcRow + px]
          if (v > 0) {
            const c = v / 255
            const di = dstRow + gx
            totBuf[di] += c
            lvtBuf[di] += c * lvF
            rvtBuf[di] += c * rvF
            hvtBuf[di] += c * hvF
            lvtLlpBuf[di] += c * llF
            rvtLlpBuf[di] += c * rlF
            hvtLlpBuf[di] += c * hlF
          }
        }
      }
    }

    if (anyCov) {
      const binTot = new Float32Array(totalBins)
      const binL = new Float32Array(totalBins)
      const binR = new Float32Array(totalBins)
      const binH = new Float32Array(totalBins)
      const binLL = new Float32Array(totalBins)
      const binRL = new Float32Array(totalBins)
      const binHL = new Float32Array(totalBins)
      const binPx = new Uint32Array(totalBins)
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
          const ri = rRow + rx
          binTot[bi] += totBuf[ri]
          binL[bi] += lvtBuf[ri]
          binR[bi] += rvtBuf[ri]
          binH[bi] += hvtBuf[ri]
          binLL[bi] += lvtLlpBuf[ri]
          binRL[bi] += rvtLlpBuf[ri]
          binHL[bi] += hvtLlpBuf[ri]
          binPx[bi] += 1
        }
      }
      for (let i = 0; i < totalBins; i++) {
        if (binTot[i] <= 0 || binPx[i] === 0) continue
        const util = Math.min(1, binTot[i] / binPx[i])
        const invT = 1 / binTot[i]
        recordBin(
          i,
          Math.max(0, Math.min(1, binL[i] * invT)),
          Math.max(0, Math.min(1, binR[i] * invT)),
          Math.max(0, Math.min(1, binH[i] * invT)),
          Math.max(0, Math.min(1, binLL[i] * invT)),
          Math.max(0, Math.min(1, binRL[i] * invT)),
          Math.max(0, Math.min(1, binHL[i] * invT)),
          util >= 0.04,
          util,
        )
      }

      const satW = rw + 1
      const satTot = new Float64Array(satW * (rh + 1))
      const satL = new Float64Array(satW * (rh + 1))
      const satR = new Float64Array(satW * (rh + 1))
      const satH = new Float64Array(satW * (rh + 1))
      const satLL = new Float64Array(satW * (rh + 1))
      const satRL = new Float64Array(satW * (rh + 1))
      const satHL = new Float64Array(satW * (rh + 1))
      for (let ry = 0; ry < rh; ry++) {
        let accT = 0, accL = 0, accR = 0, accH = 0, accLL = 0, accRL = 0, accHL = 0
        const srcRow = ry * rw
        const curRow = (ry + 1) * satW
        const prevRow = ry * satW
        for (let rx = 0; rx < rw; rx++) {
          const ri = srcRow + rx
          accT += totBuf[ri]
          accL += lvtBuf[ri]
          accR += rvtBuf[ri]
          accH += hvtBuf[ri]
          accLL += lvtLlpBuf[ri]
          accRL += rvtLlpBuf[ri]
          accHL += hvtLlpBuf[ri]
          satTot[curRow + rx + 1] = satTot[prevRow + rx + 1] + accT
          satL[curRow + rx + 1] = satL[prevRow + rx + 1] + accL
          satR[curRow + rx + 1] = satR[prevRow + rx + 1] + accR
          satH[curRow + rx + 1] = satH[prevRow + rx + 1] + accH
          satLL[curRow + rx + 1] = satLL[prevRow + rx + 1] + accLL
          satRL[curRow + rx + 1] = satRL[prevRow + rx + 1] + accRL
          satHL[curRow + rx + 1] = satHL[prevRow + rx + 1] + accHL
        }
      }

      const satHalf = computePhysicalSatHalfPx(pDieW, pDieH, rw, rh, 24)
      const halfW = Math.min(2, satHalf.halfW)
      const halfH = Math.min(2, satHalf.halfH)
      const { outW, outH } = computeMaskedRasterDims(rw, rh)
      return commitVtOccField('csv_hierarchy', csv.hasLlp, outW, outH, pushOcc => {
        forEachMaskedDieRasterPixel(
          { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: totBuf },
          (byteOff, rx, ry, _nx, _ny, _wx, _wy, _cov, cellCov) => {
            const sy0 = Math.max(0, ry - halfH)
            const sy1 = Math.min(rh - 1, ry + halfH)
            const satRow0 = sy0 * satW
            const satRow1 = (sy1 + 1) * satW
            const sx0 = Math.max(0, rx - halfW)
            const sx1 = Math.min(rw - 1, rx + halfW)
            const c11 = satRow1 + sx1 + 1
            const c01 = satRow0 + sx1 + 1
            const c10 = satRow1 + sx0
            const c00 = satRow0 + sx0
            const sumT = satTot[c11] - satTot[c01] - satTot[c10] + satTot[c00]
            if (sumT <= 1e-6) return
            const invSumT = 1 / sumT
            const lvR = Math.max(0, Math.min(1, (satL[c11] - satL[c01] - satL[c10] + satL[c00]) * invSumT))
            const rvR = Math.max(0, Math.min(1, (satR[c11] - satR[c01] - satR[c10] + satR[c00]) * invSumT))
            const hvR = Math.max(0, Math.min(1, (satH[c11] - satH[c01] - satH[c10] + satH[c00]) * invSumT))
            const lvL = Math.max(0, Math.min(1, (satLL[c11] - satLL[c01] - satLL[c10] + satLL[c00]) * invSumT))
            const rvL = Math.max(0, Math.min(1, (satRL[c11] - satRL[c01] - satRL[c10] + satRL[c00]) * invSumT))
            const hvL = Math.max(0, Math.min(1, (satHL[c11] - satHL[c01] - satHL[c10] + satHL[c00]) * invSumT))
            pushOcc(byteOff, lvR, rvR, hvR, lvL, rvL, hvL, cellCov)
          },
        )
      })
    }
  }

  // Fallback without cell pack: project module_regions bins (or root CSV Vth) onto occupied coarse std-cell tiles
  const coarseUtil = sampleCoarseUtil(scene, cols, rows)
  const modLSum = new Float32Array(totalBins)
  const modRSum = new Float32Array(totalBins)
  const modHSum = new Float32Array(totalBins)
  const modLLSum = new Float32Array(totalBins)
  const modRLSum = new Float32Array(totalBins)
  const modHLSum = new Float32Array(totalBins)
  const modWSum = new Float32Array(totalBins)
  for (const mr of scene.module_regions || []) {
    const six = csv.lookup(mr.hier_path)
    if (!six || !mr.bins?.length) continue
    const [lvF, rvF, hvF, llF, rlF, hlF] = six
    const mg = Math.max(8, mr.bins_grid_size || 32)
    for (const [mx, my, occ] of mr.bins) {
      if (occ <= 0) continue
      const bx0 = Math.max(0, Math.min(cols - 1, Math.floor((mx / mg) * cols)))
      const bx1 = Math.max(bx0, Math.min(cols - 1, Math.ceil(((mx + 1) / mg) * cols) - 1))
      const by0 = Math.max(0, Math.min(rows - 1, Math.floor((my / mg) * rows)))
      const by1 = Math.max(by0, Math.min(rows - 1, Math.ceil(((my + 1) / mg) * rows) - 1))
      for (let by = by0; by <= by1; by++) {
        const rowOff = by * cols
        for (let bx = bx0; bx <= bx1; bx++) {
          const bi = rowOff + bx
          modLSum[bi] += lvF * occ
          modRSum[bi] += rvF * occ
          modHSum[bi] += hvF * occ
          modLLSum[bi] += llF * occ
          modRLSum[bi] += rlF * occ
          modHLSum[bi] += hlF * occ
          modWSum[bi] += occ
        }
      }
    }
  }

  let anyBin = false
  for (let i = 0; i < totalBins; i++) {
    const util = coarseUtil ? coarseUtil[i] : (modWSum[i] > 0 ? 0.5 : 0)
    if (util < 0.03 && modWSum[i] <= 0) continue
    const wMod = modWSum[i]
    recordBin(
      i,
      wMod > 0 ? Math.max(0, Math.min(1, modLSum[i] / wMod)) : (csv.rootSix?.[0] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modRSum[i] / wMod)) : (csv.rootSix?.[1] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modHSum[i] / wMod)) : (csv.rootSix?.[2] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modLLSum[i] / wMod)) : (csv.rootSix?.[3] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modRLSum[i] / wMod)) : (csv.rootSix?.[4] ?? 0),
      wMod > 0 ? Math.max(0, Math.min(1, modHLSum[i] / wMod)) : (csv.rootSix?.[5] ?? 0),
      util >= 0.04 || wMod > 0,
      Math.max(0.04, util),
    )
    anyBin = true
  }
  if (!anyBin) return null

  return commitVtOccField('csv_hierarchy', csv.hasLlp, cols * 4, rows * 4, pushOcc => {
    forEachUpsampledCoarsePixel(cols, rows, (byteOff, _nx, _ny, _bx, _by, bi) => {
      pushOcc(
        byteOff,
        lvtRegBins[bi],
        rvtRegBins[bi],
        hvtRegBins[bi],
        lvtLlpBins[bi],
        rvtLlpBins[bi],
        hvtLlpBins[bi],
        1.0,
      )
    })
  })
}

export function computeUnifiedVtMap(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics?: FloorplanMetricsData | null,
  vtFilterMode: VtFilterMode = 'all',
  vtTargetLvtPct?: number | null,
  vtSplitLlp = false,
  vtFocusClass: VtFocusClass = 'all',
  cellScope: HeatmapCellScope = 'all',
): ComputedDensityMap | null {
  if (typeof document === 'undefined') return null
  const splitLlp = Boolean(vtSplitLlp)
  const field = getOrPrepareVtSpatialField(scene, cellPackStore, allCellNodeIds, metrics, splitLlp, cellScope)
  if (!field) return null

  const { targetPct, nearPct, hiPct, isCustomTarget } = computeVtTargetThresholds(vtTargetLvtPct)
  const targetFrac = targetPct / 100
  const nearFrac = nearPct / 100
  const hiFrac = hiPct / 100
  const filterMode: VtFilterMode = vtFilterMode === 'near' || vtFilterMode === 'over' ? vtFilterMode : 'all'
  const focusClass: VtFocusClass = splitLlp ? vtFocusClass : 'all'

  const {
    lvtRegBins,
    rvtRegBins,
    hvtRegBins,
    lvtLlpBins,
    rvtLlpBins,
    hvtLlpBins,
    lvtBins,
    rvtBins,
    hvtBins,
    statBinIndices,
  } = field

  let peakLvt = 0
  let focusPeak = 0
  let nearBins = 0
  let overBins = 0
  for (let i = 0; i < statBinIndices.length; i++) {
    const bi = statBinIndices[i]
    const lvR = lvtRegBins[bi]
    const lvL = lvtLlpBins[bi]
    const totLv = lvtBins[bi]
    const evalLv = focusClass === 'lvt' ? lvR : focusClass === 'lvt_llp' ? lvL : totLv
    const fVal =
      focusClass === 'lvt' ? lvR
        : focusClass === 'lvt_llp' ? lvL
          : focusClass === 'rvt' ? rvtRegBins[bi]
            : focusClass === 'rvt_llp' ? rvtLlpBins[bi]
              : focusClass === 'hvt' ? hvtRegBins[bi]
                : focusClass === 'hvt_llp' ? hvtLlpBins[bi]
                  : totLv
    if (evalLv > peakLvt) peakLvt = evalLv
    if (fVal > focusPeak) focusPeak = fVal
    if (evalLv + 1e-6 >= targetFrac) overBins += 1
    else if (evalLv + 1e-6 >= nearFrac) nearBins += 1
  }

  let effectiveHiPct = hiPct
  if (field.weightTotal > 0) {
    const meanEval =
      focusClass === 'lvt' ? field.sumLvtReg / field.weightTotal
        : focusClass === 'lvt_llp' ? field.sumLvtLlp / field.weightTotal
          : (field.sumLvtReg + field.sumLvtLlp) / field.weightTotal
    if (meanEval >= hiFrac * 0.85 && peakLvt > hiFrac + 0.05) {
      effectiveHiPct = Math.min(100, Math.max(hiPct, Math.ceil((peakLvt * 100) / 5) * 5))
    }
  }
  const effectiveHiFrac = effectiveHiPct / 100

  const surf = acquireVtScratchSurface(field.outW, field.outH)
  if (!surf) return null
  const { canvas, ctx, img } = surf
  const data = img.data
  const {
    occCount,
    occByteOff,
    occLvtReg,
    occRvtReg,
    occHvtReg,
    occLvtLlp,
    occRvtLlp,
    occHvtLlp,
    occCellCov,
  } = field

  for (let k = 0; k < occCount; k++) {
    writeVtSixToImageData(
      data,
      occByteOff[k],
      occLvtReg[k] * INV_U16,
      occRvtReg[k] * INV_U16,
      occHvtReg[k] * INV_U16,
      occLvtLlp[k] * INV_U16,
      occRvtLlp[k] * INV_U16,
      occHvtLlp[k] * INV_U16,
      occCellCov[k] * INV_U16,
      targetFrac,
      nearFrac,
      effectiveHiFrac,
      filterMode,
      splitLlp,
      focusClass,
    )
  }
  ctx.putImageData(img, 0, 0)
  const dataUrl = canvas.toDataURL('image/png')

  const focusGrid =
    focusClass === 'lvt' ? lvtRegBins
      : focusClass === 'lvt_llp' ? lvtLlpBins
        : focusClass === 'rvt' ? rvtRegBins
          : focusClass === 'rvt_llp' ? rvtLlpBins
            : focusClass === 'hvt' ? hvtRegBins
              : focusClass === 'hvt_llp' ? hvtLlpBins
                : lvtBins
  const focusMeanPct =
    focusClass === 'lvt' ? field.meanLvtRegPct
      : focusClass === 'lvt_llp' ? field.meanLvtLlpPct
        : focusClass === 'rvt' ? field.meanRvtRegPct
          : focusClass === 'rvt_llp' ? field.meanRvtLlpPct
            : focusClass === 'hvt' ? field.meanHvtRegPct
              : focusClass === 'hvt_llp' ? field.meanHvtLlpPct
                : field.meanLvtPct
  const focusPeakPct = Math.round(focusPeak * 100)

  return {
    mode: 'vt_ratio',
    dataUrl,
    cols: field.cols,
    rows: field.rows,
    grid: focusGrid,
    binUmW: field.binUmW,
    binUmH: field.binUmH,
    peakPct: Math.round(peakLvt * 100),
    meanPct: field.meanLvtPct,
    hotspotBins: overBins,
    source: field.source,
    vtBreakdown: {
      lvtGrid: lvtBins,
      rvtGrid: rvtBins,
      hvtGrid: hvtBins,
      lvtRegGrid: lvtRegBins,
      lvtLlpGrid: lvtLlpBins,
      rvtRegGrid: rvtRegBins,
      rvtLlpGrid: rvtLlpBins,
      hvtRegGrid: hvtRegBins,
      hvtLlpGrid: hvtLlpBins,
      meanLvtPct: field.meanLvtPct,
      meanRvtPct: field.meanRvtPct,
      meanHvtPct: field.meanHvtPct,
      meanLvtRegPct: field.meanLvtRegPct,
      meanLvtLlpPct: field.meanLvtLlpPct,
      meanRvtRegPct: field.meanRvtRegPct,
      meanRvtLlpPct: field.meanRvtLlpPct,
      meanHvtRegPct: field.meanHvtRegPct,
      meanHvtLlpPct: field.meanHvtLlpPct,
      targetLvtPct: targetPct,
      nearLvtPct: nearPct,
      hiLvtPct: effectiveHiPct,
      isCustomTarget,
      filterMode,
      splitLlp,
      focusClass,
      hasLlpData: field.hasLlp,
      focusPeakPct,
      focusMeanPct,
      nearBins,
      overBins,
      ...(field.vtRasterPixelUm !== undefined ? { vtRasterPixelUm: field.vtRasterPixelUm } : {}),
    },
  }
}
