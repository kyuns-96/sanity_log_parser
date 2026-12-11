/**
 * Browser loader, decoder, canvas heatmap renderer for
 * anonymized 512x512 Routing Density / Congestion Pack (`DAFPRTG1` v1).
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
  format_version: 1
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

export interface RenderedRoutingHeatmap {
  layer: RoutingLayerSummary
  dataUrl: string
  cols: number
  rows: number
  binUmW: number
  binUmH: number
  minPct: number
}

export type FetchRoutingBinary = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>

export class RoutingPackStore {
  readonly index: RoutingPackIndex
  readonly gridsByLayerId: Map<number, Uint8Array>
  readonly layerById: Map<number, RoutingLayerSummary>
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
    this.parts = new PartBodyCache({
      frameSpec: ROUTING_PACK_FRAME_SPEC,
      fetchBytes: opts?.fetchBinary ?? null,
      fetchMultiSlices: opts?.fetchMultiSlices ?? null,
      headerSize: ROUTING_HEADER_SIZE,
    })
    this.parts.addParts(opts?.summary?.parts)
    if (opts?.preloadedParts) {
      for (const [k, v] of opts.preloadedParts) this.parts.setPreloadedPart(k, v, false)
    }
  }

  dispose(): void {
    this.disposed = true
    this.parts.dispose()
    this.layerInflight.clear()
    this.dataUrlCache.clear()
  }

  getDefaultLayerId(): number {
    const all = this.index.layers.find(l => l.kind === 'all')
    return all ? all.id : (this.index.layers[0]?.id ?? 0)
  }

  getGrid(layerId: number): Uint8Array | null {
    return this.gridsByLayerId.get(layerId) ?? null
  }

  /** Decode a single requested layer on demand (zero cost for untouched metal layers). */
  async preloadLayer(layerId: number, signal?: AbortSignal): Promise<Uint8Array | null> {
    const layer = this.layerById.get(layerId) ?? this.index.layers[0]
    if (!layer) return null
    const existing = this.gridsByLayerId.get(layer.id)
    if (existing) return existing
    const sliceBytes = await this.parts.loadSlice(layer.part_no, layer.offset, layer.length, signal)
    if (!sliceBytes || this.disposed) return null
    const delta = await inflateZlib(sliceBytes)
    if (this.disposed) return null
    if (delta.byteLength !== this.index.grid_cols * this.index.grid_rows) return null
    const decoded = decodeRowDeltaU8(delta, this.index.grid_cols, this.index.grid_rows)
    this.gridsByLayerId.set(layer.id, decoded)
    return decoded
  }

  /** Synchronous cache check; triggers on-demand decode & calls `onReady` when newly decoded. */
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

  sampleAtUm(layerId: number, ux: number, uy: number): number | null {
    const grid = this.gridsByLayerId.get(layerId)
    if (!grid) return null
    const [x0, y0, x1, y1] = this.index.die_bbox_um
    const dw = x1 - x0
    const dh = y1 - y0
    if (dw <= 0 || dh <= 0 || ux < x0 || ux > x1 || uy < y0 || uy > y1) return null
    const cols = this.index.grid_cols
    const rows = this.index.grid_rows
    const gx = Math.min(cols - 1, Math.max(0, Math.floor(((ux - x0) / dw) * cols)))
    const gy = Math.min(rows - 1, Math.max(0, Math.floor(((uy - y0) / dh) * rows)))
    return grid[gy * cols + gx] ?? 0
  }

  renderLayerHeatmap(layerId: number, minPct = 0): RenderedRoutingHeatmap | null {
    if (typeof document === 'undefined') return null
    const layer = this.layerById.get(layerId) ?? this.index.layers[0]
    if (!layer) return null
    const grid = this.gridsByLayerId.get(layer.id)
    if (!grid) return null
    const cols = this.index.grid_cols
    const rows = this.index.grid_rows
    const cacheKey = `${layer.id}:${minPct}`
    let dataUrl = this.dataUrlCache.get(cacheKey)
    if (!dataUrl) {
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
      dataUrl = canvas.toDataURL('image/png')
      if (this.dataUrlCache.size > 48) this.dataUrlCache.clear()
      this.dataUrlCache.set(cacheKey, dataUrl)
    }
    return {
      layer,
      dataUrl,
      cols,
      rows,
      binUmW: this.index.bin_um_w,
      binUmH: this.index.bin_um_h,
      minPct,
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

