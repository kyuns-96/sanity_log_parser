/**
 * Browser loader, decoder, canvas heatmap renderer & synthetic demo builder for
 * anonymized 512x512 Routing Density / Congestion Pack (`DAFPRTG1` v1).
 *
 * Binary contract matches `common/floorplan/routing_pack.py` verbatim.
 * Uses native `DecompressionStream('deflate')` with zero external libraries.
 */

import type { FloorplanScene } from './floorplanApi'
import type { FetchMultiArtifactSlices } from './packSliceClient'

export const ROUTING_PACK_MAGIC = 'DAFPRTG1'
export const ROUTING_HEADER_SIZE = 16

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
  private readonly partArtifactIds = new Map<number, string>()
  private readonly partBodies = new Map<number, Uint8Array>()
  private readonly partInflight = new Map<number, Promise<Uint8Array>>()
  private readonly layerInflight = new Set<number>()
  private readonly fetchBinary: FetchRoutingBinary | null
  private readonly fetchMultiSlices: FetchMultiArtifactSlices | null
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
    this.fetchBinary = opts?.fetchBinary ?? null
    this.fetchMultiSlices = opts?.fetchMultiSlices ?? null
    if (opts?.summary) {
      for (const p of opts.summary.parts) this.partArtifactIds.set(p.part_no, p.artifact_id)
    }
    if (opts?.preloadedParts) {
      for (const [k, v] of opts.preloadedParts) this.partBodies.set(k, v)
    }
  }

  dispose(): void {
    this.disposed = true
    this.partBodies.clear()
    this.partInflight.clear()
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

  private loadPartBody(partNo: number, signal?: AbortSignal): Promise<Uint8Array> {
    const cached = this.partBodies.get(partNo)
    if (cached) return Promise.resolve(cached)
    const inflight = this.partInflight.get(partNo)
    if (inflight) return inflight
    const aid = this.partArtifactIds.get(partNo)
    if (!aid || !this.fetchBinary) {
      return Promise.reject(new Error(`Missing artifact for routing pack part ${partNo}`))
    }
    const p = this.fetchBinary(aid, signal)
      .then(buf => {
        const body = parseFrame(buf, 2)
        const copy = new Uint8Array(body.byteLength)
        copy.set(body)
        if (!this.disposed) this.partBodies.set(partNo, copy)
        return copy
      })
      .finally(() => {
        this.partInflight.delete(partNo)
      })
    this.partInflight.set(partNo, p)
    return p
  }

  /** Decode a single requested layer on demand (zero cost for untouched metal layers). */
  async preloadLayer(layerId: number, signal?: AbortSignal): Promise<Uint8Array | null> {
    const layer = this.layerById.get(layerId) ?? this.index.layers[0]
    if (!layer) return null
    const existing = this.gridsByLayerId.get(layer.id)
    if (existing) return existing
    let sliceBytes: Uint8Array
    const aid = this.partArtifactIds.get(layer.part_no)
    const cachedPart = this.partBodies.get(layer.part_no)
    if (cachedPart) {
      sliceBytes = cachedPart.subarray(layer.offset, layer.offset + layer.length)
    } else if (this.fetchMultiSlices && aid) {
      const [[sl]] = await this.fetchMultiSlices(
        [{ artifactId: aid, slices: [[ROUTING_HEADER_SIZE + layer.offset, layer.length]] }],
        signal,
      )
      sliceBytes = sl
    } else if (this.fetchBinary) {
      const pBody = await this.loadPartBody(layer.part_no, signal)
      sliceBytes = pBody.subarray(layer.offset, layer.offset + layer.length)
    } else {
      return null
    }
    if (this.disposed) return null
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
    if (!this.fetchMultiSlices && !this.fetchBinary && !this.partBodies.has(layer.part_no)) return false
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

async function inflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate')
  const writer = ds.writable.getWriter()
  void writer.write(new Uint8Array(bytes)).then(() => writer.close())
  const chunks: Uint8Array[] = []
  const reader = ds.readable.getReader()
  let total = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      total += value.byteLength
    }
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const ch of chunks) {
    out.set(ch, off)
    off += ch.byteLength
  }
  return out
}

function parseFrame(buf: ArrayBuffer, expectedType: 1 | 2): Uint8Array {
  if (buf.byteLength < ROUTING_HEADER_SIZE) throw new Error('Routing pack frame truncated')
  const view = new DataView(buf)
  const magic = String.fromCharCode(...new Uint8Array(buf, 0, 8))
  if (magic !== ROUTING_PACK_MAGIC) throw new Error(`Invalid routing pack magic: ${magic}`)
  const version = view.getUint16(8, true)
  const atype = view.getUint16(10, true)
  const bodyLen = view.getUint32(12, true)
  if (version !== 1 || atype !== expectedType || bodyLen !== buf.byteLength - ROUTING_HEADER_SIZE) {
    throw new Error('Routing pack frame header mismatch')
  }
  return new Uint8Array(buf, ROUTING_HEADER_SIZE, bodyLen)
}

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
  const idxBody = parseFrame(idxBuf, 1)
  const idxJsonBytes = await inflateZlib(idxBody)
  const index = JSON.parse(new TextDecoder().decode(idxJsonBytes)) as RoutingPackIndex

  const store = new RoutingPackStore(index, new Map<number, Uint8Array>(), {
    summary,
    fetchBinary,
    fetchMultiSlices: opts?.fetchMultiSlices ?? null,
  })
  const firstLayerId = opts?.initialLayerId ?? store.getDefaultLayerId()
  await store.preloadLayer(firstLayerId, signal)
  return store
}

// ── Synthetic 512x512 Demo Routing Density Store (for `?demo=1`) ─────────────

function computeDemoStats(grid: Uint8Array): {
  peak: number
  mean: number
  p95: number
  hotspot: number
  overflow: number
} {
  const hist = new Uint32Array(256)
  for (let i = 0; i < grid.length; i++) hist[grid[i]]++
  const nz = grid.length - hist[0]
  if (nz === 0) return { peak: 0, mean: 0, p95: 0, hotspot: 0, overflow: 0 }
  let peak = 0
  let total = 0
  let hotspot = 0
  let overflow = 0
  for (let v = 1; v < 256; v++) {
    const c = hist[v]
    if (c) {
      peak = v
      total += v * c
      if (v >= 85) hotspot += c
      if (v > 100) overflow += c
    }
  }
  const target = Math.max(1, Math.ceil(nz * 0.95))
  let acc = 0
  let p95 = peak
  for (let v = 1; v < 256; v++) {
    acc += hist[v]
    if (acc >= target) {
      p95 = v
      break
    }
  }
  return { peak, mean: Math.round((total / nz) * 10) / 10, p95, hotspot, overflow }
}

export function buildDemoRoutingPackStore(scene: FloorplanScene, gridSize = 512): RoutingPackStore {
  const cols = gridSize
  const rows = gridSize
  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(1, x1 - x0)
  const dh = Math.max(1, y1 - y0)
  const binUmW = Math.round((dw / cols) * 1000) / 1000
  const binUmH = Math.round((dh / rows) * 1000) / 1000

  // Precompute macro boxes in grid coordinates so M2..M4 show realistic blockage cutouts & channel congestion
  const macroBoxes = scene.macros.map(m => {
    const rot = m.orient === 'E' || m.orient === 'W' || m.orient === 'FE' || m.orient === 'FW'
    const mw = rot ? m.height : m.width
    const mh = rot ? m.width : m.height
    return {
      gx0: Math.floor(((m.llx - x0) / dw) * cols),
      gy0: Math.floor(((m.lly - y0) / dh) * rows),
      gx1: Math.ceil(((m.llx + mw - x0) / dw) * cols),
      gy1: Math.ceil(((m.lly + mh - y0) / dh) * rows),
      cx: (m.llx + mw * 0.5 - x0) / dw,
      cy: (m.lly + mh * 0.5 - y0) / dh,
    }
  })

  // Mark macro interior & narrow halo (channel congestion hotspots between adjacent SRAMs)
  const macroMask = new Uint8Array(cols * rows)
  const haloBoost = new Float32Array(cols * rows)
  const haloRad = Math.max(6, Math.round(cols * 0.032))
  for (const mb of macroBoxes) {
    const ix0 = Math.max(0, mb.gx0)
    const iy0 = Math.max(0, mb.gy0)
    const ix1 = Math.min(cols - 1, mb.gx1)
    const iy1 = Math.min(rows - 1, mb.gy1)
    for (let gy = iy0; gy <= iy1; gy++) {
      const roff = gy * cols
      for (let gx = ix0; gx <= ix1; gx++) macroMask[roff + gx] = 1
    }
    const hx0 = Math.max(0, ix0 - haloRad)
    const hy0 = Math.max(0, iy0 - haloRad)
    const hx1 = Math.min(cols - 1, ix1 + haloRad)
    const hy1 = Math.min(rows - 1, iy1 + haloRad)
    for (let gy = hy0; gy <= hy1; gy++) {
      const dy = gy < iy0 ? iy0 - gy : gy > iy1 ? gy - iy1 : 0
      const roff = gy * cols
      for (let gx = hx0; gx <= hx1; gx++) {
        const dx = gx < ix0 ? ix0 - gx : gx > ix1 ? gx - ix1 : 0
        if (dx === 0 && dy === 0) continue
        const dist = Math.hypot(dx, dy)
        if (dist <= haloRad) {
          haloBoost[roff + gx] += (1 - dist / haloRad) * 28
        }
      }
    }
  }

  const metalSpecs: { name: string; dir: 'H' | 'V'; pitch: number; base: number; blockedByMacro: boolean; phase: number }[] = [
    { name: 'M2', dir: 'H', pitch: 0.08, base: 56, blockedByMacro: true, phase: 0.4 },
    { name: 'M3', dir: 'V', pitch: 0.08, base: 62, blockedByMacro: true, phase: 1.1 },
    { name: 'M4', dir: 'H', pitch: 0.12, base: 58, blockedByMacro: true, phase: 2.0 },
    { name: 'M5', dir: 'V', pitch: 0.12, base: 52, blockedByMacro: false, phase: 2.7 },
    { name: 'M6', dir: 'H', pitch: 0.16, base: 44, blockedByMacro: false, phase: 3.5 },
    { name: 'M7', dir: 'V', pitch: 0.24, base: 36, blockedByMacro: false, phase: 4.2 },
    { name: 'M8', dir: 'H', pitch: 0.36, base: 26, blockedByMacro: false, phase: 5.0 },
    { name: 'M9', dir: 'V', pitch: 0.48, base: 18, blockedByMacro: false, phase: 5.9 },
  ]

  const nBins = cols * rows
  const metalGrids = new Map<string, Uint8Array>()
  const allAcc = new Float32Array(nBins)
  const hAcc = new Float32Array(nBins)
  const vAcc = new Float32Array(nBins)
  let hCount = 0
  let vCount = 0

  for (const spec of metalSpecs) {
    const grid = new Uint8Array(nBins)
    if (spec.dir === 'H') hCount++
    else vCount++
    for (let gy = 0; gy < rows; gy++) {
      const yn = gy / rows
      const roff = gy * cols
      // Regional bus corridors (horizontal tracks for H metals, vertical for V metals)
      const hCorridor = Math.exp(-((yn - 0.48) ** 2) / 0.008) * 24 + Math.exp(-((yn - 0.22) ** 2) / 0.012) * 14
      for (let gx = 0; gx < cols; gx++) {
        const idx = roff + gx
        if (spec.blockedByMacro && macroMask[idx]) continue
        const xn = gx / cols
        const vCorridor = Math.exp(-((xn - 0.54) ** 2) / 0.007) * 26 + Math.exp(-((xn - 0.72) ** 2) / 0.014) * 16
        const dirBus = spec.dir === 'H' ? hCorridor : vCorridor
        const crossBus = (spec.dir === 'H' ? vCorridor : hCorridor) * 0.25
        // Fine GCell-level ripple + localized congestion hotspot
        const wave =
          Math.sin(xn * 13.0 + spec.phase) * Math.cos(yn * 11.0 - spec.phase) * 11 +
          Math.sin((xn * 37.0 + yn * 29.0) + spec.phase * 2) * 5
        const hotspot =
          Math.exp(-(((xn - 0.53) ** 2) / 0.0032 + ((yn - 0.49) ** 2) / 0.0028)) *
          (spec.name === 'M3' || spec.name === 'M4' ? 42 : 24)
        const halo = spec.blockedByMacro ? Math.min(54, haloBoost[idx]) : haloBoost[idx] * 0.35
        // Deterministic spatial micro-variation
        const hash = (((gx * 73856093) ^ (gy * 19349663) ^ Math.round(spec.phase * 1000)) >>> 0) % 15 - 7
        const raw = spec.base + dirBus + crossBus + wave + hotspot + halo + hash
        const v = Math.max(0, Math.min(135, Math.round(raw)))
        grid[idx] = v
        allAcc[idx] += v
        if (spec.dir === 'H') hAcc[idx] += v
        else vAcc[idx] += v
      }
    }
    metalGrids.set(spec.name, grid)
  }

  const allGrid = new Uint8Array(nBins)
  const hGrid = new Uint8Array(nBins)
  const vGrid = new Uint8Array(nBins)
  for (let i = 0; i < nBins; i++) {
    allGrid[i] = Math.min(255, Math.round(allAcc[i] / metalSpecs.length))
    hGrid[i] = hCount > 0 ? Math.min(255, Math.round(hAcc[i] / hCount)) : 0
    vGrid[i] = vCount > 0 ? Math.min(255, Math.round(vAcc[i] / vCount)) : 0
  }

  const layers: RoutingLayerSummary[] = []
  const gridsByLayerId = new Map<number, Uint8Array>()
  const pushLayer = (
    name: string,
    kind: RoutingLayerSummary['kind'],
    direction: RoutingLayerSummary['direction'],
    grid: Uint8Array,
    pitch_um: number | null,
    segment_count: number,
    wirelength_um: number,
  ) => {
    const id = layers.length
    const st = computeDemoStats(grid)
    gridsByLayerId.set(id, grid)
    layers.push({
      id,
      name,
      kind,
      direction,
      pitch_um,
      segment_count,
      wirelength_um,
      peak_pct: st.peak,
      mean_pct: st.mean,
      p95_pct: st.p95,
      hotspot_bins: st.hotspot,
      overflow_bins: st.overflow,
      part_no: 0,
      offset: 0,
      length: 1,
      encoding: 'delta_zlib_u8',
    })
  }

  const totalSegs = 2_480_000
  const totalWl = 8_640_000
  pushLayer('ALL', 'all', 'BOTH', allGrid, null, totalSegs, totalWl)
  pushLayer('H', 'horizontal', 'H', hGrid, null, Math.round(totalSegs * 0.51), Math.round(totalWl * 0.51))
  pushLayer('V', 'vertical', 'V', vGrid, null, Math.round(totalSegs * 0.49), Math.round(totalWl * 0.49))
  metalSpecs.forEach((spec, i) => {
    const weight = Math.max(0.04, 0.22 - i * 0.022)
    pushLayer(
      spec.name,
      'metal',
      spec.dir,
      metalGrids.get(spec.name)!,
      spec.pitch,
      Math.round(totalSegs * weight),
      Math.round(totalWl * weight),
    )
  })

  const allSummary = layers[0]
  const index: RoutingPackIndex = {
    format: 'design-atlas.fp-routing',
    format_version: 1,
    pack_id: `demo-routing-${scene.design_name}`,
    fp_ver: scene.fp_ver,
    design_stage: scene.design_stage || 'route',
    design_name: scene.design_name,
    source_tool: 'def',
    metric_kind: 'track_util_pct',
    die_bbox_um: scene.die_bbox,
    grid_cols: cols,
    grid_rows: rows,
    bin_um_w: binUmW,
    bin_um_h: binUmH,
    layers,
    parts: [{ part_no: 0, sha256: '0'.repeat(64), byte_length: 1_850_000 }],
    totals: {
      layer_count: layers.length,
      metal_layer_count: metalSpecs.length,
      total_segments: totalSegs,
      total_wirelength_um: totalWl,
      peak_pct: allSummary.peak_pct,
      mean_pct: allSummary.mean_pct,
      p95_pct: allSummary.p95_pct,
      hotspot_bins: allSummary.hotspot_bins,
      overflow_bins: allSummary.overflow_bins,
      uncompressed_bytes: nBins * layers.length,
    },
  }
  return new RoutingPackStore(index, gridsByLayerId)
}
