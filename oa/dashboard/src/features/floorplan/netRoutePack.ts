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
export const NET_ROUTE_RENDER_FLAG_PREBUCKETED = 2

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
  /** Server-side pre-bucketed spatial grid metadata (when NET_ROUTE_RENDER_FLAG_PREBUCKETED is set). */
  bucket_grid?: number
  max_wire_width_um?: number
  /** Flat 8-number tuples per wire bucket: [offset, count, layerMask, isContext, minX, minY, maxX, maxY]. */
  wire_buckets_flat?: number[]
  /** Flat 8-number tuples per via bucket: [offset, count, layerMask, isContext, minX, minY, maxX, maxY]. */
  via_buckets_flat?: number[]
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
  /** True when segFloats & viaFloats are already counting-sorted by server Rust packer. */
  prebucketed: boolean
  byteLength: number
  parseMs: number
  fetchMs: number
  meta: NetRouteRenderMeta
}

export interface NetRouteInfoLayerStat {
  layer: string
  layer_idx: number
  length_um: number
  segment_count: number
  widths_um: number[]
}

export interface NetRouteInfoNet {
  name: string
  ndr_name: string | null
  total_length_um: number
  segment_count: number
  via_count: number
  layers: NetRouteInfoLayerStat[]
  bbox_um: [number, number, number, number] | null
}

export interface NetRouteInfoHit {
  layer: string
  layer_idx: number
  width_um: number
  orientation: 'H' | 'V' | 'D'
  x0: number
  y0: number
  x1: number
  y1: number
  length_um: number
  distance_um: number
}

export interface NetRouteInfoResponse {
  fp_version_id: string
  fp_ver: string
  found: boolean
  net: NetRouteInfoNet | null
  hit: NetRouteInfoHit | null
  chunks_read: number
}

export interface NetRouteInfoParams {
  net_name?: string
  x_um?: number
  y_um?: number
  radius_um?: number
  layers?: string[]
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
    prebucketed: (flags & NET_ROUTE_RENDER_FLAG_PREBUCKETED) !== 0,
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

/** Net inspector: exact net name, or the nearest wire to a point (optionally restricted to `layers`). */
export async function fetchNetRouteInfo(
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>,
  fpVersionId: string,
  params: NetRouteInfoParams,
  signal?: AbortSignal,
): Promise<NetRouteInfoResponse> {
  return authRequest<NetRouteInfoResponse>(
    `/api/floorplan/versions/${encodeURIComponent(fpVersionId)}/nets/routes/info`,
    params as unknown as Record<string, unknown>,
    undefined,
    signal,
  )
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

