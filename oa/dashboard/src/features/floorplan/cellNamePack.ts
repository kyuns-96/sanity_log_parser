/**
 * Client-side on-demand loader, zlib decompressor (`DecompressionStream('deflate')`),
 * bounded LRU block cache, exact/prefix/spatial lookup engine
 * for `DAFPNAME` v1 std-cell name + coordinate + functional kind (`STD` / `FF` / `LAT`) packs.
 *
 * Designed for low-spec OA servers (Option A):
 * - Server NEVER decompresses or indexes cell names; it only streams requested raw byte slices.
 * - Browser loads only the tiny index (~10-80 KB) upfront and fetches <= 32,768-cell blocks
 *   on demand via `?offset=...&length=...`, keeping client RAM under a strict 64 MiB LRU cap.
 */

import { decodeDafpJsonIndex, inflateZlib, unpackDafpFrame } from './binaryPackCommon'
import type { FetchMultiArtifactSlices, MultiArtifactSliceItem } from './packSliceClient'

export const CELL_NAME_PACK_MAGIC = 'DAFPNAME'
export const CELL_NAME_PACK_HEADER_SIZE = 16
export const CELL_NAME_ARTIFACT_TYPE_INDEX = 1

export type CellNameKind = 'std' | 'ff' | 'lat'
export type CellKindFilter = 'all' | CellNameKind | 'seq'
export const CELL_KIND_CODE_STD = 0
export const CELL_KIND_CODE_FF = 1
export const CELL_KIND_CODE_LAT = 2
export const CELL_KIND_BY_CODE: readonly CellNameKind[] = ['std', 'ff', 'lat'] as const

function kindFilterToMask(kindFilter?: CellKindFilter): number {
  if (kindFilter === 'ff') return 1 << CELL_KIND_CODE_FF
  if (kindFilter === 'lat') return 1 << CELL_KIND_CODE_LAT
  if (kindFilter === 'seq') return (1 << CELL_KIND_CODE_FF) | (1 << CELL_KIND_CODE_LAT)
  if (kindFilter === 'std') return 1 << CELL_KIND_CODE_STD
  return 7
}

function blockCanMatchKindMask(b: CellNameBlockRef, kindMask: number): boolean {
  if (kindMask === 7) return true
  if (kindMask === (1 << CELL_KIND_CODE_FF)) return b.ff_count > 0
  if (kindMask === (1 << CELL_KIND_CODE_LAT)) return b.lat_count > 0
  if (kindMask === ((1 << CELL_KIND_CODE_FF) | (1 << CELL_KIND_CODE_LAT))) return (b.ff_count + b.lat_count) > 0
  return true
}

export interface CellNamePackPartSummary {
  part_no: number
  artifact_id: string
  byte_length: number
}

export interface CellNamePackSummary {
  pack_id: string
  format_version: number
  design_stage?: string | null
  index_artifact_id: string
  parts: CellNamePackPartSummary[]
  cell_count: number
  ff_count: number
  lat_count: number
  std_count: number
  parent_count: number
  block_count: number
  total_bytes: number
}

export interface CellNameBlockRef {
  part_no: number
  offset: number
  length: number
  cell_count: number
  ff_count: number
  lat_count: number
  first_parent: string
  first_leaf: string
  last_parent: string
  last_leaf: string
  bbox_q: [number, number, number, number]
}

export interface CellNamePartRef {
  part_no: number
  sha256: string
  byte_length: number
}

export interface CellNamePackIndex {
  format: 'design-atlas.fp-cell-names'
  format_version: 1
  pack_id: string
  fp_ver: string
  design_stage?: string | null
  design_name: string
  hier_separator: string
  die_bbox_um: [number, number, number, number]
  blocks: CellNameBlockRef[]
  parts: CellNamePartRef[]
  totals: {
    cell_count: number
    ff_count: number
    lat_count: number
    std_count: number
    parent_count: number
    block_count: number
    uncompressed_bytes: number
  }
}

export interface DecodedCellNameBlock {
  blockIndex: number
  parents: string[]
  parentCounts: Uint32Array
  parentOffsets: Uint32Array
  leaves: string[]
  xq: Uint16Array
  yq: Uint16Array
  kinds: Uint8Array
  byteSize: number
}

export interface ResolvedCellNameEntry {
  fullPath: string
  parentPath: string
  leafName: string
  x: number
  y: number
  kind: CellNameKind
}

export interface CellNameSearchResult {
  items: ResolvedCellNameEntry[]
  scannedBlocks: number
  totalBlocks: number
  truncated: boolean
}

export interface CellNameSearchProgress extends CellNameSearchResult {
  /** Number of candidate blocks eligible for this query (<= totalBlocks). */
  eligibleBlocks: number
}

export type FetchArtifactBytes = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>
export type FetchArtifactSlice = (
  artifactId: string,
  byteOffset: number,
  byteLength: number,
  signal?: AbortSignal,
) => Promise<ArrayBuffer>

const MAX_BLOCK_CACHE_BYTES = 64 * 1024 * 1024 // 64 MiB strict client LRU cap
const MAX_CONCURRENT_BLOCK_FETCHES = 4
const SEARCH_WAVE_BLOCKS = 16
const textDecoder = new TextDecoder('utf-8')

function flipAsciiFirstCharCase(s: string): string | null {
  if (!s.length) return null
  const c = s.charCodeAt(0)
  if (c >= 65 && c <= 90) return String.fromCharCode(c + 32) + s.slice(1)
  if (c >= 97 && c <= 122) return String.fromCharCode(c - 32) + s.slice(1)
  return null
}

function blockOverlapsAsciiPrefix(b: CellNameBlockRef, prefix: string, sep: string): boolean {
  const p = prefix.replace(/\/+$/, '')
  if (!p) return false
  const pHi = `${p}\uffff`
  const bFirstFull = formatCellFullPath(b.first_parent, b.first_leaf, sep)
  const bLastFull = formatCellFullPath(b.last_parent, b.last_leaf, sep)
  if (compareStr(bLastFull, p) < 0) return false
  if (compareStr(bFirstFull, pHi) > 0 && compareStr(b.first_parent, pHi) > 0) return false
  return true
}

function growUint8(buf: Uint8Array, minSize: number, copyLen: number): Uint8Array<ArrayBuffer> {
  let nextCap = Math.max(256, buf.length)
  while (nextCap < minSize) nextCap *= 2
  const next = new Uint8Array(nextCap)
  if (copyLen > 0) next.set(buf.subarray(0, copyLen), 0)
  return next
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function comparePair(pA: string, lA: string, pB: string, lB: string): number {
  const pc = compareStr(pA, pB)
  return pc !== 0 ? pc : compareStr(lA, lB)
}

function quantizeCoord(val: number, lo: number, hi: number): number {
  const span = hi - lo
  if (span <= 1e-9) return 0
  const q = Math.round(((val - lo) / span) * 65535)
  return q < 0 ? 0 : q > 65535 ? 65535 : q
}

function dequantizeCoord(q: number, lo: number, hi: number): number {
  return Number((lo + (q / 65535) * (hi - lo)).toFixed(3))
}

export function splitCellInstancePath(raw: string, sep = '/'): { parentPath: string; leafName: string } {
  const clean = raw.trim().replace(/\\/g, '')
  const idx = clean.lastIndexOf(sep)
  if (idx > 0 && idx + sep.length < clean.length) {
    return {
      parentPath: clean.slice(0, idx).replace(new RegExp(`^${sep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}+`), ''),
      leafName: clean.slice(idx + sep.length),
    }
  }
  return { parentPath: '', leafName: clean }
}

export function formatCellFullPath(parentPath: string, leafName: string, sep = '/'): string {
  return parentPath ? `${parentPath}${sep}${leafName}` : leafName
}

/**
 * Compute a die-size-adaptive minimum zoom for focusing an individual std cell.
 * Targets a ~30–120 µm viewport height (scaled to avg cell height) so found cells
 * remain immediately visible on large multi-millimeter dies (e.g. 7,500 × 10,000 µm).
 */
export function computeCellFocusMinZoom(
  dieBbox: readonly [number, number, number, number] | null | undefined,
  avgCellHeightUm?: number | null,
): number {
  if (!dieBbox) return 6
  const dieLong = Math.max(Math.abs(dieBbox[2] - dieBbox[0]), Math.abs(dieBbox[3] - dieBbox[1]), 10)
  const cellH = avgCellHeightUm && avgCellHeightUm > 0 ? avgCellHeightUm : 1.2
  const targetSpanUm = Math.max(30, Math.min(120, cellH * 70))
  return Math.max(6, Math.round(dieLong / targetSpanUm))
}

function yieldToMainThread(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0)
  })
}

const CELL_NAME_FRAME_SPEC = {
  magic: CELL_NAME_PACK_MAGIC,
  label: 'Cell name pack',
} as const

export function unpackCellNameFrame(buf: ArrayBuffer): { artifactType: number; body: Uint8Array } {
  const { artifactType, body } = unpackDafpFrame(buf, CELL_NAME_FRAME_SPEC)
  return { artifactType, body }
}

export function decodeCellNameIndexFrame(buf: ArrayBuffer): Promise<CellNamePackIndex> {
  return decodeDafpJsonIndex<CellNamePackIndex>(buf, CELL_NAME_FRAME_SPEC)
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

export async function decodeCellNameBlockBytes(compressed: Uint8Array, blockIndex: number): Promise<DecodedCellNameBlock> {
  const raw = await inflateZlib(compressed)
  if (raw.byteLength < 12) {
    throw new Error('Cell name block header is truncated.')
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const nCells = dv.getUint32(0, true)
  const nParents = dv.getUint32(4, true)
  let off = 12

  // Fast single-buffer front-code decoder: 2 TextDecoder calls per 16k-cell block instead of 16,384+.
  // Printable ASCII validation guarantees 0x00 never appears inside parent paths or leaf names.
  let scratch = new Uint8Array(2048)
  let packedParents = new Uint8Array(Math.max(256, nParents * 40))
  let pPos = 0
  let stringBytesEst = 0
  for (let i = 0; i < nParents; i++) {
    const lcp = dv.getUint16(off, true)
    const sufLen = dv.getUint16(off + 2, true)
    off += 4
    const curLen = lcp + sufLen
    if (curLen > scratch.length) scratch = growUint8(scratch, curLen, lcp)
    if (sufLen > 0) {
      scratch.set(raw.subarray(off, off + sufLen), lcp)
      off += sufLen
    }
    const need = pPos + (i > 0 ? 1 : 0) + curLen
    if (need > packedParents.length) packedParents = growUint8(packedParents, need, pPos)
    if (i > 0) packedParents[pPos++] = 0
    if (curLen > 0) {
      packedParents.set(scratch.subarray(0, curLen), pPos)
      pPos += curLen
    }
  }
  const parents: string[] = nParents === 0 ? [] : textDecoder.decode(packedParents.subarray(0, pPos)).split('\0')
  stringBytesEst += pPos * 2 + nParents * 24

  const parentCounts = new Uint32Array(nParents)
  const parentOffsets = new Uint32Array(nParents)
  let running = 0
  for (let i = 0; i < nParents; i++) {
    const cnt = dv.getUint32(off, true)
    off += 4
    parentCounts[i] = cnt
    parentOffsets[i] = running
    running += cnt
  }

  let packedLeaves = new Uint8Array(Math.max(512, nCells * 18))
  let lPos = 0
  let cellIdx = 0
  for (let pi = 0; pi < nParents; pi++) {
    const cnt = parentCounts[pi]
    for (let j = 0; j < cnt; j++) {
      const lcp = raw[off]
      const sufLen = dv.getUint16(off + 1, true)
      off += 3
      const curLen = lcp + sufLen
      if (curLen > scratch.length) scratch = growUint8(scratch, curLen, lcp)
      if (sufLen > 0) {
        scratch.set(raw.subarray(off, off + sufLen), lcp)
        off += sufLen
      }
      const need = lPos + (cellIdx > 0 ? 1 : 0) + curLen
      if (need > packedLeaves.length) packedLeaves = growUint8(packedLeaves, need, lPos)
      if (cellIdx > 0) packedLeaves[lPos++] = 0
      if (curLen > 0) {
        packedLeaves.set(scratch.subarray(0, curLen), lPos)
        lPos += curLen
      }
      cellIdx += 1
    }
  }
  const leaves: string[] = nCells === 0 ? [] : textDecoder.decode(packedLeaves.subarray(0, lPos)).split('\0')
  stringBytesEst += lPos * 2 + nCells * 24

  let xq: Uint16Array
  let yq: Uint16Array
  const xyBytes = nCells * 2
  if (IS_LITTLE_ENDIAN) {
    if (((raw.byteOffset + off) & 1) === 0) {
      xq = new Uint16Array(raw.buffer, raw.byteOffset + off, nCells)
      yq = new Uint16Array(raw.buffer, raw.byteOffset + off + xyBytes, nCells)
    } else {
      const aligned = raw.slice(off, off + xyBytes * 2)
      xq = new Uint16Array(aligned.buffer, 0, nCells)
      yq = new Uint16Array(aligned.buffer, xyBytes, nCells)
    }
    off += xyBytes * 2
  } else {
    xq = new Uint16Array(nCells)
    for (let i = 0; i < nCells; i++) {
      xq[i] = dv.getUint16(off, true)
      off += 2
    }
    yq = new Uint16Array(nCells)
    for (let i = 0; i < nCells; i++) {
      yq[i] = dv.getUint16(off, true)
      off += 2
    }
  }

  const kinds = new Uint8Array(nCells)
  const kindByteLen = (nCells + 3) >> 2
  for (let i = 0; i < nCells; i++) {
    const b = raw[off + (i >> 2)] ?? 0
    kinds[i] = (b >> ((i & 3) * 2)) & 3
  }
  off += kindByteLen

  return {
    blockIndex,
    parents,
    parentCounts,
    parentOffsets,
    leaves,
    xq,
    yq,
    kinds,
    byteSize: stringBytesEst + nCells * 5 + nParents * 8,
  }
}

export class CellNamePackStore {
  readonly index: CellNamePackIndex
  readonly partArtifactIds = new Map<number, string>()
  private readonly fetchSlice: FetchArtifactSlice | null
  private readonly fetchMultiSlices: FetchMultiArtifactSlices | null
  private readonly blockCache = new Map<number, DecodedCellNameBlock>()
  private readonly blockInflight = new Map<number, Promise<DecodedCellNameBlock>>()
  private cacheBytes = 0
  private readonly preloaded: boolean

  constructor(
    index: CellNamePackIndex,
    summary: CellNamePackSummary | null,
    fetchSlice: FetchArtifactSlice | null,
    preloadedBlocks?: Map<number, DecodedCellNameBlock>,
    fetchMultiSlices?: FetchMultiArtifactSlices | null,
  ) {
    this.index = index
    this.fetchSlice = fetchSlice
    this.fetchMultiSlices = fetchMultiSlices ?? null
    this.preloaded = Boolean(preloadedBlocks)
    if (summary) {
      for (const p of summary.parts) {
        this.partArtifactIds.set(p.part_no, p.artifact_id)
      }
    }
    if (preloadedBlocks) {
      for (const [idx, blk] of preloadedBlocks.entries()) {
        this.blockCache.set(idx, blk)
        this.cacheBytes += blk.byteSize
      }
    }
  }

  get sep(): string {
    return this.index.hier_separator || '/'
  }

  dispose(): void {
    this.blockInflight.clear()
    this.blockCache.clear()
    this.cacheBytes = 0
  }

  private touchBlock(blockIndex: number, blk: DecodedCellNameBlock, softCache = false): void {
    if (this.preloaded) return
    if (this.blockCache.has(blockIndex)) {
      this.blockCache.delete(blockIndex)
      this.blockCache.set(blockIndex, blk)
      return
    }
    if (softCache && this.cacheBytes + blk.byteSize > MAX_BLOCK_CACHE_BYTES) {
      return
    }
    this.blockCache.set(blockIndex, blk)
    this.cacheBytes += blk.byteSize
    while (this.cacheBytes > MAX_BLOCK_CACHE_BYTES && this.blockCache.size > 1) {
      const oldestKey = this.blockCache.keys().next().value as number | undefined
      if (oldestKey === undefined || oldestKey === blockIndex) break
      const evicted = this.blockCache.get(oldestKey)
      this.blockCache.delete(oldestKey)
      if (evicted) this.cacheBytes -= evicted.byteSize
    }
  }

  private async loadBlock(blockIndex: number, signal?: AbortSignal, softCache = false): Promise<DecodedCellNameBlock | null> {
    const cached = this.blockCache.get(blockIndex)
    if (cached) {
      this.touchBlock(blockIndex, cached)
      return cached
    }
    const existing = this.blockInflight.get(blockIndex)
    if (existing) return existing

    const meta = this.index.blocks[blockIndex]
    if (!meta || !this.fetchSlice) return null
    const artId = this.partArtifactIds.get(meta.part_no)
    if (!artId) return null

    const sliceStart = CELL_NAME_PACK_HEADER_SIZE + meta.offset
    const promise = this.fetchSlice(artId, sliceStart, meta.length, signal)
      .then(async buf => {
        let compBytes: Uint8Array
        if (buf.byteLength === meta.length) {
          compBytes = new Uint8Array(buf)
        } else if (buf.byteLength >= sliceStart + meta.length) {
          // Graceful fallback if proxy/endpoint returned the full part instead of slice
          compBytes = new Uint8Array(buf, sliceStart, meta.length)
        } else {
          compBytes = new Uint8Array(buf)
        }
        const decoded = await decodeCellNameBlockBytes(compBytes, blockIndex)
        this.touchBlock(blockIndex, decoded, softCache)
        return decoded
      })
      .finally(() => {
        this.blockInflight.delete(blockIndex)
      })
    this.blockInflight.set(blockIndex, promise)
    return promise
  }

  private async loadBlocksParallel(
    blockIndices: number[],
    signal?: AbortSignal,
    softCache = false,
  ): Promise<Map<number, DecodedCellNameBlock>> {
    const unique = Array.from(new Set(blockIndices.filter(i => i >= 0 && i < this.index.blocks.length)))
    const out = new Map<number, DecodedCellNameBlock>()
    const missing: number[] = []
    const awaitingInflight: [number, Promise<DecodedCellNameBlock>][] = []
    for (const idx of unique) {
      const hit = this.blockCache.get(idx)
      if (hit) {
        this.touchBlock(idx, hit)
        out.set(idx, hit)
      } else {
        const inf = this.blockInflight.get(idx)
        if (inf) awaitingInflight.push([idx, inf])
        else missing.push(idx)
      }
    }

    if (this.fetchMultiSlices && missing.length > 0) {
      const byPart = new Map<number, number[]>()
      for (const idx of missing) {
        const meta = this.index.blocks[idx]
        if (!meta) continue
        const list = byPart.get(meta.part_no)
        if (list) list.push(idx)
        else byPart.set(meta.part_no, [idx])
      }
      const items: MultiArtifactSliceItem[] = []
      const itemBlockIndices: number[][] = []
      for (const [partNo, idxs] of byPart) {
        const aid = this.partArtifactIds.get(partNo)
        if (!aid) continue
        items.push({
          artifactId: aid,
          slices: idxs.map(bi => {
            const m = this.index.blocks[bi]
            return [CELL_NAME_PACK_HEADER_SIZE + m.offset, m.length] as const
          }),
        })
        itemBlockIndices.push(idxs)
      }
      if (items.length > 0) {
        const batchPromise = this.fetchMultiSlices(items, signal)
        const resolvers = new Map<number, Promise<DecodedCellNameBlock>>()
        for (let gi = 0; gi < itemBlockIndices.length; gi++) {
          const idxs = itemBlockIndices[gi]
          for (let si = 0; si < idxs.length; si++) {
            const bi = idxs[si]
            const p = batchPromise
              .then(async groups => {
                const decoded = await decodeCellNameBlockBytes(groups[gi][si], bi)
                this.touchBlock(bi, decoded, softCache)
                return decoded
              })
              .finally(() => {
                this.blockInflight.delete(bi)
              })
            this.blockInflight.set(bi, p)
            resolvers.set(bi, p)
          }
        }
        await Promise.all([
          ...awaitingInflight.map(async ([idx, p]) => {
            try {
              const blk = await p
              if (blk) out.set(idx, blk)
            } catch {
              // Skip transient / aborted slice
            }
          }),
          ...Array.from(resolvers.entries()).map(async ([idx, p]) => {
            try {
              const blk = await p
              if (blk) out.set(idx, blk)
            } catch {
              // Skip transient / aborted slice
            }
          }),
        ])
        return out
      }
    }

    if (awaitingInflight.length > 0) {
      await Promise.all(
        awaitingInflight.map(async ([idx, p]) => {
          try {
            const blk = await p
            if (blk) out.set(idx, blk)
          } catch {
            // Skip transient / aborted slice
          }
        }),
      )
    }
    if (!missing.length) return out

    let cursor = 0
    const worker = async () => {
      while (cursor < missing.length) {
        if (signal?.aborted) return
        const idx = missing[cursor++]
        try {
          const blk = await this.loadBlock(idx, signal, softCache)
          if (blk) out.set(idx, blk)
        } catch {
          // Skip transient / aborted slice
        }
      }
    }
    const runners = Array.from({ length: Math.min(MAX_CONCURRENT_BLOCK_FETCHES, missing.length) }, () => worker())
    await Promise.all(runners)
    return out
  }

  private findBlockIndicesForExact(parentPath: string, leafName: string): number[] {
    const blocks = this.index.blocks
    const n = blocks.length
    if (!n) return []
    // Binary search for first block where (last_parent, last_leaf) >= (parentPath, leafName)
    let lo = 0
    let hi = n - 1
    let first = n
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const b = blocks[mid]
      if (comparePair(b.last_parent, b.last_leaf, parentPath, leafName) >= 0) {
        first = mid
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }
    const hits: number[] = []
    for (let i = first; i < n; i++) {
      const b = blocks[i]
      if (comparePair(b.first_parent, b.first_leaf, parentPath, leafName) > 0) break
      hits.push(i)
    }
    return hits
  }

  private makeEntry(parentPath: string, leafName: string, xq: number, yq: number, kindCode: number): ResolvedCellNameEntry {
    const [x0, y0, x1, y1] = this.index.die_bbox_um
    const kind: CellNameKind = CELL_KIND_BY_CODE[kindCode] ?? 'std'
    return {
      fullPath: formatCellFullPath(parentPath, leafName, this.sep),
      parentPath,
      leafName,
      x: dequantizeCoord(xq, x0, x1),
      y: dequantizeCoord(yq, y0, y1),
      kind,
    }
  }

  private lookupInBlock(blk: DecodedCellNameBlock, parentPath: string, leafName: string): ResolvedCellNameEntry | null {
    // Binary search parentPath in blk.parents
    let lo = 0
    let hi = blk.parents.length - 1
    let pIdx = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const cmp = compareStr(blk.parents[mid], parentPath)
      if (cmp === 0) {
        pIdx = mid
        break
      }
      if (cmp < 0) lo = mid + 1
      else hi = mid - 1
    }
    if (pIdx < 0) return null
    const start = blk.parentOffsets[pIdx]
    const end = start + blk.parentCounts[pIdx] - 1
    let lLo = start
    let lHi = end
    while (lLo <= lHi) {
      const mid = (lLo + lHi) >> 1
      const cmp = compareStr(blk.leaves[mid], leafName)
      if (cmp === 0) {
        return this.makeEntry(parentPath, blk.leaves[mid], blk.xq[mid], blk.yq[mid], blk.kinds[mid])
      }
      if (cmp < 0) lLo = mid + 1
      else lHi = mid - 1
    }
    return null
  }

  /**
   * Resolve a batch of candidate cell instance names in one parallel on-demand pass.
   * Keyed in the returned Map by the exact normalized string passed in `candidates`.
   */
  async lookupExactBatch(candidates: string[], signal?: AbortSignal): Promise<Map<string, ResolvedCellNameEntry>> {
    const out = new Map<string, ResolvedCellNameEntry>()
    if (!candidates.length || !this.index.blocks.length) return out

    const sep = this.sep
    const plan: { key: string; parentPath: string; leafName: string; blockIndices: number[] }[] = []
    const neededBlocks: number[] = []
    const seenKeys = new Set<string>()

    for (const raw of candidates) {
      const clean = raw.trim().replace(/\\/g, '')
      if (!clean || seenKeys.has(clean)) continue
      seenKeys.add(clean)
      const { parentPath, leafName } = splitCellInstancePath(clean, sep)
      if (!leafName) continue
      const blockIndices = this.findBlockIndicesForExact(parentPath, leafName)
      if (!blockIndices.length) continue
      plan.push({ key: clean, parentPath, leafName, blockIndices })
      for (const bi of blockIndices) neededBlocks.push(bi)
    }

    if (!plan.length) return out
    const loaded = await this.loadBlocksParallel(neededBlocks, signal)
    for (const item of plan) {
      for (const bi of item.blockIndices) {
        const blk = loaded.get(bi)
        if (!blk) continue
        const hit = this.lookupInBlock(blk, item.parentPath, item.leafName)
        if (hit) {
          out.set(item.key, hit)
          break
        }
      }
    }
    return out
  }

  /**
   * Exhaustive streaming cell search across ALL blocks (exact/prefix, mid-hierarchy path,
   * leaf keyword, or wildcard) with bounded RAM (`<= 64 MiB`) and progressive wave scanning.
   *
   * Priority tiers ensure prefix & index-hint matches finish in 1 wave (< 100 ms), while
   * general substring / leaf-only / case-insensitive queries stream through every remaining
   * block in waves of 16 until `limit` matches are found or 100% of blocks are searched.
   */
  async searchCells(
    rawQuery: string,
    opts?: {
      kindFilter?: CellKindFilter
      scopePrefix?: string
      limit?: number
      maxBlocks?: number
      allowEmptyQuery?: boolean
      onProgress?: (progress: CellNameSearchProgress) => void
    },
    signal?: AbortSignal,
  ): Promise<CellNameSearchResult> {
    const blocks = this.index.blocks
    const totalBlocks = blocks.length
    const query = rawQuery.trim().replace(/\\/g, '').replace(/^\/+/, '')
    const kindFilter = opts?.kindFilter ?? 'all'
    const scopePrefix = (opts?.scopePrefix || '').trim().replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
    const scopePrefixLower = scopePrefix.toLowerCase()
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 80))
    const maxBlocks = opts?.maxBlocks !== undefined ? Math.max(1, Math.min(totalBlocks, opts.maxBlocks)) : totalBlocks
    const isWildcardAll = query === '*'

    if (!totalBlocks || (!query && !scopePrefix && kindFilter === 'all' && !opts?.allowEmptyQuery)) {
      return { items: [], scannedBlocks: 0, totalBlocks, truncated: false }
    }

    const sep = this.sep
    const wantMask = kindFilterToMask(kindFilter)
    const hasWildcard = !isWildcardAll && (query.includes('*') || query.includes('?'))
    const qLower = isWildcardAll ? '' : query.toLowerCase()
    const wildcardRe = hasWildcard
      ? new RegExp(
          `^${query.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`,
          'i',
        )
      : null
    const wildcardPartialRe = hasWildcard
      ? new RegExp(
          query.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'),
          'i',
        )
      : null
    const literalBeforeWildcard = hasWildcard
      ? query.slice(0, query.search(/[*?]/)).replace(/^\/+|\/+$/g, '')
      : ''

    // Pre-split plain path queries with separator (e.g. `u_alu/reg_0`) for fast parent-level pruning
    const lastSepInQ = !hasWildcard && qLower ? qLower.lastIndexOf(sep) : -1
    const isPlainPathWithSep = lastSepInQ >= 0
    const qParentTail = isPlainPathWithSep ? qLower.slice(0, lastSepInQ) : ''
    const qLeafPrefix = isPlainPathWithSep ? qLower.slice(lastSepInQ + sep.length) : ''

    // Build ordered block queue without false-pruning mid-hierarchy or case-mismatched queries.
    const priorityIndices: number[] = []
    const cachedRemainder: number[] = []
    const uncachedRemainder: number[] = []

    if (scopePrefix) {
      const scopeAlt = flipAsciiFirstCharCase(scopePrefix)
      for (let i = 0; i < totalBlocks; i++) {
        const b = blocks[i]
        if (!blockCanMatchKindMask(b, wantMask)) continue
        const matchesScope = blockOverlapsAsciiPrefix(b, scopePrefix, sep)
          || (scopeAlt !== null && blockOverlapsAsciiPrefix(b, scopeAlt, sep))
          || b.first_parent.toLowerCase().startsWith(scopePrefixLower)
          || b.last_parent.toLowerCase().startsWith(scopePrefixLower)
        if (!matchesScope) continue
        priorityIndices.push(i)
      }
      // Mixed-case deep scope fallback: never return 0 silently if ASCII range missed a case variant
      if (!priorityIndices.length) {
        for (let i = 0; i < totalBlocks; i++) {
          if (!blockCanMatchKindMask(blocks[i], wantMask)) continue
          if (this.blockCache.has(i)) cachedRemainder.push(i)
          else uncachedRemainder.push(i)
        }
      }
    } else {
      const prefixHint = hasWildcard ? literalBeforeWildcard : query
      const prefixHintAlt = flipAsciiFirstCharCase(prefixHint)
      const parentSubHint = isPlainPathWithSep
        ? (qParentTail.length >= 2 ? qParentTail : '')
        : (hasWildcard
            ? (literalBeforeWildcard.length >= 2 ? literalBeforeWildcard.toLowerCase() : '')
            : (qLower.length >= 2 ? qLower : ''))

      for (let i = 0; i < totalBlocks; i++) {
        const b = blocks[i]
        if (!blockCanMatchKindMask(b, wantMask)) continue
        let isPriority = false
        if (prefixHint) {
          if (
            blockOverlapsAsciiPrefix(b, prefixHint, sep)
            || (prefixHintAlt !== null && blockOverlapsAsciiPrefix(b, prefixHintAlt, sep))
          ) {
            isPriority = true
          }
        }
        if (!isPriority && parentSubHint) {
          if (
            b.first_parent.toLowerCase().includes(parentSubHint)
            || b.last_parent.toLowerCase().includes(parentSubHint)
          ) {
            isPriority = true
          }
        }
        if (isPriority) {
          priorityIndices.push(i)
        } else if (this.blockCache.has(i)) {
          cachedRemainder.push(i)
        } else {
          uncachedRemainder.push(i)
        }
      }
    }

    // Order priority blocks with cached hits first, then part/offset order for sequential DB slice reads
    priorityIndices.sort((a, b) => {
      const ca = this.blockCache.has(a) ? 0 : 1
      const cb = this.blockCache.has(b) ? 0 : 1
      if (ca !== cb) return ca - cb
      return (blocks[a].part_no - blocks[b].part_no) || (blocks[a].offset - blocks[b].offset)
    })
    uncachedRemainder.sort((a, b) => (blocks[a].part_no - blocks[b].part_no) || (blocks[a].offset - blocks[b].offset))

    const orderedIndices = priorityIndices.concat(cachedRemainder, uncachedRemainder)
    const eligibleBlocks = orderedIndices.length
    const toScan = orderedIndices.slice(0, maxBlocks)
    const truncatedByCap = eligibleBlocks > toScan.length

    const items: ResolvedCellNameEntry[] = []
    let hitLimit = false
    let scannedBlocks = 0

    for (let wStart = 0; wStart < toScan.length; wStart += SEARCH_WAVE_BLOCKS) {
      if (signal?.aborted || hitLimit) break
      const wave = toScan.slice(wStart, wStart + SEARCH_WAVE_BLOCKS)
      const softCache = wStart > 0
      const loaded = await this.loadBlocksParallel(wave, signal, softCache)
      if (signal?.aborted) break

      for (let wi = 0; wi < wave.length; wi++) {
        if (signal?.aborted) break
        const bi = wave[wi]
        scannedBlocks += 1
        const blk = loaded.get(bi)
        if (!blk) continue
        let blockMatched = false
        for (let pi = 0; pi < blk.parents.length; pi++) {
          const pStr = blk.parents[pi]
          const pLower = pStr.toLowerCase()
          if (scopePrefixLower && pLower !== scopePrefixLower && !pLower.startsWith(`${scopePrefixLower}${sep}`)) {
            continue
          }
          const start = blk.parentOffsets[pi]
          const end = start + blk.parentCounts[pi]

          if (!qLower) {
            for (let ci = start; ci < end; ci++) {
              if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
              blockMatched = true
              items.push(this.makeEntry(pStr, blk.leaves[ci], blk.xq[ci], blk.yq[ci], blk.kinds[ci]))
              if (items.length >= limit) {
                hitLimit = true
                break
              }
            }
          } else if (isPlainPathWithSep) {
            const parentMatches = pLower.includes(qLower)
            if (!parentMatches && (!pStr || (qParentTail && !pLower.endsWith(qParentTail)))) {
              continue
            }
            for (let ci = start; ci < end; ci++) {
              if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
              const leaf = blk.leaves[ci]
              if (!parentMatches && qLeafPrefix && !leaf.toLowerCase().startsWith(qLeafPrefix)) {
                continue
              }
              blockMatched = true
              items.push(this.makeEntry(pStr, leaf, blk.xq[ci], blk.yq[ci], blk.kinds[ci]))
              if (items.length >= limit) {
                hitLimit = true
                break
              }
            }
          } else if (!hasWildcard) {
            const parentMatches = pLower.includes(qLower)
            for (let ci = start; ci < end; ci++) {
              if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
              const leaf = blk.leaves[ci]
              if (!parentMatches && !leaf.toLowerCase().includes(qLower)) {
                continue
              }
              blockMatched = true
              items.push(this.makeEntry(pStr, leaf, blk.xq[ci], blk.yq[ci], blk.kinds[ci]))
              if (items.length >= limit) {
                hitLimit = true
                break
              }
            }
          } else {
            for (let ci = start; ci < end; ci++) {
              if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
              const leaf = blk.leaves[ci]
              const fullPath = pStr ? `${pStr}${sep}${leaf}` : leaf
              if (wildcardRe && wildcardPartialRe) {
                if (!wildcardRe.test(fullPath) && !wildcardPartialRe.test(fullPath) && !wildcardRe.test(leaf)) continue
              }
              blockMatched = true
              items.push(this.makeEntry(pStr, leaf, blk.xq[ci], blk.yq[ci], blk.kinds[ci]))
              if (items.length >= limit) {
                hitLimit = true
                break
              }
            }
          }
          if (hitLimit) break
        }
        if (blockMatched && softCache) {
          this.touchBlock(bi, blk, false)
        }
        if (hitLimit) break
      }

      if (!signal?.aborted && !hitLimit && wStart + SEARCH_WAVE_BLOCKS < toScan.length) {
        if (opts?.onProgress) {
          opts.onProgress({
            items: items.slice(),
            scannedBlocks,
            totalBlocks,
            eligibleBlocks,
            truncated: false,
          })
        }
        await yieldToMainThread()
      }
    }

    return {
      items,
      scannedBlocks,
      totalBlocks,
      truncated: Boolean(truncatedByCap || (hitLimit && scannedBlocks < eligibleBlocks)),
    }
  }

  /**
   * Spatial bbox lookup for `get_cells{bbox:[x0,y0,x1,y1]}` / `near:[x,y]`.
   * Prunes blocks via `bbox_q` and streams waves until `limit` hits are found or all overlapping blocks are checked.
   */
  async searchCellsInBbox(
    bboxUm: [number, number, number, number],
    opts?: {
      query?: string
      kindFilter?: CellKindFilter
      scopePrefix?: string
      limit?: number
      maxBlocks?: number
    },
    signal?: AbortSignal,
  ): Promise<CellNameSearchResult> {
    const blocks = this.index.blocks
    const totalBlocks = blocks.length
    if (!totalBlocks) {
      return { items: [], scannedBlocks: 0, totalBlocks: 0, truncated: false }
    }
    const [dx0, dy0, dx1, dy1] = this.index.die_bbox_um
    const rx0 = Math.min(bboxUm[0], bboxUm[2])
    const ry0 = Math.min(bboxUm[1], bboxUm[3])
    const rx1 = Math.max(bboxUm[0], bboxUm[2])
    const ry1 = Math.max(bboxUm[1], bboxUm[3])
    const qMinX = quantizeCoord(rx0, dx0, dx1)
    const qMaxX = quantizeCoord(rx1, dx0, dx1)
    const qMinY = quantizeCoord(ry0, dy0, dy1)
    const qMaxY = quantizeCoord(ry1, dy0, dy1)

    const kindFilter = opts?.kindFilter ?? 'all'
    const wantMask = kindFilterToMask(kindFilter)
    const scopePrefix = (opts?.scopePrefix || '').trim().replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
    const scopePrefixLower = scopePrefix.toLowerCase()
    const rawQ = (opts?.query || '').trim().replace(/\\/g, '').replace(/^\/+/, '')
    const isWildcardAll = !rawQ || rawQ === '*'
    const hasWildcard = !isWildcardAll && (rawQ.includes('*') || rawQ.includes('?'))
    const qLower = isWildcardAll ? '' : rawQ.toLowerCase()
    const wildcardRe = hasWildcard
      ? new RegExp(`^${rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
      : null
    const wildcardPartialRe = hasWildcard
      ? new RegExp(rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'), 'i')
      : null
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 30))
    const maxBlocks = opts?.maxBlocks !== undefined ? Math.max(1, Math.min(totalBlocks, opts.maxBlocks)) : totalBlocks
    const sep = this.sep
    const lastSepInQ = !hasWildcard && qLower ? qLower.lastIndexOf(sep) : -1
    const isPlainPathWithSep = lastSepInQ >= 0
    const qParentTail = isPlainPathWithSep ? qLower.slice(0, lastSepInQ) : ''
    const qLeafPrefix = isPlainPathWithSep ? qLower.slice(lastSepInQ + sep.length) : ''

    const candidateIndices: number[] = []
    const scopeAlt = scopePrefix ? flipAsciiFirstCharCase(scopePrefix) : null
    for (let i = 0; i < totalBlocks; i++) {
      const b = blocks[i]
      if (!blockCanMatchKindMask(b, wantMask)) continue
      const [bx0, by0, bx1, by1] = b.bbox_q
      if (bx1 < qMinX || bx0 > qMaxX || by1 < qMinY || by0 > qMaxY) continue
      if (scopePrefix) {
        const overlaps = blockOverlapsAsciiPrefix(b, scopePrefix, sep)
          || (scopeAlt !== null && blockOverlapsAsciiPrefix(b, scopeAlt, sep))
          || b.first_parent.toLowerCase().startsWith(scopePrefixLower)
          || b.last_parent.toLowerCase().startsWith(scopePrefixLower)
        if (!overlaps) continue
      }
      candidateIndices.push(i)
    }

    candidateIndices.sort((a, b) => {
      const ca = this.blockCache.has(a) ? 0 : 1
      const cb = this.blockCache.has(b) ? 0 : 1
      if (ca !== cb) return ca - cb
      return (blocks[a].part_no - blocks[b].part_no) || (blocks[a].offset - blocks[b].offset)
    })

    const toScan = candidateIndices.slice(0, maxBlocks)
    const items: ResolvedCellNameEntry[] = []
    let hitLimit = false
    let scannedBlocks = 0

    for (let wStart = 0; wStart < toScan.length; wStart += SEARCH_WAVE_BLOCKS) {
      if (signal?.aborted || hitLimit) break
      const wave = toScan.slice(wStart, wStart + SEARCH_WAVE_BLOCKS)
      const softCache = wStart > 0
      const loaded = await this.loadBlocksParallel(wave, signal, softCache)
      if (signal?.aborted) break

      for (let wi = 0; wi < wave.length; wi++) {
        if (signal?.aborted) break
        const bi = wave[wi]
        scannedBlocks += 1
        const blk = loaded.get(bi)
        if (!blk) continue
        for (let pi = 0; pi < blk.parents.length; pi++) {
          const pStr = blk.parents[pi]
          const pLower = pStr.toLowerCase()
          if (scopePrefixLower && pLower !== scopePrefixLower && !pLower.startsWith(`${scopePrefixLower}${sep}`)) continue
          const parentMatches = !qLower || (!hasWildcard && pLower.includes(qLower))
          if (isPlainPathWithSep && !parentMatches && (!pStr || (qParentTail && !pLower.endsWith(qParentTail)))) continue
          const start = blk.parentOffsets[pi]
          const end = start + blk.parentCounts[pi]
          for (let ci = start; ci < end; ci++) {
            if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
            const x = dx0 + (blk.xq[ci] / 65535) * (dx1 - dx0)
            const y = dy0 + (blk.yq[ci] / 65535) * (dy1 - dy0)
            if (x < rx0 || x > rx1 || y < ry0 || y > ry1) continue
            const leaf = blk.leaves[ci]
            if (!isWildcardAll && !parentMatches) {
              if (isPlainPathWithSep) {
                if (qLeafPrefix && !leaf.toLowerCase().startsWith(qLeafPrefix)) continue
              } else if (!hasWildcard) {
                if (!leaf.toLowerCase().includes(qLower)) continue
              } else if (wildcardRe && wildcardPartialRe) {
                const fullPath = pStr ? `${pStr}${sep}${leaf}` : leaf
                if (!wildcardRe.test(fullPath) && !wildcardPartialRe.test(fullPath) && !wildcardRe.test(leaf)) continue
              }
            }
            items.push(this.makeEntry(pStr, leaf, blk.xq[ci], blk.yq[ci], blk.kinds[ci]))
            if (items.length >= limit) {
              hitLimit = true
              break
            }
          }
          if (hitLimit) break
        }
        if (hitLimit) break
      }
      if (!signal?.aborted && !hitLimit && wStart + SEARCH_WAVE_BLOCKS < toScan.length) {
        await yieldToMainThread()
      }
    }

    return {
      items,
      scannedBlocks,
      totalBlocks,
      truncated: Boolean(candidateIndices.length > toScan.length || (hitLimit && scannedBlocks < candidateIndices.length)),
    }
  }

  private collectSpatialCandidates(
    xUm: number,
    yUm: number,
    maxDistUm: number,
    opts?: {
      preferredPrefixes?: string[]
      kindFilter?: CellKindFilter
    },
  ): {
    preferredIdx: number[]
    otherIdx: number[]
    prefs: string[]
    wantMask: number
  } {
    const blocks = this.index.blocks
    const [x0, y0, x1, y1] = this.index.die_bbox_um
    const qMinX = quantizeCoord(xUm - maxDistUm, x0, x1)
    const qMaxX = quantizeCoord(xUm + maxDistUm, x0, x1)
    const qMinY = quantizeCoord(yUm - maxDistUm, y0, y1)
    const qMaxY = quantizeCoord(yUm + maxDistUm, y0, y1)
    const wantMask = kindFilterToMask(opts?.kindFilter)
    const prefs = (opts?.preferredPrefixes || []).map(p => p.replace(/^\/+|\/+$/g, '')).filter(Boolean)
    const sep = this.sep

    const preferredIdx: number[] = []
    const otherIdx: number[] = []
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      if (!blockCanMatchKindMask(b, wantMask)) continue
      const [bx0, by0, bx1, by1] = b.bbox_q
      if (bx1 < qMinX || bx0 > qMaxX || by1 < qMinY || by0 > qMaxY) continue
      const isPref = prefs.length > 0 && prefs.some(pref => {
        const hi = `${pref}\uffff`
        const firstF = formatCellFullPath(b.first_parent, b.first_leaf, sep)
        const lastF = formatCellFullPath(b.last_parent, b.last_leaf, sep)
        return compareStr(lastF, pref) >= 0 && compareStr(firstF, hi) <= 0
      })
      if (isPref) preferredIdx.push(i)
      else otherIdx.push(i)
    }
    return { preferredIdx, otherIdx, prefs, wantMask }
  }

  private scanBlocksForNearest(
    blocks: Iterable<DecodedCellNameBlock>,
    xUm: number,
    yUm: number,
    maxDistUm: number,
    wantMask: number,
    prefs: string[],
    requirePreferredPrefix: boolean,
  ): { entry: ResolvedCellNameEntry; distUm: number; matchedPrefix: boolean } | null {
    const [x0, y0, x1, y1] = this.index.die_bbox_um
    const sep = this.sep
    const maxD2 = maxDistUm * maxDistUm
    let bestPrefD2 = maxD2
    let bestPrefHit: ResolvedCellNameEntry | null = null
    let bestAnyD2 = maxD2
    let bestAnyHit: ResolvedCellNameEntry | null = null

    for (const blk of blocks) {
      for (let pi = 0; pi < blk.parents.length; pi++) {
        const pStr = blk.parents[pi]
        const matchesPref = prefs.length > 0 && prefs.some(pref => pStr === pref || pStr.startsWith(`${pref}${sep}`))
        if (requirePreferredPrefix && prefs.length > 0 && !matchesPref) continue
        const start = blk.parentOffsets[pi]
        const end = start + blk.parentCounts[pi]
        for (let ci = start; ci < end; ci++) {
          if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
          const cx = x0 + (blk.xq[ci] / 65535) * (x1 - x0)
          const cy = y0 + (blk.yq[ci] / 65535) * (y1 - y0)
          const dx = cx - xUm
          const dy = cy - yUm
          const d2 = dx * dx + dy * dy
          if (matchesPref) {
            if (d2 <= bestPrefD2) {
              bestPrefD2 = d2
              bestPrefHit = this.makeEntry(pStr, blk.leaves[ci], blk.xq[ci], blk.yq[ci], blk.kinds[ci])
            }
          } else if (d2 <= bestAnyD2) {
            bestAnyD2 = d2
            bestAnyHit = this.makeEntry(pStr, blk.leaves[ci], blk.xq[ci], blk.yq[ci], blk.kinds[ci])
          }
        }
      }
    }
    if (bestPrefHit) {
      return { entry: bestPrefHit, distUm: Math.sqrt(bestPrefD2), matchedPrefix: true }
    }
    if (!requirePreferredPrefix && bestAnyHit) {
      return { entry: bestAnyHit, distUm: Math.sqrt(bestAnyD2), matchedPrefix: false }
    }
    return null
  }

  /**
   * Synchronous cache-only spatial lookup for zero-latency cell hover popover.
   * Never triggers network fetches; reports whether all candidate blocks are already cached.
   */
  findNearestCachedCellAt(
    xUm: number,
    yUm: number,
    maxDistUm: number,
    opts?: {
      preferredPrefixes?: string[]
      kindFilter?: CellKindFilter
      requirePreferredPrefix?: boolean
      maxBlocks?: number
    },
  ): { entry: ResolvedCellNameEntry | null; distUm: number; matchedPrefix: boolean; needsFetch: boolean } {
    if (!this.index.blocks.length) {
      return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: false }
    }
    const { preferredIdx, otherIdx, prefs, wantMask } = this.collectSpatialCandidates(xUm, yUm, maxDistUm, opts)
    const maxBlocks = Math.max(1, opts?.maxBlocks ?? 6)
    const requirePref = Boolean(opts?.requirePreferredPrefix && prefs.length > 0)
    const primaryIndices = preferredIdx.length > 0
      ? preferredIdx.slice(0, maxBlocks)
      : (requirePref ? [] : otherIdx.slice(0, maxBlocks))

    const cachedPrimary: DecodedCellNameBlock[] = []
    let missingPrimary = false
    for (const bi of primaryIndices) {
      const blk = this.blockCache.get(bi)
      if (blk) cachedPrimary.push(blk)
      else missingPrimary = true
    }

    if (cachedPrimary.length > 0) {
      const hit = this.scanBlocksForNearest(cachedPrimary, xUm, yUm, maxDistUm, wantMask, prefs, requirePref)
      if (hit) {
        return { ...hit, needsFetch: false }
      }
    }
    if (missingPrimary) {
      return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: true }
    }
    if (!requirePref && preferredIdx.length > 0 && otherIdx.length > 0) {
      const fallbackIndices = otherIdx.slice(0, Math.max(1, maxBlocks - primaryIndices.length))
      const cachedFallback: DecodedCellNameBlock[] = []
      let missingFallback = false
      for (const bi of fallbackIndices) {
        const blk = this.blockCache.get(bi)
        if (blk) cachedFallback.push(blk)
        else missingFallback = true
      }
      if (cachedFallback.length > 0) {
        const hit = this.scanBlocksForNearest(cachedFallback, xUm, yUm, maxDistUm, wantMask, prefs, false)
        if (hit) return { ...hit, needsFetch: false }
      }
      return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: missingFallback }
    }
    return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: false }
  }

  /**
   * Spatial lookup for zoomed-in canvas hover/click: finds the nearest cell within `maxDistUm`.
   * Uses per-block `bbox_q` pruning and fetches `preferredPrefixes` blocks first before falling
   * back to other overlapping blocks to keep slice traffic minimal on large designs.
   */
  async findNearestCellAt(
    xUm: number,
    yUm: number,
    maxDistUm: number,
    opts?: {
      preferredPrefixes?: string[]
      kindFilter?: CellKindFilter
      requirePreferredPrefix?: boolean
      maxBlocks?: number
    },
    signal?: AbortSignal,
  ): Promise<ResolvedCellNameEntry | null> {
    if (!this.index.blocks.length) return null
    const { preferredIdx, otherIdx, prefs, wantMask } = this.collectSpatialCandidates(xUm, yUm, maxDistUm, opts)
    const maxBlocks = Math.max(1, opts?.maxBlocks ?? 8)
    const requirePref = Boolean(opts?.requirePreferredPrefix && prefs.length > 0)

    if (preferredIdx.length > 0) {
      const prefTargets = preferredIdx.slice(0, maxBlocks)
      const loadedPref = await this.loadBlocksParallel(prefTargets, signal)
      if (signal?.aborted) return null
      const prefHit = this.scanBlocksForNearest(
        prefTargets.map(bi => loadedPref.get(bi)).filter((b): b is DecodedCellNameBlock => Boolean(b)),
        xUm,
        yUm,
        maxDistUm,
        wantMask,
        prefs,
        requirePref,
      )
      if (prefHit) return prefHit.entry
      if (requirePref) return null
      const remain = maxBlocks - prefTargets.length
      if (remain <= 0 || !otherIdx.length) return null
      const fallbackTargets = otherIdx.slice(0, remain)
      const loadedFallback = await this.loadBlocksParallel(fallbackTargets, signal)
      if (signal?.aborted) return null
      const fallbackHit = this.scanBlocksForNearest(
        fallbackTargets.map(bi => loadedFallback.get(bi)).filter((b): b is DecodedCellNameBlock => Boolean(b)),
        xUm,
        yUm,
        maxDistUm,
        wantMask,
        prefs,
        false,
      )
      return fallbackHit ? fallbackHit.entry : null
    }

    if (requirePref) return null
    const targetIndices = otherIdx.slice(0, maxBlocks)
    if (!targetIndices.length) return null
    const loaded = await this.loadBlocksParallel(targetIndices, signal)
    if (signal?.aborted) return null
    const hit = this.scanBlocksForNearest(
      targetIndices.map(bi => loaded.get(bi)).filter((b): b is DecodedCellNameBlock => Boolean(b)),
      xUm,
      yUm,
      maxDistUm,
      wantMask,
      prefs,
      false,
    )
    return hit ? hit.entry : null
  }
}

export async function loadCellNamePackStore(
  summary: CellNamePackSummary,
  fetchBytes: FetchArtifactBytes,
  fetchSlice: FetchArtifactSlice,
  signal?: AbortSignal,
  fetchMultiSlices?: FetchMultiArtifactSlices | null,
): Promise<CellNamePackStore> {
  const indexBuf = await fetchBytes(summary.index_artifact_id, signal)
  const index = await decodeCellNameIndexFrame(indexBuf)
  return new CellNamePackStore(index, summary, fetchSlice, undefined, fetchMultiSlices)
}

