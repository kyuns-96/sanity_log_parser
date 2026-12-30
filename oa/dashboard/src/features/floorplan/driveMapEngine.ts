/**
 * Power-Oriented Drive Strength Triage & Spatial Heatmap Engine for Floorplan Review.
 *
 * Modularized across:
 *  - `./heatmap/driveMapSpec`: Types, color ramps, legend specs, scaling, and pixel shading
 *  - `./heatmap/driveHotspotsAndRankings`: Top-5 spatial hotspot clustering & per-module rankings
 */

import type { CellPackDriveChannelName, CellPackKindDriveChannelName, CellPackStore } from './cellPack'
import type { ComputedDensityMap } from './densityMap'
import type { FloorplanMetricsData, FloorplanScene } from './floorplanApi'
import {
  buildModuleIndexGrid,
  buildModuleTopBinsMap,
  computeDriveModuleRankings,
  extractDriveHotspots,
  sortDriveModuleRankings,
} from './heatmap/driveHotspotsAndRankings'
import {
  DRIVE_CROSS_QUADRANTS,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  DRIVE_POWER_VERDICT_META,
  buildDynamicScaleParams,
  buildDynamicTicksAndMeanMarker,
  classifyCrossQuadrant,
  computeBinPowerLoad,
  computePercentile,
  estimateMeanXFromFractions,
  extractCsvDriveRich,
  hasDriveClockSplitData,
  hasDriveD8Data,
  hasDriveDeltaData,
  mapDrivePixelToRgba,
  parsePositiveNum,
  shortModuleName,
  type DriveBreakdownSummary,
  type DriveComputeOptions,
  type DriveFocusBucket,
  type DriveFocusMeta,
  type DriveHotspotCluster,
  type DriveHoverDetail,
  type DriveMapComputeHelpers,
  type DriveModuleRanking,
  type DriveModuleSortMode,
  type DrivePowerVerdict,
} from './heatmap/driveMapSpec'
import {
  computeHeatmapGridDims,
  computePhysicalSatHalfPx,
  rasterizeMaskedDieToDataUrl,
  rasterizeUpsampledCoarseToDataUrl,
  sampleCoarseBilinear,
} from './heatmapRasterCommon'
import i18n from '@/lib/i18n'

export {
  DRIVE_CROSS_QUADRANTS,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  DRIVE_POWER_VERDICT_META,
  computeDriveModuleRankings,
  extractDriveHotspots,
  hasDriveClockSplitData,
  hasDriveD8Data,
  hasDriveDeltaData,
  sortDriveModuleRankings,
  type DriveBreakdownSummary,
  type DriveComputeOptions,
  type DriveFocusBucket,
  type DriveFocusMeta,
  type DriveHotspotCluster,
  type DriveHoverDetail,
  type DriveMapComputeHelpers,
  type DriveModuleRanking,
  type DriveModuleSortMode,
  type DrivePowerVerdict,
}

export function computeDriveStrengthMap(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
  allCellNodeIds: number[],
  metrics: FloorplanMetricsData | null | undefined,
  opts: DriveComputeOptions,
  helpers: DriveMapComputeHelpers,
): ComputedDensityMap | null {
  if (typeof document === 'undefined') return null
  const requestedBucket: DriveFocusBucket = opts.focusBucket ?? 'all'
  const minPct = Math.max(0, Math.min(100, Math.round(opts.driveMinPct || 0)))
  const relativeScale = opts.relativeScale ?? true
  const excludeClock = Boolean(opts.excludeClock)
  const cellScope = opts.cellScope ?? 'all'
  const wantKindDrvPrefix: 'comb' | 'ff' | null =
    cellScope === 'comb' ? 'comb' : (cellScope === 'ff' || cellScope === 'seq') ? 'ff' : null
  const useKindDriveRaster = Boolean(wantKindDrvPrefix && cellPackStore?.isKindDriveRasterReady && cellPackStore.index.kind_drive_raster)
  const compareScene = opts.compareScene ?? null
  const compareCellPackStore = opts.compareCellPackStore ?? null

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)

  const { cols, rows, binUmW, binUmH, totalBins } = computeHeatmapGridDims(dw, dh)

  const g = scene.density_grid_size
  const expected = g > 0 ? g * g : 0
  const dGrids = scene.drive_density_grids
  const rawSub1x = expected > 0 && Array.isArray(dGrids?.sub1x) && dGrids!.sub1x!.length === expected ? dGrids!.sub1x! : null
  const rawD1d3 = expected > 0 && Array.isArray(dGrids?.d1_d3) && dGrids!.d1_d3!.length === expected ? dGrids!.d1_d3! : null
  const rawD4All = expected > 0 && Array.isArray(dGrids?.d4_plus) && dGrids!.d4_plus!.length === expected ? dGrids!.d4_plus! : null
  const rawD8All = expected > 0 && Array.isArray(dGrids?.d8_plus) && dGrids!.d8_plus!.length === expected ? dGrids!.d8_plus! : null
  const rawMeanX10 = expected > 0 && Array.isArray(dGrids?.mean_x10) && dGrids!.mean_x10!.length === expected ? dGrids!.mean_x10! : null
  const rawLogicD4 = expected > 0 && Array.isArray(dGrids?.logic_d4_plus) && dGrids!.logic_d4_plus!.length === expected && dGrids!.logic_d4_plus!.some(v => v > 0)
    ? dGrids!.logic_d4_plus!
    : null
  const rawLogicD8 = expected > 0 && Array.isArray(dGrids?.logic_d8_plus) && dGrids!.logic_d8_plus!.length === expected && dGrids!.logic_d8_plus!.some(v => v > 0)
    ? dGrids!.logic_d8_plus!
    : null

  const driveRasterIndex = useKindDriveRaster
    ? (cellPackStore?.index.kind_drive_raster ?? null)
    : (cellPackStore?.isDriveRasterReady ? (cellPackStore.index.drive_raster ?? null) : null)
  const hasDriveRasterClock = Boolean(
    !useKindDriveRaster
    && driveRasterIndex && (
      (driveRasterIndex.channels as string[]).includes('clk_d4_d7')
      || (driveRasterIndex.channels as string[]).includes('clk_d8_plus')
      || (driveRasterIndex.channels as string[]).includes('clk_other')
    ),
  )
  let hasClockSplit = Boolean(hasDriveRasterClock || rawLogicD4)
  let useLogicOnly = excludeClock && hasClockSplit
  const rawD4Plus = useLogicOnly && rawLogicD4 ? rawLogicD4 : rawD4All
  const rawD8Plus = useLogicOnly && rawLogicD8 ? rawLogicD8 : rawD8All

  const hasDefDriveGrid = Boolean(
    expected > 0
    && (rawSub1x || rawD1d3 || rawD4Plus)
    && Array.from({ length: expected }, (_, i) => (rawSub1x?.[i] || 0) + (rawD1d3?.[i] || 0) + (rawD4Plus?.[i] || 0)).some(v => v > 0),
  )
  const hasCoarseDensity = expected > 0 && scene.density_grid.length === expected
  const coarseDensityRef = hasCoarseDensity ? scene.density_grid : null

  const rawVtLvt = expected > 0 && Array.isArray(scene.vt_density_grids?.lvt) && scene.vt_density_grids!.lvt!.length === expected
    ? scene.vt_density_grids!.lvt!
    : null
  const rawVtLvtLlp = expected > 0 && Array.isArray(scene.vt_density_grids?.lvt_llp) && scene.vt_density_grids!.lvt_llp!.length === expected
    ? scene.vt_density_grids!.lvt_llp!
    : null
  const hasDefLvt = Boolean(
    (rawVtLvt && rawVtLvt.some(v => v > 0)) || (rawVtLvtLlp && rawVtLvtLlp.some(v => v > 0)),
  )

  const cmpDriveRasterIndex = compareCellPackStore?.isDriveRasterReady ? (compareCellPackStore.index.drive_raster ?? null) : null
  const cg = compareScene?.density_grid_size ?? 0
  const cExpected = cg > 0 ? cg * cg : 0
  const cmpRawD4 = compareScene && cExpected > 0
    ? (useLogicOnly && Array.isArray(compareScene.drive_density_grids?.logic_d4_plus) && compareScene.drive_density_grids!.logic_d4_plus!.length === cExpected
        ? compareScene.drive_density_grids!.logic_d4_plus!
        : (Array.isArray(compareScene.drive_density_grids?.d4_plus) && compareScene.drive_density_grids!.d4_plus!.length === cExpected
            ? compareScene.drive_density_grids!.d4_plus!
            : null))
    : null
  const cmpDensityRef = compareScene && cExpected > 0 && compareScene.density_grid.length === cExpected
    ? compareScene.density_grid
    : null
  let hasDeltaData = Boolean((Boolean(driveRasterIndex) || hasDefDriveGrid) && (Boolean(cmpDriveRasterIndex) || (cmpRawD4 && cmpRawD4.some(v => v > 0))))

  const cellPackRaster = helpers.buildRasterSum(cellPackStore, allCellNodeIds)
  let binUtil = cellPackRaster
    ? helpers.rasterToBins(cellPackRaster, scene.die_bbox, cols, rows)
    : helpers.sampleCoarseUtil(scene, cols, rows)

  const { moduleIndexGrid, modulePaths } = buildModuleIndexGrid(scene, cols, rows)
  const moduleBinsByPath = buildModuleTopBinsMap(metrics, modulePaths, helpers)

  const sub1xBins = new Float32Array(totalBins)
  const d1d3Bins = new Float32Array(totalBins)
  const d4PlusBins = new Float32Array(totalBins)
  const d8PlusBins = new Float32Array(totalBins)
  const meanXBins = new Float32Array(totalBins)
  let rasterAllD4Bins: Float32Array | null = null
  let rasterLogicD4Bins: Float32Array | null = null
  let hasD8Data = false
  let hasExactMeanX = false
  let source: 'cell_pack_drive_raster' | 'def_drive_grid' | 'csv_hierarchy' = 'def_drive_grid'
  let sourceDetail: 'cell_pack_drive_raster' | 'def_drive_grid' | 'csv_hierarchy' | 'csv_root_uniform' = 'def_drive_grid'
  let driveRasterPixelUm: number | undefined

  let driveRasterField: {
    rw: number; rh: number; pDieX0: number; pDieY0: number; pDieW: number; pDieH: number
    totOcc: Float32Array
    effDenom: Float32Array
    sub1x: Float32Array
    d1d3: Float32Array
    d4Plus: Float32Array
    d8Plus: Float32Array
    lvtNum: Float32Array | null
    lvtDen: Float32Array | null
    cmpD4Frac: Float32Array | null
    cmpRw: number
    cmpRh: number
    cmpX0: number
    cmpY0: number
    cmpW: number
    cmpH: number
    pixelUm: number
  } | null = null

  let csvHighRes: {
    rw: number; rh: number; pDieX0: number; pDieY0: number; pDieW: number; pDieH: number
    totBuf: Float32Array
    satW: number; satTot: Float64Array; satS: Float64Array; satM: Float64Array; satH: Float64Array; satD8: Float64Array; satX: Float64Array
    halfW: number; halfH: number
  } | null = null

  // Path 0 (v3 priority): Native square-physical-pixel Drive-Strength raster from `DAFPCELL` v3 (`index.drive_raster` or scoped `index.kind_drive_raster`).
  if ((useKindDriveRaster || cellPackStore?.isDriveRasterReady) && driveRasterIndex) {
    const idx = cellPackStore!.index
    const [drw, drh] = driveRasterIndex.raster
    const [dx0, dy0, dx1, dy1] = idx.die_bbox_dbu
    const invDbu = 1 / idx.dbu
    const pDieX0 = dx0 * invDbu
    const pDieY0 = dy0 * invDbu
    const pDieW = Math.max(1e-6, (dx1 - dx0) * invDbu)
    const pDieH = Math.max(1e-6, (dy1 - dy0) * invDbu)
    const nPix = drw * drh

    const chSub1x = new Float32Array(nPix)
    const chD1d3 = new Float32Array(nPix)
    const chD4d7 = new Float32Array(nPix)
    const chD8 = new Float32Array(nPix)
    const chClkD4d7 = new Float32Array(nPix)
    const chClkD8 = new Float32Array(nPix)
    const chClkOther = new Float32Array(nPix)
    const chOther = new Float32Array(nPix)

    const splatDrv = (chName: CellPackDriveChannelName, dst: Float32Array): boolean => {
      if (useKindDriveRaster && wantKindDrvPrefix) {
        if (chName === 'clk_d4_d7' || chName === 'clk_d8_plus' || chName === 'clk_other') return false
        const kName = `${wantKindDrvPrefix}_${chName}` as CellPackKindDriveChannelName
        const blk = cellPackStore!.getKindDriveRasterChannel(kName)
        if (!blk) return false
        let anyNz = false
        for (let py = 0; py < blk.bh; py++) {
          const gy = blk.by + py
          if (gy < 0 || gy >= drh) continue
          const srcRow = py * blk.bw
          const dstRow = gy * drw
          for (let px = 0; px < blk.bw; px++) {
            const gx = blk.bx + px
            if (gx < 0 || gx >= drw) continue
            const v = blk.data[srcRow + px]
            if (v > 0) {
              anyNz = true
              dst[dstRow + gx] += v / 255
            }
          }
        }
        return anyNz
      }
      const blk = cellPackStore!.getDriveRasterChannel(chName)
      if (!blk) return false
      let anyNz = false
      for (let py = 0; py < blk.bh; py++) {
        const gy = blk.by + py
        if (gy < 0 || gy >= drh) continue
        const srcRow = py * blk.bw
        const dstRow = gy * drw
        for (let px = 0; px < blk.bw; px++) {
          const gx = blk.bx + px
          if (gx < 0 || gx >= drw) continue
          const v = blk.data[srcRow + px]
          if (v > 0) {
            anyNz = true
            dst[dstRow + gx] += v / 255
          }
        }
      }
      return anyNz
    }

    const hasSub = splatDrv('sub1x', chSub1x)
    const hasMid = splatDrv('d1_d3', chD1d3)
    const hasD47 = splatDrv('d4_d7', chD4d7)
    const hasD8L = splatDrv('d8_plus', chD8)
    const hasClkD47 = splatDrv('clk_d4_d7', chClkD4d7)
    const hasClkD8 = splatDrv('clk_d8_plus', chClkD8)
    const hasClkOth = splatDrv('clk_other', chClkOther)
    splatDrv('other', chOther)

    const anyDrv = hasSub || hasMid || hasD47 || hasD8L || hasClkD47 || hasClkD8 || hasClkOth
    if (anyDrv) {
      source = 'cell_pack_drive_raster'
      sourceDetail = 'cell_pack_drive_raster'
      hasClockSplit = hasClkD47 || hasClkD8 || hasClkOth
      useLogicOnly = excludeClock && hasClockSplit
      hasD8Data = useLogicOnly ? hasD8L : (hasD8L || hasClkD8)
      hasExactMeanX = false
      driveRasterPixelUm = driveRasterIndex.pixel_um > 0
        ? driveRasterIndex.pixel_um
        : Math.max(pDieW, pDieH) / Math.max(drw, drh)

      const totOcc = new Float32Array(nPix)
      const effDenom = new Float32Array(nPix)
      const effD1d3 = new Float32Array(nPix)
      const effD4Plus = new Float32Array(nPix)
      const effD8Plus = new Float32Array(nPix)

      const binOcc = new Float32Array(totalBins)
      const binDen = new Float32Array(totalBins)
      const binSub = new Float32Array(totalBins)
      const binMid = new Float32Array(totalBins)
      const binD4 = new Float32Array(totalBins)
      const binD8 = new Float32Array(totalBins)
      const binAllD4 = hasClockSplit ? new Float32Array(totalBins) : null
      const binAllDen = hasClockSplit ? new Float32Array(totalBins) : null
      const binLogD4 = hasClockSplit ? new Float32Array(totalBins) : null
      const binLogDen = hasClockSplit ? new Float32Array(totalBins) : null
      const binPx = new Uint32Array(totalBins)

      for (let ry = 0; ry < drh; ry++) {
        const wy = pDieY0 + ((ry + 0.5) / drh) * pDieH
        const by = Math.floor(((wy - y0) / dh) * rows)
        const inY = by >= 0 && by < rows
        const rRow = ry * drw
        const bRow = inY ? by * cols : 0
        for (let rx = 0; rx < drw; rx++) {
          const ri = rRow + rx
          const s = chSub1x[ri]
          const m = chD1d3[ri]
          const h4 = chD4d7[ri]
          const h8 = chD8[ri]
          const c4 = chClkD4d7[ri]
          const c8 = chClkD8[ri]
          const co = chClkOther[ri]
          const o = chOther[ri]
          const tot = s + m + h4 + h8 + c4 + c8 + co + o
          const logTot = s + m + h4 + h8 + o
          totOcc[ri] = tot

          const d4All = h4 + h8 + c4 + c8
          const d4Log = h4 + h8
          const den = useLogicOnly ? logTot : tot
          const mEff = useLogicOnly ? m : (m + co)
          const d4Eff = useLogicOnly ? d4Log : d4All
          const d8Eff = useLogicOnly ? h8 : (h8 + c8)
          effDenom[ri] = den
          effD1d3[ri] = mEff
          effD4Plus[ri] = d4Eff
          effD8Plus[ri] = d8Eff

          if (!inY) continue
          const wx = pDieX0 + ((rx + 0.5) / drw) * pDieW
          const bx = Math.floor(((wx - x0) / dw) * cols)
          if (bx < 0 || bx >= cols) continue
          const bi = bRow + bx
          binPx[bi] += 1
          if (tot <= 0) continue
          binOcc[bi] += Math.min(1, tot)
          if (den > 0) {
            binDen[bi] += den
            binSub[bi] += s
            binMid[bi] += mEff
            binD4[bi] += d4Eff
            binD8[bi] += d8Eff
          }
          if (binAllD4 && binAllDen && binLogD4 && binLogDen) {
            binAllDen[bi] += tot
            binAllD4[bi] += d4All
            if (logTot > 0) {
              binLogDen[bi] += logTot
              binLogD4[bi] += d4Log
            }
          }
        }
      }

      const rasterUtilBins = new Float32Array(totalBins)
      if (hasClockSplit) {
        rasterAllD4Bins = new Float32Array(totalBins)
        rasterLogicD4Bins = new Float32Array(totalBins)
      }
      for (let i = 0; i < totalBins; i++) {
        if (binPx[i] > 0) {
          rasterUtilBins[i] = Math.min(1, binOcc[i] / binPx[i])
        }
        if (binDen[i] > 1e-6) {
          const inv = 1 / binDen[i]
          const sv = Math.max(0, Math.min(1, binSub[i] * inv))
          const mv = Math.max(0, Math.min(1, binMid[i] * inv))
          const hv = Math.max(0, Math.min(1, binD4[i] * inv))
          const d8v = hasD8Data ? Math.max(0, Math.min(hv, binD8[i] * inv)) : 0
          sub1xBins[i] = sv
          d1d3Bins[i] = mv
          d4PlusBins[i] = hv
          d8PlusBins[i] = d8v
          meanXBins[i] = estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)
        }
        if (rasterAllD4Bins && rasterLogicD4Bins && binAllD4 && binAllDen && binLogD4 && binLogDen) {
          rasterAllD4Bins[i] = binAllDen[i] > 1e-6 ? Math.min(1, binAllD4[i] / binAllDen[i]) : 0
          rasterLogicD4Bins[i] = binLogDen[i] > 1e-6 ? Math.min(1, binLogD4[i] / binLogDen[i]) : 0
        }
      }
      binUtil = rasterUtilBins

      let lvtNum: Float32Array | null = null
      let lvtDen: Float32Array | null = null
      const vtIdx = cellPackStore?.isVtRasterReady ? cellPackStore.index.vt_raster : null
      if (cellPackStore && vtIdx && vtIdx.raster[0] === drw && vtIdx.raster[1] === drh) {
        const ln = new Float32Array(nPix)
        const ld = new Float32Array(nPix)
        let anyVt = false
        for (const chName of vtIdx.channels) {
          const blk = cellPackStore.getVtRasterChannel(chName)
          if (!blk) continue
          const isLvt = chName === 'lvt' || chName === 'lvt_llp' || chName === 'slvt' || chName === 'slvt_llp'
          for (let py = 0; py < blk.bh; py++) {
            const gy = blk.by + py
            if (gy < 0 || gy >= drh) continue
            const srcRow = py * blk.bw
            const dstRow = gy * drw
            for (let px = 0; px < blk.bw; px++) {
              const gx = blk.bx + px
              if (gx < 0 || gx >= drw) continue
              const v = blk.data[srcRow + px]
              if (v > 0) {
                anyVt = true
                const f = v / 255
                const di = dstRow + gx
                ld[di] += f
                if (isLvt) ln[di] += f
              }
            }
          }
        }
        if (anyVt) {
          lvtNum = ln
          lvtDen = ld
        }
      }

      let cmpD4Frac: Float32Array | null = null
      let cmpRw = 0, cmpRh = 0, cmpX0 = 0, cmpY0 = 0, cmpW = 1, cmpH = 1
      if (compareCellPackStore?.isDriveRasterReady && cmpDriveRasterIndex) {
        const cIdx = compareCellPackStore.index
        ;[cmpRw, cmpRh] = cmpDriveRasterIndex.raster
        const [cdx0, cdy0, cdx1, cdy1] = cIdx.die_bbox_dbu
        const cInvDbu = 1 / cIdx.dbu
        cmpX0 = cdx0 * cInvDbu
        cmpY0 = cdy0 * cInvDbu
        cmpW = Math.max(1e-6, (cdx1 - cdx0) * cInvDbu)
        cmpH = Math.max(1e-6, (cdy1 - cdy0) * cInvDbu)
        const cnPix = cmpRw * cmpRh
        const cDen = new Float32Array(cnPix)
        const cD4 = new Float32Array(cnPix)
        let anyCmp = false
        for (const chName of cmpDriveRasterIndex.channels) {
          const isClk = chName === 'clk_d4_d7' || chName === 'clk_d8_plus' || chName === 'clk_other'
          if (useLogicOnly && isClk) continue
          const blk = compareCellPackStore.getDriveRasterChannel(chName)
          if (!blk) continue
          const isD4 = chName === 'd4_d7' || chName === 'd8_plus' || chName === 'clk_d4_d7' || chName === 'clk_d8_plus'
          for (let py = 0; py < blk.bh; py++) {
            const gy = blk.by + py
            if (gy < 0 || gy >= cmpRh) continue
            const srcRow = py * blk.bw
            const dstRow = gy * cmpRw
            for (let px = 0; px < blk.bw; px++) {
              const gx = blk.bx + px
              if (gx < 0 || gx >= cmpRw) continue
              const v = blk.data[srcRow + px]
              if (v > 0) {
                anyCmp = true
                const f = v / 255
                const di = dstRow + gx
                cDen[di] += f
                if (isD4) cD4[di] += f
              }
            }
          }
        }
        if (anyCmp) {
          cmpD4Frac = new Float32Array(cnPix)
          for (let i = 0; i < cnPix; i++) {
            cmpD4Frac[i] = cDen[i] > 1e-6 ? Math.min(1, cD4[i] / cDen[i]) : 0
          }
          hasDeltaData = true
        }
      }

      driveRasterField = {
        rw: drw,
        rh: drh,
        pDieX0,
        pDieY0,
        pDieW,
        pDieH,
        totOcc,
        effDenom,
        sub1x: chSub1x,
        d1d3: effD1d3,
        d4Plus: effD4Plus,
        d8Plus: effD8Plus,
        lvtNum,
        lvtDen,
        cmpD4Frac,
        cmpRw,
        cmpRh,
        cmpX0,
        cmpY0,
        cmpW,
        cmpH,
        pixelUm: driveRasterPixelUm,
      }
    }
  }

  // Step 1: Populate bin-level Drive metrics (Path A: DEF spatial grid, Path B: CSV hierarchy projection)
  if (driveRasterField) {
    // Already populated at full native pixel resolution in Path 0 above
  } else if (hasDefDriveGrid) {
    source = 'def_drive_grid'
    sourceDetail = 'def_drive_grid'
    hasD8Data = Boolean(rawD8Plus && rawD8Plus.some(v => v > 0))
    hasExactMeanX = Boolean(rawMeanX10 && rawMeanX10.some(v => v > 0) && !useLogicOnly)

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
        const nearDrvSum = ((Number(rawSub1x?.[nti]) || 0) + (Number(rawD1d3?.[nti]) || 0) + (Number(rawD4Plus?.[nti]) || 0)) / 100
        if (binUtil && util < 0.03 && nearDrvSum <= 0) continue

        let sv = sampleCoarseBilinear(rawSub1x, g, nx, ny, coarseDensityRef, 100)
        let mv = sampleCoarseBilinear(rawD1d3, g, nx, ny, coarseDensityRef, 100)
        const hv = Math.max(0, Math.min(1, sampleCoarseBilinear(rawD4Plus, g, nx, ny, coarseDensityRef, 100)))
        if (useLogicOnly && rawD4All) {
          const nonH = sv + mv
          const rem = Math.max(0, 1 - hv)
          if (nonH > 1e-4) {
            const k = rem / nonH
            sv = Math.max(0, Math.min(1, sv * k))
            mv = Math.max(0, Math.min(1, mv * k))
          }
        }
        const d8v = hasD8Data ? Math.min(hv, Math.max(0, sampleCoarseBilinear(rawD8Plus, g, nx, ny, coarseDensityRef, 100))) : 0
        const rawMx = hasExactMeanX ? sampleCoarseBilinear(rawMeanX10, g, nx, ny, coarseDensityRef, 10) : 0
        const mx = rawMx > 0.1
          ? rawMx
          : estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)

        sub1xBins[bi] = sv
        d1d3Bins[bi] = mv
        d4PlusBins[bi] = hv
        d8PlusBins[bi] = d8v
        meanXBins[bi] = mx
      }
    }
  } else {
    source = 'csv_hierarchy'
    const samplePaths: string[] = []
    if (cellPackStore && allCellNodeIds.length > 0) {
      for (const nid of allCellNodeIds) {
        const p = cellPackStore.treeById.get(nid)?.node.path
        if (p) samplePaths.push(p)
      }
    }
    if (samplePaths.length === 0) {
      for (const mr of scene.module_regions || []) {
        if (mr.hier_path) samplePaths.push(mr.hier_path)
      }
    }
    const rootRich = extractCsvDriveRich(metrics?.root?.drive, helpers.parseFinitePct)
    const csvIdx = helpers.buildCsvHierarchyIndex(
      metrics,
      inst => extractCsvDriveRich(inst.drive, helpers.parseFinitePct),
      rootRich,
      samplePaths,
      scene.design_name,
    )
    if (!csvIdx.hasAny) return null

    let strictHierHits = 0
    const distinctD4Keys = new Set<number>()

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
      const subBuf = new Float32Array(rw * rh)
      const midBuf = new Float32Array(rw * rh)
      const hiBuf = new Float32Array(rw * rh)
      const d8Buf = new Float32Array(rw * rh)
      const xBuf = new Float32Array(rw * rh)
      let anyCov = false

      for (const nid of allCellNodeIds) {
        const cov = cellPackStore.getCoverage(nid)
        if (!cov) continue
        const nodePath = cellPackStore.treeById.get(nid)?.node.path || ''
        const strictHit = csvIdx.lookupStrict(nodePath)
        const entry = strictHit ?? csvIdx.lookup(nodePath)
        if (!entry) continue
        if (strictHit) {
          strictHierHits += 1
          distinctD4Keys.add(Math.round(strictHit.d4Plus * 1000))
        }
        if (entry.d8Plus !== null && entry.d8Plus > 0) hasD8Data = true
        anyCov = true
        const d8v = entry.d8Plus ?? 0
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
              subBuf[di] += c * entry.sub1x
              midBuf[di] += c * entry.d1d3
              hiBuf[di] += c * entry.d4Plus
              d8Buf[di] += c * d8v
              xBuf[di] += c * entry.meanX
            }
          }
        }
      }

      if (anyCov) {
        const binTot = new Float32Array(totalBins)
        const binS = new Float32Array(totalBins)
        const binM = new Float32Array(totalBins)
        const binH = new Float32Array(totalBins)
        const binD8 = new Float32Array(totalBins)
        const binX = new Float32Array(totalBins)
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
            binS[bi] += subBuf[ri]
            binM[bi] += midBuf[ri]
            binH[bi] += hiBuf[ri]
            binD8[bi] += d8Buf[ri]
            binX[bi] += xBuf[ri]
          }
        }
        for (let i = 0; i < totalBins; i++) {
          if (binTot[i] <= 0) continue
          const inv = 1 / binTot[i]
          sub1xBins[i] = Math.max(0, Math.min(1, binS[i] * inv))
          d1d3Bins[i] = Math.max(0, Math.min(1, binM[i] * inv))
          d4PlusBins[i] = Math.max(0, Math.min(1, binH[i] * inv))
          d8PlusBins[i] = Math.max(0, Math.min(1, binD8[i] * inv))
          meanXBins[i] = Math.max(0.5, Math.min(32, binX[i] * inv))
        }

        const satW = rw + 1
        const satTot = new Float64Array(satW * (rh + 1))
        const satS = new Float64Array(satW * (rh + 1))
        const satM = new Float64Array(satW * (rh + 1))
        const satH = new Float64Array(satW * (rh + 1))
        const satD8 = new Float64Array(satW * (rh + 1))
        const satX = new Float64Array(satW * (rh + 1))
        for (let ry = 0; ry < rh; ry++) {
          let aT = 0, aS = 0, aM = 0, aH = 0, a8 = 0, aX = 0
          const srcRow = ry * rw
          const curRow = (ry + 1) * satW
          const prevRow = ry * satW
          for (let rx = 0; rx < rw; rx++) {
            const ri = srcRow + rx
            aT += totBuf[ri]; aS += subBuf[ri]; aM += midBuf[ri]; aH += hiBuf[ri]; a8 += d8Buf[ri]; aX += xBuf[ri]
            satTot[curRow + rx + 1] = satTot[prevRow + rx + 1] + aT
            satS[curRow + rx + 1] = satS[prevRow + rx + 1] + aS
            satM[curRow + rx + 1] = satM[prevRow + rx + 1] + aM
            satH[curRow + rx + 1] = satH[prevRow + rx + 1] + aH
            satD8[curRow + rx + 1] = satD8[prevRow + rx + 1] + a8
            satX[curRow + rx + 1] = satX[prevRow + rx + 1] + aX
          }
        }
        const satHalf = computePhysicalSatHalfPx(pDieW, pDieH, rw, rh, 24)
        csvHighRes = {
          rw, rh, pDieX0, pDieY0, pDieW, pDieH,
          totBuf, satW, satTot, satS, satM, satH, satD8, satX,
          halfW: Math.min(2, satHalf.halfW),
          halfH: Math.min(2, satHalf.halfH),
        }
      }
    }

    if (!csvHighRes) {
      const modSSum = new Float32Array(totalBins)
      const modMSum = new Float32Array(totalBins)
      const modHSum = new Float32Array(totalBins)
      const modD8Sum = new Float32Array(totalBins)
      const modXSum = new Float32Array(totalBins)
      const modWSum = new Float32Array(totalBins)
      for (const mr of scene.module_regions || []) {
        const strictHit = csvIdx.lookupStrict(mr.hier_path)
        const entry = strictHit ?? csvIdx.lookup(mr.hier_path)
        if (!entry || !mr.bins?.length) continue
        if (strictHit) {
          strictHierHits += 1
          distinctD4Keys.add(Math.round(strictHit.d4Plus * 1000))
        }
        if (entry.d8Plus !== null && entry.d8Plus > 0) hasD8Data = true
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
              modSSum[bi] += entry.sub1x * occ
              modMSum[bi] += entry.d1d3 * occ
              modHSum[bi] += entry.d4Plus * occ
              modD8Sum[bi] += (entry.d8Plus ?? 0) * occ
              modXSum[bi] += entry.meanX * occ
              modWSum[bi] += occ
            }
          }
        }
      }
      let anyBin = false
      for (let i = 0; i < totalBins; i++) {
        const util = binUtil ? binUtil[i] : (modWSum[i] > 0 ? 0.5 : 0)
        if (util < 0.03 && modWSum[i] <= 0) continue
        const sv = modWSum[i] > 0 ? modSSum[i] / modWSum[i] : (rootRich?.sub1x ?? 0)
        const mv = modWSum[i] > 0 ? modMSum[i] / modWSum[i] : (rootRich?.d1d3 ?? 0)
        const hv = modWSum[i] > 0 ? modHSum[i] / modWSum[i] : (rootRich?.d4Plus ?? 0)
        const d8v = modWSum[i] > 0 ? modD8Sum[i] / modWSum[i] : (rootRich?.d8Plus ?? 0)
        const mx = modWSum[i] > 0 ? modXSum[i] / modWSum[i] : (rootRich?.meanX ?? estimateMeanXFromFractions(sv, mv, hv, null))
        if (d8v > 0) hasD8Data = true
        sub1xBins[i] = sv
        d1d3Bins[i] = mv
        d4PlusBins[i] = hv
        d8PlusBins[i] = d8v
        meanXBins[i] = mx
        anyBin = true
      }
      if (!anyBin) return null
    }

    sourceDetail = (strictHierHits >= 2 && distinctD4Keys.size >= 2) ? 'csv_hierarchy' : 'csv_root_uniform'
  }

  // Step 2: Optional LVT grid & Delta D4 grid across bins
  let lvtBins: Float32Array | null = null
  let hasLvtData = false
  if (driveRasterField?.lvtNum && driveRasterField.lvtDen) {
    lvtBins = new Float32Array(totalBins)
    hasLvtData = true
    const { rw: drw, rh: drh, pDieX0, pDieY0, pDieW, pDieH, lvtNum, lvtDen } = driveRasterField
    const bNum = new Float32Array(totalBins)
    const bDen = new Float32Array(totalBins)
    for (let ry = 0; ry < drh; ry++) {
      const wy = pDieY0 + ((ry + 0.5) / drh) * pDieH
      const by = Math.floor(((wy - y0) / dh) * rows)
      if (by < 0 || by >= rows) continue
      const rRow = ry * drw
      const bRow = by * cols
      for (let rx = 0; rx < drw; rx++) {
        const d = lvtDen[rRow + rx]
        if (d <= 0) continue
        const wx = pDieX0 + ((rx + 0.5) / drw) * pDieW
        const bx = Math.floor(((wx - x0) / dw) * cols)
        if (bx < 0 || bx >= cols) continue
        const bi = bRow + bx
        bNum[bi] += lvtNum[rRow + rx]
        bDen[bi] += d
      }
    }
    for (let i = 0; i < totalBins; i++) {
      lvtBins[i] = bDen[i] > 1e-6 ? Math.max(0, Math.min(1, bNum[i] / bDen[i])) : 0
    }
  } else if (hasDefLvt) {
    lvtBins = new Float32Array(totalBins)
    hasLvtData = true
    for (let by = 0; by < rows; by++) {
      const ny = (by + 0.5) / rows
      const rowOff = by * cols
      for (let bx = 0; bx < cols; bx++) {
        const nx = (bx + 0.5) / cols
        const bi = rowOff + bx
        const lv = sampleCoarseBilinear(rawVtLvt, g, nx, ny, coarseDensityRef, 100)
          + sampleCoarseBilinear(rawVtLvtLlp, g, nx, ny, coarseDensityRef, 100)
        lvtBins[bi] = Math.max(0, Math.min(1, lv))
      }
    }
  } else if (metrics) {
    const csvVt = helpers.buildCsvVtSixLookup(metrics, modulePaths, scene.design_name)
    if (csvVt.hasAny) {
      lvtBins = new Float32Array(totalBins)
      hasLvtData = true
      const rootLvt = csvVt.rootSix ? Math.min(1, csvVt.rootSix[0] + csvVt.rootSix[3]) : 0
      for (let i = 0; i < totalBins; i++) {
        const mIdx = moduleIndexGrid[i]
        const six = mIdx >= 0 ? csvVt.lookup(modulePaths[mIdx]) : null
        lvtBins[i] = six ? Math.min(1, six[0] + six[3]) : rootLvt
      }
    }
  }

  let deltaD4Bins: Float32Array | null = null
  if (hasDeltaData && driveRasterField?.cmpD4Frac) {
    deltaD4Bins = new Float32Array(totalBins)
    const { cmpD4Frac, cmpRw, cmpRh, cmpX0, cmpY0, cmpW, cmpH } = driveRasterField
    const cSum = new Float32Array(totalBins)
    const cCnt = new Uint32Array(totalBins)
    for (let ry = 0; ry < cmpRh; ry++) {
      const wy = cmpY0 + ((ry + 0.5) / cmpRh) * cmpH
      const by = Math.floor(((wy - y0) / dh) * rows)
      if (by < 0 || by >= rows) continue
      const rRow = ry * cmpRw
      const bRow = by * cols
      for (let rx = 0; rx < cmpRw; rx++) {
        const wx = cmpX0 + ((rx + 0.5) / cmpRw) * cmpW
        const bx = Math.floor(((wx - x0) / dw) * cols)
        if (bx < 0 || bx >= cols) continue
        const bi = bRow + bx
        cSum[bi] += cmpD4Frac[rRow + rx]
        cCnt[bi] += 1
      }
    }
    for (let i = 0; i < totalBins; i++) {
      const cmpD4 = cCnt[i] > 0 ? cSum[i] / cCnt[i] : 0
      deltaD4Bins[i] = (d4PlusBins[i] - cmpD4) * 100
    }
  } else if (hasDeltaData && cmpRawD4) {
    deltaD4Bins = new Float32Array(totalBins)
    for (let by = 0; by < rows; by++) {
      const ny = (by + 0.5) / rows
      const rowOff = by * cols
      for (let bx = 0; bx < cols; bx++) {
        const nx = (bx + 0.5) / cols
        const bi = rowOff + bx
        const curD4 = d4PlusBins[bi]
        const cmpD4 = sampleCoarseBilinear(cmpRawD4, cg, nx, ny, cmpDensityRef, 100)
        deltaD4Bins[bi] = (curD4 - cmpD4) * 100
      }
    }
  }

  let focusBucket: DriveFocusBucket = requestedBucket
  if (focusBucket === 'd8_plus' && !hasD8Data) focusBucket = 'd4_plus'
  if (focusBucket === 'lvt_x_drive' && !hasLvtData) focusBucket = 'all'
  if (focusBucket === 'delta' && !hasDeltaData) focusBucket = 'all'

  // Step 3: Aggregate block statistics + Power Load Density + Clock-vs-Logic split + P95 percentiles
  const utilGrid = new Float32Array(totalBins)
  const d4AreaDensityBins = new Float32Array(totalBins)
  const powerLoadBins = new Float32Array(totalBins)

  let peakSub1x = 0, peakD1d3 = 0, peakD4Plus = 0, peakD8Plus = 0, peakMeanX = 0
  let peakD4AreaDensity = 0, peakPowerLoad = 0
  let sumSub1x = 0, sumD1d3 = 0, sumD4Plus = 0, sumD8Plus = 0, sumMeanX = 0, sumLvt = 0
  let sumD4AreaDensity = 0, sumPowerLoad = 0, occupiedBins = 0
  let sumAllD4Raw = 0, sumLogicD4Raw = 0, clockSplitWeight = 0
  let weightTotal = 0
  let sumDeltaD4 = 0, maxIncDelta = 0, maxDecDelta = 0, deltaWeight = 0
  const arrD4: number[] = []
  const arrD8: number[] = []
  const arrSub1x: number[] = []
  const arrD1d3: number[] = []
  const arrMeanX: number[] = []
  const arrPowerLoad: number[] = []

  for (let by = 0; by < rows; by++) {
    const ny = (by + 0.5) / rows
    const rowOff = by * cols
    for (let bx = 0; bx < cols; bx++) {
      const nx = (bx + 0.5) / cols
      const i = rowOff + bx
      const sv = sub1xBins[i]
      const mv = d1d3Bins[i]
      const hv = d4PlusBins[i]
      const d8v = d8PlusBins[i]
      const mx = meanXBins[i]
      const util = binUtil ? Math.max(0, Math.min(1, binUtil[i])) : 1
      utilGrid[i] = util
      if (sv + mv + hv < 0.01) continue
      if (binUtil && util < 0.04) continue

      const d4Dens = util * hv
      const pLoad = computeBinPowerLoad(util, hv, hasD8Data ? d8v : 0)
      d4AreaDensityBins[i] = d4Dens
      powerLoadBins[i] = pLoad

      const w = Math.max(0.04, util)
      if (sv > peakSub1x) peakSub1x = sv
      if (mv > peakD1d3) peakD1d3 = mv
      if (hv > peakD4Plus) peakD4Plus = hv
      if (d8v > peakD8Plus) peakD8Plus = d8v
      if (mx > peakMeanX) peakMeanX = mx
      if (d4Dens > peakD4AreaDensity) peakD4AreaDensity = d4Dens
      if (pLoad > peakPowerLoad) peakPowerLoad = pLoad

      sumSub1x += sv * w
      sumD1d3 += mv * w
      sumD4Plus += hv * w
      sumD8Plus += d8v * w
      sumMeanX += mx * w
      sumD4AreaDensity += d4Dens
      sumPowerLoad += pLoad
      occupiedBins += 1
      if (lvtBins) sumLvt += lvtBins[i] * w
      weightTotal += w
      arrD4.push(hv)
      arrD8.push(d8v)
      arrSub1x.push(sv)
      arrD1d3.push(mv)
      arrMeanX.push(mx)
      arrPowerLoad.push(pLoad)

      if (hasClockSplit && rasterAllD4Bins && rasterLogicD4Bins) {
        sumAllD4Raw += rasterAllD4Bins[i] * w
        sumLogicD4Raw += rasterLogicD4Bins[i] * w
        clockSplitWeight += w
      } else if (hasClockSplit && hasDefDriveGrid && rawD4All && rawLogicD4) {
        const allD4Val = Math.max(0, Math.min(1, sampleCoarseBilinear(rawD4All, g, nx, ny, coarseDensityRef, 100)))
        const logicD4Val = Math.max(0, Math.min(1, sampleCoarseBilinear(rawLogicD4, g, nx, ny, coarseDensityRef, 100)))
        sumAllD4Raw += allD4Val * w
        sumLogicD4Raw += logicD4Val * w
        clockSplitWeight += w
      }

      if (deltaD4Bins) {
        const dd = deltaD4Bins[i]
        sumDeltaD4 += dd * w
        deltaWeight += w
        if (dd > maxIncDelta) maxIncDelta = dd
        if (dd < maxDecDelta) maxDecDelta = dd
      }
    }
  }

  const meanSub1x = weightTotal > 0 ? sumSub1x / weightTotal : 0
  const meanD1d3 = weightTotal > 0 ? sumD1d3 / weightTotal : 0
  const meanD4Plus = weightTotal > 0 ? sumD4Plus / weightTotal : 0
  const meanD8Plus = weightTotal > 0 ? sumD8Plus / weightTotal : 0
  const meanDriveX = weightTotal > 0 ? sumMeanX / weightTotal : 0
  const meanLvt = weightTotal > 0 && lvtBins ? sumLvt / weightTotal : 0
  const meanD4AreaDensity = occupiedBins > 0 ? sumD4AreaDensity / occupiedBins : 0
  const meanPowerLoad = occupiedBins > 0 ? sumPowerLoad / occupiedBins : 0
  const meanAllD4PlusPct = clockSplitWeight > 0 ? Math.round((sumAllD4Raw / clockSplitWeight) * 1000) / 10 : null
  const meanLogicD4PlusPct = clockSplitWeight > 0 ? Math.round((sumLogicD4Raw / clockSplitWeight) * 1000) / 10 : null
  const clockD4ImpactPct = meanAllD4PlusPct !== null && meanLogicD4PlusPct !== null
    ? Math.max(0, Math.round((meanAllD4PlusPct - meanLogicD4PlusPct) * 10) / 10)
    : null

  const scale = buildDynamicScaleParams(
    focusBucket,
    relativeScale,
    meanSub1x,
    meanD1d3,
    meanD4Plus,
    meanD8Plus,
    meanDriveX,
    meanLvt,
    meanPowerLoad,
    computePercentile(arrD4, 0.95),
    computePercentile(arrD8, 0.95),
    computePercentile(arrSub1x, 0.95),
    computePercentile(arrD1d3, 0.95),
    computePercentile(arrMeanX, 0.95),
    computePercentile(arrPowerLoad, 0.95),
    opts.vtTargetLvtPct,
  )

  // Step 4: Cross-quadrant counts & hotspot bin count
  const crossQuadGrid = hasLvtData ? new Uint8Array(totalBins) : undefined
  const crossCounts = { bottleneck: 0, bufferClock: 0, lvtOnly: 0, normal: 0 }
  const focusMeta = DRIVE_FOCUS_META[focusBucket]
  const hotspotCut = (minPct > 0 ? minPct : focusMeta.defaultHotspotPct) / 100
  let hotspotBins = 0

  for (let i = 0; i < totalBins; i++) {
    const sv = sub1xBins[i]
    const mv = d1d3Bins[i]
    const hv = d4PlusBins[i]
    const util = utilGrid[i]
    if (sv + mv + hv < 0.01 || (binUtil && util < 0.04)) continue

    if (crossQuadGrid && lvtBins) {
      const q = classifyCrossQuadrant(lvtBins[i], hv, scale.lvtCut, scale.driveCut)
      crossQuadGrid[i] = q
      if (q === 4) crossCounts.bottleneck += 1
      else if (q === 3) crossCounts.bufferClock += 1
      else if (q === 2) crossCounts.lvtOnly += 1
      else crossCounts.normal += 1
    }

    if (focusBucket === 'all') {
      if (powerLoadBins[i] + 1e-6 >= hotspotCut) hotspotBins += 1
    } else if (focusBucket === 'lvt_x_drive') {
      if (crossQuadGrid && crossQuadGrid[i] === 4) hotspotBins += 1
    } else if (focusBucket === 'delta') {
      const cutD = minPct > 0 ? minPct : focusMeta.defaultHotspotPct
      if (deltaD4Bins && deltaD4Bins[i] >= cutD) hotspotBins += 1
    } else if (focusBucket === 'mean') {
      const cutX = (minPct > 0 ? minPct : focusMeta.defaultHotspotPct) / 10
      if (meanXBins[i] + 1e-4 >= cutX) hotspotBins += 1
    } else {
      const val = focusBucket === 'sub1x' ? sv : focusBucket === 'd1_d3' ? mv : focusBucket === 'd8_plus' ? d8PlusBins[i] : hv
      if (val + 1e-6 >= hotspotCut) hotspotBins += 1
    }
  }

  // Step 5: Render high-res masked PNG overlay (up to 2048px native!)
  let dataUrl: string | null = null
  if (driveRasterField) {
    const {
      rw: drw, rh: drh, pDieX0, pDieY0, pDieW, pDieH,
      totOcc, effDenom, sub1x: chSub, d1d3: chMid, d4Plus: chD4, d8Plus: chD8,
      lvtNum, lvtDen, cmpD4Frac, cmpRw, cmpRh, cmpX0, cmpY0, cmpW, cmpH, pixelUm,
    } = driveRasterField
    const satW = drw + 1
    const buildFloatSat = (src: Float32Array, clampOne: boolean): Float64Array => {
      const sat = new Float64Array(satW * (drh + 1))
      for (let ry = 0; ry < drh; ry++) {
        let acc = 0
        const srcRow = ry * drw
        const curRow = (ry + 1) * satW
        const prevRow = ry * satW
        for (let rx = 0; rx < drw; rx++) {
          const v = src[srcRow + rx]
          acc += clampOne ? (v > 1 ? 1 : v) : v
          sat[curRow + rx + 1] = sat[prevRow + rx + 1] + acc
        }
      }
      return sat
    }
    const satOcc = buildFloatSat(totOcc, true)
    const { halfW: occHalfW, halfH: occHalfH } = computePhysicalSatHalfPx(pDieW, pDieH, drw, drh, 24)
    const ratioHalfPx = pixelUm < 8.0 ? Math.min(3, Math.max(1, Math.floor(4.5 / Math.max(0.25, pixelUm)))) : 0
    const satDen = ratioHalfPx > 0 ? buildFloatSat(effDenom, false) : null
    const satSub = ratioHalfPx > 0 ? buildFloatSat(chSub, false) : null
    const satMid = ratioHalfPx > 0 ? buildFloatSat(chMid, false) : null
    const satD4 = ratioHalfPx > 0 ? buildFloatSat(chD4, false) : null
    const satD8 = (ratioHalfPx > 0 && hasD8Data) ? buildFloatSat(chD8, false) : null
    const satLvtN = (ratioHalfPx > 0 && lvtNum) ? buildFloatSat(lvtNum, false) : null
    const satLvtD = (ratioHalfPx > 0 && lvtDen) ? buildFloatSat(lvtDen, false) : null

    dataUrl = rasterizeMaskedDieToDataUrl(
      { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw: drw, rh: drh, maskBuf: totOcc },
      (rx, ry, nx, ny, wx, wy, cov, cellCov) => {
        let localUtil: number
        if (occHalfW === 0 && occHalfH === 0) {
          localUtil = Math.min(1, cov)
        } else {
          const oy0 = Math.max(0, ry - occHalfH)
          const oy1 = Math.min(drh - 1, ry + occHalfH)
          const ox0 = Math.max(0, rx - occHalfW)
          const ox1 = Math.min(drw - 1, rx + occHalfW)
          const sumO = satOcc[(oy1 + 1) * satW + ox1 + 1] - satOcc[oy0 * satW + ox1 + 1] - satOcc[(oy1 + 1) * satW + ox0] + satOcc[oy0 * satW + ox0]
          localUtil = Math.min(1, sumO / ((ox1 - ox0 + 1) * (oy1 - oy0 + 1)))
        }

        let sv = 0, mv = 0, hv = 0, d8v = 0
        let lv: number | null = null
        if (ratioHalfPx > 0 && satDen && satSub && satMid && satD4) {
          const sy0 = Math.max(0, ry - ratioHalfPx)
          const sy1 = Math.min(drh - 1, ry + ratioHalfPx)
          const sx0 = Math.max(0, rx - ratioHalfPx)
          const sx1 = Math.min(drw - 1, rx + ratioHalfPx)
          const c11 = (sy1 + 1) * satW + sx1 + 1
          const c01 = sy0 * satW + sx1 + 1
          const c10 = (sy1 + 1) * satW + sx0
          const c00 = sy0 * satW + sx0
          const den = satDen[c11] - satDen[c01] - satDen[c10] + satDen[c00]
          if (den <= 1e-6) return null
          const inv = 1 / den
          sv = Math.max(0, Math.min(1, (satSub[c11] - satSub[c01] - satSub[c10] + satSub[c00]) * inv))
          mv = Math.max(0, Math.min(1, (satMid[c11] - satMid[c01] - satMid[c10] + satMid[c00]) * inv))
          hv = Math.max(0, Math.min(1, (satD4[c11] - satD4[c01] - satD4[c10] + satD4[c00]) * inv))
          d8v = satD8 ? Math.max(0, Math.min(hv, (satD8[c11] - satD8[c01] - satD8[c10] + satD8[c00]) * inv)) : 0
          if (satLvtN && satLvtD) {
            const ld = satLvtD[c11] - satLvtD[c01] - satLvtD[c10] + satLvtD[c00]
            lv = ld > 1e-6 ? Math.max(0, Math.min(1, (satLvtN[c11] - satLvtN[c01] - satLvtN[c10] + satLvtN[c00]) / ld)) : 0
          }
        } else {
          const ri = ry * drw + rx
          const den = effDenom[ri]
          if (den <= 1e-6) return null
          const inv = 1 / den
          sv = Math.max(0, Math.min(1, chSub[ri] * inv))
          mv = Math.max(0, Math.min(1, chMid[ri] * inv))
          hv = Math.max(0, Math.min(1, chD4[ri] * inv))
          d8v = hasD8Data ? Math.max(0, Math.min(hv, chD8[ri] * inv)) : 0
          if (lvtNum && lvtDen) {
            lv = lvtDen[ri] > 1e-6 ? Math.max(0, Math.min(1, lvtNum[ri] / lvtDen[ri])) : 0
          }
        }
        if (lv === null) {
          const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
          const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
          lv = hasDefLvt
            ? Math.min(1, sampleCoarseBilinear(rawVtLvt, g, nx, ny, coarseDensityRef, 100) + sampleCoarseBilinear(rawVtLvtLlp, g, nx, ny, coarseDensityRef, 100))
            : (lvtBins ? lvtBins[by * cols + bx] : null)
        }
        let dd: number | null = null
        if (hasDeltaData) {
          if (cmpD4Frac) {
            const crx = Math.max(0, Math.min(cmpRw - 1, Math.floor(((wx - cmpX0) / cmpW) * cmpRw)))
            const cry = Math.max(0, Math.min(cmpRh - 1, Math.floor(((wy - cmpY0) / cmpH) * cmpRh)))
            dd = (hv - cmpD4Frac[cry * cmpRw + crx]) * 100
          } else if (cmpRawD4) {
            dd = (hv - sampleCoarseBilinear(cmpRawD4, cg, nx, ny, cmpDensityRef, 100)) * 100
          }
        }
        const mx = estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)
        return mapDrivePixelToRgba(sv, mv, hv, d8v, mx, lv, dd, localUtil, cellCov, focusBucket, minPct, scale)
      },
    )
  } else if (hasDefDriveGrid && cellPackRaster) {
    const { buf, rw, rh, x0: pDieX0, y0: pDieY0, w: pDieW, h: pDieH } = cellPackRaster
    const satW = rw + 1
    const satOcc = new Float64Array(satW * (rh + 1))
    for (let ry = 0; ry < rh; ry++) {
      let acc = 0
      const srcRow = ry * rw
      const curRow = (ry + 1) * satW
      const prevRow = ry * satW
      for (let rx = 0; rx < rw; rx++) {
        const v = buf[srcRow + rx]
        acc += v > 1 ? 1 : v
        satOcc[curRow + rx + 1] = satOcc[prevRow + rx + 1] + acc
      }
    }
    const { halfW: occHalfW, halfH: occHalfH } = computePhysicalSatHalfPx(pDieW, pDieH, rw, rh, 24)
    dataUrl = rasterizeMaskedDieToDataUrl(
      { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: buf },
      (rx, ry, nx, ny, _wx, _wy, cov, cellCov) => {
        let sv = sampleCoarseBilinear(rawSub1x, g, nx, ny, coarseDensityRef, 100)
        let mv = sampleCoarseBilinear(rawD1d3, g, nx, ny, coarseDensityRef, 100)
        const hv = Math.max(0, Math.min(1, sampleCoarseBilinear(rawD4Plus, g, nx, ny, coarseDensityRef, 100)))
        if (useLogicOnly && rawD4All) {
          const nonH = sv + mv
          const rem = Math.max(0, 1 - hv)
          if (nonH > 1e-4) {
            const k = rem / nonH
            sv *= k
            mv *= k
          }
        }
        const d8v = hasD8Data ? Math.min(hv, Math.max(0, sampleCoarseBilinear(rawD8Plus, g, nx, ny, coarseDensityRef, 100))) : 0
        const rawMx = hasExactMeanX ? sampleCoarseBilinear(rawMeanX10, g, nx, ny, coarseDensityRef, 10) : 0
        const mx = rawMx > 0.1 ? rawMx : estimateMeanXFromFractions(sv, mv, hv, hasD8Data ? d8v : null)
        let localUtil: number
        if (occHalfW === 0 && occHalfH === 0) {
          localUtil = Math.min(1, cov)
        } else {
          const oy0 = Math.max(0, ry - occHalfH)
          const oy1 = Math.min(rh - 1, ry + occHalfH)
          const ox0 = Math.max(0, rx - occHalfW)
          const ox1 = Math.min(rw - 1, rx + occHalfW)
          const sumO = satOcc[(oy1 + 1) * satW + ox1 + 1] - satOcc[oy0 * satW + ox1 + 1] - satOcc[(oy1 + 1) * satW + ox0] + satOcc[oy0 * satW + ox0]
          localUtil = Math.min(1, sumO / ((ox1 - ox0 + 1) * (oy1 - oy0 + 1)))
        }
        const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
        const bi = by * cols + bx
        const lv = hasDefLvt
          ? Math.min(1, sampleCoarseBilinear(rawVtLvt, g, nx, ny, coarseDensityRef, 100) + sampleCoarseBilinear(rawVtLvtLlp, g, nx, ny, coarseDensityRef, 100))
          : (lvtBins ? lvtBins[bi] : null)
        const dd = hasDeltaData && cmpRawD4
          ? (hv - sampleCoarseBilinear(cmpRawD4, cg, nx, ny, cmpDensityRef, 100)) * 100
          : null
        return mapDrivePixelToRgba(sv, mv, hv, d8v, mx, lv, dd, localUtil, cellCov, focusBucket, minPct, scale)
      },
    )
  } else if (csvHighRes) {
    const { rw, rh, pDieX0, pDieY0, pDieW, pDieH, totBuf, satW, satTot, satS, satM, satH, satD8, satX, halfW, halfH } = csvHighRes
    dataUrl = rasterizeMaskedDieToDataUrl(
      { dieX0: x0, dieY0: y0, dieW: dw, dieH: dh, pDieX0, pDieY0, pDieW, pDieH, rw, rh, maskBuf: totBuf },
      (rx, ry, nx, ny, _wx, _wy, _cov, cellCov) => {
        const sy0 = Math.max(0, ry - halfH)
        const sy1 = Math.min(rh - 1, ry + halfH)
        const satRow0 = sy0 * satW
        const satRow1 = (sy1 + 1) * satW
        const sx0 = Math.max(0, rx - halfW)
        const sx1 = Math.min(rw - 1, rx + halfW)
        const sumT = satTot[satRow1 + sx1 + 1] - satTot[satRow0 + sx1 + 1] - satTot[satRow1 + sx0] + satTot[satRow0 + sx0]
        if (sumT <= 1e-6) return null
        const invT = 1 / sumT
        const sv = Math.max(0, Math.min(1, (satS[satRow1 + sx1 + 1] - satS[satRow0 + sx1 + 1] - satS[satRow1 + sx0] + satS[satRow0 + sx0]) * invT))
        const mv = Math.max(0, Math.min(1, (satM[satRow1 + sx1 + 1] - satM[satRow0 + sx1 + 1] - satM[satRow1 + sx0] + satM[satRow0 + sx0]) * invT))
        const hv = Math.max(0, Math.min(1, (satH[satRow1 + sx1 + 1] - satH[satRow0 + sx1 + 1] - satH[satRow1 + sx0] + satH[satRow0 + sx0]) * invT))
        const d8v = Math.max(0, Math.min(hv, (satD8[satRow1 + sx1 + 1] - satD8[satRow0 + sx1 + 1] - satD8[satRow1 + sx0] + satD8[satRow0 + sx0]) * invT))
        const mx = Math.max(0.5, Math.min(32, (satX[satRow1 + sx1 + 1] - satX[satRow0 + sx1 + 1] - satX[satRow1 + sx0] + satX[satRow0 + sx0]) * invT))
        const localUtil = Math.min(1, sumT / ((sx1 - sx0 + 1) * (sy1 - sy0 + 1)))
        const by = Math.max(0, Math.min(rows - 1, Math.floor(ny * rows)))
        const bx = Math.max(0, Math.min(cols - 1, Math.floor(nx * cols)))
        const bi = by * cols + bx
        const lv = lvtBins ? lvtBins[bi] : null
        return mapDrivePixelToRgba(sv, mv, hv, d8v, mx, lv, null, localUtil, cellCov, focusBucket, minPct, scale)
      },
    )
  } else {
    dataUrl = rasterizeUpsampledCoarseToDataUrl(cols, rows, (nx, ny, _bx, _by, bi) => {
      if (hasDefDriveGrid) {
        const nearX = Math.max(0, Math.min(g - 1, Math.floor(nx * g)))
        const nearY = Math.max(0, Math.min(g - 1, Math.floor(ny * g)))
        const ti = nearY * g + nearX
        const nearDens = hasCoarseDensity ? (Number(scene.density_grid[ti]) || 0) / 100 : 1
        const nearSum = ((Number(rawSub1x?.[ti]) || 0) + (Number(rawD1d3?.[ti]) || 0) + (Number(rawD4Plus?.[ti]) || 0)) / 100
        if (nearDens < 0.03 && nearSum < 0.01) return null
      }
      return mapDrivePixelToRgba(
        sub1xBins[bi],
        d1d3Bins[bi],
        d4PlusBins[bi],
        d8PlusBins[bi],
        meanXBins[bi],
        lvtBins ? lvtBins[bi] : null,
        deltaD4Bins ? deltaD4Bins[bi] : null,
        utilGrid[bi],
        1.0,
        focusBucket,
        minPct,
        scale,
      )
    })
  }
  if (!dataUrl) return null

  // Step 6: Per-module Drive × Power × LVT rankings & module Power lookup
  const moduleRankings = computeDriveModuleRankings(
    scene,
    metrics,
    focusBucket,
    sub1xBins,
    d1d3Bins,
    d4PlusBins,
    hasD8Data ? d8PlusBins : null,
    meanXBins,
    cols,
    rows,
    helpers.parseFinitePct,
    {
      lvtBins,
      ppaContext: opts.ppaContext ?? null,
      vtTargetLvtPct: opts.vtTargetLvtPct,
    },
  )

  const totalPowerMw = parsePositiveNum(metrics?.root?.power?.total_mw)
  const internalMw = parsePositiveNum(metrics?.root?.power?.internal_mw) ?? 0
  const switchingMw = parsePositiveNum(metrics?.root?.power?.switching_mw) ?? 0
  const leakagePowerMw = parsePositiveNum(metrics?.root?.power?.leakage_mw)
  const dynamicPowerMw = (internalMw + switchingMw) > 0
    ? Math.round((internalMw + switchingMw) * 100) / 100
    : (totalPowerMw !== null && leakagePowerMw !== null ? Math.max(0, Math.round((totalPowerMw - leakagePowerMw) * 100) / 100) : null)
  const hasPowerData = Boolean(totalPowerMw !== null || moduleRankings.some(m => m.powerMw !== null))

  const modulePowerByPath: Record<string, { mw: number; sharePct: number | null }> = {}
  if (metrics?.instances?.length) {
    const pwrIdx = helpers.buildCsvHierarchyIndex(
      metrics,
      inst => {
        const mw = parsePositiveNum(inst.power?.total_mw) ?? parsePositiveNum(inst.power?.logic_mw)
        return mw !== null ? Math.round(mw * 100) / 100 : null
      },
      null,
      modulePaths,
      scene.design_name,
    )
    for (const p of modulePaths) {
      const mw = pwrIdx.lookupStrict(p)
      if (mw !== null) {
        modulePowerByPath[p] = {
          mw,
          sharePct: totalPowerMw ? Math.round((mw / totalPowerMw) * 1000) / 10 : null,
        }
      }
    }
  }
  for (const m of moduleRankings) {
    if (m.powerMw !== null && !modulePowerByPath[m.path]) {
      modulePowerByPath[m.path] = { mw: m.powerMw, sharePct: m.powerSharePct }
    }
  }

  // Step 7: Extract real-density spatial hotspots Top-5
  const hotspots = sourceDetail === 'csv_root_uniform'
    ? []
    : extractDriveHotspots({
        scene, cols, rows, dieBbox: scene.die_bbox, binUmW, binUmH, focusBucket,
        sub1xBins, d1d3Bins, d4PlusBins,
        d8PlusBins: hasD8Data ? d8PlusBins : null,
        d4AreaDensityBins,
        powerLoadBins,
        meanXBins,
        lvtBins,
        deltaD4Bins,
        crossQuadBins: crossQuadGrid ?? null,
        utilBins: binUtil,
        meanD4Plus, meanD8Plus, meanSub1x, meanD1d3, meanDriveX, meanPowerLoad, scale,
        moduleIndexGrid, modulePaths, moduleBinsByPath, modulePowerByPath,
      })

  const meanSub1xPct = Math.round(meanSub1x * 100)
  const meanD1d3Pct = Math.round(meanD1d3 * 100)
  const meanD4PlusPct = Math.round(meanD4Plus * 100)
  const meanD8PlusPct = hasD8Data ? Math.round(meanD8Plus * 1000) / 10 : null
  const peakSub1xPct = Math.round(peakSub1x * 100)
  const peakD1d3Pct = Math.round(peakD1d3 * 100)
  const peakD4PlusPct = Math.round(peakD4Plus * 100)
  const peakD8PlusPct = hasD8Data ? Math.round(peakD8Plus * 100) : null
  const meanD4AreaDensityPct = Math.round(meanD4AreaDensity * 1000) / 10
  const peakD4AreaDensityPct = Math.round(peakD4AreaDensity * 100)
  const meanPowerLoadPct = Math.round(meanPowerLoad * 1000) / 10
  const peakPowerLoadPct = Math.round(peakPowerLoad * 100)
  const meanDriveXRounded = Math.round(meanDriveX * 100) / 100
  const peakDriveXRounded = Math.round(peakMeanX * 10) / 10
  const meanLvtPct = hasLvtData ? Math.round(meanLvt * 100) : null
  const meanDeltaD4Pct = deltaWeight > 0 ? Math.round((sumDeltaD4 / deltaWeight) * 10) / 10 : null
  const maxIncDeltaD4Pct = deltaWeight > 0 ? Math.round(maxIncDelta) : null
  const maxDecDeltaD4Pct = deltaWeight > 0 ? Math.round(maxDecDelta) : null

  const impactSorted = sortDriveModuleRankings(moduleRankings, 'impact')
  const top3NonOverlapping: DriveModuleRanking[] = []
  for (const m of impactSorted) {
    if (top3NonOverlapping.length >= 3) break
    if (top3NonOverlapping.some(prev => m.path.startsWith(`${prev.path}/`) || prev.path.startsWith(`${m.path}/`))) continue
    top3NonOverlapping.push(m)
  }
  const top3D4SharePct = top3NonOverlapping.length > 0
    ? Math.min(100, Math.round(top3NonOverlapping.reduce((acc, m) => acc + m.d4SharePct, 0)))
    : null

  let summaryLine = i18n.t('뚜렷한 고구동 전력 밀집 구역 없음 (블록 전반 양호)')
  if (sourceDetail === 'csv_root_uniform') {
    summaryLine = i18n.t('공간 분포 없음 — 블록 전체 평균만 표시 중')
  } else if (focusBucket === 'delta') {
    summaryLine = (maxIncDeltaD4Pct ?? 0) >= 5
      ? i18n.t('이전 대비 D4+ 최대 +{{maxIncDeltaD4Pct}}%p 증가 · 핫스팟 {{count}}곳', { maxIncDeltaD4Pct, count: hotspots.length })
      : i18n.t('이전 대비 뚜렷한 고구동 급증 구역 없음')
  } else if (focusBucket === 'lvt_x_drive') {
    summaryLine = crossCounts.bottleneck > 0
      ? i18n.t('동적+누설 이중병목 {{bottleneck}} bin · 버퍼/클럭 {{bufferClock}} bin', { bottleneck: crossCounts.bottleneck, bufferClock: crossCounts.bufferClock })
      : i18n.t('고LVT + 고Drive 이중병목 구역 없음')
  } else if (hasClockSplit && !useLogicOnly && clockD4ImpactPct !== null && clockD4ImpactPct >= 4) {
    summaryLine = i18n.t('전체 D4+ {{meanAllD4PlusPct}}% 중 Clock 영향 ~{{clockD4ImpactPct}}%p (Logic {{meanLogicD4PlusPct}}%)', { meanAllD4PlusPct, clockD4ImpactPct, meanLogicD4PlusPct })
  } else if (top3D4SharePct !== null && top3D4SharePct >= 35 && top3NonOverlapping[0]) {
    summaryLine = i18n.t('고구동 실면적의 {{top3D4SharePct}}%가 상위 {{count}}개 모듈에 집중 (1위 {{shortName}})', { top3D4SharePct, count: top3NonOverlapping.length, shortName: top3NonOverlapping[0].shortName })
  } else if (hotspots.length > 0) {
    const h0 = hotspots[0]
    summaryLine = i18n.t('1위 {{modulePath}} · {{scoreLabel}} (셀 {{cellUtilPct}}% × D4+ {{d4PlusPct}}%)', { modulePath: h0.modulePath ? shortModuleName(h0.modulePath) : i18n.t('구역'), scoreLabel: h0.scoreLabel, cellUtilPct: h0.cellUtilPct, d4PlusPct: h0.d4PlusPct })
  }

  const { dynamicTicks, meanMarkerPct } = buildDynamicTicksAndMeanMarker(
    focusBucket,
    scale,
    meanSub1x,
    meanD1d3,
    meanD4Plus,
    meanD8Plus,
    meanDriveX,
    meanPowerLoad,
  )

  const activeGrid = focusBucket === 'all'
    ? powerLoadBins
    : focusBucket === 'sub1x'
      ? sub1xBins
      : focusBucket === 'd1_d3'
        ? d1d3Bins
        : focusBucket === 'd8_plus'
          ? d8PlusBins
          : d4PlusBins
  const activePeakPct = focusBucket === 'all'
    ? peakD4AreaDensityPct
    : focusBucket === 'sub1x'
      ? peakSub1xPct
      : focusBucket === 'd1_d3'
        ? peakD1d3Pct
        : focusBucket === 'd8_plus'
          ? (peakD8PlusPct ?? 0)
          : focusBucket === 'delta'
            ? (maxIncDeltaD4Pct ?? 0)
            : focusBucket === 'lvt_x_drive'
              ? crossCounts.bottleneck
              : peakD4PlusPct
  const activeMeanPct = focusBucket === 'all'
    ? Math.round(meanD4AreaDensityPct)
    : focusBucket === 'sub1x'
      ? meanSub1xPct
      : focusBucket === 'd1_d3'
        ? meanD1d3Pct
        : focusBucket === 'd8_plus'
          ? Math.round(meanD8Plus * 100)
          : meanD4PlusPct

  return {
    mode: 'drive_strength',
    dataUrl,
    cols,
    rows,
    grid: activeGrid,
    binUmW,
    binUmH,
    peakPct: activePeakPct,
    meanPct: activeMeanPct,
    hotspotBins,
    source,
    driveBreakdown: {
      sub1xGrid: sub1xBins,
      d1d3Grid: d1d3Bins,
      d4PlusGrid: d4PlusBins,
      ...(hasD8Data ? { d8PlusGrid: d8PlusBins } : {}),
      utilGrid,
      d4AreaDensityGrid: d4AreaDensityBins,
      powerLoadGrid: powerLoadBins,
      meanXGrid: meanXBins,
      ...(lvtBins ? { lvtGrid: lvtBins } : {}),
      ...(deltaD4Bins ? { deltaD4Grid: deltaD4Bins } : {}),
      ...(crossQuadGrid ? { crossQuadGrid } : {}),
      meanSub1xPct,
      meanD1d3Pct,
      meanD4PlusPct,
      meanD8PlusPct,
      meanAllD4PlusPct,
      meanLogicD4PlusPct,
      clockD4ImpactPct,
      meanPowerLoadPct,
      peakPowerLoadPct,
      meanD4AreaDensityPct,
      peakD4AreaDensityPct,
      peakSub1xPct,
      peakD1d3Pct,
      peakD4PlusPct,
      peakD8PlusPct,
      meanDriveX: meanDriveXRounded,
      peakDriveX: peakDriveXRounded,
      meanLvtPct,
      lvtCrossCutPct: hasLvtData ? Math.round(scale.lvtCut * 100) : null,
      driveCrossCutPct: Math.round(scale.driveCut * 100),
      crossCounts,
      meanDeltaD4Pct,
      maxIncDeltaD4Pct,
      maxDecDeltaD4Pct,
      totalPowerMw: totalPowerMw !== null ? Math.round(totalPowerMw * 100) / 100 : null,
      dynamicPowerMw,
      leakagePowerMw: leakagePowerMw !== null ? Math.round(leakagePowerMw * 100) / 100 : null,
      top3D4SharePct,
      summaryLine,
      focusBucket,
      minPct,
      relativeScale,
      excludeClock: useLogicOnly,
      hasD8Data,
      hasExactMeanX,
      hasClockSplit,
      hasLvtData,
      hasDeltaData,
      hasPowerData,
      sourceDetail,
      ...(driveRasterPixelUm !== undefined ? { driveRasterPixelUm } : {}),
      activeScaleLo: focusBucket === 'all' ? scale.powerFloor : focusBucket === 'mean' ? scale.meanLowX : scale.singleLow,
      activeScaleHi: focusBucket === 'all' ? scale.powerCeiling : focusBucket === 'mean' ? scale.meanHighX : scale.singleHigh,
      dynamicTicks,
      meanMarkerPct,
      hotspots,
      moduleRankings,
      moduleIndexGrid,
      modulePaths,
      moduleBinsByPath,
      modulePowerByPath,
    },
  }
}

export function sampleDriveDetailAtUm(
  map: ComputedDensityMap | null,
  dieBbox: [number, number, number, number],
  xUm: number,
  yUm: number,
): DriveHoverDetail | null {
  const drv = map?.driveBreakdown
  if (!map || !drv) return null
  const [x0, y0, x1, y1] = dieBbox
  if (xUm < x0 || xUm > x1 || yUm < y0 || yUm > y1) return null
  const bx = Math.max(0, Math.min(map.cols - 1, Math.floor(((xUm - x0) / Math.max(1e-6, x1 - x0)) * map.cols)))
  const by = Math.max(0, Math.min(map.rows - 1, Math.floor(((yUm - y0) / Math.max(1e-6, y1 - y0)) * map.rows)))
  const bi = by * map.cols + bx
  const sv = drv.sub1xGrid[bi]
  const mv = drv.d1d3Grid[bi]
  const hv = drv.d4PlusGrid[bi]
  if (sv + mv + hv <= 0.005) return null

  const sub1x = Math.round(sv * 100)
  const d1d3 = Math.round(mv * 100)
  const d4Plus = Math.round(hv * 100)
  const d8Plus = drv.d8PlusGrid ? Math.min(d4Plus, Math.round(drv.d8PlusGrid[bi] * 100)) : null
  const d4ToD7 = d8Plus !== null ? Math.max(0, d4Plus - d8Plus) : d4Plus
  const cellUtilPct = Math.round((drv.utilGrid?.[bi] ?? 1) * 100)
  const d4AreaDensityPct = Math.round((drv.d4AreaDensityGrid?.[bi] ?? hv) * 100)
  const powerLoadPct = Math.round((drv.powerLoadGrid?.[bi] ?? hv) * 100)
  const meanX = Math.round(drv.meanXGrid[bi] * 10) / 10
  const deltaFromMeanPct = d4Plus - drv.meanD4PlusPct
  const ratioToMean = Math.round((d4Plus / Math.max(1, drv.meanD4PlusPct)) * 10) / 10
  const lvtPct = drv.lvtGrid ? Math.round(drv.lvtGrid[bi] * 100) : null
  const crossQuadrant = (drv.crossQuadGrid ? drv.crossQuadGrid[bi] : 0) as 0 | 1 | 2 | 3 | 4
  const deltaD4Pct = drv.deltaD4Grid ? Math.round(drv.deltaD4Grid[bi]) : null
  const mIdx = drv.moduleIndexGrid[bi]
  const modulePath = mIdx >= 0 ? drv.modulePaths[mIdx] : null
  const moduleTopBins = modulePath ? (drv.moduleBinsByPath[modulePath] || []) : []
  const modPwr = modulePath ? drv.modulePowerByPath[modulePath] : undefined
  const modulePowerMw = modPwr ? modPwr.mw : null
  const modulePowerSharePct = modPwr ? modPwr.sharePct : null

  let reasonLabel = i18n.t('표준 저전력 구동 구간')
  let actionHint = i18n.t('특이 고구동 밀집 없음')
  if (drv.sourceDetail === 'csv_root_uniform') {
    reasonLabel = i18n.t('블록 전체 평균 표시 중 (공간 분포 없음)')
    actionHint = i18n.t('DEF Drive 재추출 또는 계층 CSV 연결 시 구역별 전력 밀도 표시')
  } else if (cellUtilPct < 15 && d4Plus >= 20) {
    reasonLabel = i18n.t('저밀도 채널 (셀 {{cellUtilPct}}% · D4+ 비율만 높음)', { cellUtilPct })
    actionHint = i18n.t('실제 고구동 실면적은 작음 — 장거리 버퍼 통과 구간 추정')
  } else if (crossQuadrant === 4) {
    reasonLabel = i18n.t('동적+누설 이중병목 (고LVT + 고Drive)')
    actionHint = i18n.t('타이밍·전력 동시 집중 — 배치 거리 단축 및 셀 분산 검토')
  } else if (d8Plus !== null && d8Plus >= 8 && cellUtilPct >= 20) {
    reasonLabel = i18n.t('초고구동 IR·전력 집중 (D8+ {{d8Plus}}% · 셀 {{cellUtilPct}}%)', { d8Plus, cellUtilPct })
    actionHint = i18n.t('피크 전류 집중 구역 — PG/IR 및 고팬아웃 버퍼링 점검')
  } else if (d4AreaDensityPct >= 18) {
    reasonLabel = i18n.t('고구동 전력 밀집 (실밀도 {{d4AreaDensityPct}}% = 셀 {{cellUtilPct}}% × D4+ {{d4Plus}}%)', { d4AreaDensityPct, cellUtilPct, d4Plus })
    actionHint = i18n.t('단위 면적당 고구동 셀 밀집 — 다운사이징·전력망 최우선 점검')
  } else if (crossQuadrant === 3) {
    reasonLabel = i18n.t('장거리 버퍼 · 클럭 스파인 (저LVT + 고Drive)')
    actionHint = i18n.t('Clock 제외 토글로 순수 로직 버퍼 여부 확인')
  } else if (crossQuadrant === 2) {
    reasonLabel = i18n.t('LVT 누설 우세 (고LVT + 저Drive)')
    actionHint = i18n.t('Drive보다 누설(LVT) 비중이 큰 구역')
  } else if (sub1x >= 20) {
    reasonLabel = i18n.t('저구동(Sub-1x) 저전력 구간')
    actionHint = i18n.t('전력 부담 낮음 — Slew/Transition 여유만 확인')
  }

  return {
    sub1x,
    d1d3,
    d4Plus,
    d4ToD7,
    d8Plus,
    cellUtilPct,
    d4AreaDensityPct,
    powerLoadPct,
    meanX,
    deltaFromMeanPct,
    ratioToMean,
    lvtPct,
    crossQuadrant,
    deltaD4Pct,
    modulePath,
    modulePowerMw,
    modulePowerSharePct,
    moduleTopBins,
    reasonLabel,
    actionHint,
    xUm,
    yUm,
  }
}
