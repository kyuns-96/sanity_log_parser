/**
 * Browser loader, decoder, and query store for the on-demand
 * Power Management Kit (PMK) cell overlay pack (`DAFPPMK1` v1).
 *
 * Binary contract matches `common/floorplan/pmk_pack.py` verbatim.
 * Lazy-loaded ONLY when the user or AI enables the Floorplan low-power PMK overlay.
 */

import { decodeDafpJsonIndex, inflateZlib, PartBodyCache } from './binaryPackCommon'
import type { FetchMultiArtifactSlices } from './packSliceClient'

export const PMK_PACK_MAGIC = 'DAFPPMK1'
export const PMK_HEADER_SIZE = 16

const PMK_PACK_FRAME_SPEC = {
  magic: PMK_PACK_MAGIC,
  label: 'PMK pack',
} as const

export type PmkKind = 'ls' | 'els' | 'iso' | 'aon' | 'ret' | 'psw' | 'other'

export const PMK_KIND_ORDER: readonly PmkKind[] = [
  'ls',
  'els',
  'iso',
  'aon',
  'ret',
  'psw',
  'other',
] as const

export const PMK_KIND_BY_CODE: readonly (PmkKind | '')[] = [
  '',
  'ls',
  'els',
  'iso',
  'aon',
  'ret',
  'psw',
  'other',
] as const

export const PMK_KIND_TO_CODE: Record<PmkKind, number> = {
  ls: 1,
  els: 2,
  iso: 3,
  aon: 4,
  ret: 5,
  psw: 6,
  other: 7,
}

export interface PmkKindMeta {
  kind: PmkKind
  shortLabel: string
  label: string
  color: string
}

export const PMK_KIND_META: Record<PmkKind, PmkKindMeta> = {
  ls: { kind: 'ls', shortLabel: 'LS', label: 'Level Shifter', color: '#f97316' },
  els: { kind: 'els', shortLabel: 'ELS', label: 'Enable Level Shifter', color: '#ef4444' },
  iso: { kind: 'iso', shortLabel: 'ISO', label: 'Isolation', color: '#eab308' },
  aon: { kind: 'aon', shortLabel: 'AON', label: 'Always-On', color: '#06b6d4' },
  ret: { kind: 'ret', shortLabel: 'RET', label: 'Retention FF/Lat', color: '#a855f7' },
  psw: { kind: 'psw', shortLabel: 'PSW', label: 'Power Switch', color: '#ec4899' },
  other: { kind: 'other', shortLabel: 'PMK', label: 'Other PMK', color: '#64748b' },
}

export interface PmkViewState {
  enabled: boolean
  /** Empty array means show all available PMK types. */
  types: PmkKind[]
  opacity: number
}

export const DEFAULT_PMK_VIEW_STATE: PmkViewState = {
  enabled: false,
  types: [],
  opacity: 0.9,
}

export interface PmkTypeSummary {
  kind: PmkKind
  count: number
  area_um2: number
  bbox_um?: [number, number, number, number] | null
}

export interface PmkPackSummary {
  pack_id: string
  format_version: number
  design_stage?: string | null
  index_artifact_id: string
  parts: { part_no: number; artifact_id: string; byte_length: number }[]
  cell_count: number
  area_um2: number
  block_count: number
  type_counts: Partial<Record<PmkKind, number>>
  type_summaries: PmkTypeSummary[]
  total_bytes: number
}

export interface PmkPackBlockRef {
  part_no: number
  offset: number
  length: number
  cell_count: number
  kind_counts: Partial<Record<PmkKind, number>>
  bbox_q: [number, number, number, number]
}

export interface PmkPackIndex {
  format: 'design-atlas.fp-pmk'
  format_version: 1
  pack_id: string
  fp_ver: string
  design_stage?: string | null
  design_name: string
  hier_separator: string
  die_bbox_um: [number, number, number, number]
  size_table_um: [number, number][]
  type_summaries: PmkTypeSummary[]
  blocks: PmkPackBlockRef[]
  parts: { part_no: number; sha256: string; byte_length: number }[]
  totals: {
    cell_count: number
    area_um2: number
    uncompressed_bytes: number
  }
}

export interface DecodedPmkCells {
  count: number
  xs: Float32Array
  ys: Float32Array
  ws: Float32Array
  hs: Float32Array
  kinds: Uint8Array
  names: string[]
}

export interface PmkCellEntry {
  name: string
  kind: PmkKind
  x: number
  y: number
  w: number
  h: number
}

export interface PmkQueryOptions {
  types?: PmkKind[]
  pattern?: string
  bbox?: [number, number, number, number]
  limit?: number
}

const textDecoder = new TextDecoder('utf-8')

function dequantizeU16(q: number, lo: number, hi: number): number {
  return lo + (q / 65535) * (hi - lo)
}

async function decodeBlockSlice(
  rawSlice: Uint8Array,
  dieBbox: [number, number, number, number],
  sizeTable: [number, number][],
  sep: string,
): Promise<DecodedPmkCells> {
  const inflated = await inflateZlib(rawSlice)
  if (inflated.byteLength < 12) {
    throw new Error('PMK block header truncated.')
  }
  const dv = new DataView(inflated.buffer, inflated.byteOffset, inflated.byteLength)
  const nCells = dv.getUint32(0, true)
  const nParents = dv.getUint32(4, true)
  let pos = 12

  const parents: string[] = new Array(nParents)
  for (let i = 0; i < nParents; i++) {
    const plen = dv.getUint16(pos, true)
    pos += 2
    parents[i] = textDecoder.decode(inflated.subarray(pos, pos + plen))
    pos += plen
  }

  const parentIds = new Uint16Array(nCells)
  for (let i = 0; i < nCells; i++) {
    parentIds[i] = dv.getUint16(pos, true)
    pos += 2
  }

  const names: string[] = new Array(nCells)
  let prevLeaf = new Uint8Array(0)
  for (let i = 0; i < nCells; i++) {
    const pfx = dv.getUint16(pos, true)
    const sfx = dv.getUint16(pos + 2, true)
    pos += 4
    const cur = new Uint8Array(pfx + sfx)
    if (pfx > 0) cur.set(prevLeaf.subarray(0, pfx), 0)
    if (sfx > 0) cur.set(inflated.subarray(pos, pos + sfx), pfx)
    pos += sfx
    prevLeaf = cur
    const leaf = textDecoder.decode(cur)
    const parent = parents[parentIds[i]] || ''
    names[i] = parent ? `${parent}${sep}${leaf}` : leaf
  }

  const [x0, y0, x1, y1] = dieBbox
  const xs = new Float32Array(nCells)
  const ys = new Float32Array(nCells)
  const ws = new Float32Array(nCells)
  const hs = new Float32Array(nCells)
  const kinds = new Uint8Array(nCells)

  const xsOff = pos
  const ysOff = xsOff + nCells * 2
  const sidOff = ysOff + nCells * 2
  const kOff = sidOff + nCells * 2

  for (let i = 0; i < nCells; i++) {
    xs[i] = dequantizeU16(dv.getUint16(xsOff + i * 2, true), x0, x1)
    ys[i] = dequantizeU16(dv.getUint16(ysOff + i * 2, true), y0, y1)
    const sid = dv.getUint16(sidOff + i * 2, true)
    const sz = sizeTable[sid]
    ws[i] = sz ? sz[0] : 0.5
    hs[i] = sz ? sz[1] : 0.5
    kinds[i] = inflated[kOff + i] || 7
  }

  return { count: nCells, xs, ys, ws, hs, kinds, names }
}

export class PmkPackStore {
  readonly summary: PmkPackSummary
  readonly index: PmkPackIndex
  private readonly parts: PartBodyCache
  private loaded: DecodedPmkCells | null = null
  private inflight: Promise<DecodedPmkCells> | null = null
  private disposed = false

  constructor(
    summary: PmkPackSummary,
    index: PmkPackIndex,
    fetchArtifactBytes: (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>,
    fetchMultiSlices?: FetchMultiArtifactSlices,
  ) {
    this.summary = summary
    this.index = index
    this.parts = new PartBodyCache({
      frameSpec: PMK_PACK_FRAME_SPEC,
      fetchBytes: fetchArtifactBytes,
      fetchMultiSlices: fetchMultiSlices ?? null,
      headerSize: PMK_HEADER_SIZE,
    })
    this.parts.addParts(summary.parts)
  }

  getLoadedCells(): DecodedPmkCells | null {
    return this.loaded
  }

  async ensureAllLoaded(signal?: AbortSignal): Promise<DecodedPmkCells> {
    if (this.loaded) return this.loaded
    if (this.inflight) return this.inflight

    const task = (async () => {
      const blocks = this.index.blocks
      if (!blocks.length) {
        const empty: DecodedPmkCells = {
          count: 0,
          xs: new Float32Array(0),
          ys: new Float32Array(0),
          ws: new Float32Array(0),
          hs: new Float32Array(0),
          kinds: new Uint8Array(0),
          names: [],
        }
        this.loaded = empty
        return empty
      }

      const decodedBlocks: DecodedPmkCells[] = []
      let total = 0
      for (let i = 0; i < blocks.length; i++) {
        if (signal?.aborted || this.disposed) throw new DOMException('Aborted', 'AbortError')
        const b = blocks[i]
        const slice = await this.parts.loadSlice(b.part_no, b.offset, b.length, signal)
        if (!slice) throw new Error(`Missing PMK pack slice for part_no ${b.part_no}`)
        const d = await decodeBlockSlice(
          slice,
          this.index.die_bbox_um,
          this.index.size_table_um,
          this.index.hier_separator || '/',
        )
        decodedBlocks.push(d)
        total += d.count
      }

      const xs = new Float32Array(total)
      const ys = new Float32Array(total)
      const ws = new Float32Array(total)
      const hs = new Float32Array(total)
      const kinds = new Uint8Array(total)
      const names: string[] = new Array(total)
      let cursor = 0
      for (const db of decodedBlocks) {
        xs.set(db.xs, cursor)
        ys.set(db.ys, cursor)
        ws.set(db.ws, cursor)
        hs.set(db.hs, cursor)
        kinds.set(db.kinds, cursor)
        for (let j = 0; j < db.count; j++) {
          names[cursor + j] = db.names[j]
        }
        cursor += db.count
      }
      const merged: DecodedPmkCells = { count: total, xs, ys, ws, hs, kinds, names }
      if (!this.disposed) this.loaded = merged
      return merged
    })()

    this.inflight = task
    try {
      return await task
    } finally {
      if (this.inflight === task) this.inflight = null
    }
  }

  queryCells(opts: PmkQueryOptions = {}): { totalMatched: number; items: PmkCellEntry[] } {
    const data = this.loaded
    if (!data || data.count === 0) return { totalMatched: 0, items: [] }

    let typeMask = 0
    if (opts.types && opts.types.length > 0) {
      for (const t of opts.types) {
        const code = PMK_KIND_TO_CODE[t]
        if (code) typeMask |= 1 << code
      }
    }
    const qLower = (opts.pattern || '').trim().toLowerCase()
    const bbox = opts.bbox
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50))

    let totalMatched = 0
    const items: PmkCellEntry[] = []

    for (let i = 0; i < data.count; i++) {
      const kc = data.kinds[i]
      if (typeMask !== 0 && (typeMask & (1 << kc)) === 0) continue
      const x = data.xs[i]
      const y = data.ys[i]
      const w = data.ws[i]
      const h = data.hs[i]
      if (bbox) {
        const [bx0, by0, bx1, by1] = bbox
        if (x + w < bx0 || x > bx1 || y + h < by0 || y > by1) continue
      }
      const name = data.names[i]
      if (qLower && !name.toLowerCase().includes(qLower)) continue
      totalMatched++
      if (items.length < limit) {
        const kind = (PMK_KIND_BY_CODE[kc] || 'other') as PmkKind
        items.push({ name, kind, x, y, w, h })
      }
    }
    return { totalMatched, items }
  }

  hitTestPoint(
    worldX: number,
    worldY: number,
    toleranceUm: number,
    activeTypes: PmkKind[],
  ): PmkCellEntry | null {
    const data = this.loaded
    if (!data || data.count === 0) return null
    let typeMask = 0
    if (activeTypes.length > 0) {
      for (const t of activeTypes) {
        const code = PMK_KIND_TO_CODE[t]
        if (code) typeMask |= 1 << code
      }
    }
    let bestIdx = -1
    let bestDistSq = toleranceUm * toleranceUm
    for (let i = 0; i < data.count; i++) {
      const kc = data.kinds[i]
      if (typeMask !== 0 && (typeMask & (1 << kc)) === 0) continue
      const x = data.xs[i]
      const y = data.ys[i]
      const w = data.ws[i]
      const h = data.hs[i]
      if (worldX >= x && worldX <= x + w && worldY >= y && worldY <= y + h) {
        const kind = (PMK_KIND_BY_CODE[kc] || 'other') as PmkKind
        return { name: data.names[i], kind, x, y, w, h }
      }
      const cx = x + w * 0.5
      const cy = y + h * 0.5
      const dx = worldX - cx
      const dy = worldY - cy
      const dSq = dx * dx + dy * dy
      if (dSq < bestDistSq) {
        bestDistSq = dSq
        bestIdx = i
      }
    }
    if (bestIdx < 0) return null
    const kc = data.kinds[bestIdx]
    return {
      name: data.names[bestIdx],
      kind: (PMK_KIND_BY_CODE[kc] || 'other') as PmkKind,
      x: data.xs[bestIdx],
      y: data.ys[bestIdx],
      w: data.ws[bestIdx],
      h: data.hs[bestIdx],
    }
  }

  dispose(): void {
    this.disposed = true
    this.loaded = null
    this.parts.dispose()
  }
}

export async function loadPmkPackStore(
  summary: PmkPackSummary,
  fetchArtifactBytes: (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>,
  signal?: AbortSignal,
  opts?: { fetchMultiSlices?: FetchMultiArtifactSlices },
): Promise<PmkPackStore> {
  const idxBuf = await fetchArtifactBytes(summary.index_artifact_id, signal)
  const index = await decodeDafpJsonIndex<PmkPackIndex>(idxBuf, PMK_PACK_FRAME_SPEC)
  const store = new PmkPackStore(summary, index, fetchArtifactBytes, opts?.fetchMultiSlices)
  await store.ensureAllLoaded(signal)
  return store
}
