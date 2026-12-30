/**
 * Multi-stage WebGL2 draw executors for `CellPlacementRenderer` (`../cellGl.ts`):
 *  - Spatial tile-culled multi-draw / slice-VAO instanced batch submission (`drawBatchVisible`)
 *  - Live GPU viewport-resolution heatmap & deep per-cell attribute shaders (`executeGpuLiveHeatmapDraw`)
 *  - Legacy `DAFPCELL` v3 zoom-in per-cell Vth coloring (`executeVtColorCellsDraw`)
 *  - Module highlight, background outline, direct rect+border, and R16F occupancy+composite overlays
 *    (`executeHighlightAndOutlineDraws`)
 */

import type { CellPackStore, ChunkBlockMeta } from '../cellPack'
import type { CellNamePackStore } from '../cellNamePack'
import type {
  CellGpuHeatmapKind,
  CellHeatmapGpuOverlay,
  CellHighlightLayer,
  CellOutlineBackground,
  CellVtColorOverlay,
} from '../cellGl'
import { hexToRgbTuple } from '../glUtils'
import type { CellGlPrograms } from './cellGlShaders'

export const BATCH_STRIDE_BYTES = 20 // 4x float32 rect + 1x uint32 meta
export const BATCH_STRIDE_WORDS = 5

export interface WebGLMultiDrawInstancedBaseVertexBaseInstance {
  multiDrawArraysInstancedBaseInstanceWEBGL(
    mode: GLenum,
    firstsList: Int32Array,
    firstsOffset: GLuint,
    countsList: Int32Array,
    countsOffset: GLuint,
    instanceCountsList: Int32Array,
    instanceCountsOffset: GLuint,
    baseInstancesList: Uint32Array,
    baseInstancesOffset: GLuint,
    drawcount: GLsizei,
  ): void
}

export interface GpuCellBatch {
  vao: WebGLVertexArrayObject
  buf: WebGLBuffer
  count: number
  bytes: number
  builtVpCells: number
  builtVpChunks: number
  anchorX: number
  anchorY: number
  overscanBox: [number, number, number, number]
  builtVbSpan: number
  kindMask: number
  requireAttrs: boolean
  nodeIdsRef: readonly number[]
  nodeIdsCopy: Int32Array
  chunkDecodeRev: number
  builtAtMs: number
  missingChunks: ChunkBlockMeta[]
  hasMissing: boolean
  /** Deep-module batch cache fields (`DAFPNAME` on-demand paths). */
  deepSignature?: string
  deepRev?: number
  deepExactMode?: boolean
  /** O(1) spatial tile index coalescing per-(node, cx, cy) chunks into the gx×gy grid. */
  useTileGrid: boolean
  tileGridW: number
  tileGridH: number
  tileOriginX: number
  tileOriginY: number
  tileStepX: number
  tileStepY: number
  tileNegSpillX: number
  tilePosSpillX: number
  tileNegSpillY: number
  tilePosSpillY: number
  tileStarts: Int32Array
  tileCounts: Int32Array
  tileBounds: Float32Array
  nonEmptyTiles: number
  singleTileIdx: number
  /** Fallback per-chunk span list when tile grid is unavailable. */
  chunkSpanBounds: Float32Array
  chunkSpanStarts: Int32Array
  chunkSpanCounts: Int32Array
  chunkSpanLen: number
}

export interface CellBatchResolveOptions {
  cacheKey: string
  nodeIds: readonly number[]
  vx0: number
  vy0: number
  vx1: number
  vy1: number
  vbW: number
  vbH: number
  maxCells: number
  maxChunks: number
  kindMask: number
  requireAttrs: boolean
  deferChunkFetch: boolean
  onDataReady: () => void
  onDeferred: () => void
}

export interface DeepCellBatchResolveOptions {
  cacheKey: string
  deepPaths: readonly string[]
  vx0: number
  vy0: number
  vx1: number
  vy1: number
  avgCellHeightCssPx: number
  kindMask: number
  deferChunkFetch: boolean
  onDataReady: () => void
  onDeferred: () => void
}

export interface ResolvedCellBatch {
  batch: GpuCellBatch
  vpHasMissing: boolean
  estimatedCells: number
  estimatedChunks: number
}

export interface CellGlMultiDrawState {
  mdFirsts: Int32Array
  mdCounts: Int32Array
  mdInstCounts: Int32Array
  mdBaseInsts: Uint32Array
  drawRunStarts: number[]
  drawRunCounts: number[]
}

export function createCellGlMultiDrawState(): CellGlMultiDrawState {
  return {
    mdFirsts: new Int32Array(256),
    mdCounts: new Int32Array(256).fill(4),
    mdInstCounts: new Int32Array(256),
    mdBaseInsts: new Uint32Array(256),
    drawRunStarts: [],
    drawRunCounts: [],
  }
}

function ensureMultiDrawCapacity(state: CellGlMultiDrawState, runLen: number): void {
  if (runLen <= state.mdFirsts.length) return
  let cap = state.mdFirsts.length
  while (cap < runLen) cap <<= 1
  state.mdFirsts = new Int32Array(cap)
  state.mdCounts = new Int32Array(cap).fill(4)
  state.mdInstCounts = new Int32Array(cap)
  state.mdBaseInsts = new Uint32Array(cap)
}

export interface CellGlPassContext {
  gl: WebGL2RenderingContext
  progs: CellGlPrograms
  emptyVao: WebGLVertexArrayObject | null
  chunkSliceVao: WebGLVertexArrayObject | null
  multiDrawInstancedExt: WebGLMultiDrawInstancedBaseVertexBaseInstance | null
  multiDrawState: CellGlMultiDrawState
  rawFbo: WebGLFramebuffer | null
  rawTex: WebGLTexture | null
  accumFbo: WebGLFramebuffer | null
  accumTex: WebGLTexture | null
  blurFbo: WebGLFramebuffer | null
  blurTex: WebGLTexture | null
  getRgbaTargets: () => {
    rgbaRawFbo: WebGLFramebuffer | null
    rgbaRawTex: WebGLTexture | null
    rgbaBlurFbo: WebGLFramebuffer | null
    rgbaBlurTex: WebGLTexture | null
    rgbaAccumFbo: WebGLFramebuffer | null
    rgbaAccumTex: WebGLTexture | null
  }
  ensureAccumTarget: () => void
  ensureRgbaAccumTarget: () => boolean
  avgCellHeightUm: number
  resolveCellBatch: (opts: CellBatchResolveOptions) => ResolvedCellBatch | null
  resolveDeepCellBatch: (nameStore: CellNamePackStore, opts: DeepCellBatchResolveOptions) => ResolvedCellBatch | null
}

export interface CellGlCameraMetrics {
  fbW: number
  fbH: number
  width: number
  height: number
  dpr: number
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  vx0: number
  vy0: number
  vx1: number
  vy1: number
  k: number
  zoomVal: number
  camScaleX: number
  camScaleY: number
  invFbW2: number
  invFbH2: number
  dieWUm: number
  dieHUm: number
  avgCellHeightCssPx: number
}

/**
 * Compute chip-size-adaptive zoom blur for cell-chunk draws.
 *
 * - L0 coverage rasters are NEVER blurred (they already merge cells into area-averaged texels;
 *   blurring on top smears module footprints and dilutes small/sparse instances into fog).
 * - Sub-pixel chunks on large dies (`avgCellHeightCssPx < 0.35`, 3+ cell rows per CSS px) also
 *   have no visible row gaps to bridge and render crisp with perceptual visibility boost instead.
 * - Only in the narrow sub-row transition band (`~0.3..1.6 CSS px`, `zoom < 3.0`) does a tight
 *   `<= 1.15 CSS px` Gaussian bridge connect narrow inter-row gaps.
 */
export function computeZoomBlur(
  avgCellHeightCssPx: number,
  zoom: number,
  stageMinPx: number,
  blurStrength: number,
): { blurT: number; sigmaCssPx: number; blurMix: number; softEdge: number } {
  const strength = Math.max(0, Math.min(2, blurStrength))
  if (strength <= 0.01) return { blurT: 0, sigmaCssPx: 0, blurMix: 0, softEdge: 0 }
  const zoomT = Math.max(0, Math.min(1, (3.0 - zoom) / 2.0))
  const upperT = Math.max(0, Math.min(1, (1.6 - avgCellHeightCssPx) / 1.1))
  const lowerT = Math.max(0, Math.min(1, (avgCellHeightCssPx - 0.25) / 0.45))
  const t = zoomT * upperT * lowerT
  if (t <= 0.03) return { blurT: 0, sigmaCssPx: 0, blurMix: 0, softEdge: 0 }
  const stageScale = Math.max(1.0, Math.min(1.4, stageMinPx / 900))
  const sigmaCssPx = 1.15 * stageScale * Math.pow(t, 1.05) * strength
  const blurMix = Math.min(0.85, t * Math.min(1.0, strength))
  const softEdge = Math.max(0, Math.min(0.35, (strength - 1.0) * 0.3))
  return { blurT: t, sigmaCssPx, blurMix, softEdge }
}

/**
 * Smoothly adapts highlight dilation & minimum cell pixel size to the layer's cell count
 * and screen density:
 *  - 0.0 for small/moderate/sparse modules (<= 8k cells) so they preserve full vivid punch.
 *  - Smoothly ramps to 1.0 for large high-cell-count modules (20k..100k+ cells) or dense
 *    multi-module frames on huge chips so gaps, macro cutouts, and routing channels stay sharp.
 */
export function computeLayerDenseFactor(
  layerCells: number,
  drawnCells: number,
  totalVividCells: number,
  viewportAreaCssPx: number,
): number {
  const effectiveCells = Math.max(layerCells, drawnCells)
  const cellT = effectiveCells <= 8_000
    ? 0
    : Math.min(1, Math.log2(effectiveCells / 8_000) / Math.log2(100_000 / 8_000))
  // Only apply multi-layer frame crowding to layers that are themselves non-small (>= 5k cells),
  // so small/sparse modules painted alongside a huge core still keep full crisp visibility!
  const nonSmallWeight = effectiveCells <= 5_000
    ? 0
    : Math.min(1, (effectiveCells - 5_000) / 10_000)
  const frameT = totalVividCells <= 30_000
    ? 0
    : Math.min(0.85, (Math.log2(totalVividCells / 30_000) / Math.log2(250_000 / 30_000)) * 0.85) * nonSmallWeight
  const packDensity = viewportAreaCssPx > 0 ? drawnCells / viewportAreaCssPx : 0
  const packT = packDensity <= 0.015
    ? 0
    : Math.min(1, (packDensity - 0.015) / 0.085) * nonSmallWeight
  return Math.max(cellT, frameT, packT)
}

export function sumLayerNodeCells(store: CellPackStore, nodeIds: readonly number[]): number {
  let total = 0
  for (let i = 0; i < nodeIds.length; i++) {
    const entry = store.treeById.get(nodeIds[i])
    if (entry) total += entry.node.cell_count
  }
  return total
}

/**
 * Draw only the VBO instance ranges belonging to tiles/chunks overlapping `[vx0..vx1, vy0..vy1]`.
 * Coalesced grid tiles let deep zoom index only 1-4 tiles in O(1) and merge adjacent row tiles
 * into 1-2 contiguous runs drawn via single-call `WEBGL_multi_draw_instanced_base_vertex_base_instance`
 * (or `chunkSliceVao` fallback) with ZERO CPU VBO rebuilds and ZERO uploads!
 */
export function drawBatchVisible(
  ctx: CellGlPassContext,
  batch: GpuCellBatch,
  vx0: number,
  vy0: number,
  vx1: number,
  vy1: number,
  interactiveBudget = 0,
): { drew: boolean; strided: boolean } {
  const { gl, chunkSliceVao, multiDrawInstancedExt, multiDrawState } = ctx
  if (batch.count <= 0) return { drew: false, strided: false }
  const padUm = Math.max(4, ctx.avgCellHeightUm * 4)
  const qx0 = vx0 - padUm
  const qy0 = vy0 - padUm
  const qx1 = vx1 + padUm
  const qy1 = vy1 + padUm
  const regionCount = batch.useTileGrid ? batch.nonEmptyTiles : batch.chunkSpanLen

  if (regionCount <= 1 || batch.count <= 32_000 || (!multiDrawInstancedExt && !chunkSliceVao)) {
    if (regionCount === 1) {
      if (batch.useTileGrid) {
        const bo = batch.singleTileIdx * 4
        if (bo >= 0) {
          const tb = batch.tileBounds
          if (tb[bo + 2] < qx0 || tb[bo] > qx1 || tb[bo + 3] < qy0 || tb[bo + 1] > qy1) {
            return { drew: false, strided: false }
          }
        }
      } else {
        const bounds = batch.chunkSpanBounds
        if (bounds[2] < qx0 || bounds[0] > qx1 || bounds[3] < qy0 || bounds[1] > qy1) {
          return { drew: false, strided: false }
        }
      }
    }
    if (interactiveBudget > 0 && batch.count > interactiveBudget && chunkSliceVao) {
      const step = Math.min(12, Math.max(2, Math.ceil(batch.count / interactiveBudget)))
      const byteStride = BATCH_STRIDE_BYTES * step
      const nInst = Math.floor((batch.count - 1) / step) + 1
      gl.bindVertexArray(chunkSliceVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, batch.buf)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, byteStride, 0)
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, byteStride, 16)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, nInst)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
      gl.bindVertexArray(null)
      return { drew: true, strided: true }
    }
    gl.bindVertexArray(batch.vao)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
    gl.bindVertexArray(null)
    return { drew: true, strided: false }
  }

  const runStarts = multiDrawState.drawRunStarts
  const runCounts = multiDrawState.drawRunCounts
  let runLen = 0
  let totalVis = 0

  if (batch.useTileGrid) {
    const gx = batch.tileGridW
    const gy = batch.tileGridH
    const invStepX = 1 / batch.tileStepX
    const invStepY = 1 / batch.tileStepY
    const cxMin = Math.max(0, Math.ceil((qx0 - batch.tilePosSpillX - batch.tileOriginX) * invStepX - 1e-6) - 1)
    const cxMax = Math.min(gx - 1, Math.floor((qx1 + batch.tileNegSpillX - batch.tileOriginX) * invStepX + 1e-6))
    const cyMin = Math.max(0, Math.ceil((qy0 - batch.tilePosSpillY - batch.tileOriginY) * invStepY - 1e-6) - 1)
    const cyMax = Math.min(gy - 1, Math.floor((qy1 + batch.tileNegSpillY - batch.tileOriginY) * invStepY + 1e-6))
    if (cxMin > cxMax || cyMin > cyMax) return { drew: false, strided: false }

    const starts = batch.tileStarts
    const counts = batch.tileCounts
    const bounds = batch.tileBounds
    for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const ti = rowBase + cx
        const ct = counts[ti]
        if (ct === 0) continue
        const bo = ti * 4
        if (bounds[bo + 2] < qx0 || bounds[bo] > qx1 || bounds[bo + 3] < qy0 || bounds[bo + 1] > qy1) {
          continue
        }
        const st = starts[ti]
        totalVis += ct
        if (runLen > 0 && runStarts[runLen - 1] + runCounts[runLen - 1] === st) {
          runCounts[runLen - 1] += ct
        } else {
          runStarts[runLen] = st
          runCounts[runLen] = ct
          runLen += 1
        }
      }
    }
  } else {
    const spanLen = batch.chunkSpanLen
    const bounds = batch.chunkSpanBounds
    const starts = batch.chunkSpanStarts
    const counts = batch.chunkSpanCounts
    for (let s = 0; s < spanLen; s++) {
      const bo = s * 4
      if (bounds[bo + 2] < qx0 || bounds[bo] > qx1 || bounds[bo + 3] < qy0 || bounds[bo + 1] > qy1) {
        continue
      }
      const st = starts[s]
      const ct = counts[s]
      totalVis += ct
      if (runLen > 0 && runStarts[runLen - 1] + runCounts[runLen - 1] === st) {
        runCounts[runLen - 1] += ct
      } else {
        runStarts[runLen] = st
        runCounts[runLen] = ct
        runLen += 1
      }
    }
  }
  if (runLen === 0 || totalVis === 0) return { drew: false, strided: false }

  const strideStep = interactiveBudget > 0 && totalVis > interactiveBudget
    ? Math.min(12, Math.max(2, Math.ceil(totalVis / interactiveBudget)))
    : 1

  if (strideStep === 1 && runLen === 1 && runStarts[0] === 0 && runCounts[0] === batch.count) {
    gl.bindVertexArray(batch.vao)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
    gl.bindVertexArray(null)
    return { drew: true, strided: false }
  }

  if (strideStep === 1 && multiDrawInstancedExt) {
    ensureMultiDrawCapacity(multiDrawState, runLen)
    const instCounts = multiDrawState.mdInstCounts
    const baseInsts = multiDrawState.mdBaseInsts
    for (let r = 0; r < runLen; r++) {
      instCounts[r] = runCounts[r]
      baseInsts[r] = runStarts[r]
    }
    gl.bindVertexArray(batch.vao)
    multiDrawInstancedExt.multiDrawArraysInstancedBaseInstanceWEBGL(
      gl.TRIANGLE_STRIP,
      multiDrawState.mdFirsts,
      0,
      multiDrawState.mdCounts,
      0,
      instCounts,
      0,
      baseInsts,
      0,
      runLen,
    )
    gl.bindVertexArray(null)
    return { drew: true, strided: false }
  }

  if (!chunkSliceVao) {
    gl.bindVertexArray(batch.vao)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count)
    gl.bindVertexArray(null)
    return { drew: true, strided: false }
  }

  const byteStride = BATCH_STRIDE_BYTES * strideStep
  gl.bindVertexArray(chunkSliceVao)
  gl.bindBuffer(gl.ARRAY_BUFFER, batch.buf)
  for (let r = 0; r < runLen; r++) {
    const baseByte = runStarts[r] * BATCH_STRIDE_BYTES
    const instCount = strideStep === 1 ? runCounts[r] : (Math.floor((runCounts[r] - 1) / strideStep) + 1)
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, byteStride, baseByte)
    gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, byteStride, baseByte + 16)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instCount)
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, null)
  gl.bindVertexArray(null)
  return { drew: true, strided: strideStep > 1 }
}

/**
 * Stage 0A: Unified WebGL2 Live GPU Viewport-Resolution Heatmap & Per-Cell Engine.
 * Renders `cell_fc`, `vt_ratio`, and `drive_strength` either as direct per-cell attribute
 * rectangles at deep zoom or as area-preserving occupancy + RGBA16F separable-Gaussian
 * shaded heatmaps using a single retained batch VBO.
 */
export function executeGpuLiveHeatmapDraw(
  ctx: CellGlPassContext,
  store: CellPackStore,
  cam: CellGlCameraMetrics,
  hmOv: CellHeatmapGpuOverlay | null | undefined,
  hasHmOv: boolean,
  kindMask: number,
  deferChunkFetch: boolean,
  onDataReady: () => void,
): { active: boolean; kind: CellGpuHeatmapKind; anyCellsDrawn: boolean; deferredFetch: boolean } {
  let gpuHeatmapActive = false
  let gpuHeatmapKind: CellGpuHeatmapKind = 'none'
  let anyCellsDrawn = false
  let deferredFetch = false

  const { gl, progs } = ctx
  const index = store.index
  const {
    fbW, fbH, dpr, vbX, vbY, vbW, vbH, vx0, vy0, vx1, vy1,
    k, zoomVal, camScaleX, camScaleY, invFbW2, invFbH2, dieWUm, dieHUm, avgCellHeightCssPx,
  } = cam

  if (hasHmOv && hmOv) {
    const effectiveKindMask = hmOv.scopeMask !== undefined ? hmOv.scopeMask : kindMask
    const scopeNeedsClockAttr = (effectiveKindMask & 9) === 1 || (effectiveKindMask & 9) === 8
    const needAttrs = hmOv.mode !== 'cell_fc' || (scopeNeedsClockAttr && store.hasCellAttrs)
    const isScoped = Boolean(hmOv.cellScope && hmOv.cellScope !== 'all')
    const hasScopedRaster =
      !isScoped
        ? true
        : hmOv.mode === 'cell_fc'
          ? store.hasKindRaster
          : hmOv.mode === 'vt_ratio'
            ? (store.hasKindVtRaster && (hmOv.cellScope === 'comb' || hmOv.cellScope === 'ff'))
            : (store.hasKindDriveRaster && (hmOv.cellScope === 'comb' || hmOv.cellScope === 'ff'))
    const attrRasterPxUm = hmOv.mode === 'vt_ratio'
      ? (isScoped ? (index.kind_vt_raster?.pixel_um ?? 0) : (index.vt_raster?.pixel_um ?? 0))
      : hmOv.mode === 'drive_strength'
        ? (isScoped ? (index.kind_drive_raster?.pixel_um ?? 0) : (index.drive_raster?.pixel_um ?? 0))
        : (isScoped
            ? (index.kind_raster?.pixel_um ?? 0)
            : Math.min(index.coverage.pixel_um, index.vt_raster?.pixel_um || Infinity, index.drive_raster?.pixel_um || Infinity))
    const attrRasterLong = hmOv.mode === 'vt_ratio'
      ? (isScoped
          ? (index.kind_vt_raster ? Math.max(index.kind_vt_raster.raster[0], index.kind_vt_raster.raster[1]) : 0)
          : (index.vt_raster ? Math.max(index.vt_raster.raster[0], index.vt_raster.raster[1]) : 0))
      : hmOv.mode === 'drive_strength'
        ? (isScoped
            ? (index.kind_drive_raster ? Math.max(index.kind_drive_raster.raster[0], index.kind_drive_raster.raster[1]) : 0)
            : (index.drive_raster ? Math.max(index.drive_raster.raster[0], index.drive_raster.raster[1]) : 0))
        : (isScoped
            ? (index.kind_raster ? Math.max(index.kind_raster.raster[0], index.kind_raster.raster[1]) : 0)
            : Math.max(
                index.coverage.raster[0],
                index.coverage.raster[1],
                index.vt_raster ? Math.max(index.vt_raster.raster[0], index.vt_raster.raster[1]) : 0,
                index.drive_raster ? Math.max(index.drive_raster.raster[0], index.drive_raster.raster[1]) : 0,
              ))
    const isLowResLegacyPack = !hasScopedRaster || attrRasterLong < 1024
    const totalPackCells = index.totals.cell_count || 0
    const allowOverviewGpuUpgrade = isLowResLegacyPack && totalPackCells > 0 && totalPackCells <= 3_000_000
    const wantGpuLive = allowOverviewGpuUpgrade || (zoomVal >= 1.9 && (
      avgCellHeightCssPx >= 0.35
      || (attrRasterPxUm > 0 && k < attrRasterPxUm * 0.6)
      || (attrRasterPxUm === 0 && zoomVal >= 1.9)
    ))
    const isDeepCellMode = hmOv.mode !== 'cell_fc' && (avgCellHeightCssPx >= 2.2 || (attrRasterPxUm > 0 && k < Math.min(0.65, attrRasterPxUm * 0.14)))
    if (wantGpuLive) {
      const hmBatchRes = ctx.resolveCellBatch({
        cacheKey: '__hm__',
        nodeIds: hmOv.nodeIds,
        vx0,
        vy0,
        vx1,
        vy1,
        vbW,
        vbH,
        maxCells: allowOverviewGpuUpgrade ? 3_200_000 : (isDeepCellMode ? 1_200_000 : 1_000_000),
        maxChunks: allowOverviewGpuUpgrade ? 24_000 : (isDeepCellMode ? 10_000 : 8_000),
        kindMask: effectiveKindMask,
        requireAttrs: needAttrs,
        deferChunkFetch,
        onDataReady,
        onDeferred: () => { deferredFetch = true },
      })
      if (hmBatchRes && hmBatchRes.batch.count > 0 && !hmBatchRes.vpHasMissing) {
        const hmBatch = hmBatchRes.batch
        const hmOffX = hmBatch.anchorX - vbX
        const hmOffY = hmBatch.anchorY + vbY
        const hmOpacity = Math.max(0.2, Math.min(1.0, hmOv.opacity ?? 0.94))
        const drvBucketCode =
          hmOv.driveFocusBucket === 'd4_plus' ? 1
            : hmOv.driveFocusBucket === 'd8_plus' ? 2
              : hmOv.driveFocusBucket === 'sub1x' ? 3
                : hmOv.driveFocusBucket === 'd1_d3' ? 4
                  : hmOv.driveFocusBucket === 'mean' ? 5
                    : hmOv.driveFocusBucket === 'lvt_x_drive' ? 6
                      : 0

        if (isDeepCellMode && hmOv.mode === 'vt_ratio') {
          gpuHeatmapActive = true
          gpuHeatmapKind = 'gpu_cells'
          anyCellsDrawn = true
          const fc = hmOv.vtFocusClass ?? 'all'
          const rawFocusCode =
            fc === 'lvt' ? 1 : fc === 'rvt' ? 2 : fc === 'hvt' ? 3
              : fc === 'lvt_llp' ? 5 : fc === 'rvt_llp' ? 6 : fc === 'hvt_llp' ? 7 : 0
          const focusCode = hmOv.vtSplitLlp ? rawFocusCode : (rawFocusCode >= 5 ? rawFocusCode - 4 : rawFocusCode)
          const filterCode = hmOv.vtFilterMode === 'over' ? 2 : hmOv.vtFilterMode === 'near' ? 1 : 0
          gl.bindFramebuffer(gl.FRAMEBUFFER, null)
          gl.viewport(0, 0, fbW, fbH)
          gl.enable(gl.BLEND)
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
          gl.useProgram(progs.progCellVt)
          gl.uniform2f(progs.uCellVt.anchorOffset, hmOffX, hmOffY)
          gl.uniform2f(progs.uCellVt.camScale, camScaleX, camScaleY)
          gl.uniform2f(progs.uCellVt.viewportPx, fbW, fbH)
          gl.uniform2f(progs.uCellVt.invViewport2, invFbW2, invFbH2)
          gl.uniform1i(progs.uCellVt.splitLlp, hmOv.vtSplitLlp ? 1 : 0)
          gl.uniform1i(progs.uCellVt.focusCode, focusCode)
          gl.uniform1i(progs.uCellVt.filterMode, filterCode)
          gl.uniform1f(progs.uCellVt.opacity, hmOpacity)
          gl.uniform1f(progs.uCellVt.borderPx, Math.max(1.0, dpr))
          drawBatchVisible(ctx, hmBatch, vx0, vy0, vx1, vy1)
        } else if (isDeepCellMode && hmOv.mode === 'drive_strength') {
          gpuHeatmapActive = true
          gpuHeatmapKind = 'gpu_cells'
          anyCellsDrawn = true
          gl.bindFramebuffer(gl.FRAMEBUFFER, null)
          gl.viewport(0, 0, fbW, fbH)
          gl.enable(gl.BLEND)
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
          gl.useProgram(progs.progCellDrive)
          gl.uniform2f(progs.uCellDrive.anchorOffset, hmOffX, hmOffY)
          gl.uniform2f(progs.uCellDrive.camScale, camScaleX, camScaleY)
          gl.uniform2f(progs.uCellDrive.viewportPx, fbW, fbH)
          gl.uniform2f(progs.uCellDrive.invViewport2, invFbW2, invFbH2)
          gl.uniform1i(progs.uCellDrive.driveBucket, drvBucketCode)
          gl.uniform1i(progs.uCellDrive.excludeClock, hmOv.driveExcludeClock ? 1 : 0)
          gl.uniform1f(progs.uCellDrive.opacity, hmOpacity)
          gl.uniform1f(progs.uCellDrive.borderPx, Math.max(1.0, dpr))
          drawBatchVisible(ctx, hmBatch, vx0, vy0, vx1, vy1)
        } else if (ctx.rawFbo && ctx.blurFbo && ctx.accumFbo && (hmOv.mode === 'cell_fc' || ctx.ensureRgbaAccumTarget())) {
          ctx.ensureAccumTarget()
          gpuHeatmapActive = true
          gpuHeatmapKind = 'gpu_heatmap'
          anyCellsDrawn = true

          // Step 1: Accumulate exact unblurred cell occupancy into rawFbo
          gl.bindFramebuffer(gl.FRAMEBUFFER, ctx.rawFbo)
          gl.viewport(0, 0, fbW, fbH)
          gl.clearColor(0, 0, 0, 0)
          gl.clear(gl.COLOR_BUFFER_BIT)
          gl.enable(gl.BLEND)
          gl.blendFunc(gl.ONE, gl.ONE)
          gl.useProgram(progs.progCellAccum)
          gl.uniform2f(progs.uCellAccum.anchorOffset, hmOffX, hmOffY)
          gl.uniform2f(progs.uCellAccum.camScale, camScaleX, camScaleY)
          gl.uniform2f(progs.uCellAccum.viewportPx, fbW, fbH)
          gl.uniform2f(progs.uCellAccum.invViewport2, invFbW2, invFbH2)
          gl.uniform1f(progs.uCellAccum.minDrawPx, 1.0)
          gl.uniform1f(progs.uCellAccum.solidMix, 0.0)
          drawBatchVisible(ctx, hmBatch, vx0, vy0, vx1, vy1)

          // Step 2: Physical-scale separable blur of occupancy (rawTex -> blurFbo -> accumFbo)
          const longDieUm = Math.max(1, dieWUm, dieHUm)
          const occWinUm = Math.max(12, Math.min(26, longDieUm / 60))
          const occSigFb = Math.max(1.2, Math.min(36, (occWinUm * 0.42 / k) * dpr))
          const occHalf = Math.ceil(occSigFb * 2.1)
          const occStep = Math.max(1, Math.ceil(occHalf / 10))
          const occTaps = Math.min(10, Math.max(1, Math.ceil(occHalf / occStep)))
          const occInv2Sig2 = 1.0 / (2.0 * occSigFb * occSigFb)
          if (hmOv.mode === 'cell_fc' || hmOv.mode === 'drive_strength') {
            gl.disable(gl.BLEND)
            gl.useProgram(progs.progBlur)
            gl.bindVertexArray(ctx.emptyVao)
            gl.activeTexture(gl.TEXTURE0)
            gl.uniform1i(progs.uBlur.srcTex, 0)
            gl.uniform1i(progs.uBlur.halfTaps, occTaps)
            gl.uniform1f(progs.uBlur.inv2Sig2, occInv2Sig2)
            gl.uniform2i(progs.uBlur.maxCoord, fbW - 1, fbH - 1)
            gl.bindFramebuffer(gl.FRAMEBUFFER, ctx.blurFbo)
            gl.viewport(0, 0, fbW, fbH)
            gl.bindTexture(gl.TEXTURE_2D, ctx.rawTex)
            gl.uniform2i(progs.uBlur.dir, occStep, 0)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            gl.bindFramebuffer(gl.FRAMEBUFFER, ctx.accumFbo)
            gl.viewport(0, 0, fbW, fbH)
            gl.bindTexture(gl.TEXTURE_2D, ctx.blurTex)
            gl.uniform2i(progs.uBlur.dir, 0, occStep)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            gl.bindVertexArray(null)
          }

          // Step 3 (Vth / Drive): Accumulate & blur 4-channel attribute weights in RGBA16F
          const fc = hmOv.vtFocusClass ?? 'all'
          const rawFocusCode =
            fc === 'lvt' ? 1 : fc === 'rvt' ? 2 : fc === 'hvt' ? 3
              : fc === 'lvt_llp' ? 5 : fc === 'rvt_llp' ? 6 : fc === 'hvt_llp' ? 7 : 0
          const vtFocusCode = hmOv.vtSplitLlp ? rawFocusCode : (rawFocusCode >= 5 ? rawFocusCode - 4 : rawFocusCode)
          const rgba = ctx.getRgbaTargets()
          if (hmOv.mode !== 'cell_fc' && rgba.rgbaRawFbo && rgba.rgbaBlurFbo && rgba.rgbaAccumFbo) {
            const attrMode = hmOv.mode === 'vt_ratio' ? 1 : (drvBucketCode === 6 ? 3 : 2)
            gl.bindFramebuffer(gl.FRAMEBUFFER, rgba.rgbaRawFbo)
            gl.viewport(0, 0, fbW, fbH)
            gl.clearColor(0, 0, 0, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)
            gl.enable(gl.BLEND)
            gl.blendFunc(gl.ONE, gl.ONE)
            gl.useProgram(progs.progCellAttrAccum)
            gl.uniform2f(progs.uCellAttrAccum.anchorOffset, hmOffX, hmOffY)
            gl.uniform2f(progs.uCellAttrAccum.camScale, camScaleX, camScaleY)
            gl.uniform2f(progs.uCellAttrAccum.viewportPx, fbW, fbH)
            gl.uniform2f(progs.uCellAttrAccum.invViewport2, invFbW2, invFbH2)
            gl.uniform1i(progs.uCellAttrAccum.attrMode, attrMode)
            gl.uniform1i(progs.uCellAttrAccum.splitLlp, hmOv.vtSplitLlp ? 1 : 0)
            gl.uniform1i(progs.uCellAttrAccum.focusCode, vtFocusCode)
            gl.uniform1i(progs.uCellAttrAccum.excludeClock, hmOv.driveExcludeClock ? 1 : 0)
            drawBatchVisible(ctx, hmBatch, vx0, vy0, vx1, vy1)

            const attrWinUm = Math.max(8, Math.min(18, longDieUm / 90))
            const attrSigFb = Math.max(1.1, Math.min(24, (attrWinUm * 0.42 / k) * dpr))
            const attrHalf = Math.ceil(attrSigFb * 2.1)
            const attrStep = Math.max(1, Math.ceil(attrHalf / 10))
            const attrTaps = Math.min(10, Math.max(1, Math.ceil(attrHalf / attrStep)))
            const attrInv2Sig2 = 1.0 / (2.0 * attrSigFb * attrSigFb)

            gl.disable(gl.BLEND)
            gl.useProgram(progs.progBlurRgba)
            gl.bindVertexArray(ctx.emptyVao)
            gl.activeTexture(gl.TEXTURE0)
            gl.uniform1i(progs.uBlurRgba.srcTex, 0)
            gl.uniform1i(progs.uBlurRgba.halfTaps, attrTaps)
            gl.uniform1f(progs.uBlurRgba.inv2Sig2, attrInv2Sig2)
            gl.uniform2i(progs.uBlurRgba.maxCoord, fbW - 1, fbH - 1)
            gl.bindFramebuffer(gl.FRAMEBUFFER, rgba.rgbaBlurFbo)
            gl.viewport(0, 0, fbW, fbH)
            gl.bindTexture(gl.TEXTURE_2D, rgba.rgbaRawTex)
            gl.uniform2i(progs.uBlurRgba.dir, attrStep, 0)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            gl.bindFramebuffer(gl.FRAMEBUFFER, rgba.rgbaAccumFbo)
            gl.viewport(0, 0, fbW, fbH)
            gl.bindTexture(gl.TEXTURE_2D, rgba.rgbaBlurTex)
            gl.uniform2i(progs.uBlurRgba.dir, 0, attrStep)
            gl.drawArrays(gl.TRIANGLES, 0, 3)
            gl.bindVertexArray(null)
          }

          // Step 4: Shade masked live GPU heatmap onto screen framebuffer
          gl.bindFramebuffer(gl.FRAMEBUFFER, null)
          gl.viewport(0, 0, fbW, fbH)
          gl.enable(gl.BLEND)
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
          gl.useProgram(progs.progHeatmapShade)
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, ctx.rawTex)
          gl.uniform1i(progs.uHeatmapShade.rawTex, 0)
          gl.activeTexture(gl.TEXTURE1)
          gl.bindTexture(gl.TEXTURE_2D, ctx.accumTex)
          gl.uniform1i(progs.uHeatmapShade.occBlurTex, 1)
          gl.activeTexture(gl.TEXTURE2)
          gl.bindTexture(gl.TEXTURE_2D, hmOv.mode !== 'cell_fc' && rgba.rgbaAccumTex ? rgba.rgbaAccumTex : ctx.accumTex)
          gl.uniform1i(progs.uHeatmapShade.attrBlurTex, 2)
          gl.activeTexture(gl.TEXTURE0)
          gl.uniform1i(progs.uHeatmapShade.mode, hmOv.mode === 'cell_fc' ? 0 : (hmOv.mode === 'vt_ratio' ? 1 : 2))
          gl.uniform1f(progs.uHeatmapShade.opacity, hmOpacity)
          gl.uniform1i(progs.uHeatmapShade.vtFocusCode, vtFocusCode)
          gl.uniform1i(progs.uHeatmapShade.vtFilterMode, hmOv.vtFilterMode === 'over' ? 2 : (hmOv.vtFilterMode === 'near' ? 1 : 0))
          gl.uniform1f(progs.uHeatmapShade.vtTargetFrac, hmOv.vtTargetFrac ?? 0.30)
          gl.uniform1f(progs.uHeatmapShade.vtNearFrac, hmOv.vtNearFrac ?? 0.22)
          gl.uniform1f(progs.uHeatmapShade.vtHiFrac, hmOv.vtHiFrac ?? 0.55)
          gl.uniform1i(progs.uHeatmapShade.driveBucket, drvBucketCode)
          const minRaw = Math.max(0, hmOv.driveMinPct ?? 0)
          gl.uniform1f(progs.uHeatmapShade.driveMinFrac, drvBucketCode === 5 ? (minRaw / 10) : (minRaw / 100))
          gl.uniform1f(progs.uHeatmapShade.driveScaleLo, hmOv.driveScaleLo ?? (drvBucketCode === 5 ? 1.0 : 0.05))
          gl.uniform1f(progs.uHeatmapShade.driveScaleHi, hmOv.driveScaleHi ?? (drvBucketCode === 5 ? 8.0 : 0.55))
          gl.uniform1f(progs.uHeatmapShade.driveLvtCut, hmOv.driveLvtCut ?? 0.30)
          gl.uniform1f(progs.uHeatmapShade.driveDriveCut, hmOv.driveDriveCut ?? 0.25)
          gl.bindVertexArray(ctx.emptyVao)
          gl.drawArrays(gl.TRIANGLES, 0, 3)
          gl.bindVertexArray(null)
        }
      }
    }
  }
  hmOv?.onGpuHeatmapReady?.(gpuHeatmapActive, gpuHeatmapKind)
  return { active: gpuHeatmapActive, kind: gpuHeatmapKind, anyCellsDrawn, deferredFetch }
}

/**
 * Stage 0B (legacy DAFPCELL v3 zoom-in fallback): Individual per-cell Vth coloring.
 */
export function executeVtColorCellsDraw(
  ctx: CellGlPassContext,
  store: CellPackStore,
  cam: CellGlCameraMetrics,
  vtOv: CellVtColorOverlay | null | undefined,
  hasVtOv: boolean,
  wantCells: boolean,
  alreadyVtCellsReady: boolean,
  kindMask: number,
  deferChunkFetch: boolean,
  onDataReady: () => void,
): { vtCellsReady: boolean; anyCellsDrawn: boolean; deferredFetch: boolean } {
  let vtCellsReady = alreadyVtCellsReady
  let anyCellsDrawn = false
  let deferredFetch = false

  const { gl, progs } = ctx
  const {
    fbW, fbH, dpr, vbX, vbY, vbW, vbH, vx0, vy0, vx1, vy1,
    k, zoomVal, camScaleX, camScaleY, invFbW2, invFbH2, avgCellHeightCssPx,
  } = cam

  const vtPixelUm = store.index.vt_raster?.pixel_um ?? 0
  const wantVtCells = wantCells && zoomVal >= 2.0 && (avgCellHeightCssPx >= 1.0 || (vtPixelUm > 0 && k < vtPixelUm * 0.25))
  if (hasVtOv && vtOv && wantVtCells) {
    const isVtDeepZoom = avgCellHeightCssPx >= 1.5 || (vtPixelUm > 0 && k < vtPixelUm * 0.12)
    const vtBatchRes = ctx.resolveCellBatch({
      cacheKey: '__vt__',
      nodeIds: vtOv.nodeIds,
      vx0,
      vy0,
      vx1,
      vy1,
      vbW,
      vbH,
      maxCells: isVtDeepZoom ? 1_200_000 : 1_000_000,
      maxChunks: isVtDeepZoom ? 10_000 : 8_000,
      kindMask,
      requireAttrs: true,
      deferChunkFetch,
      onDataReady,
      onDeferred: () => { deferredFetch = true },
    })
    if (vtBatchRes && vtBatchRes.batch.count > 0 && !vtBatchRes.vpHasMissing) {
      const vtBatch = vtBatchRes.batch
      vtCellsReady = true
      anyCellsDrawn = true
      const rawFocusCode =
        vtOv.focusClass === 'lvt' ? 1
          : vtOv.focusClass === 'rvt' ? 2
            : vtOv.focusClass === 'hvt' ? 3
              : vtOv.focusClass === 'lvt_llp' ? 5
                : vtOv.focusClass === 'rvt_llp' ? 6
                  : vtOv.focusClass === 'hvt_llp' ? 7
                    : 0
      const focusCode = vtOv.splitLlp ? rawFocusCode : (rawFocusCode >= 5 ? rawFocusCode - 4 : rawFocusCode)
      const filterCode = vtOv.filterMode === 'over' ? 2 : vtOv.filterMode === 'near' ? 1 : 0
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, fbW, fbH)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.useProgram(progs.progCellVt)
      gl.uniform2f(progs.uCellVt.anchorOffset, vtBatch.anchorX - vbX, vtBatch.anchorY + vbY)
      gl.uniform2f(progs.uCellVt.camScale, camScaleX, camScaleY)
      gl.uniform2f(progs.uCellVt.viewportPx, fbW, fbH)
      gl.uniform2f(progs.uCellVt.invViewport2, invFbW2, invFbH2)
      gl.uniform1i(progs.uCellVt.splitLlp, vtOv.splitLlp ? 1 : 0)
      gl.uniform1i(progs.uCellVt.focusCode, focusCode)
      gl.uniform1i(progs.uCellVt.filterMode, filterCode)
      gl.uniform1f(progs.uCellVt.opacity, Math.max(0.2, Math.min(1.0, vtOv.opacity ?? 0.92)))
      gl.uniform1f(progs.uCellVt.borderPx, Math.max(1.0, dpr))
      drawBatchVisible(ctx, vtBatch, vx0, vy0, vx1, vy1)
    }
  }
  vtOv?.onVtCellsReady?.(vtCellsReady)
  return { vtCellsReady, anyCellsDrawn, deferredFetch }
}

/**
 * Multi-layer highlight & background outline draw executor:
 *  - Priority cell/chunk budget allocation (focused/top highlight layers first, background outline last)
 *  - Single-call direct rect + size-gated subpixel-AA hairline (`progCellDirect`) when zoomed in or interactive
 *  - Area-conserving R16F occupancy accumulation (`progCellAccum`) + optional separable Gaussian bridge
 *    (`progBlur`) + vivid highlight/outline composite (`progComposite`) + subtle AA borders (`progCellBorder`)
 */
export function executeHighlightAndOutlineDraws(
  ctx: CellGlPassContext,
  store: CellPackStore,
  cam: CellGlCameraMetrics,
  opts: {
    layers: readonly CellHighlightLayer[]
    backgroundOutline: CellOutlineBackground | null | undefined
    hasBg: boolean
    vtCellsReady: boolean
    gpuHeatmapActive: boolean
    isDarkTheme: boolean
    userOpacity: number
    blurStrength: number
    kindMask: number
    cellNamePackStore: CellNamePackStore | null
    deferChunkFetch: boolean
    onDataReady: () => void
  },
): { anyCellsDrawn: boolean; deferredFetch: boolean } {
  const { gl, progs } = ctx
  const {
    fbW, fbH, width, height, dpr, vbX, vbY, vbW, vbH, vx0, vy0, vx1, vy1,
    zoomVal, camScaleX, camScaleY, invFbW2, invFbH2, avgCellHeightCssPx,
  } = cam
  const {
    layers, backgroundOutline, hasBg, vtCellsReady, gpuHeatmapActive,
    isDarkTheme, userOpacity, blurStrength, kindMask,
    cellNamePackStore: nameStore, deferChunkFetch, onDataReady,
  } = opts

  let anyCellsDrawn = false
  let deferredFetch = false

  const { sigmaCssPx, blurMix, softEdge } = computeZoomBlur(
    avgCellHeightCssPx,
    zoomVal,
    Math.min(width, height),
    blurStrength,
  )
  const rawGamma = 0.60 + 0.25 * Math.max(0, Math.min(1, avgCellHeightCssPx))
  const instanceVisBoost = Math.max(0, Math.min(1, (1.2 - avgCellHeightCssPx) / 1.0))
  const sigmaFb = sigmaCssPx * dpr
  const applyBlur = sigmaFb >= 0.4 && ctx.blurFbo !== null && ctx.blurTex !== null && ctx.rawFbo !== null && ctx.rawTex !== null
  const blurRawHalf = applyBlur ? Math.ceil(sigmaFb * 2.2) : 0
  const blurStep = applyBlur ? Math.max(1, Math.ceil(blurRawHalf / 10)) : 1
  const blurHalfTaps = applyBlur ? Math.min(10, Math.max(1, Math.ceil(blurRawHalf / blurStep))) : 0
  const blurInv2Sig2 = applyBlur ? 1.0 / (2.0 * sigmaFb * sigmaFb) : 0

  const hasFocused = (layers.length > 1 && layers.some(l => l.focused && !l.selectionPreview)) || layers.some(l => l.dimmed)
  const orderedLayers = [
    ...layers.filter(l => !l.focused && !l.selected && !l.selectionPreview),
    ...layers.filter(l => l.focused && !l.selected && !l.selectionPreview),
    ...layers.filter(l => l.selected && !l.selectionPreview),
    ...layers.filter(l => l.selectionPreview),
  ]

  interface LayerDrawSpec {
    cacheKey: string
    nodeIds: number[]
    deepPaths?: string[]
    color: string
    opacity: number
    isOutline: boolean
    userOutline: boolean
    dimBorder: boolean
    selected: boolean
    selectionPreview: boolean
  }

  const drawSpecs: LayerDrawSpec[] = []
  if (hasBg && backgroundOutline && !vtCellsReady && !gpuHeatmapActive) {
    drawSpecs.push({
      cacheKey: '__bg__',
      nodeIds: backgroundOutline.nodeIds,
      color: backgroundOutline.color,
      opacity: backgroundOutline.opacity,
      isOutline: true,
      userOutline: false,
      dimBorder: true,
      selected: false,
      selectionPreview: false,
    })
  }
  for (const layer of orderedLayers) {
    const hasNodes = layer.nodeIds.length > 0
    const hasDeep = Boolean(nameStore && layer.deepPaths && layer.deepPaths.length > 0)
    if (!hasNodes && !hasDeep) continue
    const isSelected = Boolean(layer.selected || layer.selectionPreview)
    const isDim = Boolean(layer.dimmed || (!isSelected && hasFocused && !layer.focused))
    const opacity = isDim
      ? Math.max(0.08, userOpacity * 0.22)
      : (isSelected || layer.focused ? Math.min(0.98, userOpacity * 1.24) : userOpacity)
    if (hasNodes) {
      drawSpecs.push({
        cacheKey: `L:${layer.path}`,
        nodeIds: layer.nodeIds,
        color: layer.color,
        opacity,
        isOutline: Boolean(layer.outlineOnly),
        userOutline: Boolean(layer.outlineOnly),
        dimBorder: isDim,
        selected: isSelected,
        selectionPreview: Boolean(layer.selectionPreview),
      })
    }
    if (hasDeep && layer.deepPaths) {
      drawSpecs.push({
        cacheKey: `D:${layer.path}`,
        nodeIds: [],
        deepPaths: layer.deepPaths,
        color: layer.color,
        opacity,
        isOutline: Boolean(layer.outlineOnly),
        userOutline: Boolean(layer.outlineOnly),
        dimBorder: isDim,
        selected: isSelected,
        selectionPreview: Boolean(layer.selectionPreview),
      })
    }
  }

  let remFrameCells = 12_000_000
  let remFrameChunks = 400_000

  interface LayerBatchPlan {
    useCellChunks: boolean
    batch: GpuCellBatch | null
  }
  const layerPlans: LayerBatchPlan[] = new Array(drawSpecs.length)

  // Allocate GPU cell/chunk budget in priority order: focused/top highlight layers first, background outline last
  for (let pi = drawSpecs.length - 1; pi >= 0; pi--) {
    const spec = drawSpecs[pi]
    const layerMaxCells = 6_000_000
    const layerMaxChunks = 200_000
    let batch: GpuCellBatch | null = null
    let useCellChunks = false
    if (spec.deepPaths && spec.deepPaths.length > 0 && nameStore) {
      const res = ctx.resolveDeepCellBatch(nameStore, {
        cacheKey: spec.cacheKey,
        deepPaths: spec.deepPaths,
        vx0,
        vy0,
        vx1,
        vy1,
        avgCellHeightCssPx,
        kindMask,
        deferChunkFetch,
        onDataReady,
        onDeferred: () => { deferredFetch = true },
      })
      if (res) {
        remFrameCells -= Math.min(remFrameCells, res.estimatedCells)
        batch = res.batch
        useCellChunks = true
      }
    } else if (remFrameCells > 0 && remFrameChunks > 0) {
      const res = ctx.resolveCellBatch({
        cacheKey: spec.cacheKey,
        nodeIds: spec.nodeIds,
        vx0,
        vy0,
        vx1,
        vy1,
        vbW,
        vbH,
        maxCells: Math.min(layerMaxCells, remFrameCells),
        maxChunks: Math.min(layerMaxChunks, remFrameChunks),
        kindMask,
        requireAttrs: false,
        deferChunkFetch,
        onDataReady,
        onDeferred: () => { deferredFetch = true },
      })
      if (res) {
        remFrameCells -= Math.min(remFrameCells, res.estimatedCells)
        remFrameChunks -= Math.min(remFrameChunks, res.estimatedChunks)
        batch = res.batch
        useCellChunks = true
      }
    }
    layerPlans[pi] = { useCellChunks, batch }
  }

  const viewportAreaCssPx = Math.max(1, width * height)
  const layerCellCounts = drawSpecs.map((spec, idx) => {
    if (spec.deepPaths && spec.deepPaths.length > 0 && nameStore) {
      let total = 0
      for (const dp of spec.deepPaths) {
        const cached = nameStore.getDeepModuleCells(dp)
        if (cached) total += cached.count
        else if (nameStore.hierTree) {
          const nid = nameStore.hierTree.findIdByPath(dp)
          if (nid >= 0) total += nameStore.hierTree.cellCounts[nid]
        }
      }
      return total || (layerPlans[idx]?.batch?.count ?? 0)
    }
    return sumLayerNodeCells(store, spec.nodeIds)
  })

  let totalVividCells = 0
  for (let pi = 0; pi < drawSpecs.length; pi++) {
    const spec = drawSpecs[pi]
    const isBg = spec.isOutline && !spec.userOutline
    if (!isBg && !spec.dimBorder) totalVividCells += layerCellCounts[pi]
  }

  for (let pi = 0; pi < drawSpecs.length; pi++) {
    const spec = drawSpecs[pi]
    const { useCellChunks, batch } = layerPlans[pi]
    const [cr, cg, cb] = hexToRgbTuple(spec.color, [0.18, 0.5, 0.85])
    const opacity = spec.opacity
    const isBgOutline = spec.isOutline && !spec.userOutline
    const isVividLayer = !isBgOutline && !spec.dimBorder
    const denseT = isVividLayer
      ? computeLayerDenseFactor(layerCellCounts[pi], batch?.count ?? 0, totalVividCells, viewportAreaCssPx)
      : 0
    const layerApplyBlur = false
    let rimR = cr * 0.56
    let rimG = cg * 0.56
    let rimB = cb * 0.56
    let rimAlpha = isVividLayer ? 0.90 : 0.0
    if (spec.selectionPreview) {
      ;[rimR, rimG, rimB] = isDarkTheme ? [0.878, 0.949, 0.996] : [0.118, 0.251, 0.686]
      rimAlpha = 0.96
    }

    if (!useCellChunks || !batch || batch.count === 0) {
      continue
    }

    // Fast Single-Stage Direct Path:
    // 1) Once individual cells reach >= 0.95 CSS px, draw smooth fill + size-gated AA hairlines directly to screen.
    // 2) During active wheel-zoom/pan (`deferChunkFetch`), bypass R16F FBO + full-screen composite completely
    //    and draw strided real cells straight to screen, then snap to 100% precision on settle!
    const useInteractiveDirectFastPath = deferChunkFetch && avgCellHeightCssPx < 0.95 && (isBgOutline || isVividLayer)
    if (avgCellHeightCssPx >= 0.95 || useInteractiveDirectFastPath) {
      anyCellsDrawn = true
      const fillAlpha = useInteractiveDirectFastPath
        ? (spec.userOutline
            ? opacity * 0.22
            : isBgOutline
              ? Math.min(0.40, opacity * 1.35)
              : Math.min(0.88, opacity * 0.86))
        : (spec.userOutline
            ? opacity * 0.12
            : isBgOutline
              ? opacity * 0.48
              : isVividLayer
                ? Math.min(0.88, opacity * 0.86)
                : opacity * 0.86)
      let bR: number
      let bG: number
      let bB: number
      if (spec.userOutline) {
        bR = cr
        bG = cg
        bB = cb
      } else if (spec.selectionPreview) {
        bR = rimR
        bG = rimG
        bB = rimB
      } else if (isBgOutline) {
        bR = cr * 0.62
        bG = cg * 0.62
        bB = cb * 0.62
      } else if (isDarkTheme) {
        bR = cr * 0.30 + 0.015
        bG = cg * 0.30 + 0.025
        bB = cb * 0.30 + 0.044
      } else {
        bR = cr * 0.58
        bG = cg * 0.58
        bB = cb * 0.58
      }
      const borderAlpha = spec.selectionPreview
        ? 0.62
        : spec.userOutline
          ? (spec.dimBorder ? Math.max(0.24, opacity * 1.0) : Math.min(0.92, opacity + 0.14))
          : isBgOutline
            ? Math.min(0.38, opacity * 1.15)
            : (spec.dimBorder ? Math.max(0.14, opacity * 0.55) : (isDarkTheme ? 0.56 : 0.50))
      const borderPx = useInteractiveDirectFastPath
        ? 0.0
        : (spec.userOutline
            ? Math.max(0.95, dpr * 0.95)
            : spec.selectionPreview
              ? Math.max(0.65, dpr * 0.65)
              : Math.max(0.55, dpr * 0.55))
      const minBorderSizePx = spec.userOutline
        ? 0.0
        : spec.selectionPreview
          ? 3.2 * dpr
          : isBgOutline
            ? 3.8 * dpr
            : 3.6 * dpr
      const interactiveBudget = deferChunkFetch
        ? (isBgOutline ? 750_000 : 1_200_000)
        : 0

      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, fbW, fbH)
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.useProgram(progs.progCellDirect)
      gl.uniform2f(progs.uCellDirect.anchorOffset, batch.anchorX - vbX, batch.anchorY + vbY)
      gl.uniform2f(progs.uCellDirect.camScale, camScaleX, camScaleY)
      gl.uniform2f(progs.uCellDirect.viewportPx, fbW, fbH)
      gl.uniform2f(progs.uCellDirect.invViewport2, invFbW2, invFbH2)
      gl.uniform3f(progs.uCellDirect.color, cr, cg, cb)
      gl.uniform1f(progs.uCellDirect.fillAlpha, fillAlpha)
      gl.uniform3f(progs.uCellDirect.borderColor, bR, bG, bB)
      gl.uniform1f(progs.uCellDirect.borderAlpha, borderAlpha)
      gl.uniform1f(progs.uCellDirect.borderPx, borderPx)
      gl.uniform1f(progs.uCellDirect.minBorderSizePx, minBorderSizePx)
      const drawRes = drawBatchVisible(ctx, batch, vx0, vy0, vx1, vy1, interactiveBudget)
      if (useInteractiveDirectFastPath || drawRes.strided) {
        deferredFetch = true
      }
      continue
    }

    ctx.ensureAccumTarget()

    // Stage 1: Accumulate exact real-cell occupancy into rawFbo
    gl.bindFramebuffer(gl.FRAMEBUFFER, ctx.rawFbo)
    gl.viewport(0, 0, fbW, fbH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)

    anyCellsDrawn = true
    gl.useProgram(progs.progCellAccum)
    gl.uniform2f(progs.uCellAccum.anchorOffset, batch.anchorX - vbX, batch.anchorY + vbY)
    gl.uniform2f(progs.uCellAccum.camScale, camScaleX, camScaleY)
    gl.uniform2f(progs.uCellAccum.viewportPx, fbW, fbH)
    gl.uniform2f(progs.uCellAccum.invViewport2, invFbW2, invFbH2)
    const zoomGrowT = Math.max(0, Math.min(1, (0.95 - avgCellHeightCssPx) / 0.55))
    const baseMinPx = spec.selectionPreview
      ? Math.max(1.0, (1.0 + 1.3 * zoomGrowT) * dpr)
      : Math.max(1.0, (1.0 + 1.0 * zoomGrowT) * dpr)
    const denseMinPx = 1.0
    const vividMinDrawPx = baseMinPx + (denseMinPx - baseMinPx) * denseT
    gl.uniform1f(progs.uCellAccum.minDrawPx, isVividLayer ? vividMinDrawPx : 1.0)
    gl.uniform1f(progs.uCellAccum.solidMix, isVividLayer && !spec.userOutline ? 1.0 : 0.0)
    const drawRes = drawBatchVisible(ctx, batch, vx0, vy0, vx1, vy1, deferChunkFetch ? 900_000 : 0)
    if (drawRes.strided) deferredFetch = true
    if (!drawRes.drew) {
      continue
    }

    // Stage 1.5: Tight separable Gaussian bridge ONLY for non-vivid sub-row chunk draws
    if (layerApplyBlur) {
      gl.disable(gl.BLEND)
      gl.useProgram(progs.progBlur)
      gl.bindVertexArray(ctx.emptyVao)
      gl.activeTexture(gl.TEXTURE0)
      gl.uniform1i(progs.uBlur.srcTex, 0)
      gl.uniform1i(progs.uBlur.halfTaps, blurHalfTaps)
      gl.uniform1f(progs.uBlur.inv2Sig2, blurInv2Sig2)
      gl.uniform2i(progs.uBlur.maxCoord, fbW - 1, fbH - 1)

      gl.bindFramebuffer(gl.FRAMEBUFFER, ctx.blurFbo)
      gl.viewport(0, 0, fbW, fbH)
      gl.bindTexture(gl.TEXTURE_2D, ctx.rawTex)
      gl.uniform2i(progs.uBlur.dir, blurStep, 0)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      gl.bindFramebuffer(gl.FRAMEBUFFER, ctx.accumFbo)
      gl.viewport(0, 0, fbW, fbH)
      gl.bindTexture(gl.TEXTURE_2D, ctx.blurTex)
      gl.uniform2i(progs.uBlur.dir, 0, blurStep)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.bindVertexArray(null)
      gl.enable(gl.BLEND)
    }

    // Stage 2: Composite crisp solid highlight onto screen backbuffer
    const vividMode = isVividLayer ? (spec.selectionPreview ? 2 : 1) : 0
    const vividFloor = 0.84 - 0.06 * denseT
    const dilatePx = vividMode === 0
      ? 0
      : (denseT >= 0.45
          ? 0
          : (spec.selectionPreview
              ? Math.max(1, Math.min(2, Math.round(1.0 * dpr)))
              : 0))

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, fbW, fbH)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.useProgram(progs.progComposite)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, ctx.rawTex)
    gl.uniform1i(progs.uComposite.rawTex, 0)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, layerApplyBlur ? ctx.accumTex : ctx.rawTex)
    gl.uniform1i(progs.uComposite.blurTex, 1)
    gl.activeTexture(gl.TEXTURE0)
    gl.uniform3f(progs.uComposite.color, cr, cg, cb)
    gl.uniform1f(progs.uComposite.opacity, opacity)
    gl.uniform1f(progs.uComposite.blurMix, layerApplyBlur ? blurMix : 0.0)
    gl.uniform1f(progs.uComposite.softEdge, spec.isOutline ? 0.0 : softEdge)
    gl.uniform1f(progs.uComposite.outlineEdge, spec.userOutline ? 2.0 : (spec.isOutline ? 1.0 : 0.0))
    gl.uniform1f(progs.uComposite.rawGamma, rawGamma)
    gl.uniform1f(progs.uComposite.visBoost, isBgOutline ? 0.0 : instanceVisBoost)
    gl.uniform1i(progs.uComposite.vividHighlight, vividMode)
    gl.uniform1f(progs.uComposite.vividFloor, vividFloor)
    gl.uniform1i(progs.uComposite.dilatePx, dilatePx)
    gl.uniform3f(progs.uComposite.rimColor, rimR, rimG, rimB)
    gl.uniform1f(progs.uComposite.rimAlpha, rimAlpha)
    gl.uniform2i(progs.uComposite.maxCoord, fbW - 1, fbH - 1)
    gl.bindVertexArray(ctx.emptyVao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindVertexArray(null)

    // Stage 3: Subtle AA hairlines around individual cells on FBO fallback
    const wantCellBorders = avgCellHeightCssPx >= 3.6
    if ((wantCellBorders || spec.userOutline) && batch.count > 0) {
      gl.useProgram(progs.progCellBorder)
      gl.uniform2f(progs.uCellBorder.anchorOffset, batch.anchorX - vbX, batch.anchorY + vbY)
      gl.uniform2f(progs.uCellBorder.camScale, camScaleX, camScaleY)
      gl.uniform2f(progs.uCellBorder.viewportPx, fbW, fbH)
      gl.uniform2f(progs.uCellBorder.invViewport2, invFbW2, invFbH2)
      if (spec.selectionPreview && !spec.userOutline) {
        gl.uniform3f(progs.uCellBorder.color, rimR, rimG, rimB)
        gl.uniform1f(progs.uCellBorder.colorScale, 1.0)
      } else {
        gl.uniform3f(progs.uCellBorder.color, cr, cg, cb)
        gl.uniform1f(progs.uCellBorder.colorScale, spec.userOutline ? 1.0 : (isDarkTheme ? 0.42 : 0.62))
      }
      gl.uniform1f(
        progs.uCellBorder.alpha,
        spec.selectionPreview
          ? 0.62
          : spec.userOutline
            ? (spec.dimBorder ? Math.max(0.24, opacity * 1.0) : Math.min(0.92, opacity + 0.14))
            : spec.isOutline
              ? Math.min(0.36, opacity * 1.15)
              : (spec.dimBorder ? Math.max(0.14, opacity * 0.55) : (isDarkTheme ? 0.52 : 0.44)),
      )
      gl.uniform1f(
        progs.uCellBorder.borderPx,
        spec.userOutline
          ? Math.max(0.95, dpr * 0.95)
          : spec.selectionPreview
            ? Math.max(0.65, dpr * 0.65)
            : Math.max(0.55, dpr * 0.55),
      )
      drawBatchVisible(ctx, batch, vx0, vy0, vx1, vy1)
    }
  }

  return { anyCellsDrawn, deferredFetch }
}
