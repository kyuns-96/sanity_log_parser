/**
 * Zero-copy binary parser & client loader for `DAFPNRB1` WebGL2 data-route payloads.
 *
 * Binary layout (40-byte little-endian header):
 *   magic(8s = "DAFPNRB1"), version(u32=1), flags(u32), seg_count(u32), via_count(u32),
 *   net_count(u32), chunks_read(u32), chunks_total(u32), meta_json_len(u32)
 * Followed by:
 *   - segments: seg_count * 6 float32 [x0, y0, x1, y1, width_um, layer_idx | (tag << 8)]
 *   - vias:     via_count * 4 float32 [x, y, from_layer_idx, to_layer_idx | (tag << 8)]
 *   - meta:     UTF-8 JSON metadata (meta_json_len bytes)
 */

export const NET_ROUTE_RENDER_MAGIC = 'DAFPNRB1'
export const NET_ROUTE_RENDER_HEADER_BYTES = 40
export const NET_ROUTE_RENDER_FLAG_TRUNCATED = 1

export const NET_ROUTE_TAG_NORMAL = 0
export const NET_ROUTE_TAG_ADDED = 1
export const NET_ROUTE_TAG_REMOVED = 2
export const NET_ROUTE_TAG_MODIFIED_NEW = 3
export const NET_ROUTE_TAG_MODIFIED_OLD = 4
export const NET_ROUTE_TAG_NDR = 5

export type NetRouteOverlayMode = 'viewport' | 'search' | 'diff'

export interface NetRouteDiffChangedNet {
  name: string
  status: 'added' | 'removed' | 'modified'
  before_segments: number
  after_segments: number
  bbox_um: [number, number, number, number] | null
}

export interface NetRouteDiffMetaSummary {
  added_nets: number
  removed_nets: number
  modified_nets: number
  unchanged_nets_in_dirty_chunks: number
}

export interface NetRouteRenderMeta {
  mode: 'routes' | 'diff'
  fp_version_id?: string
  fp_ver?: string
  base_fp_ver?: string
  target_fp_ver?: string
  pack_id?: string
  chunk_order?: 'name' | 'spatial'
  metal_layers: string[]
  layer_default_widths_um?: number[]
  cache_hits?: number
  chunks_unchanged_skipped?: number
  dedup_ratio_pct?: number
  data_bbox_um?: [number, number, number, number] | null
  sample_nets?: string[]
  summary?: NetRouteDiffMetaSummary
  changed_nets?: NetRouteDiffChangedNet[]
}

export interface NetRouteRenderBuffer {
  /** Direct zero-copy Float32Array view: 6 floats per segment [x0, y0, x1, y1, width_um, layer|(tag<<8)]. */
  segFloats: Float32Array
  /** Direct zero-copy Float32Array view: 4 floats per via [x, y, from_layer, to_layer|(tag<<8)]. */
  viaFloats: Float32Array
  segCount: number
  viaCount: number
  netCount: number
  chunksRead: number
  chunksTotal: number
  truncated: boolean
  byteLength: number
  parseMs: number
  fetchMs: number
  meta: NetRouteRenderMeta
}

export interface NetRouteQueryParams {
  net_names?: string[]
  net_prefix?: string
  bbox_um?: [number, number, number, number]
  layers?: string[]
  include_vias?: boolean
  include_net_names?: boolean
  max_nets?: number
  max_segments?: number
}

export function parseNetRouteBinary(buffer: ArrayBuffer, fetchMs = 0): NetRouteRenderBuffer {
  const t0 = performance.now()
  if (buffer.byteLength < NET_ROUTE_RENDER_HEADER_BYTES) {
    throw new Error(`Truncated DAFPNRB1 payload (${buffer.byteLength} bytes).`)
  }
  const u8 = new Uint8Array(buffer)
  let magic = ''
  for (let i = 0; i < 8; i++) magic += String.fromCharCode(u8[i])
  if (magic !== NET_ROUTE_RENDER_MAGIC) {
    throw new Error(`Unexpected binary magic "${magic}" (expected ${NET_ROUTE_RENDER_MAGIC}).`)
  }
  const dv = new DataView(buffer)
  const version = dv.getUint32(8, true)
  if (version !== 1) {
    throw new Error(`Unsupported DAFPNRB1 version ${version}.`)
  }
  const flags = dv.getUint32(12, true)
  const segCount = dv.getUint32(16, true)
  const viaCount = dv.getUint32(20, true)
  const netCount = dv.getUint32(24, true)
  const chunksRead = dv.getUint32(28, true)
  const chunksTotal = dv.getUint32(32, true)
  const metaJsonLen = dv.getUint32(36, true)

  const segOffset = NET_ROUTE_RENDER_HEADER_BYTES
  const segBytes = segCount * 6 * 4
  const viaOffset = segOffset + segBytes
  const viaBytes = viaCount * 4 * 4
  const metaOffset = viaOffset + viaBytes
  if (metaOffset + metaJsonLen > buffer.byteLength) {
    throw new Error('Corrupt DAFPNRB1 payload: body extends past buffer end.')
  }

  // Zero-copy Float32Array views (40-byte header guarantees 4-byte alignment)
  const segFloats = new Float32Array(buffer, segOffset, segCount * 6)
  const viaFloats = new Float32Array(buffer, viaOffset, viaCount * 4)

  let meta: NetRouteRenderMeta = { mode: 'routes', metal_layers: [] }
  if (metaJsonLen > 0) {
    const jsonText = new TextDecoder('utf-8').decode(new Uint8Array(buffer, metaOffset, metaJsonLen))
    const parsed = JSON.parse(jsonText) as Partial<NetRouteRenderMeta>
    meta = {
      mode: parsed.mode === 'diff' ? 'diff' : 'routes',
      metal_layers: Array.isArray(parsed.metal_layers) ? parsed.metal_layers : [],
      ...parsed,
    }
  }

  return {
    segFloats,
    viaFloats,
    segCount,
    viaCount,
    netCount,
    chunksRead,
    chunksTotal,
    truncated: (flags & NET_ROUTE_RENDER_FLAG_TRUNCATED) !== 0,
    byteLength: buffer.byteLength,
    parseMs: Math.max(0.01, performance.now() - t0),
    fetchMs,
    meta,
  }
}

export async function fetchNetRouteBinary(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  fpVersionId: string,
  params: NetRouteQueryParams,
  signal?: AbortSignal,
): Promise<NetRouteRenderBuffer> {
  const t0 = performance.now()
  const blob = await authRequest<Blob>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/nets/routes/binary`,
    params as unknown as Record<string, unknown>,
    'blob',
    signal,
  )
  const buf = await blob.arrayBuffer()
  const fetchMs = performance.now() - t0
  return parseNetRouteBinary(buf, fetchMs)
}

export async function fetchNetRouteDiffBinary(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  fpVersionId: string,
  compareFpVersionId: string,
  opts?: { maxChangedNets?: number; maxSegments?: number; includeVias?: boolean },
  signal?: AbortSignal,
): Promise<NetRouteRenderBuffer> {
  const t0 = performance.now()
  const qs = new URLSearchParams({
    compare_fp_version_id: compareFpVersionId,
    max_changed_nets: String(opts?.maxChangedNets ?? 2000),
    max_segments: String(opts?.maxSegments ?? 250_000),
    include_vias: opts?.includeVias === false ? 'false' : 'true',
  })
  const blob = await authRequest<Blob>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/nets/diff/binary?${qs.toString()}`,
    undefined,
    'blob',
    signal,
  )
  const buf = await blob.arrayBuffer()
  const fetchMs = performance.now() - t0
  return parseNetRouteBinary(buf, fetchMs)
}

/** Deterministic demo route generator for Demo mode / local visual verification. */
export function buildDemoNetRouteRenderBuffer(
  dieBbox: [number, number, number, number],
  mode: 'routes' | 'diff',
  opts?: {
    bboxUm?: [number, number, number, number]
    prefix?: string
    /** Optional real physical pin coordinates (from demo PinPackStore) to anchor floating/pin-landing vias. */
    anchorPins?: { x: number; y: number; layerIdx?: number }[]
  },
): NetRouteRenderBuffer {
  const t0 = performance.now()
  const [dx0, dy0, dx1, dy1] = opts?.bboxUm ?? dieBbox
  const w = Math.max(20, dx1 - dx0)
  const h = Math.max(20, dy1 - dy0)
  const layers = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6']
  const segList: number[] = []
  const viaList: number[] = []
  const changedNets: NetRouteDiffChangedNet[] = []
  const sampleNets: string[] = []

  let seed = mode === 'diff' ? 918273 : 135791
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }

  const netCount = mode === 'diff' ? 32 : 240
  const anchors = opts?.anchorPins && opts.anchorPins.length > 0 ? opts.anchorPins : null
  const prefixClean = (opts?.prefix || '').trim()
  for (let i = 0; i < netCount; i++) {
    const modIdx = i % 8
    const netName = `u_core/u_pipe${modIdx}/bus_data_${String(i).padStart(3, '0')}`
    if (prefixClean && !netName.toLowerCase().includes(prefixClean.toLowerCase())) continue
    if (sampleNets.length < 200) sampleNets.push(netName)

    const startAnchor = anchors && i < anchors.length ? anchors[i] : null
    const endAnchor = anchors && i + 1 < anchors.length ? anchors[(i + 1) % anchors.length] : null
    const bx = startAnchor ? startAnchor.x : dx0 + nextRand() * w * 0.85 + w * 0.05
    const by = startAnchor ? startAnchor.y : dy0 + nextRand() * h * 0.85 + h * 0.05
    let cx = bx
    let cy = by
    const segsForNet = mode === 'diff' ? 8 : 6
    const status: 'added' | 'removed' | 'modified' = i % 5 === 0 ? 'added' : i % 7 === 0 ? 'removed' : 'modified'
    let nMinX = cx
    let nMinY = cy
    let nMaxX = cx
    let nMaxY = cy

    // Floating pin-landing via right on the anchored Driver/Load pin (simulates real M1->M2 landing via)
    if (startAnchor) {
      const aTag = mode === 'diff'
        ? (status === 'added' ? NET_ROUTE_TAG_ADDED : status === 'removed' ? NET_ROUTE_TAG_REMOVED : NET_ROUTE_TAG_MODIFIED_NEW)
        : (i % 19 === 0 ? NET_ROUTE_TAG_NDR : NET_ROUTE_TAG_NORMAL)
      const fl = Math.max(0, Math.min(4, startAnchor.layerIdx ?? 0))
      viaList.push(bx, by, fl, ((fl + 1) & 0xff) | (aTag << 8))
    }

    for (let s = 0; s < segsForNet; s++) {
      const layerIdx = 1 + (s % 5)
      const isHoriz = layerIdx % 2 === 0
      let nx: number
      let ny: number
      if (endAnchor && s === segsForNet - 2) {
        nx = endAnchor.x
        ny = cy
      } else if (endAnchor && s === segsForNet - 1) {
        nx = endAnchor.x
        ny = endAnchor.y
      } else {
        const span = (0.015 + nextRand() * 0.07) * (isHoriz ? w : h) * (nextRand() < 0.5 ? 1 : -1)
        nx = isHoriz ? Math.max(dx0, Math.min(dx1, cx + span)) : cx
        ny = isHoriz ? cy : Math.max(dy0, Math.min(dy1, cy + span))
      }
      const widthUm = layerIdx >= 4 ? 0.14 : 0.07
      let tag = NET_ROUTE_TAG_NORMAL
      if (mode === 'diff') {
        if (status === 'added') tag = NET_ROUTE_TAG_ADDED
        else if (status === 'removed') tag = NET_ROUTE_TAG_REMOVED
        else tag = s < 4 ? NET_ROUTE_TAG_NORMAL : s < 6 ? NET_ROUTE_TAG_MODIFIED_OLD : NET_ROUTE_TAG_MODIFIED_NEW
      } else if (i % 19 === 0) {
        tag = NET_ROUTE_TAG_NDR
      }
      segList.push(cx, cy, nx, ny, widthUm, (layerIdx & 0xff) | (tag << 8))
      nMinX = Math.min(nMinX, cx, nx)
      nMaxX = Math.max(nMaxX, cx, nx)
      nMinY = Math.min(nMinY, cy, ny)
      nMaxY = Math.max(nMaxY, cy, ny)
      if (s > 0) {
        const prevLayer = 1 + ((s - 1) % 5)
        const fl = Math.min(prevLayer, layerIdx)
        const tl = Math.max(prevLayer, layerIdx)
        viaList.push(cx, cy, fl, (tl & 0xff) | (tag << 8))
      }
      cx = nx
      cy = ny
    }

    if (endAnchor) {
      const aTag = mode === 'diff'
        ? (status === 'added' ? NET_ROUTE_TAG_ADDED : status === 'removed' ? NET_ROUTE_TAG_REMOVED : NET_ROUTE_TAG_MODIFIED_NEW)
        : (i % 19 === 0 ? NET_ROUTE_TAG_NDR : NET_ROUTE_TAG_NORMAL)
      const fl = Math.max(0, Math.min(4, endAnchor.layerIdx ?? 0))
      viaList.push(endAnchor.x, endAnchor.y, fl, ((fl + 1) & 0xff) | (aTag << 8))
    }

    if (mode === 'diff') {
      changedNets.push({
        name: netName,
        status,
        before_segments: status === 'added' ? 0 : 6,
        after_segments: status === 'removed' ? 0 : 6,
        bbox_um: [Number(nMinX.toFixed(2)), Number(nMinY.toFixed(2)), Number(nMaxX.toFixed(2)), Number(nMaxY.toFixed(2))],
      })
    }
  }

  const segFloats = new Float32Array(segList)
  const viaFloats = new Float32Array(viaList)
  const added = changedNets.filter(n => n.status === 'added').length
  const removed = changedNets.filter(n => n.status === 'removed').length
  const modified = changedNets.filter(n => n.status === 'modified').length

  return {
    segFloats,
    viaFloats,
    segCount: segFloats.length / 6,
    viaCount: viaFloats.length / 4,
    netCount: sampleNets.length,
    chunksRead: mode === 'diff' ? 2 : 3,
    chunksTotal: 24,
    truncated: false,
    byteLength: segFloats.byteLength + viaFloats.byteLength,
    parseMs: Math.max(0.05, performance.now() - t0),
    fetchMs: 0,
    meta: {
      mode,
      metal_layers: layers,
      layer_default_widths_um: [0.04, 0.05, 0.06, 0.08, 0.12, 0.16, 0.24, 0.36],
      cache_hits: mode === 'diff' ? 0 : 2,
      chunks_unchanged_skipped: mode === 'diff' ? 22 : undefined,
      dedup_ratio_pct: mode === 'diff' ? 91.7 : undefined,
      data_bbox_um: [dx0, dy0, dx1, dy1],
      sample_nets: sampleNets,
      summary: mode === 'diff' ? { added_nets: added, removed_nets: removed, modified_nets: modified, unchanged_nets_in_dirty_chunks: 1840 } : undefined,
      changed_nets: mode === 'diff' ? changedNets : undefined,
    },
  }
}
