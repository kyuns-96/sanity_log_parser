/**
 * Browser loader, decoder, and viewport tiled canvas heatmap renderer for
 * anonymized Routing Density / Congestion Pack (`DAFPRTG1` v1 flat & v2 2-level spatial tile pyramid).
 *
 * Binary contract matches `common/floorplan/routing_pack.py` verbatim.
 * Uses native `DecompressionStream('deflate')` with zero external libraries.
 */

import { decodeDafpJsonIndex, inflateZlib, PartBodyCache } from './binaryPackCommon'
import type { FetchMultiArtifactSlices } from './packSliceClient'

export const ROUTING_PACK_MAGIC = 'DAFPRTG1'
export const ROUTING_HEADER_SIZE = 16

const ROUTING_PACK_FRAME_SPEC = {
  magic: ROUTING_PACK_MAGIC,
  label: 'Routing pack',
  allowedVersions: [1, 2],
} as const

export const ROUTING_DENSITY_GRADIENT_CSS =
  'linear-gradient(90deg, #1d4ed8 0%, #06b6d4 25%, #10b981 50%, #facc15 72%, #f97316 88%, #dc2626 96%, #c026d3 100%)'
export const ROUTING_DENSITY_TICKS = ['0%', '25%', '50%', '75%', '90%', '100%+']

export interface RoutingPackSummary {
  pack_id: string
  format_version: number
  design_stage?: string | null
  index_artifact_id: string
  parts: { part_no: number; artifact_id: string; byte_length: number }[]
  source_tool: 'def' | 'icc2' | 'fc' | 'innovus' | 'mixed'
  metric_kind: 'track_util_pct' | 'congestion_pct'
  grid_cols: number
  grid_rows: number
  bin_um_w: number
  bin_um_h: number
  tile_size?: number | null
  overview_cols?: number | null
  overview_rows?: number | null
  tile_count?: number | null
  layer_count: number
  metal_layer_count: number
  total_segments: number
  peak_pct: number
  mean_pct: number
  p95_pct: number
  hotspot_bins: number
  overflow_bins: number
  total_bytes: number
}

export interface RoutingLayerSummary {
  id: number
  name: string
  kind: 'all' | 'horizontal' | 'vertical' | 'metal'
  direction: 'H' | 'V' | 'BOTH'
  pitch_um: number | null
  segment_count: number
  wirelength_um: number
  peak_pct: number
  mean_pct: number
  p95_pct: number
  hotspot_bins: number
  overflow_bins: number
  part_no: number
  offset: number
  length: number
  encoding: 'delta_zlib_u8'
}

export interface RoutingPackIndex {
  format: 'design-atlas.fp-routing'
  format_version: 1 | 2
  pack_id: string
  fp_ver: string
  design_stage?: string | null
  design_name: string
  source_tool: 'def' | 'icc2' | 'fc' | 'innovus' | 'mixed'
  metric_kind: 'track_util_pct' | 'congestion_pct'
  die_bbox_um: [number, number, number, number]
  grid_cols: number
  grid_rows: number
  bin_um_w: number
  bin_um_h: number
  /** v2 tiled pyramid metadata (absent/null in v1). */
  tile_size?: number | null
  overview_cols?: number | null
  overview_rows?: number | null
  overview_pool?: 'max' | 'mean' | null
  /** Non-empty L1 spatial tiles: `[layer_id, tx, ty, part_no, offset, length, tw, th]`. */
  tiles?: [number, number, number, number, number, number, number, number][]
  layers: RoutingLayerSummary[]
  parts: { part_no: number; sha256: string; byte_length: number }[]
  totals: {
    layer_count: number
    metal_layer_count: number
    total_segments: number
    total_wirelength_um: number
    peak_pct: number
    mean_pct: number
    p95_pct: number
    hotspot_bins: number
    overflow_bins: number
    uncompressed_bytes: number
  }
}

export interface RoutingTileMeta {
  key: string
  layerId: number
  tx: number
  ty: number
  partNo: number
  offset: number
  length: number
  tw: number
  th: number
}

export interface DecodedRoutingTile {
  key: string
  layerId: number
  tx: number
  ty: number
  tw: number
  th: number
  data: Uint8Array
  byteSize: number
}

export interface RoutingViewportRenderResult {
  active: boolean
  mode: 'v1_full' | 'l0_overview' | 'l1_tiles'
  loadedTiles: number
  totalVisibleTiles: number
  effectiveBinUmW: number
  effectiveBinUmH: number
}

export interface RenderedRoutingHeatmap {
  layer: RoutingLayerSummary
  dataUrl: string
  cols: number
  rows: number
  overviewCols: number
  overviewRows: number
  binUmW: number
  binUmH: number
  minPct: number
  isTiledV2: boolean
}

export type FetchRoutingBinary = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>

const MAX_TILE_CACHE_BYTES = 64 * 1024 * 1024 // 64 MiB decoded L1 tile LRU
const MAX_TILE_CANVAS_CACHE = 128

export class RoutingPackStore {
  readonly index: RoutingPackIndex
  readonly gridsByLayerId: Map<number, Uint8Array>
  readonly layerById: Map<number, RoutingLayerSummary>
  readonly overviewCols: number
  readonly overviewRows: number
  readonly tileSize: number
  readonly isTiledV2: boolean
  private readonly tileMetaByKey = new Map<string, RoutingTileMeta>()
  private readonly tileCache = new Map<string, DecodedRoutingTile>()
  private readonly tileInflight = new Set<string>()
  private readonly tileReadyListeners = new Set<() => void>()
  private readonly overviewCanvasCache = new Map<string, HTMLCanvasElement>()
  private readonly tileCanvasCache = new Map<string, HTMLCanvasElement>()
  private readonly dataUrlCache = new Map<string, string>()
  private readonly parts: PartBodyCache
  private readonly layerInflight = new Set<number>()
  private disposed = false

  constructor(
    index: RoutingPackIndex,
    gridsByLayerId: Map<number, Uint8Array>,
    opts?: {
      summary?: RoutingPackSummary | null
      fetchBinary?: FetchRoutingBinary | null
      fetchMultiSlices?: FetchMultiArtifactSlices | null
      preloadedParts?: Map<number, Uint8Array>
    },
  ) {
    this.index = index
    this.gridsByLayerId = gridsByLayerId
    this.layerById = new Map(index.layers.map(l => [l.id, l]))
    const hasTiles = index.format_version === 2 && Boolean(index.overview_cols && index.overview_rows && index.tile_size)
    this.isTiledV2 = hasTiles
    this.overviewCols = hasTiles ? (index.overview_cols as number) : index.grid_cols
    this.overviewRows = hasTiles ? (index.overview_rows as number) : index.grid_rows
    this.tileSize = hasTiles ? (index.tile_size as number) : Math.max(index.grid_cols, index.grid_rows)
    if (hasTiles && index.tiles) {
      for (const t of index.tiles) {
        const [layerId, tx, ty, partNo, offset, length, tw, th] = t
        const key = `${layerId}:${tx}:${ty}`
        this.tileMetaByKey.set(key, { key, layerId, tx, ty, partNo, offset, length, tw, th })
      }
    }
    this.parts = new PartBodyCache({
      frameSpec: ROUTING_PACK_FRAME_SPEC,
      fetchBytes: opts?.fetchBinary ?? null,
      fetchMultiSlices: opts?.fetchMultiSlices ?? null,
      maxCacheBytes: MAX_TILE_CACHE_BYTES,
      headerSize: ROUTING_HEADER_SIZE,
      primaryCache: this.tileCache,
    })
    this.parts.addParts(opts?.summary?.parts)
    if (opts?.preloadedParts) {
      for (const [k, v] of opts.preloadedParts) this.parts.setPreloadedPart(k, v, false)
    }
  }

  private notifyTileReady(): void {
    if (!this.tileReadyListeners.size) return
    const list = Array.from(this.tileReadyListeners)
    this.tileReadyListeners.clear()
    for (const cb of list) cb()
  }

  dispose(): void {
    this.disposed = true
    this.parts.dispose()
    this.layerInflight.clear()
    this.tileCache.clear()
    this.tileInflight.clear()
    this.tileReadyListeners.clear()
    this.overviewCanvasCache.clear()
    this.tileCanvasCache.clear()
    this.dataUrlCache.clear()
  }

  getDefaultLayerId(): number {
    const all = this.index.layers.find(l => l.kind === 'all')
    return all ? all.id : (this.index.layers[0]?.id ?? 0)
  }

  /** Returns the L0 overview grid (`overviewCols × overviewRows`, identical to full grid in v1). */
  getGrid(layerId: number): Uint8Array | null {
    return this.gridsByLayerId.get(layerId) ?? null
  }

  /** Decode a single requested layer's L0 overview on demand (zero cost for untouched metal layers). */
  async preloadLayer(layerId: number, signal?: AbortSignal): Promise<Uint8Array | null> {
    const layer = this.layerById.get(layerId) ?? this.index.layers[0]
    if (!layer) return null
    const existing = this.gridsByLayerId.get(layer.id)
    if (existing) return existing
    const sliceBytes = await this.parts.loadSlice(layer.part_no, layer.offset, layer.length, signal)
    if (!sliceBytes || this.disposed) return null
    const delta = await inflateZlib(sliceBytes)
    if (this.disposed) return null
    const expected = this.overviewCols * this.overviewRows
    if (delta.byteLength !== expected) return null
    const decoded = decodeRowDeltaU8(delta, this.overviewCols, this.overviewRows)
    this.gridsByLayerId.set(layer.id, decoded)
    return decoded
  }

  /** Synchronous cache check; triggers on-demand L0 overview decode & calls `onReady` when newly decoded. */
  ensureLayer(layerId: number, onReady: () => void): boolean {
    const layer = this.layerById.get(layerId) ?? this.index.layers[0]
    if (!layer) return false
    if (this.gridsByLayerId.has(layer.id)) return true
    if (this.disposed || this.layerInflight.has(layer.id)) return false
    if (!this.parts.hasFetchers && !this.parts.hasPart(layer.part_no)) return false
    this.layerInflight.add(layer.id)
    void this.preloadLayer(layer.id)
      .then(grid => {
        if (grid && !this.disposed) onReady()
      })
      .catch(() => {})
      .finally(() => {
        this.layerInflight.delete(layer.id)
      })
    return false
  }

  private getDecodedTile(key: string): DecodedRoutingTile | undefined {
    const hit = this.tileCache.get(key)
    if (hit) {
      this.tileCache.delete(key)
      this.tileCache.set(key, hit)
    }
    return hit
  }

  private requestTiles(metas: RoutingTileMeta[], onReady: () => void): void {
    if (!metas.length || this.disposed) return
    if (!this.parts.hasFetchers) {
      // Check if any part is preloaded in memory
      const avail = metas.filter(m => this.parts.hasPart(m.partNo))
      if (!avail.length) return
      metas = avail
    }
    this.tileReadyListeners.add(onReady)
    this.parts.dispatchSliceBatch({
      items: metas,
      inflight: this.tileInflight,
      getKey: m => m.key,
      decodeItem: async (m, slice) => {
        const delta = await inflateZlib(slice)
        if (this.disposed || delta.byteLength !== m.tw * m.th) return false
        const data = decodeRowDeltaU8(delta, m.tw, m.th)
        this.tileCache.set(m.key, {
          key: m.key,
          layerId: m.layerId,
          tx: m.tx,
          ty: m.ty,
          tw: m.tw,
          th: m.th,
          data,
          byteSize: data.byteLength,
        })
        this.parts.addCachedBytes(data.byteLength)
        return true
      },
      onReady: () => this.notifyTileReady(),
    })
  }

  sampleAtUm(layerId: number, ux: number, uy: number): number | null {
    const [x0, y0, x1, y1] = this.index.die_bbox_um
    const dw = x1 - x0
    const dh = y1 - y0
    if (dw <= 0 || dh <= 0 || ux < x0 || ux > x1 || uy < y0 || uy > y1) return null
    if (this.isTiledV2) {
      const cols = this.index.grid_cols
      const rows = this.index.grid_rows
      const gx = Math.min(cols - 1, Math.max(0, Math.floor(((ux - x0) / dw) * cols)))
      const gy = Math.min(rows - 1, Math.max(0, Math.floor(((uy - y0) / dh) * rows)))
      const ts = this.tileSize
      const tx = Math.floor(gx / ts)
      const ty = Math.floor(gy / ts)
      const key = `${layerId}:${tx}:${ty}`
      const meta = this.tileMetaByKey.get(key)
      if (!meta) {
        // Non-indexed tile in v2 means all bins in this tile are strictly 0
        if (this.gridsByLayerId.has(layerId)) return 0
      } else {
        const tile = this.tileCache.get(key)
        if (tile) {
          const lx = gx - tx * ts
          const ly = gy - ty * ts
          if (lx >= 0 && lx < tile.tw && ly >= 0 && ly < tile.th) {
            return tile.data[ly * tile.tw + lx] ?? 0
          }
        }
      }
    }
    const grid = this.gridsByLayerId.get(layerId)
    if (!grid) return null
    const cols = this.overviewCols
    const rows = this.overviewRows
    const gx = Math.min(cols - 1, Math.max(0, Math.floor(((ux - x0) / dw) * cols)))
    const gy = Math.min(rows - 1, Math.max(0, Math.floor(((uy - y0) / dh) * rows)))
    return grid[gy * cols + gx] ?? 0
  }

  private renderGridToCanvas(grid: Uint8Array, cols: number, rows: number, minPct: number): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null
    const canvas = document.createElement('canvas')
    canvas.width = cols
    canvas.height = rows
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const img = ctx.createImageData(cols, rows)
    const u32 = new Uint32Array(img.data.buffer)
    const lut = minPct > 0 ? ROUTING_LUT_EMPH_U32 : ROUTING_LUT_NORM_U32
    const cutoff = Math.max(4, minPct)
    for (let gy = 0; gy < rows; gy++) {
      const srcRow = gy * cols
      const dstRow = (rows - 1 - gy) * cols
      for (let gx = 0; gx < cols; gx++) {
        const pct = grid[srcRow + gx]
        if (pct >= cutoff) {
          u32[dstRow + gx] = lut[pct]
        }
      }
    }
    ctx.putImageData(img, 0, 0)
    return canvas
  }

  private getOrBuildOverviewCanvas(layerId: number, minPct: number): HTMLCanvasElement | null {
    const grid = this.gridsByLayerId.get(layerId)
    if (!grid) return null
    const cacheKey = `${layerId}:${minPct}`
    let c = this.overviewCanvasCache.get(cacheKey)
    if (!c) {
      const built = this.renderGridToCanvas(grid, this.overviewCols, this.overviewRows, minPct)
      if (!built) return null
      if (this.overviewCanvasCache.size > 32) this.overviewCanvasCache.clear()
      this.overviewCanvasCache.set(cacheKey, built)
      c = built
    }
    return c
  }

  private getOrBuildTileCanvas(tile: DecodedRoutingTile, minPct: number): HTMLCanvasElement | null {
    const cacheKey = `${tile.key}:${minPct}`
    let c = this.tileCanvasCache.get(cacheKey)
    if (c) {
      this.tileCanvasCache.delete(cacheKey)
      this.tileCanvasCache.set(cacheKey, c)
      return c
    }
    const built = this.renderGridToCanvas(tile.data, tile.tw, tile.th, minPct)
    if (!built) return null
    if (this.tileCanvasCache.size >= MAX_TILE_CANVAS_CACHE) {
      const firstKey = this.tileCanvasCache.keys().next().value
      if (firstKey !== undefined) this.tileCanvasCache.delete(firstKey)
    }
    this.tileCanvasCache.set(cacheKey, built)
    return built
  }

  /**
   * Render the active routing layer directly to a viewport-resolution `<canvas>` overlay.
   * - In v1 (`<= 1024px`), draws the full layer crisp at native viewport pixels.
   * - In v2 tiled pyramid (`> 1024px`, e.g. `3072×4096` = `2.44 µm/bin`), draws L0 Max-pool
   *   overview immediately, and on zoom-in streams & composites ONLY visible L1 `512×512` tiles
   *   with zero full-die PNG memory ceiling.
   */
  renderViewportToCanvas(
    canvas: HTMLCanvasElement,
    params: {
      layerId: number
      minPct: number
      vbX: number
      vbY: number
      vbW: number
      vbH: number
      cssW: number
      cssH: number
      dpr?: number
      diePolygon?: readonly [number, number][] | null
      onTileReady: () => void
    },
  ): RoutingViewportRenderResult {
    const dpr = Math.min(2, Math.max(1, params.dpr ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1)))
    const pixW = Math.max(1, Math.round(params.cssW * dpr))
    const pixH = Math.max(1, Math.round(params.cssH * dpr))
    if (canvas.width !== pixW || canvas.height !== pixH) {
      canvas.width = pixW
      canvas.height = pixH
    }
    const ctx = canvas.getContext('2d')
    const [dx0, dy0, dx1, dy1] = this.index.die_bbox_um
    const dw = Math.max(1e-6, dx1 - dx0)
    const dh = Math.max(1e-6, dy1 - dy0)
    const ovBinW = dw / Math.max(1, this.overviewCols)
    const ovBinH = dh / Math.max(1, this.overviewRows)
    const emptyRes: RoutingViewportRenderResult = {
      active: false,
      mode: this.isTiledV2 ? 'l0_overview' : 'v1_full',
      loadedTiles: 0,
      totalVisibleTiles: 0,
      effectiveBinUmW: ovBinW,
      effectiveBinUmH: ovBinH,
    }
    if (!ctx) return emptyRes
    ctx.clearRect(0, 0, pixW, pixH)

    const layer = this.layerById.get(params.layerId) ?? this.index.layers[0]
    if (!layer) return emptyRes
    const ovCanvas = this.getOrBuildOverviewCanvas(layer.id, params.minPct)
    if (!ovCanvas) return emptyRes

    const { vbX, vbY, vbW, vbH } = params
    if (vbW <= 0 || vbH <= 0) return emptyRes
    const sx = pixW / vbW
    const sy = pixH / vbH
    const cadXToPx = (ux: number) => (ux - vbX) * sx
    const cadYToPx = (uy: number) => (-uy - vbY) * sy

    ctx.save()
    // Clip to rectilinear die polygon if non-rectangular
    if (params.diePolygon && params.diePolygon.length > 4) {
      ctx.beginPath()
      for (let i = 0; i < params.diePolygon.length; i++) {
        const [pxu, pyu] = params.diePolygon[i]
        const cx = cadXToPx(pxu)
        const cy = cadYToPx(pyu)
        if (i === 0) ctx.moveTo(cx, cy)
        else ctx.lineTo(cx, cy)
      }
      ctx.closePath()
      ctx.clip()
    }

    const dieLeft = cadXToPx(dx0)
    const dieTop = cadYToPx(dy1)
    const dieScreenW = dw * sx
    const dieScreenH = dh * sy
    const ovBinScreenPx = Math.min(dieScreenW / Math.max(1, this.overviewCols), dieScreenH / Math.max(1, this.overviewRows))
    ctx.imageSmoothingEnabled = ovBinScreenPx < 2.2
    ctx.drawImage(ovCanvas, dieLeft, dieTop, dieScreenW, dieScreenH)

    if (!this.isTiledV2) {
      ctx.restore()
      return {
        active: true,
        mode: 'v1_full',
        loadedTiles: 0,
        totalVisibleTiles: 0,
        effectiveBinUmW: this.index.bin_um_w,
        effectiveBinUmH: this.index.bin_um_h,
      }
    }

    // Check whether viewport zoom warrants L1 512×512 full-res tiles (> ~1.35× zoom on 1080p)
    const fullCols = this.index.grid_cols
    const fullRows = this.index.grid_rows
    const visFracX = Math.min(1, vbW / dw)
    const visFracY = Math.min(1, vbH / dh)
    const wantL1 = (visFracX * fullCols <= this.overviewCols * 1.45) || (visFracY * fullRows <= this.overviewRows * 1.45)
    if (!wantL1) {
      ctx.restore()
      return {
        active: true,
        mode: 'l0_overview',
        loadedTiles: 0,
        totalVisibleTiles: 0,
        effectiveBinUmW: ovBinW,
        effectiveBinUmH: ovBinH,
      }
    }

    // Visible CAD bounds clamped to die
    const vx0 = Math.max(dx0, vbX)
    const vx1 = Math.min(dx1, vbX + vbW)
    const vy0 = Math.max(dy0, -(vbY + vbH))
    const vy1 = Math.min(dy1, -vbY)
    if (vx1 <= vx0 || vy1 <= vy0) {
      ctx.restore()
      return {
        active: true,
        mode: 'l0_overview',
        loadedTiles: 0,
        totalVisibleTiles: 0,
        effectiveBinUmW: ovBinW,
        effectiveBinUmH: ovBinH,
      }
    }

    const ts = this.tileSize
    const maxTx = Math.ceil(fullCols / ts) - 1
    const maxTy = Math.ceil(fullRows / ts) - 1
    const tx0 = Math.max(0, Math.min(maxTx, Math.floor((((vx0 - dx0) / dw) * fullCols) / ts)))
    const tx1 = Math.max(0, Math.min(maxTx, Math.floor((((vx1 - dx0) / dw) * fullCols) / ts)))
    const ty0 = Math.max(0, Math.min(maxTy, Math.floor((((vy0 - dy0) / dh) * fullRows) / ts)))
    const ty1 = Math.max(0, Math.min(maxTy, Math.floor((((vy1 - dy0) / dh) * fullRows) / ts)))

    const missing: RoutingTileMeta[] = []
    let totalVisible = 0
    let loadedCount = 0
    const fullBinScreenPx = Math.min(dieScreenW / Math.max(1, fullCols), dieScreenH / Math.max(1, fullRows))
    ctx.imageSmoothingEnabled = fullBinScreenPx < 1.8

    for (let ty = ty0; ty <= ty1; ty++) {
      const binY0 = ty * ts
      const binY1 = Math.min(fullRows, binY0 + ts)
      const tileCadY0 = dy0 + (binY0 / fullRows) * dh
      const tileCadY1 = dy0 + (binY1 / fullRows) * dh
      const screenTop = Math.floor(cadYToPx(tileCadY1))
      const screenBot = Math.ceil(cadYToPx(tileCadY0))
      const screenH = Math.max(1, screenBot - screenTop)

      for (let tx = tx0; tx <= tx1; tx++) {
        const binX0 = tx * ts
        const binX1 = Math.min(fullCols, binX0 + ts)
        const tileCadX0 = dx0 + (binX0 / fullCols) * dw
        const tileCadX1 = dx0 + (binX1 / fullCols) * dw
        const screenLeft = Math.floor(cadXToPx(tileCadX0))
        const screenRight = Math.ceil(cadXToPx(tileCadX1))
        const screenW = Math.max(1, screenRight - screenLeft)

        const key = `${layer.id}:${tx}:${ty}`
        const meta = this.tileMetaByKey.get(key)
        if (!meta) {
          // Empty tile: clear L0 overview bleed inside this empty tile when zoomed in
          ctx.clearRect(screenLeft, screenTop, screenW, screenH)
          continue
        }
        totalVisible += 1
        const decoded = this.getDecodedTile(key)
        if (decoded) {
          loadedCount += 1
          const tCanvas = this.getOrBuildTileCanvas(decoded, params.minPct)
          if (tCanvas) {
            // Clear L0 under this tile before compositing so semi-transparent alpha never double-blends
            ctx.clearRect(screenLeft, screenTop, screenW, screenH)
            ctx.drawImage(tCanvas, screenLeft, screenTop, screenW, screenH)
          }
        } else if (!this.tileInflight.has(key)) {
          missing.push(meta)
        } else {
          this.tileReadyListeners.add(params.onTileReady)
        }
      }
    }

    ctx.restore()
    if (missing.length > 0 && missing.length <= 64) {
      this.requestTiles(missing, params.onTileReady)
    }

    const usingL1 = loadedCount > 0 || (totalVisible === 0 && wantL1)
    return {
      active: true,
      mode: usingL1 ? 'l1_tiles' : 'l0_overview',
      loadedTiles: loadedCount,
      totalVisibleTiles: totalVisible,
      effectiveBinUmW: usingL1 ? this.index.bin_um_w : ovBinW,
      effectiveBinUmH: usingL1 ? this.index.bin_um_h : ovBinH,
    }
  }

  renderLayerHeatmap(layerId: number, minPct = 0): RenderedRoutingHeatmap | null {
    if (typeof document === 'undefined') return null
    const layer = this.layerById.get(layerId) ?? this.index.layers[0]
    if (!layer) return null
    const grid = this.gridsByLayerId.get(layer.id)
    if (!grid) return null
    const cacheKey = `${layer.id}:${minPct}`
    let dataUrl = this.dataUrlCache.get(cacheKey)
    if (!dataUrl) {
      const ovCanvas = this.getOrBuildOverviewCanvas(layer.id, minPct)
      if (!ovCanvas) return null
      dataUrl = ovCanvas.toDataURL('image/png')
      if (this.dataUrlCache.size > 48) this.dataUrlCache.clear()
      this.dataUrlCache.set(cacheKey, dataUrl)
    }
    return {
      layer,
      dataUrl,
      cols: this.index.grid_cols,
      rows: this.index.grid_rows,
      overviewCols: this.overviewCols,
      overviewRows: this.overviewRows,
      binUmW: this.index.bin_um_w,
      binUmH: this.index.bin_um_h,
      minPct,
      isTiledV2: this.isTiledV2,
    }
  }
}

const ROUTING_STOPS: readonly [number, number, number, number][] = [
  [0, 29, 78, 216],    // deep blue
  [25, 6, 182, 212],   // cyan
  [50, 16, 185, 129],  // emerald
  [75, 250, 204, 21],  // yellow
  [90, 249, 115, 22],  // orange
  [100, 220, 38, 38],  // crimson
  [125, 192, 38, 211], // vivid magenta (severe overflow)
]

function routingPctToRgba(pct: number, emphasize: boolean): [number, number, number, number] {
  const clamped = Math.max(0, Math.min(125, pct))
  let r = 192
  let g = 38
  let b = 211
  for (let i = 0; i < ROUTING_STOPS.length - 1; i++) {
    const [p0, r0, g0, b0] = ROUTING_STOPS[i]
    const [p1, r1, g1, b1] = ROUTING_STOPS[i + 1]
    if (clamped <= p1 || i === ROUTING_STOPS.length - 2) {
      const f = p1 > p0 ? Math.max(0, Math.min(1, (clamped - p0) / (p1 - p0))) : 0
      r = Math.round(r0 + (r1 - r0) * f)
      g = Math.round(g0 + (g1 - g0) * f)
      b = Math.round(b0 + (b1 - b0) * f)
      break
    }
  }
  const norm = Math.min(1, pct / 105)
  const alpha = emphasize
    ? Math.round((0.55 + norm * 0.37) * 255)
    : Math.round((0.24 + Math.pow(norm, 0.72) * 0.62) * 255)
  return [r, g, b, alpha]
}

// Precomputed 256-entry RGBA Uint32 LUTs (50x faster 512x512 canvas fill; zero Math.pow in pixel loop)
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1
function buildRoutingLutU32(emphasize: boolean): Uint32Array {
  const lut = new Uint32Array(256)
  for (let pct = 0; pct < 256; pct++) {
    const [r, g, b, a] = routingPctToRgba(pct, emphasize)
    lut[pct] = IS_LITTLE_ENDIAN
      ? (((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff)) >>> 0
      : (((r & 0xff) << 24) | ((g & 0xff) << 16) | ((b & 0xff) << 8) | (a & 0xff)) >>> 0
  }
  return lut
}
const ROUTING_LUT_NORM_U32 = buildRoutingLutU32(false)
const ROUTING_LUT_EMPH_U32 = buildRoutingLutU32(true)

function decodeRowDeltaU8(delta: Uint8Array, cols: number, rows: number): Uint8Array {
  const out = new Uint8Array(cols * rows)
  for (let y = 0; y < rows; y++) {
    const off = y * cols
    let acc = 0
    for (let x = 0; x < cols; x++) {
      acc = (acc + delta[off + x]) & 0xff
      out[off + x] = acc
    }
  }
  return out
}

/**
 * Load `DAFPRTG1` index and decode ONLY the default initial layer (1 part fetch + 1 layer inflate)
 * instead of eagerly downloading & decoding all 12-16 metal layers upfront.
 * Additional metal layers decode lazily on demand via `store.ensureLayer(layerId, onReady)` in ~2 ms.
 */
export async function loadRoutingPackStore(
  summary: RoutingPackSummary,
  fetchBinary: FetchRoutingBinary,
  signal?: AbortSignal,
  opts?: { initialLayerId?: number; fetchMultiSlices?: FetchMultiArtifactSlices | null },
): Promise<RoutingPackStore> {
  const idxBuf = await fetchBinary(summary.index_artifact_id, signal)
  const index = await decodeDafpJsonIndex<RoutingPackIndex>(idxBuf, ROUTING_PACK_FRAME_SPEC)

  const store = new RoutingPackStore(index, new Map<number, Uint8Array>(), {
    summary,
    fetchBinary,
    fetchMultiSlices: opts?.fetchMultiSlices ?? null,
  })
  const firstLayerId = opts?.initialLayerId ?? store.getDefaultLayerId()
  await store.preloadLayer(firstLayerId, signal)
  return store
}

