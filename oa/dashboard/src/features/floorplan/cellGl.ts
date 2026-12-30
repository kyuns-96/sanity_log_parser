/**
 * WebGL2 EDA-style std-cell placement renderer with area-preserving pixel accumulation
 * (and graceful Canvas2D fallback when WebGL2 / EXT_color_buffer_float is unavailable).
 *
 * Modularized across:
 *  - `./gl/cellGlShaders.ts`: GLSL `#version 300 es` shaders & WebGL2 program/uniform compilation
 *  - `./gl/cellGlPasses.ts`: Multi-stage WebGL2 draw executors (live GPU heatmaps, per-cell VT/Drive,
 *    direct rect+border, R16F occupancy accumulation, and highlight overlays)
 */

import {
  CELL_SCOPE_BIT_CLK,
  CELL_SCOPE_BIT_COMB,
  CELL_SCOPE_MASK_ALL,
  cellMatchesScopeMask,
  type CellPackIndex,
  type CellPackStore,
  type ChunkBlockMeta,
  type DecodedChunkBlock,
} from './cellPack'
import type { CellNamePackStore, DeepModuleCellPoints } from './cellNamePack'
import type { DriveFocusBucket, HeatmapCellScope, VtFilterMode, VtFocusClass } from './densityMap'
import { clearGlOr2dCanvas, hexToRgbTuple, loseGlContextSafely } from './glUtils'
import {
  BATCH_STRIDE_BYTES,
  BATCH_STRIDE_WORDS,
  computeLayerDenseFactor,
  computeZoomBlur,
  createCellGlMultiDrawState,
  executeGpuLiveHeatmapDraw,
  executeHighlightAndOutlineDraws,
  executeVtColorCellsDraw,
  sumLayerNodeCells,
  type CellBatchResolveOptions,
  type CellGlCameraMetrics,
  type CellGlMultiDrawState,
  type CellGlPassContext,
  type DeepCellBatchResolveOptions,
  type GpuCellBatch,
  type ResolvedCellBatch,
  type WebGLMultiDrawInstancedBaseVertexBaseInstance,
} from './gl/cellGlPasses'
import { compileCellGlPrograms, disposeCellGlPrograms, type CellGlPrograms } from './gl/cellGlShaders'

export type CellRenderMode = 'idle' | 'coverage' | 'cells'
export type CellGpuHeatmapKind = 'none' | 'gpu_heatmap' | 'gpu_cells'

export interface CellHeatmapGpuOverlay {
  mode: 'cell_fc' | 'vt_ratio' | 'drive_strength'
  nodeIds: number[]
  opacity?: number
  /** Optional cell-kind scope filter (`comb` / `ff` / `seq` / `lat` / `clk`) overriding global `kindMask` for this heatmap. */
  cellScope?: HeatmapCellScope
  scopeMask?: number
  // Vth parameters
  vtSplitLlp?: boolean
  vtFocusClass?: VtFocusClass
  vtFilterMode?: VtFilterMode
  vtTargetFrac?: number
  vtNearFrac?: number
  vtHiFrac?: number
  // Drive parameters
  driveFocusBucket?: DriveFocusBucket
  driveMinPct?: number
  driveExcludeClock?: boolean
  driveScaleLo?: number
  driveScaleHi?: number
  driveLvtCut?: number
  driveDriveCut?: number
  /** Invoked whenever GPU live viewport-resolution heatmap/cells activates or deactivates. */
  onGpuHeatmapReady?: (active: boolean, kind: CellGpuHeatmapKind) => void
}

export interface CellVtColorOverlay {
  nodeIds: number[]
  splitLlp: boolean
  focusClass: VtFocusClass
  filterMode: VtFilterMode
  opacity?: number
  /** Invoked whenever zoom-in per-cell WebGL2 Vth rendering becomes fully ready (all visible chunks drawn) or inactive. */
  onVtCellsReady?: (ready: boolean) => void
}

export interface CellHighlightLayer {
  path: string
  color: string
  focused: boolean
  dimmed?: boolean
  /** True when this module layer is actively selected in the unified Select-to-Paint workflow. */
  selected?: boolean
  /** True when this layer is an unpainted selection preview (renders in vivid selection blue/cyan). */
  selectionPreview?: boolean
  /** When true, draw crisp colored cell/region outlines only instead of solid interior fills. */
  outlineOnly?: boolean
  nodeIds: number[]
  /** Deep-hierarchy module paths (`depth > cell_pack.hier_depth`) rendered on-demand via `cellNamePackStore`. */
  deepPaths?: string[]
}

export interface CellOutlineBackground {
  nodeIds: number[]
  color: string
  opacity: number
}

export interface CellRenderParams {
  width: number
  height: number
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  k: number
  zoom?: number
  baseOpacity?: number
  /** User-adjustable blur strength multiplier (`0` = off/crisp, `1` = default crisp-connected, `2` = stronger). */
  blurStrength?: number
  /** Subtle global std-cell footprint/outline painted lightly across the whole die underneath highlights. */
  backgroundOutline?: CellOutlineBackground | null
  /** Optional 4-bit functional cell-kind scope bitmask (v2/v3 packs): 1=COMB, 2=FF, 4=LAT, 8=CLK, 15=ALL. */
  kindMask?: number
  /** Optional zoom-in per-cell Vth coloring overlay (DAFPCELL v3, active when k < index.coverage.pixel_um). */
  vtColorOverlay?: CellVtColorOverlay | null
  /** Optional WebGL2 live viewport-resolution GPU heatmap / individual-cell overlay (cell_fc / vt_ratio / drive_strength). */
  heatmapGpuOverlay?: CellHeatmapGpuOverlay | null
  /** Theme flag for high-contrast selection frames matching `cellPaintOverlay.ts`. */
  isDarkTheme?: boolean
  /** Optional `DAFPNAME` store for on-demand rendering of deep-hierarchy modules (`depth > cell_pack.hier_depth`). */
  cellNamePackStore?: CellNamePackStore | null
  layers: CellHighlightLayer[]
  onDataReady: () => void
  /** Optional callback fired when L0 coverage blocks finish decoding (defaults to `onDataReady`). */
  onCoverageDataReady?: () => void
  /** When true (active rapid pan/wheel zoom), render cached chunks & L0 coverage without launching new chunk fetches. */
  deferChunkFetch?: boolean
  /** Invoked when visible missing chunks were skipped due to `deferChunkFetch`, so caller can schedule a settle refresh. */
  onDeferredChunkFetch?: () => void
}

// Soft cap for idle batches only; batches drawn in the current frame are never evicted.
const MAX_GPU_BATCHES = 256
const MAX_GPU_BATCH_BYTES = 256 * 1024 * 1024 // 256 MiB retained GPU VBO pool (up to 12.8M cells resident)

interface NodeIdsCacheKey {
  nodeIdsRef: readonly number[]
  nodeIdsCopy: Int32Array
}

function sameNodeIds(entry: NodeIdsCacheKey, nodeIds: readonly number[]): boolean {
  if (entry.nodeIdsRef === nodeIds) return true
  const copy = entry.nodeIdsCopy
  if (copy.length !== nodeIds.length) return false
  for (let i = 0; i < copy.length; i++) {
    if (copy[i] !== nodeIds[i]) return false
  }
  entry.nodeIdsRef = nodeIds
  return true
}

function hasChunkOverlappingBox(
  chunks: readonly ChunkBlockMeta[],
  dx0: number,
  dy0: number,
  spanX: number,
  spanY: number,
  invDbu: number,
  vx0: number,
  vy0: number,
  vx1: number,
  vy1: number,
  spillUm: number,
): boolean {
  for (let i = 0; i < chunks.length; i++) {
    const m = chunks[i]
    const cx0 = (dx0 + m.cx * spanX) * invDbu
    const cy0 = (dy0 + m.cy * spanY) * invDbu
    const cx1 = (dx0 + (m.cx + 1) * spanX) * invDbu + spillUm
    const cy1 = (dy0 + (m.cy + 1) * spanY) * invDbu + spillUm
    if (cx1 >= vx0 && cx0 <= vx1 && cy1 >= vy0 && cy0 <= vy1) return true
  }
  return false
}

/**
 * Returns true once zoomed in far enough that individual standard cell outlines are clearly
 * distinguishable for direct cell hover and Shift+drag auto-selection (`avgCellHeightCssPx >= 0.75`).
 */
export function areCellsDistinguishable(
  avgCellHeightUm: number,
  k: number,
  _zoom: number,
  _stageMinPx: number,
  _blurStrength: number,
): boolean {
  if (!(k > 0) || !(avgCellHeightUm > 0)) return false
  const avgCellHeightCssPx = avgCellHeightUm / k
  return avgCellHeightCssPx >= 0.75
}

export class CellPlacementRenderer {
  private readonly canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext | null = null
  private ctx2d: CanvasRenderingContext2D | null = null
  private readonly useWebGl: boolean
  private hasFloatFbo = false

  private progs: CellGlPrograms | null = null
  private emptyVao: WebGLVertexArrayObject | null = null
  private chunkSliceVao: WebGLVertexArrayObject | null = null
  private multiDrawInstancedExt: WebGLMultiDrawInstancedBaseVertexBaseInstance | null = null
  private readonly multiDrawState: CellGlMultiDrawState = createCellGlMultiDrawState()

  private rawFbo: WebGLFramebuffer | null = null
  private rawTex: WebGLTexture | null = null
  private accumFbo: WebGLFramebuffer | null = null
  private accumTex: WebGLTexture | null = null
  private blurFbo: WebGLFramebuffer | null = null
  private blurTex: WebGLTexture | null = null
  private accumW = 0
  private accumH = 0
  private rgbaRawFbo: WebGLFramebuffer | null = null
  private rgbaRawTex: WebGLTexture | null = null
  private rgbaBlurFbo: WebGLFramebuffer | null = null
  private rgbaBlurTex: WebGLTexture | null = null
  private rgbaAccumFbo: WebGLFramebuffer | null = null
  private rgbaAccumTex: WebGLTexture | null = null
  private rgbaAccumW = 0
  private rgbaAccumH = 0
  private rgbaFboReady = false

  private packId = ''
  private avgCellHeightUm = 1.5
  private sizeTableWUm = new Float32Array(0)
  private sizeTableHUm = new Float32Array(0)
  private sortTileCounts = new Int32Array(0)
  private sortTileOffsets = new Int32Array(0)
  private readonly cellBatches = new Map<string, GpuCellBatch>()
  /** Batch keys resolved during the current `render()`; evicting these would delete VAOs about to be drawn. */
  private readonly frameBatchKeys = new Set<string>()
  private gpuBatchBytes = 0
  private stagingBuf = new ArrayBuffer(65_536 * BATCH_STRIDE_BYTES)
  private stagingF32 = new Float32Array(this.stagingBuf)
  private stagingU32 = new Uint32Array(this.stagingBuf)

  private lastRenderStore: CellPackStore | null = null
  private lastRenderParams: CellRenderParams | null = null
  private contextLost = false

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    let glOk = false
    let hadWebGlBinding = false
    try {
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      })
      if (gl) {
        hadWebGlBinding = true
        if (gl.isContextLost()) {
          this.contextLost = true
        } else {
          this.hasFloatFbo = Boolean(
            gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'),
          )
          this.gl = gl
          this.initGl(gl)
          glOk = true
        }
      }
    } catch {
      this.gl = null
    }
    this.useWebGl = glOk
    if (!glOk && !hadWebGlBinding) {
      this.ctx2d = canvas.getContext('2d')
    }
  }

  private initGl(gl: WebGL2RenderingContext): void {
    this.multiDrawInstancedExt = gl.getExtension(
      'WEBGL_multi_draw_instanced_base_vertex_base_instance',
    ) as WebGLMultiDrawInstancedBaseVertexBaseInstance | null
    this.progs = compileCellGlPrograms(gl)
    this.emptyVao = gl.createVertexArray()
    this.chunkSliceVao = gl.createVertexArray()
    gl.bindVertexArray(this.chunkSliceVao)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribDivisor(0, 1)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribDivisor(1, 1)
    gl.bindVertexArray(null)
    this.rawFbo = gl.createFramebuffer()
    this.rawTex = gl.createTexture()
    this.accumFbo = gl.createFramebuffer()
    this.accumTex = gl.createTexture()
    this.blurFbo = gl.createFramebuffer()
    this.blurTex = gl.createTexture()
  }

  private clearPackResources(): void {
    const gl = this.gl
    if (gl) {
      for (const b of this.cellBatches.values()) {
        gl.deleteVertexArray(b.vao)
        gl.deleteBuffer(b.buf)
      }
    }
    this.cellBatches.clear()
    this.gpuBatchBytes = 0
    this.packId = ''
  }

  dispose(): void {
    this.clearPackResources()
    const gl = this.gl
    if (gl) {
      if (this.rawTex) gl.deleteTexture(this.rawTex)
      if (this.rawFbo) gl.deleteFramebuffer(this.rawFbo)
      if (this.accumTex) gl.deleteTexture(this.accumTex)
      if (this.accumFbo) gl.deleteFramebuffer(this.accumFbo)
      if (this.blurTex) gl.deleteTexture(this.blurTex)
      if (this.blurFbo) gl.deleteFramebuffer(this.blurFbo)
      if (this.rgbaRawTex) gl.deleteTexture(this.rgbaRawTex)
      if (this.rgbaRawFbo) gl.deleteFramebuffer(this.rgbaRawFbo)
      if (this.rgbaBlurTex) gl.deleteTexture(this.rgbaBlurTex)
      if (this.rgbaBlurFbo) gl.deleteFramebuffer(this.rgbaBlurFbo)
      if (this.rgbaAccumTex) gl.deleteTexture(this.rgbaAccumTex)
      if (this.rgbaAccumFbo) gl.deleteFramebuffer(this.rgbaAccumFbo)
      if (this.emptyVao) gl.deleteVertexArray(this.emptyVao)
      if (this.chunkSliceVao) gl.deleteVertexArray(this.chunkSliceVao)
      disposeCellGlPrograms(gl, this.progs)
      loseGlContextSafely(gl)
    }
    this.progs = null
    try {
      this.canvas.width = 0
      this.canvas.height = 0
    } catch { /* ignore */ }
    this.gl = null
    this.ctx2d = null
    this.contextLost = true
    this.lastRenderStore = null
    this.lastRenderParams = null
  }

  /** Synchronously re-render the last frame into the backbuffer (used right before canvas snapshot readback). */
  redrawLast(): void {
    if (this.lastRenderParams) {
      this.render(this.lastRenderStore, this.lastRenderParams)
    }
  }

  /**
   * Direct GPU-only camera redraw bypassing React reconciliation during active wheel-zoom / pan bursts.
   * Updates only camera uniforms and executes GPU instanced draws straight from resident VRAM VBOs.
   */
  redrawWithCamera(
    vbX: number,
    vbY: number,
    vbW: number,
    vbH: number,
    k: number,
    zoom: number,
    deferChunkFetch = true,
  ): CellRenderMode | null {
    if (!this.lastRenderParams || !this.lastRenderStore) return null
    return this.render(this.lastRenderStore, {
      ...this.lastRenderParams,
      vbX,
      vbY,
      vbW,
      vbH,
      k,
      zoom,
      deferChunkFetch,
    })
  }

  private syncPack(index: CellPackIndex): void {
    if (this.packId === index.pack_id) return
    this.clearPackResources()
    this.packId = index.pack_id

    const sizes = index.size_table_dbu
    const invDbu = 1 / index.dbu
    const wArr = new Float32Array(sizes.length)
    const hArr = new Float32Array(sizes.length)
    if (sizes.length > 0) {
      let sumH = 0
      for (let i = 0; i < sizes.length; i++) {
        const s = sizes[i]
        wArr[i] = s[0] * invDbu
        hArr[i] = s[1] * invDbu
        sumH += s[1]
      }
      this.avgCellHeightUm = Math.max(0.05, (sumH / sizes.length) * invDbu)
    } else {
      this.avgCellHeightUm = 1.5
    }
    this.sizeTableWUm = wArr
    this.sizeTableHUm = hArr
  }

  private ensureAccumTarget(gl: WebGL2RenderingContext, fbW: number, fbH: number): void {
    if (this.accumW === fbW && this.accumH === fbH) return
    this.accumW = fbW
    this.accumH = fbH
    const internalFmt = this.hasFloatFbo ? gl.R16F : gl.R8
    const pixelType = this.hasFloatFbo ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE
    for (const [tex, fbo] of [
      [this.rawTex, this.rawFbo],
      [this.accumTex, this.accumFbo],
      [this.blurTex, this.blurFbo],
    ] as const) {
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, fbW, fbH, 0, gl.RED, pixelType, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindTexture(gl.TEXTURE_2D, null)
  }

  private ensureRgbaAccumTarget(gl: WebGL2RenderingContext, fbW: number, fbH: number): boolean {
    if (!this.hasFloatFbo) return false
    if (this.rgbaAccumW === fbW && this.rgbaAccumH === fbH && this.rgbaRawTex) {
      return this.rgbaFboReady
    }
    this.rgbaAccumW = fbW
    this.rgbaAccumH = fbH
    if (!this.rgbaRawFbo) this.rgbaRawFbo = gl.createFramebuffer()
    if (!this.rgbaRawTex) this.rgbaRawTex = gl.createTexture()
    if (!this.rgbaBlurFbo) this.rgbaBlurFbo = gl.createFramebuffer()
    if (!this.rgbaBlurTex) this.rgbaBlurTex = gl.createTexture()
    if (!this.rgbaAccumFbo) this.rgbaAccumFbo = gl.createFramebuffer()
    if (!this.rgbaAccumTex) this.rgbaAccumTex = gl.createTexture()
    let ok = true
    for (const [tex, fbo] of [
      [this.rgbaRawTex, this.rgbaRawFbo],
      [this.rgbaBlurTex, this.rgbaBlurFbo],
      [this.rgbaAccumTex, this.rgbaAccumFbo],
    ] as const) {
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, fbW, fbH, 0, gl.RGBA, gl.HALF_FLOAT, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) ok = false
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindTexture(gl.TEXTURE_2D, null)
    this.rgbaFboReady = ok
    return ok
  }

  private ensureStagingCapacity(cellsNeeded: number): void {
    const bytesNeeded = cellsNeeded * BATCH_STRIDE_BYTES
    if (this.stagingBuf.byteLength >= bytesNeeded) return
    let nextBytes = Math.max(this.stagingBuf.byteLength, 65_536 * BATCH_STRIDE_BYTES)
    while (nextBytes < bytesNeeded) nextBytes *= 2
    this.stagingBuf = new ArrayBuffer(nextBytes)
    this.stagingF32 = new Float32Array(this.stagingBuf)
    this.stagingU32 = new Uint32Array(this.stagingBuf)
  }

  private evictOldBatches(gl: WebGL2RenderingContext): void {
    if (this.cellBatches.size <= MAX_GPU_BATCHES && this.gpuBatchBytes <= MAX_GPU_BATCH_BYTES) return
    for (const [k, old] of this.cellBatches) {
      if (this.frameBatchKeys.has(k)) continue
      this.cellBatches.delete(k)
      this.gpuBatchBytes -= old.bytes
      gl.deleteVertexArray(old.vao)
      gl.deleteBuffer(old.buf)
      if (this.cellBatches.size <= MAX_GPU_BATCHES && this.gpuBatchBytes <= MAX_GPU_BATCH_BYTES * 0.8) break
    }
  }

  /**
   * Build or reuse a single origin-anchored retained GPU batch VBO covering an overscanned viewport.
   * Inside the overscanned box, pan/zoom frames perform ZERO chunk lookups, ZERO CPU cell loops,
   * and issue ONE `gl.drawArraysInstanced` call per layer instead of thousands of per-chunk draw calls.
   */
  private resolveCellBatch(
    gl: WebGL2RenderingContext,
    store: CellPackStore,
    opts: CellBatchResolveOptions,
  ): ResolvedCellBatch | null {
    const {
      cacheKey,
      nodeIds,
      vx0,
      vy0,
      vx1,
      vy1,
      vbW,
      vbH,
      maxCells,
      maxChunks,
      kindMask,
      requireAttrs,
      deferChunkFetch,
      onDataReady,
      onDeferred,
    } = opts
    this.frameBatchKeys.add(cacheKey)
    const index = store.index
    const [dx0, dy0, dx1, dy1] = index.die_bbox_dbu
    const [spanX, spanY] = index.chunk_span_dbu
    const invDbu = 1 / index.dbu
    const dieX0Um = dx0 * invDbu
    const dieY0Um = dy0 * invDbu
    const dieX1Um = dx1 * invDbu
    const dieY1Um = dy1 * invDbu
    const curVbSpan = Math.max(vbW, vbH)
    const decodeRev = store.chunkDecodeRev

    const existing = this.cellBatches.get(cacheKey)
    const existingMatchesSpec = Boolean(
      existing
      && existing.kindMask === kindMask
      && existing.requireAttrs === requireAttrs
      && sameNodeIds(existing, nodeIds),
    )
    const existingCoversViewport = Boolean(
      existing
      && vx0 >= existing.overscanBox[0]
      && vx1 <= existing.overscanBox[2]
      && vy0 >= existing.overscanBox[1]
      && vy1 <= existing.overscanBox[3],
    )
    const existingIsFullDie = Boolean(existing && existing.overscanBox[0] <= -1e11)
    const existingGeomReusable = Boolean(
      existingMatchesSpec
      && existingCoversViewport
      && (existingIsFullDie || existing!.count <= 120_000 || curVbSpan >= existing!.builtVbSpan * 0.25),
    )

    let deferStreamingRebuild = false
    let skipBecauseNoNewChunks = false
    let existingHasUnfetched = false
    if (existing && existingGeomReusable && existing.hasMissing && existing.chunkDecodeRev !== decodeRev) {
      const mList = existing.missingChunks
      let newlyReadyCells = 0
      let stillMissing = 0
      for (let i = 0; i < mList.length; i++) {
        const m = mList[i]
        const dec = store.peekChunk(m.key)
        if (dec && (!requireAttrs || dec.attrs)) {
          newlyReadyCells += dec.cellCount
        } else {
          stillMissing += 1
          if (!existingHasUnfetched && !store.isChunkInflight(m.key)) {
            existingHasUnfetched = true
          }
        }
      }
      if (newlyReadyCells === 0) {
        skipBecauseNoNewChunks = true
        existing.chunkDecodeRev = decodeRev
      } else if (existing.count > 0 && stillMissing > 0 && store.hasPendingLoads) {
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
        const elapsed = nowMs - existing.builtAtMs
        const growthThreshold = Math.max(250_000, Math.floor(existing.count * 0.45))
        if (elapsed < 450 && newlyReadyCells < growthThreshold) {
          deferStreamingRebuild = true
        }
      }
    }

    const reuseExisting = existingMatchesSpec && (
      (existingGeomReusable && (!existing!.hasMissing || existing!.chunkDecodeRev === decodeRev || skipBecauseNoNewChunks || deferStreamingRebuild))
      || (deferChunkFetch && existing!.count > 0)
    )
    if (existing && reuseExisting) {
      this.cellBatches.delete(cacheKey)
      this.cellBatches.set(cacheKey, existing)
      let vpHasMissing = false
      if (existing.hasMissing && existing.missingChunks.length > 0) {
        if (deferChunkFetch) {
          onDeferred()
        } else if (deferStreamingRebuild || skipBecauseNoNewChunks) {
          if (existingHasUnfetched) store.ensureVisibleChunks(existing.missingChunks, onDataReady)
          else store.registerChunkReadyListener(onDataReady)
        } else {
          store.ensureVisibleChunks(existing.missingChunks, onDataReady)
        }
        const spillUm = Math.max(20, this.avgCellHeightUm * 20)
        vpHasMissing = hasChunkOverlappingBox(
          existing.missingChunks,
          dx0,
          dy0,
          spanX,
          spanY,
          invDbu,
          vx0,
          vy0,
          vx1,
          vy1,
          spillUm,
        )
      } else if (deferChunkFetch && (!existingCoversViewport || existing.chunkDecodeRev !== decodeRev)) {
        onDeferred()
      }
      return {
        batch: existing,
        vpHasMissing,
        estimatedCells: existing.builtVpCells,
        estimatedChunks: existing.builtVpChunks,
      }
    }

    let chosenRes: { metas: ChunkBlockMeta[]; totalCells: number } | null = null
    let ox0 = vx0
    let oy0 = vy0
    let ox1 = vx1
    let oy1 = vy1
    let isFullDieBatch = false
    const fullDieRes = store.visibleChunksForNodesCapped(nodeIds, dieX0Um - 1, dieY0Um - 1, dieX1Um + 1, dieY1Um + 1, maxCells, maxChunks)
    if (fullDieRes) {
      chosenRes = fullDieRes
      ox0 = -1e12
      oy0 = -1e12
      ox1 = 1e12
      oy1 = 1e12
      isFullDieBatch = true
    } else {
      const vpRes = store.visibleChunksForNodesCapped(nodeIds, vx0, vy0, vx1, vy1, maxCells, maxChunks)
      if (!vpRes) return null
      chosenRes = vpRes
      const padFrac = vpRes.totalCells <= 400_000 ? 0.65 : 0.30
      const candOx0 = vx0 - vbW * padFrac
      const candOx1 = vx1 + vbW * padFrac
      const candOy0 = vy0 - vbH * padFrac
      const candOy1 = vy1 + vbH * padFrac
      const osRes = store.visibleChunksForNodesCapped(
        nodeIds,
        candOx0,
        candOy0,
        candOx1,
        candOy1,
        maxCells,
        maxChunks,
      )
      if (osRes) {
        chosenRes = osRes
        ox0 = candOx0
        oy0 = candOy0
        ox1 = candOx1
        oy1 = candOy1
      }
    }

    const visMetas = chosenRes.metas
    let decoded: DecodedChunkBlock[] = []
    const missing: ChunkBlockMeta[] = []
    let maxDecodedCells = 0
    for (let i = 0; i < visMetas.length; i++) {
      const m = visMetas[i]
      const dec = store.peekChunk(m.key)
      if (dec && (!requireAttrs || dec.attrs)) {
        decoded.push(dec)
        maxDecodedCells += dec.cellCount
      } else {
        missing.push(m)
      }
    }
    if (missing.length > 0) {
      if (deferChunkFetch) onDeferred()
      else store.ensureVisibleChunks(missing, onDataReady)
    }

    const gx = Math.max(1, index.chunk_grid[0])
    const gy = Math.max(1, index.chunk_grid[1])
    let useTileGrid = gx > 0 && gy > 0 && gx * gy <= 65_536 && spanX > 0 && spanY > 0
    if (useTileGrid) {
      for (let ci = 0; ci < decoded.length; ci++) {
        const ch = decoded[ci]
        if (ch.cx < 0 || ch.cx >= gx || ch.cy < 0 || ch.cy >= gy) {
          useTileGrid = false
          break
        }
      }
    }

    const tileCount = useTileGrid ? gx * gy : 0
    if (decoded.length > 1) {
      if (useTileGrid && decoded.length >= 64) {
        if (this.sortTileCounts.length < tileCount) {
          this.sortTileCounts = new Int32Array(tileCount)
          this.sortTileOffsets = new Int32Array(tileCount)
        }
        const counts = this.sortTileCounts
        const offsets = this.sortTileOffsets
        counts.fill(0, 0, tileCount)
        for (let ci = 0; ci < decoded.length; ci++) {
          const ch = decoded[ci]
          counts[ch.cy * gx + ch.cx] += 1
        }
        let acc = 0
        for (let ti = 0; ti < tileCount; ti++) {
          offsets[ti] = acc
          acc += counts[ti]
        }
        const sorted = new Array<DecodedChunkBlock>(decoded.length)
        for (let ci = 0; ci < decoded.length; ci++) {
          const ch = decoded[ci]
          const ti = ch.cy * gx + ch.cx
          sorted[offsets[ti]++] = ch
        }
        decoded = sorted
      } else {
        decoded.sort((a, b) => (a.cy * gx + a.cx) - (b.cy * gx + b.cx))
      }
    }

    const anchorX = isFullDieBatch ? dieX0Um : vx0
    const anchorY = isFullDieBatch ? dieY0Um : vy1
    this.ensureStagingCapacity(Math.max(1, maxDecodedCells))
    const f32 = this.stagingF32
    const u32 = this.stagingU32
    const sizeWUm = this.sizeTableWUm
    const sizeHUm = this.sizeTableHUm
    const sizeTableLen = sizeWUm.length
    const qUm = index.pos_quantum_dbu * invDbu
    const hasCellKinds = store.hasCellKinds
    const allKinds = !hasCellKinds || (kindMask & CELL_SCOPE_MASK_ALL) === CELL_SCOPE_MASK_ALL

    const tileOriginX = dx0 * invDbu
    const tileOriginY = dy0 * invDbu
    const tileStepX = spanX * invDbu
    const tileStepY = spanY * invDbu
    const tileStarts = useTileGrid ? new Int32Array(tileCount) : new Int32Array(0)
    const tileCounts = useTileGrid ? new Int32Array(tileCount) : new Int32Array(0)
    const tileBounds = useTileGrid ? new Float32Array(tileCount * 4) : new Float32Array(0)
    let nonEmptyTiles = 0
    let singleTileIdx = -1
    let tileNegSpillX = 0
    let tilePosSpillX = 0
    let tileNegSpillY = 0
    let tilePosSpillY = 0

    const spanBounds = useTileGrid ? new Float32Array(0) : new Float32Array(decoded.length * 4)
    const spanStarts = useTileGrid ? new Int32Array(0) : new Int32Array(decoded.length)
    const spanCounts = useTileGrid ? new Int32Array(0) : new Int32Array(decoded.length)
    let spanLen = 0
    let outCount = 0
    let wOff = 0
    for (let ci = 0; ci < decoded.length; ci++) {
      const ch = decoded[ci]
      const origX = (dx0 + ch.cx * spanX) * invDbu
      const origY = (dy0 + ch.cy * spanY) * invDbu
      const xs = ch.xs
      const ys = ch.ys
      const sids = ch.sizeIdx
      const attrs = ch.attrs
      const n = ch.cellCount
      const chunkStart = outCount
      let bMinX = Infinity
      let bMinY = Infinity
      let bMaxX = -Infinity
      let bMaxY = -Infinity
      for (let i = 0; i < n; i++) {
        const rawSid = sids[i]
        let kind = 0
        let sid = rawSid
        if (hasCellKinds) {
          kind = (rawSid >> 14) & 3
          if (!allKinds && !cellMatchesScopeMask(kind, attrs ? attrs[i] : undefined, kindMask)) continue
          sid = rawSid & 0x3fff
        }
        if (sid >= sizeTableLen) continue
        const cx0 = origX + xs[i] * qUm
        const cy0 = origY + ys[i] * qUm
        const cw = sizeWUm[sid]
        const chUm = sizeHUm[sid]
        if (!isFullDieBatch && (cx0 + cw < ox0 || cx0 > ox1 || cy0 + chUm < oy0 || cy0 > oy1)) continue
        const cx1 = cx0 + cw
        const cy1 = cy0 + chUm
        if (cx0 < bMinX) bMinX = cx0
        if (cy0 < bMinY) bMinY = cy0
        if (cx1 > bMaxX) bMaxX = cx1
        if (cy1 > bMaxY) bMaxY = cy1
        f32[wOff] = cx0 - anchorX
        f32[wOff + 1] = cy0 - anchorY
        f32[wOff + 2] = cw
        f32[wOff + 3] = chUm
        u32[wOff + 4] = ((attrs ? attrs[i] : 0) & 0xff) | (kind << 8)
        wOff += BATCH_STRIDE_WORDS
        outCount += 1
      }
      if (outCount > chunkStart) {
        const added = outCount - chunkStart
        if (useTileGrid) {
          const ti = ch.cy * gx + ch.cx
          const tbo = ti * 4
          if (tileCounts[ti] === 0) {
            tileStarts[ti] = chunkStart
            tileCounts[ti] = added
            tileBounds[tbo] = bMinX
            tileBounds[tbo + 1] = bMinY
            tileBounds[tbo + 2] = bMaxX
            tileBounds[tbo + 3] = bMaxY
            nonEmptyTiles += 1
            singleTileIdx = ti
          } else {
            tileCounts[ti] += added
            if (bMinX < tileBounds[tbo]) tileBounds[tbo] = bMinX
            if (bMinY < tileBounds[tbo + 1]) tileBounds[tbo + 1] = bMinY
            if (bMaxX > tileBounds[tbo + 2]) tileBounds[tbo + 2] = bMaxX
            if (bMaxY > tileBounds[tbo + 3]) tileBounds[tbo + 3] = bMaxY
          }
          const nomX0 = tileOriginX + ch.cx * tileStepX
          const nomX1 = nomX0 + tileStepX
          const nomY0 = tileOriginY + ch.cy * tileStepY
          const nomY1 = nomY0 + tileStepY
          if (nomX0 - bMinX > tileNegSpillX) tileNegSpillX = nomX0 - bMinX
          if (bMaxX - nomX1 > tilePosSpillX) tilePosSpillX = bMaxX - nomX1
          if (nomY0 - bMinY > tileNegSpillY) tileNegSpillY = nomY0 - bMinY
          if (bMaxY - nomY1 > tilePosSpillY) tilePosSpillY = bMaxY - nomY1
        } else {
          const bo = spanLen * 4
          spanBounds[bo] = bMinX
          spanBounds[bo + 1] = bMinY
          spanBounds[bo + 2] = bMaxX
          spanBounds[bo + 3] = bMaxY
          spanStarts[spanLen] = chunkStart
          spanCounts[spanLen] = added
          spanLen += 1
        }
      }
    }

    const byteLen = outCount * BATCH_STRIDE_BYTES
    let vao: WebGLVertexArrayObject
    let buf: WebGLBuffer
    if (existing) {
      vao = existing.vao
      buf = existing.buf
      this.gpuBatchBytes -= existing.bytes
      this.cellBatches.delete(cacheKey)
    } else {
      vao = gl.createVertexArray()!
      buf = gl.createBuffer()!
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, BATCH_STRIDE_BYTES, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, BATCH_STRIDE_BYTES, 16)
      gl.vertexAttribDivisor(1, 1)
      gl.bindVertexArray(null)
    }

    if (outCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(this.stagingBuf, 0, byteLen), gl.STATIC_DRAW)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
    }

    const batch: GpuCellBatch = {
      vao,
      buf,
      count: outCount,
      bytes: byteLen,
      builtVpCells: chosenRes.totalCells,
      builtVpChunks: chosenRes.metas.length,
      anchorX,
      anchorY,
      overscanBox: [ox0, oy0, ox1, oy1],
      builtVbSpan: curVbSpan,
      kindMask,
      requireAttrs,
      nodeIdsRef: nodeIds,
      nodeIdsCopy: existing && sameNodeIds(existing, nodeIds) ? existing.nodeIdsCopy : Int32Array.from(nodeIds),
      chunkDecodeRev: decodeRev,
      builtAtMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      missingChunks: missing,
      hasMissing: missing.length > 0,
      useTileGrid,
      tileGridW: gx,
      tileGridH: gy,
      tileOriginX,
      tileOriginY,
      tileStepX,
      tileStepY,
      tileNegSpillX,
      tilePosSpillX,
      tileNegSpillY,
      tilePosSpillY,
      tileStarts,
      tileCounts,
      tileBounds,
      nonEmptyTiles,
      singleTileIdx,
      chunkSpanBounds: spanBounds,
      chunkSpanStarts: spanStarts,
      chunkSpanCounts: spanCounts,
      chunkSpanLen: spanLen,
    }
    this.cellBatches.set(cacheKey, batch)
    this.gpuBatchBytes += byteLen
    this.evictOldBatches(gl)

    const spillUm = Math.max(20, this.avgCellHeightUm * 20)
    const vpHasMissing = missing.length > 0 && hasChunkOverlappingBox(
      missing,
      dx0,
      dy0,
      spanX,
      spanY,
      invDbu,
      vx0,
      vy0,
      vx1,
      vy1,
      spillUm,
    )
    return {
      batch,
      vpHasMissing,
      estimatedCells: chosenRes.totalCells,
      estimatedChunks: chosenRes.metas.length,
    }
  }

  private resolveDeepCellBatch(
    gl: WebGL2RenderingContext,
    store: CellPackStore,
    nameStore: CellNamePackStore,
    opts: DeepCellBatchResolveOptions,
  ): ResolvedCellBatch | null {
    const {
      cacheKey,
      deepPaths,
      vx0,
      vy0,
      vx1,
      vy1,
      avgCellHeightCssPx,
      kindMask,
      deferChunkFetch,
      onDataReady,
      onDeferred,
    } = opts
    if (!deepPaths.length) return null
    this.frameBatchKeys.add(cacheKey)

    const loadedSets: DeepModuleCellPoints[] = []
    let anyMissingDeep = false
    for (let i = 0; i < deepPaths.length; i++) {
      const dp = deepPaths[i]
      const cached = nameStore.getDeepModuleCells(dp)
      if (cached) {
        if (cached.count > 0) loadedSets.push(cached)
      } else {
        anyMissingDeep = true
        if (deferChunkFetch) onDeferred()
        else nameStore.ensureDeepModuleCells(dp, onDataReady)
      }
    }

    const wantExactBoxes = avgCellHeightCssPx >= 1.1
    const decodeRev = store.chunkDecodeRev
    const deepRev = nameStore.deepModuleRev
    const sig = deepPaths.join('\0')
    const existing = this.cellBatches.get(cacheKey)
    const exactFresh = !wantExactBoxes || (Boolean(existing?.deepExactMode) && existing?.chunkDecodeRev === decodeRev)
    if (
      existing
      && existing.deepSignature === sig
      && existing.kindMask === kindMask
      && existing.deepRev === deepRev
      && exactFresh
      && (!existing.hasMissing || !wantExactBoxes)
    ) {
      this.cellBatches.delete(cacheKey)
      this.cellBatches.set(cacheKey, existing)
      return {
        batch: existing,
        vpHasMissing: anyMissingDeep,
        estimatedCells: existing.count,
        estimatedChunks: loadedSets.length,
      }
    }

    if (!loadedSets.length) return null

    const [dx0, dy0, dx1, dy1] = nameStore.index.die_bbox_um
    const dieW = Math.max(dx1 - dx0, 1e-6)
    const dieH = Math.max(dy1 - dy0, 1e-6)
    const qStepX = dieW / 65535
    const qStepY = dieH / 65535
    const tolUm = Math.max(0.25, Math.hypot(qStepX, qStepY) * 1.8)
    const avgH = Math.max(0.15, store.avgCellHeightUm)
    const allKinds = (kindMask & CELL_SCOPE_MASK_ALL) === CELL_SCOPE_MASK_ALL
    const deepStdAllowed = (kindMask & (CELL_SCOPE_BIT_COMB | CELL_SCOPE_BIT_CLK)) !== 0

    const missingExactChunks: ChunkBlockMeta[] = []
    const ancestorNodeSets: (ReadonlySet<number> | null)[] = loadedSets.map(ds => {
      const ancIds = store.findDeepestAncestorNodeIds(ds.path)
      return ancIds && ancIds.length > 0 ? new Set<number>(ancIds) : null
    })
    if (wantExactBoxes) {
      const seenMissing = new Set<string>()
      for (let si = 0; si < loadedSets.length; si++) {
        const ds = loadedSets[si]
        const [bx0, by0, bx1, by1] = ds.bboxUm
        if (bx1 < vx0 || bx0 > vx1 || by1 < vy0 || by0 > vy1) continue
        const ancIds = store.findDeepestAncestorNodeIds(ds.path)
        if (!ancIds || !ancIds.length) continue
        const qx0 = Math.max(vx0, bx0 - avgH * 4)
        const qy0 = Math.max(vy0, by0 - avgH * 4)
        const qx1 = Math.min(vx1, bx1 + avgH * 4)
        const qy1 = Math.min(vy1, by1 + avgH * 4)
        const res = store.visibleChunksForNodesCapped(ancIds, qx0, qy0, qx1, qy1, 500_000, 128)
        if (!res) continue
        for (let mi = 0; mi < res.metas.length; mi++) {
          const m = res.metas[mi]
          if (!store.getChunk(m.key) && !seenMissing.has(m.key)) {
            seenMissing.add(m.key)
            missingExactChunks.push(m)
          }
        }
      }
      if (missingExactChunks.length > 0) {
        if (deferChunkFetch) onDeferred()
        else store.ensureVisibleChunks(missingExactChunks, onDataReady)
      }
    }

    let totalCap = 0
    for (let i = 0; i < loadedSets.length; i++) totalCap += loadedSets[i].count
    this.ensureStagingCapacity(Math.max(1, totalCap))
    const f32 = this.stagingF32
    const u32 = this.stagingU32
    const anchorX = dx0
    const anchorY = dy0
    const tmpRect = new Float64Array(4)

    const spanBounds = new Float32Array(loadedSets.length * 4)
    const spanStarts = new Int32Array(loadedSets.length)
    const spanCounts = new Int32Array(loadedSets.length)
    let spanLen = 0
    let outCount = 0
    let wOff = 0

    for (let si = 0; si < loadedSets.length; si++) {
      const ds = loadedSets[si]
      const ancSet = ancestorNodeSets[si]
      const xq = ds.xq
      const yq = ds.yq
      const kinds = ds.kinds
      const n = ds.count
      const start = outCount
      let bMinX = Infinity
      let bMinY = Infinity
      let bMaxX = -Infinity
      let bMaxY = -Infinity

      for (let i = 0; i < n; i++) {
        const kCode = kinds[i] & 3
        if (!allKinds) {
          if (kCode === 0 ? !deepStdAllowed : ((kindMask >> kCode) & 1) === 0) continue
        }
        let cx0 = dx0 + (xq[i] / 65535) * dieW
        let cy0 = dy0 + (yq[i] / 65535) * dieH
        let cw = kCode === 1 ? avgH * 2.4 : (kCode === 2 ? avgH * 1.9 : avgH * 1.15)
        let chUm = avgH

        if (wantExactBoxes && store.findCellBoxNearOrigin(cx0, cy0, tolUm, kCode, tmpRect, ancSet)) {
          cx0 = tmpRect[0]
          cy0 = tmpRect[1]
          cw = tmpRect[2]
          chUm = tmpRect[3]
        }

        const cx1 = cx0 + cw
        const cy1 = cy0 + chUm
        if (cx0 < bMinX) bMinX = cx0
        if (cy0 < bMinY) bMinY = cy0
        if (cx1 > bMaxX) bMaxX = cx1
        if (cy1 > bMaxY) bMaxY = cy1
        f32[wOff] = cx0 - anchorX
        f32[wOff + 1] = cy0 - anchorY
        f32[wOff + 2] = cw
        f32[wOff + 3] = chUm
        u32[wOff + 4] = kCode << 8
        wOff += BATCH_STRIDE_WORDS
        outCount += 1
      }

      if (outCount > start) {
        const bo = spanLen * 4
        spanBounds[bo] = bMinX
        spanBounds[bo + 1] = bMinY
        spanBounds[bo + 2] = bMaxX
        spanBounds[bo + 3] = bMaxY
        spanStarts[spanLen] = start
        spanCounts[spanLen] = outCount - start
        spanLen += 1
      }
    }

    const byteLen = outCount * BATCH_STRIDE_BYTES
    let vao: WebGLVertexArrayObject
    let buf: WebGLBuffer
    if (existing) {
      vao = existing.vao
      buf = existing.buf
      this.gpuBatchBytes -= existing.bytes
      this.cellBatches.delete(cacheKey)
    } else {
      vao = gl.createVertexArray()!
      buf = gl.createBuffer()!
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, BATCH_STRIDE_BYTES, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, BATCH_STRIDE_BYTES, 16)
      gl.vertexAttribDivisor(1, 1)
      gl.bindVertexArray(null)
    }

    if (outCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(this.stagingBuf, 0, byteLen), gl.STATIC_DRAW)
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
    }

    const batch: GpuCellBatch = {
      vao,
      buf,
      count: outCount,
      bytes: byteLen,
      builtVpCells: outCount,
      builtVpChunks: loadedSets.length,
      anchorX,
      anchorY,
      overscanBox: [-1e12, -1e12, 1e12, 1e12],
      builtVbSpan: 0,
      kindMask,
      requireAttrs: false,
      nodeIdsRef: [],
      nodeIdsCopy: new Int32Array(0),
      chunkDecodeRev: decodeRev,
      builtAtMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      missingChunks: missingExactChunks,
      hasMissing: missingExactChunks.length > 0 || anyMissingDeep,
      deepSignature: sig,
      deepRev,
      deepExactMode: wantExactBoxes,
      useTileGrid: false,
      tileGridW: 0,
      tileGridH: 0,
      tileOriginX: 0,
      tileOriginY: 0,
      tileStepX: 0,
      tileStepY: 0,
      tileNegSpillX: 0,
      tilePosSpillX: 0,
      tileNegSpillY: 0,
      tilePosSpillY: 0,
      tileStarts: new Int32Array(0),
      tileCounts: new Int32Array(0),
      tileBounds: new Float32Array(0),
      nonEmptyTiles: 0,
      singleTileIdx: -1,
      chunkSpanBounds: spanBounds,
      chunkSpanStarts: spanStarts,
      chunkSpanCounts: spanCounts,
      chunkSpanLen: spanLen,
    }
    this.cellBatches.set(cacheKey, batch)
    this.gpuBatchBytes += byteLen
    this.evictOldBatches(gl)

    return {
      batch,
      vpHasMissing: anyMissingDeep || missingExactChunks.length > 0,
      estimatedCells: outCount,
      estimatedChunks: loadedSets.length,
    }
  }

  render(store: CellPackStore | null, params: CellRenderParams): CellRenderMode {
    this.lastRenderStore = store
    this.lastRenderParams = params
    this.frameBatchKeys.clear()
    if (this.contextLost || (this.gl && this.gl.isContextLost())) {
      this.contextLost = true
      return 'idle'
    }
    const { width, height, vbX, vbY, vbW, vbH, k, layers, backgroundOutline, onDataReady } = params
    const deferChunkFetch = Boolean(params.deferChunkFetch)
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
    const fbW = Math.max(1, Math.round(width * dpr))
    const fbH = Math.max(1, Math.round(height * dpr))
    if (this.canvas.width !== fbW || this.canvas.height !== fbH) {
      this.canvas.width = fbW
      this.canvas.height = fbH
    }

    const hasBg = Boolean(backgroundOutline && backgroundOutline.nodeIds.length > 0 && backgroundOutline.opacity > 0.005)
    const hmOv = params.heatmapGpuOverlay
    const hasHmOv = Boolean(
      hmOv && hmOv.nodeIds.length > 0 && store
      && (hmOv.mode === 'cell_fc' || store.hasCellAttrs),
    )
    const vtOv = params.vtColorOverlay
    const hasVtOv = Boolean(!hasHmOv && vtOv && vtOv.nodeIds.length > 0 && store?.hasCellAttrs)
    if (!store || (!layers.length && !hasBg && !hasVtOv && !hasHmOv) || !(k > 0)) {
      vtOv?.onVtCellsReady?.(false)
      hmOv?.onGpuHeatmapReady?.(false, 'none')
      clearGlOr2dCanvas(this.canvas, this.gl, this.ctx2d)
      return 'idle'
    }

    this.syncPack(store.index)
    const index = store.index
    const wantCells = k < index.coverage.pixel_um
    const vx0 = vbX
    const vx1 = vbX + vbW
    const vy0 = -(vbY + vbH)
    const vy1 = -vbY

    if (!this.useWebGl || !this.gl || !this.progs) {
      hmOv?.onGpuHeatmapReady?.(false, 'none')
      return this.renderCanvas2dFallback(store, params, dpr, wantCells, vx0, vy0, vx1, vy1)
    }

    const gl = this.gl
    const progs = this.progs
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, fbW, fbH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)

    const [dx0, dy0, dx1, dy1] = index.die_bbox_dbu
    const invDbu = 1 / index.dbu
    const cam: CellGlCameraMetrics = {
      fbW,
      fbH,
      width,
      height,
      dpr,
      vbX,
      vbY,
      vbW,
      vbH,
      vx0,
      vy0,
      vx1,
      vy1,
      k,
      zoomVal: params.zoom ?? 1,
      camScaleX: fbW / Math.max(1e-6, vbW),
      camScaleY: fbH / Math.max(1e-6, vbH),
      invFbW2: 2.0 / fbW,
      invFbH2: 2.0 / fbH,
      dieWUm: (dx1 - dx0) * invDbu,
      dieHUm: (dy1 - dy0) * invDbu,
      avgCellHeightCssPx: this.avgCellHeightUm / k,
    }

    let accumReady = false
    const execCtx: CellGlPassContext = {
      gl,
      progs,
      emptyVao: this.emptyVao,
      chunkSliceVao: this.chunkSliceVao,
      multiDrawInstancedExt: this.multiDrawInstancedExt,
      multiDrawState: this.multiDrawState,
      rawFbo: this.rawFbo,
      rawTex: this.rawTex,
      accumFbo: this.accumFbo,
      accumTex: this.accumTex,
      blurFbo: this.blurFbo,
      blurTex: this.blurTex,
      getRgbaTargets: () => ({
        rgbaRawFbo: this.rgbaRawFbo,
        rgbaRawTex: this.rgbaRawTex,
        rgbaBlurFbo: this.rgbaBlurFbo,
        rgbaBlurTex: this.rgbaBlurTex,
        rgbaAccumFbo: this.rgbaAccumFbo,
        rgbaAccumTex: this.rgbaAccumTex,
      }),
      ensureAccumTarget: () => {
        if (!accumReady) {
          this.ensureAccumTarget(gl, fbW, fbH)
          accumReady = true
        }
      },
      ensureRgbaAccumTarget: () => this.ensureRgbaAccumTarget(gl, fbW, fbH),
      avgCellHeightUm: this.avgCellHeightUm,
      resolveCellBatch: opts => this.resolveCellBatch(gl, store, opts),
      resolveDeepCellBatch: (nameStore, opts) => this.resolveDeepCellBatch(gl, store, nameStore, opts),
    }

    const userOpacity = Math.max(0.15, Math.min(1.0, params.baseOpacity ?? 1.0))
    const kindMask = params.kindMask ?? CELL_SCOPE_MASK_ALL

    const hmRes = executeGpuLiveHeatmapDraw(execCtx, store, cam, hmOv, hasHmOv, kindMask, deferChunkFetch, onDataReady)
    const alreadyVtCells = hmRes.active && hmOv?.mode === 'vt_ratio' && hmRes.kind === 'gpu_cells'
    const vtRes = executeVtColorCellsDraw(
      execCtx,
      store,
      cam,
      vtOv,
      hasVtOv,
      wantCells,
      alreadyVtCells,
      kindMask,
      deferChunkFetch,
      onDataReady,
    )
    const hlRes = executeHighlightAndOutlineDraws(execCtx, store, cam, {
      layers,
      backgroundOutline,
      hasBg,
      vtCellsReady: vtRes.vtCellsReady,
      gpuHeatmapActive: hmRes.active,
      isDarkTheme: Boolean(params.isDarkTheme),
      userOpacity,
      blurStrength: params.blurStrength ?? 1.0,
      kindMask,
      cellNamePackStore: params.cellNamePackStore ?? null,
      deferChunkFetch,
      onDataReady,
    })

    if (hmRes.deferredFetch || vtRes.deferredFetch || hlRes.deferredFetch) {
      params.onDeferredChunkFetch?.()
    }
    return 'cells'
  }

  private renderCanvas2dFallback(
    store: CellPackStore,
    params: CellRenderParams,
    dpr: number,
    wantCells: boolean,
    vx0: number,
    vy0: number,
    vx1: number,
    vy1: number,
  ): CellRenderMode {
    const ctx = this.ctx2d
    if (!ctx) return 'idle'
    const { width, height, vbX, vbY, k, layers, backgroundOutline, onDataReady } = params
    const deferChunkFetch = Boolean(params.deferChunkFetch)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)

    const index = store.index
    const [dx0, dy0] = index.die_bbox_dbu
    const [spanX, spanY] = index.chunk_span_dbu
    const invDbu = 1 / index.dbu
    const invK = 1 / k
    const qUm = index.pos_quantum_dbu * invDbu
    const avgCellHeightCssPx = this.avgCellHeightUm * invK
    const { blurT } = computeZoomBlur(
      avgCellHeightCssPx,
      params.zoom ?? 1,
      Math.min(width, height),
      params.blurStrength ?? 1.0,
    )
    const drawBorders = avgCellHeightCssPx >= 4.0 && blurT === 0

    let deferredAnyFetch = false
    const userOpacity = Math.max(0.15, Math.min(1.0, params.baseOpacity ?? 1.0))
    const vtOv = params.vtColorOverlay
    let vtCellsReady2d = false
    const vtPixelUm = index.vt_raster?.pixel_um ?? 0
    const wantVtCells2d = wantCells && (params.zoom ?? 1) >= 2.0 && (avgCellHeightCssPx >= 1.0 || (vtPixelUm > 0 && k < vtPixelUm * 0.25))
    if (vtOv && vtOv.nodeIds.length > 0 && store.hasCellAttrs && wantVtCells2d) {
      const vtRes = store.visibleChunksForNodesCapped(vtOv.nodeIds, vx0, vy0, vx1, vy1, 120_000, 1_200)
      if (vtRes && vtRes.metas.length > 0) {
        const visVtMetas = vtRes.metas
        const decodedVt: DecodedChunkBlock[] = []
        const missingVtMetas: ChunkBlockMeta[] = []
        for (let i = 0; i < visVtMetas.length; i++) {
          const dec = store.getChunk(visVtMetas[i].key)
          if (dec && dec.attrs) decodedVt.push(dec)
          else missingVtMetas.push(visVtMetas[i])
        }
        if (missingVtMetas.length > 0) {
          if (deferChunkFetch) deferredAnyFetch = true
          else store.ensureVisibleChunks(missingVtMetas, onDataReady)
        }
        if (decodedVt.length > 0 && missingVtMetas.length === 0) {
          vtCellsReady2d = true
          const vtOp = Math.max(0.2, Math.min(1.0, vtOv.opacity ?? 0.92))
          const kindMask = params.kindMask ?? CELL_SCOPE_MASK_ALL
          const hasCellKinds = store.hasCellKinds
          const rawFocusCode =
            vtOv.focusClass === 'lvt' ? 1
              : vtOv.focusClass === 'rvt' ? 2
                : vtOv.focusClass === 'hvt' ? 3
                  : vtOv.focusClass === 'lvt_llp' ? 5
                    : vtOv.focusClass === 'rvt_llp' ? 6
                      : vtOv.focusClass === 'hvt_llp' ? 7
                        : 0
          const focusCode = vtOv.splitLlp ? rawFocusCode : (rawFocusCode >= 5 ? rawFocusCode - 4 : rawFocusCode)
          const vtPalette6: Record<number, string> = {
            1: `rgba(234,88,12,${(0.88 * vtOp).toFixed(2)})`,
            5: `rgba(234,179,8,${(0.88 * vtOp).toFixed(2)})`,
            2: `rgba(37,99,235,${(0.82 * vtOp).toFixed(2)})`,
            6: `rgba(6,182,212,${(0.82 * vtOp).toFixed(2)})`,
            3: `rgba(21,128,61,${(0.80 * vtOp).toFixed(2)})`,
            7: `rgba(132,204,22,${(0.80 * vtOp).toFixed(2)})`,
          }
          const vtPalette3: Record<number, string> = {
            1: `rgba(234,88,12,${(0.88 * vtOp).toFixed(2)})`,
            2: `rgba(37,99,235,${(0.80 * vtOp).toFixed(2)})`,
            3: `rgba(21,128,61,${(0.78 * vtOp).toFixed(2)})`,
          }
          const dimFill = `rgba(148,163,184,${(0.14 * vtOp).toFixed(2)})`
          const otherFill = `rgba(148,163,184,${(0.26 * vtOp).toFixed(2)})`
          ctx.strokeStyle = 'rgba(15,23,42,0.22)'
          ctx.lineWidth = 0.85
          for (const ch of decodedVt) {
            const origX = (dx0 + ch.cx * spanX) * invDbu
            const origY = (dy0 + ch.cy * spanY) * invDbu
            const attrs = ch.attrs!
            for (let i = 0; i < ch.cellCount; i++) {
              const rawSid = ch.sizeIdx[i]
              if (hasCellKinds) {
                const kind = (rawSid >> 14) & 3
                if (!cellMatchesScopeMask(kind, attrs[i], kindMask)) continue
              }
              const sz = index.size_table_dbu[hasCellKinds ? (rawSid & 0x3fff) : rawSid]
              if (!sz) continue
              const ux = origX + ch.xs[i] * qUm
              const uy = origY + ch.ys[i] * qUm
              const uw = sz[0] * invDbu
              const uh = sz[1] * invDbu
              if (ux + uw < vx0 || ux > vx1 || uy + uh < vy0 || uy > vy1) continue
              const rawVt = attrs[i] & 0x0f
              const vt = rawVt === 4 ? 1 : rawVt === 8 ? 5 : rawVt
              const fam = (vt === 1 || vt === 5) ? 1 : (vt === 2 || vt === 6) ? 2 : (vt === 3 || vt === 7) ? 3 : 0
              let fill = vtOv.splitLlp ? (vtPalette6[vt] ?? otherFill) : (vtPalette3[fam] ?? otherFill)
              if (focusCode !== 0) {
                const matched = vtOv.splitLlp ? vt === focusCode : fam === focusCode
                if (!matched) {
                  if (vtOv.filterMode === 'over' && (focusCode === 1 || focusCode === 5)) continue
                  fill = dimFill
                } else if (vtOv.filterMode === 'over' && fam === 1) {
                  fill = (vtOv.splitLlp && vt === 5)
                    ? `rgba(217,119,6,${(0.94 * vtOp).toFixed(2)})`
                    : `rgba(220,38,38,${(0.94 * vtOp).toFixed(2)})`
                }
              } else if (vtOv.filterMode === 'over') {
                if (fam !== 1) continue
                fill = (vtOv.splitLlp && vt === 5)
                  ? `rgba(217,119,6,${(0.95 * vtOp).toFixed(2)})`
                  : `rgba(220,38,38,${(0.95 * vtOp).toFixed(2)})`
              } else if (vtOv.filterMode === 'near' && fam !== 1) {
                fill = dimFill
              }
              const sx = (ux - vbX) * invK
              const sy = (-(uy + uh) - vbY) * invK
              const sw = Math.max(1, uw * invK)
              const sh = Math.max(1, uh * invK)
              ctx.fillStyle = fill
              ctx.fillRect(sx, sy, sw, sh)
              if (drawBorders && sh >= 4.0 && sw >= 3.2) {
                ctx.strokeRect(sx + 0.5, sy + 0.5, Math.max(0.5, sw - 1), Math.max(0.5, sh - 1))
              }
            }
          }
        }
      }
    }
    vtOv?.onVtCellsReady?.(vtCellsReady2d)

    const isDarkTheme = Boolean(params.isDarkTheme)
    const hasFocused = (layers.length > 1 && layers.some(l => l.focused && !l.selectionPreview)) || layers.some(l => l.dimmed)
    const orderedLayers = [
      ...layers.filter(l => !l.focused && !l.selected && !l.selectionPreview),
      ...layers.filter(l => l.focused && !l.selected && !l.selectionPreview),
      ...layers.filter(l => l.selected && !l.selectionPreview),
      ...layers.filter(l => l.selectionPreview),
    ]
    const nameStore2d = params.cellNamePackStore ?? null
    const items2d: { nodeIds: number[]; deepPaths?: string[]; color: string; opacity: number; isOutline: boolean; userOutline: boolean; selected: boolean; selectionPreview: boolean; isDim: boolean }[] = []
    if (backgroundOutline && backgroundOutline.nodeIds.length > 0 && backgroundOutline.opacity > 0.005 && !vtCellsReady2d) {
      items2d.push({ nodeIds: backgroundOutline.nodeIds, color: backgroundOutline.color, opacity: backgroundOutline.opacity, isOutline: true, userOutline: false, selected: false, selectionPreview: false, isDim: true })
    }
    for (const layer of orderedLayers) {
      const hasNodes = layer.nodeIds.length > 0
      const hasDeep = Boolean(nameStore2d && layer.deepPaths && layer.deepPaths.length > 0)
      if (!hasNodes && !hasDeep) continue
      const isSelected = Boolean(layer.selected || layer.selectionPreview)
      const isDim = Boolean(layer.dimmed || (!isSelected && hasFocused && !layer.focused))
      const layerOpacity = isDim
        ? Math.max(0.08, userOpacity * 0.22)
        : (isSelected || layer.focused ? Math.min(0.98, userOpacity * 1.24) : userOpacity)
      if (hasNodes) {
        items2d.push({ nodeIds: layer.nodeIds, color: layer.color, opacity: layerOpacity, isOutline: Boolean(layer.outlineOnly), userOutline: Boolean(layer.outlineOnly), selected: isSelected, selectionPreview: Boolean(layer.selectionPreview), isDim })
      }
      if (hasDeep && layer.deepPaths) {
        items2d.push({ nodeIds: [], deepPaths: layer.deepPaths, color: layer.color, opacity: layerOpacity, isOutline: Boolean(layer.outlineOnly), userOutline: Boolean(layer.outlineOnly), selected: isSelected, selectionPreview: Boolean(layer.selectionPreview), isDim })
      }
    }
    const viewportAreaCss2d = Math.max(1, width * height)
    const layerCellCounts2d = items2d.map(item => {
      if (item.deepPaths && item.deepPaths.length > 0 && nameStore2d) {
        let total = 0
        for (const dp of item.deepPaths) total += nameStore2d.getDeepModuleCells(dp)?.count ?? 0
        return total
      }
      return sumLayerNodeCells(store, item.nodeIds)
    })
    let totalVividCells2d = 0
    for (let i = 0; i < items2d.length; i++) {
      const item = items2d[i]
      if (!(item.isOutline && !item.userOutline) && !item.isDim) totalVividCells2d += layerCellCounts2d[i]
    }
    const hasCellKinds = store.hasCellKinds
    const kindMask = params.kindMask ?? CELL_SCOPE_MASK_ALL
    const deepStdAllowed2d = (kindMask & (CELL_SCOPE_BIT_COMB | CELL_SCOPE_BIT_CLK)) !== 0
    for (let pi = 0; pi < items2d.length; pi++) {
      const item = items2d[pi]
      const [cr, cg, cb] = hexToRgbTuple(item.color, [0.18, 0.5, 0.85])
      const r8 = Math.round(cr * 255)
      const g8 = Math.round(cg * 255)
      const b8 = Math.round(cb * 255)
      const layerOpacity = item.opacity

      const isBgOutline = item.isOutline && !item.userOutline
      const isVividItem = !isBgOutline && !item.isDim

      if (item.deepPaths && item.deepPaths.length > 0 && nameStore2d) {
        const deepSets: DeepModuleCellPoints[] = []
        for (const dp of item.deepPaths) {
          const cached = nameStore2d.getDeepModuleCells(dp)
          if (cached) {
            if (cached.count > 0) deepSets.push(cached)
          } else if (deferChunkFetch) {
            deferredAnyFetch = true
          } else {
            nameStore2d.ensureDeepModuleCells(dp, onDataReady)
          }
        }
        if (deepSets.length > 0) {
          const [ndx0, ndy0, ndx1, ndy1] = nameStore2d.index.die_bbox_um
          const ndW = Math.max(ndx1 - ndx0, 1e-6)
          const ndH = Math.max(ndy1 - ndy0, 1e-6)
          const avgH = Math.max(0.15, store.avgCellHeightUm)
          const tolUm = Math.max(0.25, Math.hypot(ndW / 65535, ndH / 65535) * 1.8)
          const tmpRect = new Float64Array(4)
          const wantExact = avgCellHeightCssPx >= 1.1
          const zoomGrow2d = Math.max(0, Math.min(1, (0.95 - avgCellHeightCssPx) / 0.55))
          const baseMin2d = item.selectionPreview ? (1.0 + 1.3 * zoomGrow2d) : (1.0 + 1.0 * zoomGrow2d)
          const denseT2d = isVividItem
            ? computeLayerDenseFactor(layerCellCounts2d[pi], layerCellCounts2d[pi], totalVividCells2d, viewportAreaCss2d)
            : 0
          const minPx2d = isVividItem ? baseMin2d + (1.0 - baseMin2d) * denseT2d : 1.0
          ctx.filter = 'none'
          ctx.fillStyle = `rgba(${r8},${g8},${b8},${item.userOutline ? layerOpacity * 0.12 : (isVividItem ? Math.min(0.88, layerOpacity * 0.86) : layerOpacity * 0.86)})`
          ctx.beginPath()
          for (const ds of deepSets) {
            const ancIds = wantExact ? store.findDeepestAncestorNodeIds(ds.path) : null
            const ancSet = ancIds && ancIds.length > 0 ? new Set<number>(ancIds) : null
            for (let i = 0; i < ds.count; i++) {
              const kc = ds.kinds[i] & 3
              if (kc === 0 ? !deepStdAllowed2d : ((kindMask >> kc) & 1) === 0) continue
              let ux = ndx0 + (ds.xq[i] / 65535) * ndW
              let uy = ndy0 + (ds.yq[i] / 65535) * ndH
              let uw = kc === 1 ? avgH * 2.4 : (kc === 2 ? avgH * 1.9 : avgH * 1.15)
              let uh = avgH
              if (wantExact && store.findCellBoxNearOrigin(ux, uy, tolUm, kc, tmpRect, ancSet)) {
                ux = tmpRect[0]
                uy = tmpRect[1]
                uw = tmpRect[2]
                uh = tmpRect[3]
              }
              if (ux + uw < vx0 || ux > vx1 || uy + uh < vy0 || uy > vy1) continue
              const rawSx = (ux - vbX) * invK
              const rawSy = (-(uy + uh) - vbY) * invK
              const sw = Math.max(minPx2d, uw * invK)
              const sh = Math.max(minPx2d, uh * invK)
              ctx.rect(rawSx, rawSy, sw, sh)
            }
          }
          ctx.fill()
        }
        continue
      }

      const decodedChunks: DecodedChunkBlock[] = []
      const missingChunks: ChunkBlockMeta[] = []
      const res = store.visibleChunksForNodesCapped(item.nodeIds, vx0, vy0, vx1, vy1, 500_000, 12_000)
      if (res) {
        const visMetas = res.metas
        for (let i = 0; i < visMetas.length; i++) {
          const m = visMetas[i]
          const dec = store.getChunk(m.key)
          if (dec) decodedChunks.push(dec)
          else missingChunks.push(m)
        }
        if (missingChunks.length > 0) {
          if (deferChunkFetch) deferredAnyFetch = true
          else store.ensureVisibleChunks(missingChunks, onDataReady)
        }
      }
      let drawn2dCount = 0
      for (let i = 0; i < decodedChunks.length; i++) drawn2dCount += decodedChunks[i].cellCount
      const denseT2d = isVividItem
        ? computeLayerDenseFactor(layerCellCounts2d[pi], drawn2dCount, totalVividCells2d, viewportAreaCss2d)
        : 0

      if (decodedChunks.length > 0) {
        const zoomGrow2d = Math.max(0, Math.min(1, (0.95 - avgCellHeightCssPx) / 0.55))
        const baseMin2d = item.selectionPreview ? (1.0 + 1.3 * zoomGrow2d) : (1.0 + 1.0 * zoomGrow2d)
        const denseMin2d = 1.0
        const minPx2d = isVividItem ? baseMin2d + (denseMin2d - baseMin2d) * denseT2d : 1.0
        const borderFade2d = Math.max(0, Math.min(1, (avgCellHeightCssPx - 4.0) / 5.0))
        const wantBorders2d = borderFade2d > 0.02
        const borderAlpha2d = item.selectionPreview
          ? 0.58 * borderFade2d
          : item.isOutline
            ? Math.min(0.34, layerOpacity * 1.1) * borderFade2d
            : (isDarkTheme ? 0.46 : 0.38) * borderFade2d
        const darkMul2d = isDarkTheme ? 0.42 : 0.62
        ctx.filter = 'none'
        ctx.fillStyle = `rgba(${r8},${g8},${b8},${item.userOutline ? layerOpacity * 0.12 : (isVividItem ? Math.min(0.88, layerOpacity * 0.86) : (item.isOutline ? layerOpacity * 0.48 : layerOpacity * 0.86))})`
        ctx.strokeStyle = item.selectionPreview && !item.userOutline
          ? (isDarkTheme ? `rgba(224,242,254,${borderAlpha2d.toFixed(3)})` : `rgba(30,64,175,${borderAlpha2d.toFixed(3)})`)
          : item.userOutline
            ? `rgba(${r8},${g8},${b8},${Math.min(0.92, layerOpacity + 0.14)})`
            : `rgba(${Math.round(r8 * darkMul2d)},${Math.round(g8 * darkMul2d)},${Math.round(b8 * darkMul2d)},${borderAlpha2d.toFixed(3)})`
        ctx.lineWidth = item.userOutline ? 1.0 : 0.85
        const strokeRects: number[] = []
        ctx.beginPath()
        let hasFill = false
        for (const ch of decodedChunks) {
          const origX = (dx0 + ch.cx * spanX) * invDbu
          const origY = (dy0 + ch.cy * spanY) * invDbu
          const chAttrs = ch.attrs
          for (let i = 0; i < ch.cellCount; i++) {
            const rawSid = ch.sizeIdx[i]
            if (hasCellKinds) {
              const kind = (rawSid >> 14) & 3
              if (!cellMatchesScopeMask(kind, chAttrs ? chAttrs[i] : undefined, kindMask)) continue
            }
            const sz = index.size_table_dbu[hasCellKinds ? (rawSid & 0x3fff) : rawSid]
            if (!sz) continue
            const ux = origX + ch.xs[i] * qUm
            const uy = origY + ch.ys[i] * qUm
            const uw = sz[0] * invDbu
            const uh = sz[1] * invDbu
            if (ux + uw < vx0 || ux > vx1 || uy + uh < vy0 || uy > vy1) continue
            const rawSx = (ux - vbX) * invK
            const rawSy = (-(uy + uh) - vbY) * invK
            const rawSw = uw * invK
            const rawSh = uh * invK
            const sw = Math.max(minPx2d, rawSw)
            const sh = Math.max(minPx2d, rawSh)
            const sx = rawSw < minPx2d ? rawSx + (rawSw - sw) * 0.5 : rawSx
            const sy = rawSh < minPx2d ? rawSy + (rawSh - sh) * 0.5 : rawSy
            if (!item.userOutline) {
              ctx.rect(sx, sy, sw, sh)
              hasFill = true
              if (wantBorders2d && sh >= 4.0 && sw >= 3.2) strokeRects.push(sx + 0.5, sy + 0.5, Math.max(0.5, sw - 1), Math.max(0.5, sh - 1))
            } else if (sw >= 3 && sh >= 3) {
              strokeRects.push(sx + 0.5, sy + 0.5, Math.max(1, sw - 1), Math.max(1, sh - 1))
            } else {
              ctx.rect(sx, sy, sw, sh)
              hasFill = true
            }
          }
        }
        if (hasFill) ctx.fill()
        if (strokeRects.length > 0) {
          ctx.beginPath()
          for (let si = 0; si < strokeRects.length; si += 4) {
            ctx.rect(strokeRects[si], strokeRects[si + 1], strokeRects[si + 2], strokeRects[si + 3])
          }
          ctx.stroke()
        }
        ctx.filter = 'none'
      }
    }
    if (deferredAnyFetch) params.onDeferredChunkFetch?.()
    return 'cells'
  }
}
