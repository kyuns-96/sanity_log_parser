/**
 * Client-side on-demand loader, zlib decompressor (`DecompressionStream('deflate')`),
 * bounded LRU block cache, exact/prefix/spatial lookup engine, and demo synthesizer
 * for `DAFPNAME` v1 std-cell name + coordinate + functional kind (`STD` / `FF` / `LAT`) packs.
 *
 * Designed for low-spec OA servers (Option A):
 * - Server NEVER decompresses or indexes cell names; it only streams requested raw byte slices.
 * - Browser loads only the tiny index (~10-80 KB) upfront and fetches <= 32,768-cell blocks
 *   on demand via `?offset=...&length=...`, keeping client RAM under a strict 64 MiB LRU cap.
 */

import { inflateZlib, type CellPackStore } from './cellPack'
import type { FloorplanScene } from './floorplanApi'

export const CELL_NAME_PACK_MAGIC = 'DAFPNAME'
export const CELL_NAME_PACK_HEADER_SIZE = 16
export const CELL_NAME_ARTIFACT_TYPE_INDEX = 1
export const CELL_NAME_ARTIFACT_TYPE_PART = 2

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

export type FetchArtifactBytes = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>
export type FetchArtifactSlice = (
  artifactId: string,
  byteOffset: number,
  byteLength: number,
  signal?: AbortSignal,
) => Promise<ArrayBuffer>

export interface RemoteCellSearchRequest {
  mode: 'search' | 'bbox' | 'exact' | 'nearest'
  query?: string
  scope_prefix?: string
  kind_filter?: CellKindFilter
  bbox_um?: [number, number, number, number]
  names?: string[]
  x_um?: number
  y_um?: number
  max_dist_um?: number
  parent_prefixes?: string[]
  include_neighbors?: boolean
  limit?: number
  max_blocks?: number
}

export interface RemoteCellSearchItem {
  name: string
  parent: string
  leaf: string
  x_um: number
  y_um: number
  kind: number
}

export interface RemoteCellSearchResponse {
  items: RemoteCellSearchItem[]
  truncated: boolean
  blocks_scanned: number
  total_blocks: number
}

export type CellNameServerSearchFn = (
  req: RemoteCellSearchRequest,
  signal?: AbortSignal,
) => Promise<RemoteCellSearchResponse>

const MAX_BLOCK_CACHE_BYTES = 64 * 1024 * 1024 // 64 MiB strict client LRU cap
const MAX_CONCURRENT_BLOCK_FETCHES = 4
const textDecoder = new TextDecoder('utf-8')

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

export function unpackCellNameFrame(buf: ArrayBuffer): { artifactType: number; body: Uint8Array } {
  if (buf.byteLength < CELL_NAME_PACK_HEADER_SIZE) {
    throw new Error('Cell name pack artifact is truncated.')
  }
  const view = new DataView(buf)
  let magic = ''
  for (let i = 0; i < 8; i++) magic += String.fromCharCode(view.getUint8(i))
  if (magic !== CELL_NAME_PACK_MAGIC) {
    throw new Error(`Invalid cell name pack magic: ${magic}`)
  }
  const version = view.getUint16(8, true)
  if (version !== 1) {
    throw new Error(`Unsupported cell name pack version: ${version}`)
  }
  const artifactType = view.getUint16(10, true)
  const bodyLength = view.getUint32(12, true)
  if (bodyLength !== buf.byteLength - CELL_NAME_PACK_HEADER_SIZE) {
    throw new Error('Cell name pack body length mismatch.')
  }
  return { artifactType, body: new Uint8Array(buf, CELL_NAME_PACK_HEADER_SIZE, bodyLength) }
}

export async function decodeCellNameIndexFrame(buf: ArrayBuffer): Promise<CellNamePackIndex> {
  const { artifactType, body } = unpackCellNameFrame(buf)
  if (artifactType !== CELL_NAME_ARTIFACT_TYPE_INDEX) {
    throw new Error('Expected cell name pack index frame (artifact_type=1).')
  }
  const raw = await inflateZlib(body)
  return JSON.parse(textDecoder.decode(raw)) as CellNamePackIndex
}

export async function decodeCellNameBlockBytes(compressed: Uint8Array, blockIndex: number): Promise<DecodedCellNameBlock> {
  const raw = await inflateZlib(compressed)
  if (raw.byteLength < 12) {
    throw new Error('Cell name block header is truncated.')
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const nCells = dv.getUint32(0, true)
  const nParents = dv.getUint32(4, true)
  let off = 12

  const parents: string[] = new Array(nParents)
  let prevParentBytes = new Uint8Array(0)
  let stringBytesEst = 0
  for (let i = 0; i < nParents; i++) {
    const lcp = dv.getUint16(off, true)
    const sufLen = dv.getUint16(off + 2, true)
    off += 4
    const cur = new Uint8Array(lcp + sufLen)
    if (lcp > 0) cur.set(prevParentBytes.subarray(0, lcp), 0)
    if (sufLen > 0) cur.set(raw.subarray(off, off + sufLen), lcp)
    off += sufLen
    parents[i] = textDecoder.decode(cur)
    prevParentBytes = cur
    stringBytesEst += cur.byteLength * 2 + 24
  }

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

  const leaves: string[] = new Array(nCells)
  let cellIdx = 0
  for (let pi = 0; pi < nParents; pi++) {
    const cnt = parentCounts[pi]
    let prevLeafBytes = new Uint8Array(0)
    for (let j = 0; j < cnt; j++) {
      const lcp = raw[off]
      const sufLen = dv.getUint16(off + 1, true)
      off += 3
      const cur = new Uint8Array(lcp + sufLen)
      if (lcp > 0) cur.set(prevLeafBytes.subarray(0, lcp), 0)
      if (sufLen > 0) cur.set(raw.subarray(off, off + sufLen), lcp)
      off += sufLen
      leaves[cellIdx++] = textDecoder.decode(cur)
      prevLeafBytes = cur
      stringBytesEst += cur.byteLength * 2 + 24
    }
  }

  const xq = new Uint16Array(nCells)
  for (let i = 0; i < nCells; i++) {
    xq[i] = dv.getUint16(off, true)
    off += 2
  }
  const yq = new Uint16Array(nCells)
  for (let i = 0; i < nCells; i++) {
    yq[i] = dv.getUint16(off, true)
    off += 2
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
  private readonly serverSearch: CellNameServerSearchFn | null
  private readonly blockCache = new Map<number, DecodedCellNameBlock>()
  private readonly blockInflight = new Map<number, Promise<DecodedCellNameBlock>>()
  private readonly remoteRecent = new Map<string, ResolvedCellNameEntry>()
  private cacheBytes = 0
  private readonly preloaded: boolean

  constructor(
    index: CellNamePackIndex,
    summary: CellNamePackSummary | null,
    fetchSlice: FetchArtifactSlice | null,
    preloadedBlocks?: Map<number, DecodedCellNameBlock>,
    serverSearch?: CellNameServerSearchFn | null,
  ) {
    this.index = index
    this.fetchSlice = fetchSlice
    this.serverSearch = serverSearch ?? null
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
    this.remoteRecent.clear()
    this.cacheBytes = 0
  }

  get isRemote(): boolean {
    return Boolean(this.serverSearch)
  }

  private toRemoteEntry(it: RemoteCellSearchItem): ResolvedCellNameEntry {
    const entry: ResolvedCellNameEntry = {
      fullPath: it.name,
      parentPath: it.parent,
      leafName: it.leaf,
      x: it.x_um,
      y: it.y_um,
      kind: CELL_KIND_BY_CODE[it.kind] ?? 'std',
    }
    this.remoteRecent.delete(entry.fullPath)
    this.remoteRecent.set(entry.fullPath, entry)
    if (this.remoteRecent.size > 512) {
      const oldest = this.remoteRecent.keys().next().value as string | undefined
      if (oldest !== undefined) this.remoteRecent.delete(oldest)
    }
    return entry
  }

  private touchBlock(blockIndex: number, blk: DecodedCellNameBlock): void {
    if (this.preloaded) return
    if (this.blockCache.has(blockIndex)) {
      this.blockCache.delete(blockIndex)
      this.blockCache.set(blockIndex, blk)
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

  private async loadBlock(blockIndex: number, signal?: AbortSignal): Promise<DecodedCellNameBlock | null> {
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
        this.touchBlock(blockIndex, decoded)
        return decoded
      })
      .finally(() => {
        this.blockInflight.delete(blockIndex)
      })
    this.blockInflight.set(blockIndex, promise)
    return promise
  }

  private async loadBlocksParallel(blockIndices: number[], signal?: AbortSignal): Promise<Map<number, DecodedCellNameBlock>> {
    const unique = Array.from(new Set(blockIndices.filter(i => i >= 0 && i < this.index.blocks.length)))
    const out = new Map<number, DecodedCellNameBlock>()
    const missing: number[] = []
    for (const idx of unique) {
      const hit = this.blockCache.get(idx)
      if (hit) {
        this.touchBlock(idx, hit)
        out.set(idx, hit)
      } else {
        missing.push(idx)
      }
    }
    if (!missing.length) return out

    let cursor = 0
    const worker = async () => {
      while (cursor < missing.length) {
        if (signal?.aborted) return
        const idx = missing[cursor++]
        try {
          const blk = await this.loadBlock(idx, signal)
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
    if (!candidates.length) return out
    if (this.serverSearch) {
      const cleanNames = Array.from(new Set(candidates.map(r => r.trim().replace(/\\/g, '')).filter(Boolean)))
      if (!cleanNames.length) return out
      for (let i = 0; i < cleanNames.length; i += 256) {
        if (signal?.aborted) break
        const chunk = cleanNames.slice(i, i + 256)
        const resp = await this.serverSearch({ mode: 'exact', names: chunk }, signal)
        for (const it of resp.items) {
          const entry = this.toRemoteEntry(it)
          out.set(entry.fullPath, entry)
        }
      }
      return out
    }
    if (!this.index.blocks.length) return out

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
   * Search cells by exact/prefix path or keyword (with optional kind & hierarchy scope filter).
   * Prefix queries binary-search only overlapping blocks; general substring queries bound scanned
   * blocks to keep browser CPU & RAM responsive on multi-million-cell blocks.
   */
  async searchCells(
    rawQuery: string,
    opts?: {
      kindFilter?: CellKindFilter
      scopePrefix?: string
      limit?: number
      maxBlocks?: number
      allowEmptyQuery?: boolean
    },
    signal?: AbortSignal,
  ): Promise<CellNameSearchResult> {
    if (this.serverSearch) {
      const trimmed = rawQuery.trim()
      if (!trimmed && !opts?.allowEmptyQuery && !opts?.scopePrefix) {
        return { items: [], scannedBlocks: 0, totalBlocks: this.index.totals.block_count, truncated: false }
      }
      const resp = await this.serverSearch(
        {
          mode: 'search',
          query: trimmed,
          scope_prefix: opts?.scopePrefix || '',
          kind_filter: opts?.kindFilter ?? 'all',
          limit: Math.max(1, Math.min(200, opts?.limit ?? 50)),
          max_blocks: Math.max(1, Math.min(32, opts?.maxBlocks ?? 20)),
        },
        signal,
      )
      return {
        items: resp.items.map(it => this.toRemoteEntry(it)),
        scannedBlocks: resp.blocks_scanned,
        totalBlocks: resp.total_blocks,
        truncated: resp.truncated,
      }
    }
    const blocks = this.index.blocks
    const totalBlocks = blocks.length
    const query = rawQuery.trim().replace(/\\/g, '')
    const kindFilter = opts?.kindFilter ?? 'all'
    const scopePrefix = (opts?.scopePrefix || '').trim().replace(/\\/g, '').replace(new RegExp(`^/+|/+$`, 'g'), '')
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 60))
    const maxBlocks = Math.max(1, opts?.maxBlocks ?? 16)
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

    // Determine candidate block range
    const candidateIndices: number[] = []
    const prefixKey = scopePrefix
      || (hasWildcard
        ? (literalBeforeWildcard.includes(sep) ? literalBeforeWildcard : '')
        : (qLower && query.includes(sep) ? query.replace(new RegExp(`^/+`), '') : ''))
    if (prefixKey) {
      const pPrefix = prefixKey.replace(/\/+$/, '')
      const pPrefixHi = `${pPrefix}\uffff`
      for (let i = 0; i < totalBlocks; i++) {
        const b = blocks[i]
        if (!blockCanMatchKindMask(b, wantMask)) continue
        // Block overlaps prefixKey if last >= (pPrefix, "") and first <= (pPrefixHi, "\uffff")
        const bFirstFull = formatCellFullPath(b.first_parent, b.first_leaf, sep)
        const bLastFull = formatCellFullPath(b.last_parent, b.last_leaf, sep)
        if (compareStr(bLastFull, pPrefix) < 0) continue
        if (compareStr(bFirstFull, pPrefixHi) > 0 && compareStr(b.first_parent, pPrefixHi) > 0) continue
        candidateIndices.push(i)
      }
    }

    // If prefix matching found nothing (e.g., leaf-only keyword like `reg_7` or `U108`), fall back to bounded block scan
    let usedFallbackScan = false
    if (!candidateIndices.length) {
      usedFallbackScan = true
      for (let i = 0; i < totalBlocks; i++) {
        const b = blocks[i]
        if (!blockCanMatchKindMask(b, wantMask)) continue
        candidateIndices.push(i)
      }
    }

    const toScan = candidateIndices.slice(0, maxBlocks)
    const truncatedByCap = candidateIndices.length > toScan.length
    const loaded = await this.loadBlocksParallel(toScan, signal)

    const items: ResolvedCellNameEntry[] = []
    let hitLimit = false
    for (const bi of toScan) {
      if (signal?.aborted) break
      const blk = loaded.get(bi)
      if (!blk) continue
      for (let pi = 0; pi < blk.parents.length; pi++) {
        const pStr = blk.parents[pi]
        if (scopePrefix && pStr !== scopePrefix && !pStr.startsWith(`${scopePrefix}${sep}`)) continue
        const pLower = pStr.toLowerCase()
        const parentMatches = !qLower || (!hasWildcard && pLower.includes(qLower))
        const start = blk.parentOffsets[pi]
        const end = start + blk.parentCounts[pi]
        for (let ci = start; ci < end; ci++) {
          if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
          const leaf = blk.leaves[ci]
          if (!parentMatches) {
            const fullPath = pStr ? `${pStr}${sep}${leaf}` : leaf
            if (wildcardRe && wildcardPartialRe) {
              if (!wildcardRe.test(fullPath) && !wildcardPartialRe.test(fullPath) && !wildcardRe.test(leaf)) continue
            } else if (!fullPath.toLowerCase().includes(qLower)) {
              continue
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

    return {
      items,
      scannedBlocks: toScan.length,
      totalBlocks,
      truncated: Boolean(truncatedByCap || (hitLimit && usedFallbackScan)),
    }
  }

  /**
   * Bounded spatial bbox lookup for `get_cells{bbox:[x0,y0,x1,y1]}` / `near:[x,y]`.
   * Prunes blocks via `bbox_q` and loads at most `maxBlocks` on demand.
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
    if (this.serverSearch) {
      const resp = await this.serverSearch(
        {
          mode: 'bbox',
          bbox_um: bboxUm,
          query: opts?.query ?? '',
          scope_prefix: opts?.scopePrefix || '',
          kind_filter: opts?.kindFilter ?? 'all',
          limit: Math.max(1, Math.min(200, opts?.limit ?? 30)),
          max_blocks: Math.max(1, Math.min(32, opts?.maxBlocks ?? 16)),
        },
        signal,
      )
      return {
        items: resp.items.map(it => this.toRemoteEntry(it)),
        scannedBlocks: resp.blocks_scanned,
        totalBlocks: resp.total_blocks,
        truncated: resp.truncated,
      }
    }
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
    const rawQ = (opts?.query || '').trim().replace(/\\/g, '')
    const isWildcardAll = !rawQ || rawQ === '*'
    const hasWildcard = !isWildcardAll && (rawQ.includes('*') || rawQ.includes('?'))
    const qLower = isWildcardAll ? '' : rawQ.toLowerCase()
    const wildcardRe = hasWildcard
      ? new RegExp(`^${rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
      : null
    const wildcardPartialRe = hasWildcard
      ? new RegExp(rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'), 'i')
      : null
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 30))
    const maxBlocks = Math.max(1, opts?.maxBlocks ?? 16)
    const sep = this.sep

    const candidateIndices: number[] = []
    for (let i = 0; i < totalBlocks; i++) {
      const b = blocks[i]
      if (!blockCanMatchKindMask(b, wantMask)) continue
      const [bx0, by0, bx1, by1] = b.bbox_q
      if (bx1 < qMinX || bx0 > qMaxX || by1 < qMinY || by0 > qMaxY) continue
      if (scopePrefix) {
        const hi = `${scopePrefix}\uffff`
        const firstF = formatCellFullPath(b.first_parent, b.first_leaf, sep)
        const lastF = formatCellFullPath(b.last_parent, b.last_leaf, sep)
        if (compareStr(lastF, scopePrefix) < 0 || (compareStr(firstF, hi) > 0 && compareStr(b.first_parent, hi) > 0)) continue
      }
      candidateIndices.push(i)
    }

    const toScan = candidateIndices.slice(0, maxBlocks)
    const loaded = await this.loadBlocksParallel(toScan, signal)
    const items: ResolvedCellNameEntry[] = []
    let hitLimit = false
    for (const bi of toScan) {
      if (signal?.aborted) break
      const blk = loaded.get(bi)
      if (!blk) continue
      for (let pi = 0; pi < blk.parents.length; pi++) {
        const pStr = blk.parents[pi]
        if (scopePrefix && pStr !== scopePrefix && !pStr.startsWith(`${scopePrefix}${sep}`)) continue
        const start = blk.parentOffsets[pi]
        const end = start + blk.parentCounts[pi]
        for (let ci = start; ci < end; ci++) {
          if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
          const x = dx0 + (blk.xq[ci] / 65535) * (dx1 - dx0)
          const y = dy0 + (blk.yq[ci] / 65535) * (dy1 - dy0)
          if (x < rx0 || x > rx1 || y < ry0 || y > ry1) continue
          const leaf = blk.leaves[ci]
          if (!isWildcardAll) {
            const fullPath = pStr ? `${pStr}${sep}${leaf}` : leaf
            if (wildcardRe && wildcardPartialRe) {
              if (!wildcardRe.test(fullPath) && !wildcardPartialRe.test(fullPath) && !wildcardRe.test(leaf)) continue
            } else if (!fullPath.toLowerCase().includes(qLower)) {
              continue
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
    return {
      items,
      scannedBlocks: toScan.length,
      totalBlocks,
      truncated: Boolean(candidateIndices.length > toScan.length || hitLimit),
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
    if (this.serverSearch) {
      const wantMask = kindFilterToMask(opts?.kindFilter)
      const prefs = (opts?.preferredPrefixes || []).map(p => p.replace(/^\/+|\/+$/g, '')).filter(Boolean)
      const requirePref = Boolean(opts?.requirePreferredPrefix && prefs.length > 0)
      let best: ResolvedCellNameEntry | null = null
      let bestDist = maxDistUm
      let matchedPref = false
      const sep = this.sep
      for (const entry of this.remoteRecent.values()) {
        const code = entry.kind === 'ff' ? CELL_KIND_CODE_FF : entry.kind === 'lat' ? CELL_KIND_CODE_LAT : CELL_KIND_CODE_STD
        if (((wantMask >> code) & 1) === 0) continue
        const isPref = prefs.length > 0 && prefs.some(pr => entry.parentPath === pr || entry.parentPath.startsWith(`${pr}${sep}`))
        if (requirePref && !isPref) continue
        const d = Math.hypot(entry.x - xUm, entry.y - yUm)
        if (d <= bestDist) {
          bestDist = d
          best = entry
          matchedPref = isPref
        }
      }
      if (best) return { entry: best, distUm: bestDist, matchedPrefix: matchedPref, needsFetch: false }
      return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: true }
    }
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
    if (this.serverSearch) {
      const resp = await this.serverSearch(
        {
          mode: 'nearest',
          x_um: xUm,
          y_um: yUm,
          max_dist_um: Math.max(0.01, Math.min(100_000, maxDistUm)),
          kind_filter: opts?.kindFilter ?? 'all',
          parent_prefixes: (opts?.preferredPrefixes || []).slice(0, 16),
          include_neighbors: true,
          max_blocks: Math.max(1, Math.min(24, opts?.maxBlocks ?? 12)),
        },
        signal,
      )
      if (!resp.items.length) return null
      for (let i = resp.items.length - 1; i >= 1; i--) {
        this.toRemoteEntry(resp.items[i])
      }
      return this.toRemoteEntry(resp.items[0])
    }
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

export function createRemoteCellNamePackStore(
  summary: CellNamePackSummary,
  scene: FloorplanScene,
  serverSearch: CellNameServerSearchFn,
): CellNamePackStore {
  const index: CellNamePackIndex = {
    format: 'design-atlas.fp-cell-names',
    format_version: 1,
    pack_id: summary.pack_id,
    fp_ver: scene.fp_ver,
    design_stage: summary.design_stage ?? scene.design_stage ?? null,
    design_name: scene.design_name,
    hier_separator: '/',
    die_bbox_um: scene.die_bbox,
    blocks: [],
    parts: [],
    totals: {
      cell_count: summary.cell_count,
      ff_count: summary.ff_count,
      lat_count: summary.lat_count,
      std_count: summary.std_count,
      parent_count: summary.parent_count,
      block_count: summary.block_count,
      uncompressed_bytes: summary.total_bytes,
    },
  }
  return new CellNamePackStore(index, null, null, undefined, serverSearch)
}

export async function loadCellNamePackStore(
  summary: CellNamePackSummary,
  fetchBytes: FetchArtifactBytes,
  fetchSlice: FetchArtifactSlice,
  signal?: AbortSignal,
): Promise<CellNamePackStore> {
  const indexBuf = await fetchBytes(summary.index_artifact_id, signal)
  const index = await decodeCellNameIndexFrame(indexBuf)
  return new CellNamePackStore(index, summary, fetchSlice)
}

/**
 * Synthesize an in-memory demo `CellNamePackStore` aligned to the demo scene and `CellPackStore`
 * so PrimeTime exact FF/LAT/Cell resolution, Cell Search, and Zoomed-in Cell Inspect work in `?demo=1`.
 */
export function buildDemoCellNamePackStore(
  scene: FloorplanScene,
  cellPackStore: CellPackStore | null,
): CellNamePackStore {
  const [x0, y0, x1, y1] = scene.die_bbox
  const byParent = new Map<string, { leaf: string; xq: number; yq: number; kind: number }[]>()

  const pushCell = (parentPath: string, leaf: string, xUm: number, yUm: number, kind: number) => {
    let arr = byParent.get(parentPath)
    if (!arr) {
      arr = []
      byParent.set(parentPath, arr)
    }
    arr.push({
      leaf,
      xq: quantizeCoord(xUm, x0, x1),
      yq: quantizeCoord(yUm, y0, y1),
      kind,
    })
  }

  const ffBases = ['data_q_reg', 'addr_pipe_reg', 'valid_stg_reg', 'arb_gnt_reg', 'fsm_state_reg']
  const latBases = ['hold_lat', 'sync_lat', 'cg_byp_lat']

  const hierPaths: string[] = []
  if (cellPackStore) {
    const idx = cellPackStore.index
    const [dieX0, dieY0] = idx.die_bbox_dbu
    const [spanX, spanY] = idx.chunk_span_dbu
    const q = idx.pos_quantum_dbu
    const dbu = idx.dbu
    const hasKinds = cellPackStore.hasCellKinds

    for (const nd of idx.nodes) {
      if (nd.path && !nd.path.startsWith('(')) hierPaths.push(nd.path)
      const chunks = cellPackStore.chunksMetaByNode.get(nd.id) || []
      if (!chunks.length) continue
      const baseParent = nd.path === '(top)' ? '' : nd.path
      let ffIdx = 0
      let latIdx = 0
      let stdIdx = 0
      for (const ch of chunks) {
        const dec = cellPackStore.getChunk(ch.key)
        if (!dec) continue
        const step = Math.max(1, Math.floor(dec.cellCount / 180))
        for (let i = 0; i < dec.cellCount; i += step) {
          const cxUm = (dieX0 + ch.cx * spanX + dec.xs[i] * q) / dbu
          const cyUm = (dieY0 + ch.cy * spanY + dec.ys[i] * q) / dbu
          const rawSid = dec.sizeIdx[i]
          const kind = hasKinds ? ((rawSid >> 14) & 3) : (i % 25 === 0 ? CELL_KIND_CODE_LAT : i % 6 === 0 ? CELL_KIND_CODE_FF : CELL_KIND_CODE_STD)
          const sub = kind === CELL_KIND_CODE_FF
            ? (baseParent ? `${baseParent}/u_pipe` : 'u_pipe')
            : kind === CELL_KIND_CODE_LAT
              ? (baseParent ? `${baseParent}/u_lat` : 'u_lat')
              : (baseParent ? `${baseParent}/u_logic` : 'u_logic')
          if (kind === CELL_KIND_CODE_FF) {
            const b = ffBases[ffIdx % ffBases.length]
            pushCell(sub, `${b}_${ffIdx}_`, cxUm, cyUm, CELL_KIND_CODE_FF)
            ffIdx++
          } else if (kind === CELL_KIND_CODE_LAT) {
            const b = latBases[latIdx % latBases.length]
            pushCell(sub, `${b}_${latIdx}_`, cxUm, cyUm, CELL_KIND_CODE_LAT)
            latIdx++
          } else {
            pushCell(sub, `U${100 + stdIdx}`, cxUm, cyUm, CELL_KIND_CODE_STD)
            stdIdx++
          }
        }
      }
    }
  } else {
    for (const mr of scene.module_regions) {
      hierPaths.push(mr.hier_path)
      const dx = Math.max(15, (mr.p90_x - mr.p10_x) * 0.3)
      const dy = Math.max(15, (mr.p90_y - mr.p10_y) * 0.3)
      for (let k = 0; k < 24; k++) {
        const ang = (k / 24) * Math.PI * 2
        const px = mr.cx + Math.cos(ang) * dx * 0.5
        const py = mr.cy + Math.sin(ang) * dy * 0.5
        const kind = k % 8 === 0 ? CELL_KIND_CODE_LAT : k % 3 === 0 ? CELL_KIND_CODE_FF : CELL_KIND_CODE_STD
        const sub = `${mr.hier_path}/${kind === CELL_KIND_CODE_FF ? 'u_pipe' : kind === CELL_KIND_CODE_LAT ? 'u_lat' : 'u_logic'}`
        const leaf = kind === CELL_KIND_CODE_FF ? `data_q_reg_${k}_` : kind === CELL_KIND_CODE_LAT ? `hold_lat_${k}_` : `U${100 + k}`
        pushCell(sub, leaf, px, py, kind)
      }
    }
  }

  // Ensure canonical sample PrimeTime timing-report cells exist at realistic physical positions
  const h0 = hierPaths[0] || 'u_core'
  const h1 = hierPaths[Math.min(hierPaths.length - 1, 1)] || h0
  const h2 = hierPaths[Math.min(hierPaths.length - 1, 2)] || h1
  const anchorOf = (p: string, fx: number, fy: number): [number, number] => {
    const a = cellPackStore?.anchorForPath(p)
    if (a) return [a.x, a.y]
    const mr = scene.module_regions.find(m => m.hier_path === p)
    if (mr) return [mr.cx, mr.cy]
    return [x0 + (x1 - x0) * fx, y0 + (y1 - y0) * fy]
  }
  const [a0x, a0y] = anchorOf(h0, 0.25, 0.3)
  const [a1x, a1y] = anchorOf(h1, 0.5, 0.5)
  const [a2x, a2y] = anchorOf(h2, 0.72, 0.65)

  pushCell(`${h0}/u_pipe`, 'data_q_reg_7_', a0x - 14, a0y - 9, CELL_KIND_CODE_FF)
  pushCell(`${h0}/u_inbuf`, 'U12', a0x + 8, a0y + 6, CELL_KIND_CODE_STD)
  pushCell(`${h1}/u_mux`, 'U42', a1x - 10, a1y + 8, CELL_KIND_CODE_STD)
  pushCell(`${h1}/u_lat`, 'hold_lat_3_', a1x + 12, a1y - 7, CELL_KIND_CODE_LAT)
  pushCell(`${h2}/u_arb`, 'U108', a2x - 12, a2y - 6, CELL_KIND_CODE_STD)
  pushCell(`${h2}/u_arb`, 'U109', a2x + 6, a2y + 11, CELL_KIND_CODE_STD)
  pushCell(`${h2}/u_pipe`, 'result_q_reg_0_', a2x + 18, a2y + 14, CELL_KIND_CODE_FF)

  const sortedParents = Array.from(byParent.keys()).sort(compareStr)
  const blocksMeta: CellNameBlockRef[] = []
  const preloaded = new Map<number, DecodedCellNameBlock>()

  let totalCells = 0
  let totalFf = 0
  let totalLat = 0
  const MAX_DEMO_PER_BLK = 4096

  let curParents: string[] = []
  let curCounts: number[] = []
  let curLeaves: string[] = []
  let curX: number[] = []
  let curY: number[] = []
  let curK: number[] = []

  const flushDemoBlock = () => {
    if (!curLeaves.length) return
    const bi = blocksMeta.length
    const n = curLeaves.length
    const parentCounts = Uint32Array.from(curCounts)
    const parentOffsets = new Uint32Array(curCounts.length)
    let acc = 0
    for (let i = 0; i < curCounts.length; i++) {
      parentOffsets[i] = acc
      acc += curCounts[i]
    }
    const xq = Uint16Array.from(curX)
    const yq = Uint16Array.from(curY)
    const kinds = Uint8Array.from(curK)
    let minX = 65535
    let minY = 65535
    let maxX = 0
    let maxY = 0
    let ffCnt = 0
    let latCnt = 0
    for (let i = 0; i < n; i++) {
      if (xq[i] < minX) minX = xq[i]
      if (xq[i] > maxX) maxX = xq[i]
      if (yq[i] < minY) minY = yq[i]
      if (yq[i] > maxY) maxY = yq[i]
      if (kinds[i] === CELL_KIND_CODE_FF) ffCnt++
      else if (kinds[i] === CELL_KIND_CODE_LAT) latCnt++
    }
    blocksMeta.push({
      part_no: 0,
      offset: bi * 1024,
      length: 1024,
      cell_count: n,
      ff_count: ffCnt,
      lat_count: latCnt,
      first_parent: curParents[0],
      first_leaf: curLeaves[0],
      last_parent: curParents[curParents.length - 1],
      last_leaf: curLeaves[n - 1],
      bbox_q: [minX, minY, maxX, maxY],
    })
    preloaded.set(bi, {
      blockIndex: bi,
      parents: curParents,
      parentCounts,
      parentOffsets,
      leaves: curLeaves,
      xq,
      yq,
      kinds,
      byteSize: n * 32,
    })
    totalCells += n
    totalFf += ffCnt
    totalLat += latCnt
    curParents = []
    curCounts = []
    curLeaves = []
    curX = []
    curY = []
    curK = []
  }

  for (const p of sortedParents) {
    const rawItems = byParent.get(p)!
    rawItems.sort((a, b) => compareStr(a.leaf, b.leaf))
    // Deduplicate identical leaves under the same parent
    const dedup: typeof rawItems = []
    for (const item of rawItems) {
      if (!dedup.length || dedup[dedup.length - 1].leaf !== item.leaf) dedup.push(item)
    }
    if (curLeaves.length > 0 && curLeaves.length + dedup.length > MAX_DEMO_PER_BLK) {
      flushDemoBlock()
    }
    curParents.push(p)
    curCounts.push(dedup.length)
    for (const item of dedup) {
      curLeaves.push(item.leaf)
      curX.push(item.xq)
      curY.push(item.yq)
      curK.push(item.kind)
    }
  }
  flushDemoBlock()

  const index: CellNamePackIndex = {
    format: 'design-atlas.fp-cell-names',
    format_version: 1,
    pack_id: `demo-names-${scene.design_name}-${scene.fp_ver}`,
    fp_ver: scene.fp_ver,
    design_name: scene.design_name,
    hier_separator: '/',
    die_bbox_um: [x0, y0, x1, y1],
    blocks: blocksMeta,
    parts: [{ part_no: 0, sha256: '0'.repeat(64), byte_length: 2048 }],
    totals: {
      cell_count: totalCells,
      ff_count: totalFf,
      lat_count: totalLat,
      std_count: Math.max(0, totalCells - totalFf - totalLat),
      parent_count: sortedParents.length,
      block_count: blocksMeta.length,
      uncompressed_bytes: totalCells * 24,
    },
  }
  return new CellNamePackStore(index, null, null, preloaded)
}
