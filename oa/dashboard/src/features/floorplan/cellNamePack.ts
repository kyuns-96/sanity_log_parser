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
  const mask = kindMask & 7
  if (mask === 7) return true
  if (mask === 0) return false
  if ((mask & (1 << CELL_KIND_CODE_FF)) && b.ff_count > 0) return true
  if ((mask & (1 << CELL_KIND_CODE_LAT)) && b.lat_count > 0) return true
  if ((mask & (1 << CELL_KIND_CODE_STD)) && (b.cell_count - b.ff_count - b.lat_count) > 0) return true
  return false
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

export interface CellNameHierTreeRef {
  part_no: number
  offset: number
  length: number
  node_count: number
  max_depth: number
  uncompressed_bytes: number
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
  hier_tree?: CellNameHierTreeRef | null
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

export interface CellNameHierSearchHit {
  id: number
  path: string
  name: string
  depth: number
  cellCount: number
  ffCount: number
  latCount: number
  bbox: [number, number, number, number]
  score: number
}

export interface DeepModuleCellPoints {
  path: string
  count: number
  xq: Uint16Array
  yq: Uint16Array
  kinds: Uint8Array
  bboxUm: [number, number, number, number]
  anchorUm: [number, number]
  truncated: boolean
  byteSize: number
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
  /** What `(x, y)` refers to: lower-left placement origin (default) or instance center (schematic / DAFPNETL). */
  anchor?: 'origin' | 'center'
}

export interface CellNameSearchModuleHit {
  path: string
  cellCount: number
  bbox: [number, number, number, number]
  score: number
}

export interface CellNameSearchResult {
  items: ResolvedCellNameEntry[]
  modules?: CellNameSearchModuleHit[]
  totalMatches?: number
  scannedBlocks: number
  eligibleBlocks?: number
  totalBlocks: number
  failedBlocks?: number
  truncated: boolean
  partial?: boolean
  strippedPinSuffix?: string | null
  elapsedMs?: number
  engine?: 'server' | 'client'
}

export interface CellNameSearchProgress extends CellNameSearchResult {
  /** Number of candidate blocks eligible for this query (<= totalBlocks). */
  eligibleBlocks: number
}

export type SearchCellsRemoteFn = (
  params: {
    query: string
    kindFilter?: CellKindFilter
    scopePrefix?: string
    bboxUm?: [number, number, number, number]
    limit?: number
    includeModules?: boolean
  },
  signal?: AbortSignal,
) => Promise<CellNameSearchResult>

export type FetchArtifactBytes = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>
export type FetchArtifactSlice = (
  artifactId: string,
  byteOffset: number,
  byteLength: number,
  signal?: AbortSignal,
) => Promise<ArrayBuffer>

const MAX_BLOCK_CACHE_BYTES = 64 * 1024 * 1024 // 64 MiB strict client LRU cap
const MAX_DEEP_MODULE_CACHE_BYTES = 24 * 1024 * 1024 // 24 MiB LRU cap for extracted deep-module cell point arrays
const MAX_DEEP_MODULE_CELLS = 600_000 // Safety ceiling for a single on-demand deep module overlay
const MAX_CONCURRENT_BLOCK_FETCHES = 4
const SEARCH_WAVE_BLOCKS = 48
const SPATIAL_WAVE_BLOCKS = 8
const textDecoder = new TextDecoder('utf-8')

function trimSepEnds(raw: string, sep: string, leading = true, trailing = true): string {
  let s = raw
  if (!sep) return s
  if (leading) {
    while (s.startsWith(sep)) s = s.slice(sep.length)
  }
  if (trailing) {
    while (s.endsWith(sep)) s = s.slice(0, s.length - sep.length)
  }
  return s
}

function flipAsciiFirstCharCase(s: string): string | null {
  if (!s.length) return null
  const c = s.charCodeAt(0)
  if (c >= 65 && c <= 90) return String.fromCharCode(c + 32) + s.slice(1)
  if (c >= 97 && c <= 122) return String.fromCharCode(c - 32) + s.slice(1)
  return null
}

/**
 * Exact `(parent_path, leaf_name)` range overlap test matching `DAFPNAME` block sort order.
 * Avoids ASCII ordering bugs of `parent + "/" + leaf` (where `'-'`, `'.'` < `'/'`, or `parent === ""`).
 */
function blockOverlapsAsciiPrefix(
  b: CellNameBlockRef,
  prefix: string,
  sep: string,
  caseInsensitiveEnvelope = false,
): boolean {
  const p = trimSepEnds(prefix.trim(), sep, false, true)
  if (!p) return false
  const pLo = caseInsensitiveEnvelope ? p.toUpperCase() : p
  const pHi = `${caseInsensitiveEnvelope ? p.toLowerCase() : p}\uffff`

  // 1) Parent prefix match (`parent` starts with `p`)
  if (compareStr(b.last_parent, pLo) >= 0 && compareStr(b.first_parent, pHi) <= 0) {
    return true
  }
  // 2) Top-level leaf match (`parent === ""` and `leaf` starts with `p`)
  if (
    b.first_parent === ''
    && (b.last_parent > '' || compareStr(b.last_leaf, pLo) >= 0)
    && compareStr(b.first_leaf, pHi) <= 0
  ) {
    return true
  }
  // 3) Exact `parent + sep + leaf_prefix` match when `sep` is present
  if (sep && p.includes(sep)) {
    const cut = p.lastIndexOf(sep)
    const pPart = p.slice(0, cut)
    const lPart = p.slice(cut + sep.length)
    if (pPart) {
      const pPartLo = caseInsensitiveEnvelope ? pPart.toUpperCase() : pPart
      const pPartHi = caseInsensitiveEnvelope ? pPart.toLowerCase() : pPart
      const lPartLo = caseInsensitiveEnvelope ? lPart.toUpperCase() : lPart
      const lPartHi = `${caseInsensitiveEnvelope ? lPart.toLowerCase() : lPart}\uffff`
      if (
        comparePair(b.last_parent, b.last_leaf, pPartLo, lPartLo) >= 0
        && comparePair(b.first_parent, b.first_leaf, pPartHi, lPartHi) <= 0
      ) {
        return true
      }
    }
  }
  return false
}

function globMatchLower(pat: string, text: string): boolean {
  let pi = 0
  let ti = 0
  let starP = -1
  let starT = 0
  const plen = pat.length
  const tlen = text.length
  while (ti < tlen) {
    if (pi < plen && (pat.charCodeAt(pi) === 63 || pat.charCodeAt(pi) === text.charCodeAt(ti))) {
      pi++
      ti++
    } else if (pi < plen && pat.charCodeAt(pi) === 42) {
      starP = pi++
      starT = ti
    } else if (starP >= 0) {
      pi = starP + 1
      ti = ++starT
    } else {
      return false
    }
  }
  while (pi < plen && pat.charCodeAt(pi) === 42) pi++
  return pi === plen
}

interface CompiledClientToken {
  lower: string
  hasWildcard: boolean
  hasSep: boolean
  globFull: string
  globSub: string
  parentTail: string
  leafPrefix: string
  trailingSep: boolean
  trimmed: string
}

function compileClientTokens(cleanQuery: string, sep: string): CompiledClientToken[] {
  const tokens: CompiledClientToken[] = []
  for (const rawPart of cleanQuery.split(/\s+/)) {
    const p = trimSepEnds(rawPart, sep, true, false)
    if (!p || p === '*') continue
    const lower = p.toLowerCase()
    const hasWildcard = lower.includes('*') || lower.includes('?')
    const lastSep = !hasWildcard && sep ? lower.lastIndexOf(sep) : -1
    const hasSep = Boolean(sep && lower.includes(sep))
    const trailingSep = Boolean(sep && lower.endsWith(sep))
    const trimmed = trimSepEnds(lower, sep, false, true)
    tokens.push({
      lower,
      hasWildcard,
      hasSep,
      globFull: lower,
      globSub: `*${lower}*`,
      parentTail: lastSep >= 0 ? lower.slice(0, lastSep) : '',
      leafPrefix: lastSep >= 0 ? lower.slice(lastSep + sep.length) : '',
      trailingSep,
      trimmed,
    })
  }
  return tokens
}

function tokenMatchesSub(tok: CompiledClientToken, hay: string): boolean {
  return tok.hasWildcard ? globMatchLower(tok.globSub, hay) : hay.includes(tok.lower)
}

function tokenMatchesExact(tok: CompiledClientToken, hay: string): boolean {
  return tok.hasWildcard ? globMatchLower(tok.globFull, hay) : hay === tok.lower
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: unknown }).name
  return name === 'AbortError'
}

function isRemoteFallbackStatus(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const status = (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode
  return status === 404 || status === 405 || status === 501 || status === 503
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
  const targetSpanUm = Math.max(24, Math.min(100, cellH * 65))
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

export class CellNameHierTree {
  readonly nodeCount: number
  readonly maxDepth: number
  readonly sep: string
  readonly dieBboxUm: [number, number, number, number]
  readonly parentIds: Int32Array
  readonly cellCounts: Uint32Array
  readonly ffCounts: Uint32Array
  readonly latCounts: Uint32Array
  readonly bboxX0: Uint16Array
  readonly bboxY0: Uint16Array
  readonly bboxX1: Uint16Array
  readonly bboxY1: Uint16Array
  readonly names: string[]
  readonly depths: Uint16Array
  readonly firstChild: Int32Array
  readonly nextSibling: Int32Array
  readonly rootIds: number[]
  private readonly pathCache = new Map<number, string>()

  constructor(params: {
    nodeCount: number
    sep: string
    dieBboxUm: [number, number, number, number]
    parentIds: Int32Array
    cellCounts: Uint32Array
    ffCounts: Uint32Array
    latCounts: Uint32Array
    bboxX0: Uint16Array
    bboxY0: Uint16Array
    bboxX1: Uint16Array
    bboxY1: Uint16Array
    names: string[]
  }) {
    const n = params.nodeCount
    this.nodeCount = n
    this.sep = params.sep || '/'
    this.dieBboxUm = params.dieBboxUm
    this.parentIds = params.parentIds
    this.cellCounts = params.cellCounts
    this.ffCounts = params.ffCounts
    this.latCounts = params.latCounts
    this.bboxX0 = params.bboxX0
    this.bboxY0 = params.bboxY0
    this.bboxX1 = params.bboxX1
    this.bboxY1 = params.bboxY1
    this.names = params.names

    const depths = new Uint16Array(n)
    const firstChild = new Int32Array(n).fill(-1)
    const lastChild = new Int32Array(n).fill(-1)
    const nextSibling = new Int32Array(n).fill(-1)
    const rootIds: number[] = []
    let maxD = 0

    for (let i = 0; i < n; i++) {
      const p = params.parentIds[i]
      if (p < 0 || p >= i) {
        rootIds.push(i)
        const d = params.names[i] === '(top)' ? 0 : 1
        depths[i] = d
        if (d > maxD) maxD = d
      } else {
        const d = depths[p] + 1
        depths[i] = d
        if (d > maxD) maxD = d
        const prevLast = lastChild[p]
        if (prevLast < 0) firstChild[p] = i
        else nextSibling[prevLast] = i
        lastChild[p] = i
      }
    }
    this.depths = depths
    this.firstChild = firstChild
    this.nextSibling = nextSibling
    this.rootIds = rootIds
    this.maxDepth = maxD
  }

  hasChildren(id: number): boolean {
    return id >= 0 && id < this.nodeCount && this.firstChild[id] >= 0
  }

  getChildren(id: number): number[] {
    if (id < 0 || id >= this.nodeCount) return []
    const out: number[] = []
    let cid = this.firstChild[id]
    while (cid >= 0) {
      out.push(cid)
      cid = this.nextSibling[cid]
    }
    return out
  }

  getPath(id: number): string {
    if (id < 0 || id >= this.nodeCount) return ''
    const hit = this.pathCache.get(id)
    if (hit !== undefined) return hit
    const p = this.parentIds[id]
    const full = p < 0 ? this.names[id] : `${this.getPath(p)}${this.sep}${this.names[id]}`
    this.pathCache.set(id, full)
    return full
  }

  getBboxUm(id: number): [number, number, number, number] {
    const [dx0, dy0, dx1, dy1] = this.dieBboxUm
    return [
      dequantizeCoord(this.bboxX0[id] ?? 0, dx0, dx1),
      dequantizeCoord(this.bboxY0[id] ?? 0, dy0, dy1),
      dequantizeCoord(this.bboxX1[id] ?? 0, dx0, dx1),
      dequantizeCoord(this.bboxY1[id] ?? 0, dy0, dy1),
    ]
  }

  getAnchor(id: number): { x: number; y: number; bbox: [number, number, number, number] } {
    const bbox = this.getBboxUm(id)
    return {
      x: Number(((bbox[0] + bbox[2]) * 0.5).toFixed(2)),
      y: Number(((bbox[1] + bbox[3]) * 0.5).toFixed(2)),
      bbox,
    }
  }

  findIdByPath(rawPath: string): number {
    const clean = trimSepEnds(rawPath.trim().replace(/\\/g, ''), this.sep, true, true)
    if (!clean) return -1
    if (clean === '(top)') {
      for (let i = 0; i < this.rootIds.length; i++) {
        if (this.names[this.rootIds[i]] === '(top)') return this.rootIds[i]
      }
      return -1
    }
    const segs = clean.split(this.sep).filter(Boolean)
    if (!segs.length) return -1
    let cur = -1
    for (let si = 0; si < segs.length; si++) {
      const seg = segs[si]
      let found = -1
      if (si === 0) {
        for (let i = 0; i < this.rootIds.length; i++) {
          if (this.names[this.rootIds[i]] === seg) {
            found = this.rootIds[i]
            break
          }
        }
        if (found < 0) {
          const segLo = seg.toLowerCase()
          for (let i = 0; i < this.rootIds.length; i++) {
            if (this.names[this.rootIds[i]].toLowerCase() === segLo) {
              found = this.rootIds[i]
              break
            }
          }
        }
      } else {
        let cid = this.firstChild[cur]
        while (cid >= 0) {
          if (this.names[cid] === seg) {
            found = cid
            break
          }
          cid = this.nextSibling[cid]
        }
        if (found < 0) {
          const segLo = seg.toLowerCase()
          cid = this.firstChild[cur]
          while (cid >= 0) {
            if (this.names[cid].toLowerCase() === segLo) {
              found = cid
              break
            }
            cid = this.nextSibling[cid]
          }
        }
      }
      if (found < 0) return -1
      cur = found
    }
    return cur
  }

  searchNodes(
    rawQuery: string,
    opts?: {
      maxDepth?: number
      parentPath?: string
      limit?: number
      sortBy?: 'score' | 'cells' | 'name'
    },
  ): { items: CellNameHierSearchHit[]; totalMatches: number } {
    const qRaw = trimSepEnds(rawQuery.trim().replace(/\\/g, ''), this.sep, true, true)
    const qLower = qRaw.toLowerCase()
    const hasWildcard = qLower.includes('*') || qLower.includes('?')
    const hasSep = Boolean(this.sep && qLower.includes(this.sep))
    const maxDepth = opts?.maxDepth
    const parentPrefix = opts?.parentPath
      ? `${trimSepEnds(opts.parentPath.trim().replace(/\\/g, ''), this.sep, true, true)}${this.sep}`
      : ''
    const parentPrefixLower = parentPrefix.toLowerCase()
    const limit = Math.max(1, opts?.limit ?? 200)
    const sortBy = opts?.sortBy ?? 'score'

    // If a parentPath filter is specified, restrict DFS traversal solely to that subtree!
    let startIds: number[] | null = null
    if (parentPrefix) {
      const pid = this.findIdByPath(parentPrefix.slice(0, -this.sep.length))
      if (pid < 0) return { items: [], totalMatches: 0 }
      startIds = []
      const stack = this.getChildren(pid).reverse()
      while (stack.length > 0) {
        const cur = stack.pop()!
        startIds.push(cur)
        let cid = this.firstChild[cur]
        while (cid >= 0) {
          stack.push(cid)
          cid = this.nextSibling[cid]
        }
      }
    }

    const qSub = hasWildcard ? `*${qLower}*` : qLower
    const matches: { id: number; score: number; cells: number }[] = []
    const totalN = startIds ? startIds.length : this.nodeCount
    const names = this.names
    const depths = this.depths
    const cellCounts = this.cellCounts

    for (let idx = 0; idx < totalN; idx++) {
      const id = startIds ? startIds[idx] : idx
      if (maxDepth !== undefined && depths[id] > maxDepth) continue
      if (!qLower) {
        matches.push({ id, score: 100, cells: cellCounts[id] })
        continue
      }
      const nameLo = names[id].toLowerCase()
      let score = 0
      if (!hasSep) {
        if (hasWildcard) {
          if (globMatchLower(qLower, nameLo)) score = 320
          else if (globMatchLower(qSub, nameLo)) score = 220
          else {
            const pLo = this.getPath(id).toLowerCase()
            if (globMatchLower(qLower, pLo) || globMatchLower(qSub, pLo)) score = 110
          }
        } else if (nameLo === qLower) {
          score = 400
        } else if (nameLo.startsWith(qLower)) {
          score = 300
        } else if (nameLo.includes(qLower)) {
          score = 200
        }
      } else {
        const pLo = this.getPath(id).toLowerCase()
        if (parentPrefixLower && !pLo.startsWith(parentPrefixLower)) continue
        if (hasWildcard) {
          if (globMatchLower(qLower, pLo)) score = 380
          else if (globMatchLower(qSub, pLo)) score = 200
        } else if (pLo === qLower) {
          score = 450
        } else if (pLo.endsWith(`${this.sep}${qLower}`)) {
          score = 380
        } else if (pLo.startsWith(qLower)) {
          score = 300
        } else if (pLo.includes(qLower)) {
          score = 180
        }
      }
      if (score > 0) {
        matches.push({ id, score, cells: cellCounts[id] })
      }
    }

    const totalMatches = matches.length
    if (sortBy === 'cells') {
      matches.sort((a, b) => (b.cells - a.cells) || (b.score - a.score) || (depths[a.id] - depths[b.id]))
    } else if (sortBy === 'name') {
      matches.sort((a, b) => compareStr(this.getPath(a.id), this.getPath(b.id)))
    } else {
      matches.sort(
        (a, b) =>
          (b.score - a.score)
          || (b.cells - a.cells)
          || (depths[a.id] - depths[b.id])
          || compareStr(names[a.id], names[b.id]),
      )
    }

    const shown = matches.slice(0, limit)
    const items: CellNameHierSearchHit[] = shown.map(m => ({
      id: m.id,
      path: this.getPath(m.id),
      name: names[m.id],
      depth: depths[m.id],
      cellCount: cellCounts[m.id],
      ffCount: this.ffCounts[m.id],
      latCount: this.latCounts[m.id],
      bbox: this.getBboxUm(m.id),
      score: m.score,
    }))
    return { items, totalMatches }
  }
}

export async function decodeCellNameHierTreeBytes(
  compressed: Uint8Array,
  sep: string,
  dieBboxUm: [number, number, number, number],
): Promise<CellNameHierTree> {
  const raw = await inflateZlib(compressed)
  if (raw.byteLength < 20) {
    throw new Error('Cell name hierarchy tree block is truncated.')
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const magic = String.fromCharCode(raw[0], raw[1], raw[2], raw[3])
  if (magic !== 'HTR1') {
    throw new Error(`Invalid hierarchy tree magic: ${magic}`)
  }
  const version = dv.getUint32(4, true)
  if (version !== 1) {
    throw new Error(`Unsupported hierarchy tree version: ${version}`)
  }
  const n = dv.getUint32(8, true)
  const fixedBytes = 16 + n * 24 + 4
  if (raw.byteLength < fixedBytes) {
    throw new Error('Cell name hierarchy tree payload is truncated.')
  }

  let off = 16
  const readI32 = (count: number): Int32Array => {
    const byteLen = count * 4
    let out: Int32Array
    if (IS_LITTLE_ENDIAN && ((raw.byteOffset + off) & 3) === 0) {
      out = new Int32Array(raw.buffer, raw.byteOffset + off, count)
    } else if (IS_LITTLE_ENDIAN) {
      const cp = raw.slice(off, off + byteLen)
      out = new Int32Array(cp.buffer, 0, count)
    } else {
      out = new Int32Array(count)
      for (let i = 0; i < count; i++) out[i] = dv.getInt32(off + i * 4, true)
    }
    off += byteLen
    return out
  }
  const readU32 = (count: number): Uint32Array => {
    const byteLen = count * 4
    let out: Uint32Array
    if (IS_LITTLE_ENDIAN && ((raw.byteOffset + off) & 3) === 0) {
      out = new Uint32Array(raw.buffer, raw.byteOffset + off, count)
    } else if (IS_LITTLE_ENDIAN) {
      const cp = raw.slice(off, off + byteLen)
      out = new Uint32Array(cp.buffer, 0, count)
    } else {
      out = new Uint32Array(count)
      for (let i = 0; i < count; i++) out[i] = dv.getUint32(off + i * 4, true)
    }
    off += byteLen
    return out
  }
  const readU16 = (count: number): Uint16Array => {
    const byteLen = count * 2
    let out: Uint16Array
    if (IS_LITTLE_ENDIAN && ((raw.byteOffset + off) & 1) === 0) {
      out = new Uint16Array(raw.buffer, raw.byteOffset + off, count)
    } else if (IS_LITTLE_ENDIAN) {
      const cp = raw.slice(off, off + byteLen)
      out = new Uint16Array(cp.buffer, 0, count)
    } else {
      out = new Uint16Array(count)
      for (let i = 0; i < count; i++) out[i] = dv.getUint16(off + i * 2, true)
    }
    off += byteLen
    return out
  }

  const parentIds = readI32(n)
  const cellCounts = readU32(n)
  const ffCounts = readU32(n)
  const latCounts = readU32(n)
  const bboxX0 = readU16(n)
  const bboxY0 = readU16(n)
  const bboxX1 = readU16(n)
  const bboxY1 = readU16(n)
  const nameBlobLen = dv.getUint32(off, true)
  off += 4
  if (off + nameBlobLen > raw.byteLength) {
    throw new Error('Cell name hierarchy tree name blob is truncated.')
  }
  const names = n === 0 ? [] : textDecoder.decode(raw.subarray(off, off + nameBlobLen)).split('\0')
  if (names.length !== n) {
    throw new Error(`Cell name hierarchy tree name count mismatch (${names.length} vs ${n}).`)
  }
  return new CellNameHierTree({
    nodeCount: n,
    sep,
    dieBboxUm,
    parentIds,
    cellCounts,
    ffCounts,
    latCounts,
    bboxX0,
    bboxY0,
    bboxX1,
    bboxY1,
    names,
  })
}

export class CellNamePackStore {
  readonly index: CellNamePackIndex
  readonly partArtifactIds = new Map<number, string>()
  private readonly fetchSlice: FetchArtifactSlice | null
  private readonly fetchMultiSlices: FetchMultiArtifactSlices | null
  private readonly searchRemote: SearchCellsRemoteFn | null
  private remoteUnavailable = false
  private readonly blockCache = new Map<number, DecodedCellNameBlock>()
  /** Number of currently decoded cell-name blocks in RAM cache. */
  public get cachedBlockCount(): number {
    return this.blockCache.size
  }
  private readonly blockInflight = new Map<number, Promise<DecodedCellNameBlock>>()
  private cacheBytes = 0
  private readonly preloaded: boolean
  private disposed = false

  /** Full-depth module hierarchy tree decoded from `HTR1` v1 (null on legacy packs without `hier_tree`). */
  public hierTree: CellNameHierTree | null = null
  private hierTreePromise: Promise<CellNameHierTree | null> | null = null

  private readonly deepModuleCache = new Map<string, DeepModuleCellPoints>()
  private readonly deepModuleInflight = new Set<string>()
  private readonly deepModuleListeners = new Set<() => void>()
  private deepModuleCacheBytes = 0
  private _deepModuleRev = 0

  constructor(
    index: CellNamePackIndex,
    summary: CellNamePackSummary | null,
    fetchSlice: FetchArtifactSlice | null,
    preloadedBlocks?: Map<number, DecodedCellNameBlock>,
    fetchMultiSlices?: FetchMultiArtifactSlices | null,
    searchRemote?: SearchCellsRemoteFn | null,
  ) {
    this.index = index
    this.fetchSlice = fetchSlice
    this.fetchMultiSlices = fetchMultiSlices ?? null
    this.searchRemote = searchRemote ?? null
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

  get hasRemoteSearch(): boolean {
    return Boolean(this.searchRemote && !this.remoteUnavailable && !this.preloaded)
  }

  get sep(): string {
    return this.index.hier_separator || '/'
  }

  get deepModuleRev(): number {
    return this._deepModuleRev
  }

  get hasPendingDeepModules(): boolean {
    return this.deepModuleInflight.size > 0
  }

  dispose(): void {
    this.disposed = true
    this.blockInflight.clear()
    this.blockCache.clear()
    this.cacheBytes = 0
    this.deepModuleCache.clear()
    this.deepModuleInflight.clear()
    this.deepModuleListeners.clear()
    this.deepModuleCacheBytes = 0
    this.hierTree = null
    this.hierTreePromise = null
  }

  /** Fetch & decode the single compact `HTR1` full-depth hierarchy tree block (cached in IndexedDB via slice client). */
  async loadHierTree(signal?: AbortSignal): Promise<CellNameHierTree | null> {
    if (this.hierTree) return this.hierTree
    const ref = this.index.hier_tree
    if (!ref) return null
    if (this.hierTreePromise) return this.hierTreePromise
    const artId = this.partArtifactIds.get(ref.part_no)
    if (!artId) return null

    const sliceStart = CELL_NAME_PACK_HEADER_SIZE + ref.offset
    const run = (async (): Promise<CellNameHierTree | null> => {
      let compBytes: Uint8Array | null = null
      if (this.fetchMultiSlices) {
        try {
          const [[sl]] = await this.fetchMultiSlices(
            [{ artifactId: artId, slices: [[sliceStart, ref.length]] }],
            signal,
          )
          compBytes = sl
        } catch (err) {
          if (signal?.aborted || isAbortLikeError(err)) throw err
        }
      }
      if (!compBytes && this.fetchSlice) {
        const buf = await this.fetchSlice(artId, sliceStart, ref.length, signal)
        if (buf.byteLength === ref.length) compBytes = new Uint8Array(buf)
        else if (buf.byteLength >= sliceStart + ref.length) compBytes = new Uint8Array(buf, sliceStart, ref.length)
        else compBytes = new Uint8Array(buf)
      }
      if (!compBytes || this.disposed || signal?.aborted) return null
      const decoded = await decodeCellNameHierTreeBytes(compBytes, this.sep, this.index.die_bbox_um)
      if (!this.disposed) this.hierTree = decoded
      return decoded
    })().finally(() => {
      this.hierTreePromise = null
    })
    this.hierTreePromise = run
    return run
  }

  /**
   * Exact contiguous binary search for all `DAFPNAME` blocks that can contain cells under `modulePath`
   * (`parent === modulePath` or `parent.startsWith(modulePath + sep)`, or `parent === ''` for `'(top)'`).
   */
  findBlockIndicesForModulePrefix(modulePath: string): number[] {
    const blocks = this.index.blocks
    const n = blocks.length
    if (!n) return []
    const sep = this.sep
    const clean = trimSepEnds(modulePath.trim().replace(/\\/g, ''), sep, true, true)
    if (!clean) return []

    if (clean === '(top)') {
      const hits: number[] = []
      for (let i = 0; i < n; i++) {
        if (blocks[i].first_parent > '') break
        hits.push(i)
      }
      return hits
    }

    const childLo = `${clean}${sep}`
    const childHi = `${childLo}\uffff`
    // Binary search for first block with last_parent >= clean
    let lo = 0
    let hi = n - 1
    let first = n
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (compareStr(blocks[mid].last_parent, clean) >= 0) {
        first = mid
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }
    const hits: number[] = []
    for (let i = first; i < n; i++) {
      const b = blocks[i]
      if (compareStr(b.first_parent, childHi) > 0) break
      const overlapsExact = compareStr(b.first_parent, clean) <= 0 && compareStr(b.last_parent, clean) >= 0
      const overlapsSub = compareStr(b.last_parent, childLo) >= 0 && compareStr(b.first_parent, childHi) <= 0
      if (overlapsExact || overlapsSub) {
        hits.push(i)
      }
    }
    return hits
  }

  getDeepModuleCells(modulePath: string): DeepModuleCellPoints | undefined {
    const hit = this.deepModuleCache.get(modulePath)
    if (hit) {
      this.deepModuleCache.delete(modulePath)
      this.deepModuleCache.set(modulePath, hit)
    }
    return hit
  }

  private putDeepModuleCells(path: string, item: DeepModuleCellPoints): void {
    const prev = this.deepModuleCache.get(path)
    if (prev) {
      this.deepModuleCache.delete(path)
      this.deepModuleCacheBytes -= prev.byteSize
    }
    this.deepModuleCache.set(path, item)
    this.deepModuleCacheBytes += item.byteSize
    while (this.deepModuleCacheBytes > MAX_DEEP_MODULE_CACHE_BYTES && this.deepModuleCache.size > 1) {
      const oldestKey = this.deepModuleCache.keys().next().value as string | undefined
      if (oldestKey === undefined || oldestKey === path) break
      const ev = this.deepModuleCache.get(oldestKey)
      this.deepModuleCache.delete(oldestKey)
      if (ev) this.deepModuleCacheBytes -= ev.byteSize
    }
  }

  private notifyDeepModuleReady(): void {
    if (!this.deepModuleListeners.size) return
    const list = Array.from(this.deepModuleListeners)
    this.deepModuleListeners.clear()
    for (const cb of list) cb()
  }

  /**
   * On-demand loader for individual cell coordinates `(xq, yq, kind)` belonging to ANY deep module
   * `modulePath`. Because `DAFPNAME` blocks are sorted by `parent_path`, a deep submodule typically
   * spans only 1–3 contiguous blocks (~30–100 KB), loading in < 50 ms without touching `DAFPCELL`.
   */
  ensureDeepModuleCells(modulePath: string, onReady: () => void): void {
    if (this.disposed || this.deepModuleCache.has(modulePath)) return
    this.deepModuleListeners.add(onReady)
    if (this.deepModuleInflight.has(modulePath)) return

    const sep = this.sep
    const clean = trimSepEnds(modulePath.trim().replace(/\\/g, ''), sep, true, true)
    const blockIndices = this.findBlockIndicesForModulePrefix(clean)
    if (!blockIndices.length) {
      const [dx0, dy0] = this.index.die_bbox_um
      this.putDeepModuleCells(modulePath, {
        path: modulePath,
        count: 0,
        xq: new Uint16Array(0),
        yq: new Uint16Array(0),
        kinds: new Uint8Array(0),
        bboxUm: [dx0, dy0, dx0, dy0],
        anchorUm: [dx0, dy0],
        truncated: false,
        byteSize: 64,
      })
      this._deepModuleRev += 1
      this.notifyDeepModuleReady()
      return
    }

    this.deepModuleInflight.add(modulePath)
    const isTop = clean === '(top)'
    const childPrefix = `${clean}${sep}`
    const [dx0, dy0, dx1, dy1] = this.index.die_bbox_um

    void (async () => {
      try {
        const capBlocks = blockIndices.slice(0, 128)
        const loaded = await this.loadBlocksParallel(capBlocks, undefined, capBlocks.length > 8)
        if (this.disposed) return

        // Pass 1: count matching cells to allocate exact-sized TypedArrays in one shot
        let totalCount = 0
        let truncated = capBlocks.length < blockIndices.length
        const matchedRuns: { blk: DecodedCellNameBlock; start: number; end: number }[] = []
        for (let bi = 0; bi < capBlocks.length; bi++) {
          const blk = loaded.get(capBlocks[bi])
          if (!blk) continue
          for (let pi = 0; pi < blk.parents.length; pi++) {
            const p = blk.parents[pi]
            const match = isTop ? p === '' : (p === clean || p.startsWith(childPrefix))
            if (!match) continue
            const start = blk.parentOffsets[pi]
            const cnt = blk.parentCounts[pi]
            if (cnt <= 0) continue
            const take = Math.min(cnt, MAX_DEEP_MODULE_CELLS - totalCount)
            if (take <= 0) {
              truncated = true
              break
            }
            if (take < cnt) truncated = true
            matchedRuns.push({ blk, start, end: start + take })
            totalCount += take
          }
          if (totalCount >= MAX_DEEP_MODULE_CELLS) {
            truncated = true
            break
          }
        }

        const xq = new Uint16Array(totalCount)
        const yq = new Uint16Array(totalCount)
        const kinds = new Uint8Array(totalCount)
        let cursor = 0
        let minX = 65535
        let minY = 65535
        let maxX = 0
        let maxY = 0
        let sumX = 0
        let sumY = 0
        for (let ri = 0; ri < matchedRuns.length; ri++) {
          const { blk, start, end } = matchedRuns[ri]
          const len = end - start
          xq.set(blk.xq.subarray(start, end), cursor)
          yq.set(blk.yq.subarray(start, end), cursor)
          kinds.set(blk.kinds.subarray(start, end), cursor)
          for (let i = start; i < end; i++) {
            const xv = blk.xq[i]
            const yv = blk.yq[i]
            if (xv < minX) minX = xv
            if (xv > maxX) maxX = xv
            if (yv < minY) minY = yv
            if (yv > maxY) maxY = yv
            sumX += xv
            sumY += yv
          }
          cursor += len
        }

        const bboxUm: [number, number, number, number] = totalCount > 0
          ? [
              dequantizeCoord(minX, dx0, dx1),
              dequantizeCoord(minY, dy0, dy1),
              dequantizeCoord(maxX, dx0, dx1),
              dequantizeCoord(maxY, dy0, dy1),
            ]
          : [dx0, dy0, dx0, dy0]
        const anchorUm: [number, number] = totalCount > 0
          ? [
              dequantizeCoord(sumX / totalCount, dx0, dx1),
              dequantizeCoord(sumY / totalCount, dy0, dy1),
            ]
          : [dx0, dy0]

        this.putDeepModuleCells(modulePath, {
          path: modulePath,
          count: totalCount,
          xq,
          yq,
          kinds,
          bboxUm,
          anchorUm,
          truncated,
          byteSize: totalCount * 5 + 128,
        })
        this._deepModuleRev += 1
        this.notifyDeepModuleReady()
      } finally {
        this.deepModuleInflight.delete(modulePath)
      }
    })()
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

    // Await any already-in-flight blocks FIRST; if another caller aborted them while OUR signal is
    // still active, re-queue them into `missing` instead of silently dropping those blocks!
    if (awaitingInflight.length > 0) {
      await Promise.all(
        awaitingInflight.map(async ([idx, p]) => {
          try {
            const blk = await p
            if (blk) out.set(idx, blk)
            else if (!signal?.aborted) missing.push(idx)
          } catch {
            if (!signal?.aborted) missing.push(idx)
          }
        }),
      )
      if (signal?.aborted) return out
    }

    if (!missing.length) return out

    const fallbackToSingle: number[] = []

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
                if (this.blockInflight.get(bi) === p) {
                  this.blockInflight.delete(bi)
                }
              })
            this.blockInflight.set(bi, p)
            resolvers.set(bi, p)
          }
        }
        await Promise.all(
          Array.from(resolvers.entries()).map(async ([idx, p]) => {
            try {
              const blk = await p
              if (blk) out.set(idx, blk)
              else if (!signal?.aborted) fallbackToSingle.push(idx)
            } catch {
              if (!signal?.aborted) fallbackToSingle.push(idx)
            }
          }),
        )
        if (signal?.aborted || !fallbackToSingle.length || !this.fetchSlice) {
          return out
        }
      }
    }

    const toFetchSingle = this.fetchMultiSlices ? fallbackToSingle : missing
    if (!toFetchSingle.length || !this.fetchSlice) return out

    let cursor = 0
    const worker = async () => {
      while (cursor < toFetchSingle.length) {
        if (signal?.aborted) return
        const idx = toFetchSingle[cursor++]
        try {
          const blk = await this.loadBlock(idx, signal, softCache)
          if (blk) out.set(idx, blk)
        } catch {
          // Recorded as missing in `out` so caller can report `failedBlocks` accurately
        }
      }
    }
    const runners = Array.from({ length: Math.min(MAX_CONCURRENT_BLOCK_FETCHES, toFetchSingle.length) }, () => worker())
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
   * Exhaustive ranked cell & deep-hierarchy search across ALL blocks (exact/prefix, mid-hierarchy,
   * leaf keyword, wildcard, multi-token AND, and automatic STA `/PIN` suffix fallback).
   *
   * Primary path: delegates to OA server-side Rust streaming search (`/api/floorplan/versions/{id}/cells/search`)
   * which scans 2.5M cells in ~0.2-0.5s with < 4 MiB server RAM and zero multi-MB browser transfer.
   * Fallback path: streams 48-block waves client-side with bounded 64 MiB LRU cache, anti-starvation
   * relevance ranking, and accurate `failedBlocks` error reporting.
   */
  async searchCells(
    rawQuery: string,
    opts?: {
      kindFilter?: CellKindFilter
      scopePrefix?: string
      limit?: number
      maxBlocks?: number
      allowEmptyQuery?: boolean
      includeModules?: boolean
      onProgress?: (progress: CellNameSearchProgress) => void
    },
    signal?: AbortSignal,
  ): Promise<CellNameSearchResult> {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const blocks = this.index.blocks
    const totalBlocks = blocks.length
    const sep = this.sep
    const query = trimSepEnds(rawQuery.trim().replace(/\\/g, ''), sep, true, false)
    const kindFilter = opts?.kindFilter ?? 'all'
    const scopePrefix = trimSepEnds((opts?.scopePrefix || '').trim().replace(/\\/g, ''), sep, true, true)
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 80))
    const includeModules = opts?.includeModules !== false

    if (!totalBlocks || (!query && !scopePrefix && kindFilter === 'all' && !opts?.allowEmptyQuery)) {
      return { items: [], modules: [], totalMatches: 0, scannedBlocks: 0, eligibleBlocks: 0, totalBlocks, failedBlocks: 0, truncated: false, elapsedMs: 0, engine: 'client' }
    }

    // Fast path: server-side Rust streaming search (sub-second on 2.5M instances, zero 30 MB transfer)
    if (this.searchRemote && !this.remoteUnavailable && !this.preloaded && opts?.maxBlocks === undefined) {
      try {
        const remote = await this.searchRemote(
          {
            query,
            kindFilter,
            scopePrefix: scopePrefix || undefined,
            limit,
            includeModules,
          },
          signal,
        )
        return { ...remote, engine: 'server' }
      } catch (err) {
        if (signal?.aborted || isAbortLikeError(err)) throw err
        if (isRemoteFallbackStatus(err)) {
          this.remoteUnavailable = true
        }
        // Gracefully fall through to client-side wave streaming on transient/unsupported server responses
      }
    }

    const res = await this.searchCellsClientLocal(query, { ...opts, kindFilter, scopePrefix, limit, includeModules, bboxUm: undefined }, signal)
    // Automatic `/PIN` suffix fallback on client-side path too
    if (
      res.items.length === 0
      && (!res.modules || res.modules.length === 0)
      && (res.failedBlocks ?? 0) === 0
      && !signal?.aborted
      && query
      && !/\s/.test(query)
      && !query.includes('*')
      && !query.includes('?')
      && query.includes(sep)
      && !query.endsWith(sep)
    ) {
      const cut = query.lastIndexOf(sep)
      const baseQ = trimSepEnds(query.slice(0, cut), sep, true, true)
      const pinSuf = query.slice(cut + sep.length)
      if (baseQ && pinSuf.length >= 1 && pinSuf.length <= 32) {
        const retry = await this.searchCellsClientLocal(baseQ, { ...opts, kindFilter, scopePrefix, limit, includeModules, bboxUm: undefined }, signal)
        if (retry.items.length > 0 || (retry.modules && retry.modules.length > 0)) {
          return {
            ...retry,
            strippedPinSuffix: pinSuf,
            elapsedMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0),
          }
        }
      }
    }
    return {
      ...res,
      elapsedMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0),
    }
  }

  private async searchCellsClientLocal(
    query: string,
    opts: {
      kindFilter: CellKindFilter
      scopePrefix: string
      limit: number
      maxBlocks?: number
      includeModules: boolean
      bboxUm?: [number, number, number, number]
      onProgress?: (progress: CellNameSearchProgress) => void
    },
    signal?: AbortSignal,
  ): Promise<CellNameSearchResult> {
    const blocks = this.index.blocks
    const totalBlocks = blocks.length
    const sep = this.sep
    const wantMask = kindFilterToMask(opts.kindFilter)
    const scopePrefix = opts.scopePrefix
    const scopePrefixLower = scopePrefix.toLowerCase()
    const limit = opts.limit
    const maxBlocks = opts.maxBlocks !== undefined ? Math.max(1, Math.min(totalBlocks, opts.maxBlocks)) : totalBlocks
    const tokens = compileClientTokens(query, sep)
    const isEmptyQ = tokens.length === 0
    const singlePlainPath =
      tokens.length === 1 && !tokens[0].hasWildcard && tokens[0].hasSep && !tokens[0].trailingSep
    const [dx0, dy0, dx1, dy1] = this.index.die_bbox_um

    let bboxQ: [number, number, number, number] | null = null
    let rx0 = -Infinity
    let ry0 = -Infinity
    let rx1 = Infinity
    let ry1 = Infinity
    if (opts.bboxUm) {
      rx0 = Math.min(opts.bboxUm[0], opts.bboxUm[2])
      ry0 = Math.min(opts.bboxUm[1], opts.bboxUm[3])
      rx1 = Math.max(opts.bboxUm[0], opts.bboxUm[2])
      ry1 = Math.max(opts.bboxUm[1], opts.bboxUm[3])
      bboxQ = [
        quantizeCoord(rx0, dx0, dx1),
        quantizeCoord(ry0, dy0, dy1),
        quantizeCoord(rx1, dx0, dx1),
        quantizeCoord(ry1, dy0, dy1),
      ]
    }

    const firstTok = tokens[0]
    const prefixHint = firstTok
      ? (firstTok.hasWildcard
          ? trimSepEnds(firstTok.lower.slice(0, firstTok.lower.search(/[*?]/)), sep, true, true)
          : trimSepEnds(query.split(/\s+/)[0] || '', sep, true, true))
      : ''
    const prefixHintAlt = prefixHint ? flipAsciiFirstCharCase(prefixHint) : null
    const subHint = firstTok
      ? (firstTok.parentTail.length >= 2
          ? firstTok.parentTail
          : (prefixHint.length >= 2 ? prefixHint.toLowerCase() : ''))
      : ''

    const priorityIndices: number[] = []
    const cachedRemainder: number[] = []
    const uncachedRemainder: number[] = []

    for (let i = 0; i < totalBlocks; i++) {
      const b = blocks[i]
      if (!blockCanMatchKindMask(b, wantMask)) continue
      if (bboxQ) {
        const [bx0, by0, bx1, by1] = b.bbox_q
        if (bx1 < bboxQ[0] || bx0 > bboxQ[2] || by1 < bboxQ[1] || by0 > bboxQ[3]) continue
      }
      if (scopePrefix) {
        const inEnv = blockOverlapsAsciiPrefix(b, scopePrefix, sep, true)
          || b.first_parent.toLowerCase().startsWith(scopePrefixLower)
          || b.last_parent.toLowerCase().startsWith(scopePrefixLower)
        if (!inEnv) continue
        if (blockOverlapsAsciiPrefix(b, scopePrefix, sep, false)) priorityIndices.push(i)
        else if (this.blockCache.has(i)) cachedRemainder.push(i)
        else uncachedRemainder.push(i)
        continue
      }
      let isPriority = false
      if (prefixHint) {
        if (
          blockOverlapsAsciiPrefix(b, prefixHint, sep, false)
          || (prefixHintAlt !== null && blockOverlapsAsciiPrefix(b, prefixHintAlt, sep, false))
        ) {
          isPriority = true
        }
      }
      if (!isPriority && subHint) {
        if (b.first_parent.toLowerCase().includes(subHint) || b.last_parent.toLowerCase().includes(subHint)) {
          isPriority = true
        }
      }
      if (isPriority) priorityIndices.push(i)
      else if (this.blockCache.has(i)) cachedRemainder.push(i)
      else uncachedRemainder.push(i)
    }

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
    const priorityEnd = Math.min(priorityIndices.length, toScan.length)

    const keepCap = Math.min(2000, Math.max(200, limit * 2))
    const maxPerParentDesc = isEmptyQ ? 0 : 8
    const scoredHits: { score: number; entry: ResolvedCellNameEntry }[] = []
    const moduleMap = new Map<string, { score: number; count: number; x0: number; y0: number; x1: number; y1: number }>()
    let totalMatches = 0
    let hasExactFull = false
    let scannedBlocks = 0
    let failedBlocks = 0
    let stopEarly = false

    const sortAndTrimHits = (cap: number) => {
      scoredHits.sort(
        (a, b) =>
          (b.score - a.score)
          || (a.entry.fullPath.length - b.entry.fullPath.length)
          || compareStr(a.entry.fullPath, b.entry.fullPath),
      )
      if (scoredHits.length > cap) scoredHits.length = cap
    }

    const snapshotModules = (): CellNameSearchModuleHit[] =>
      Array.from(moduleMap.entries())
        .map(([path, m]) => ({
          path,
          cellCount: m.count,
          bbox: [
            dequantizeCoord(m.x0, dx0, dx1),
            dequantizeCoord(m.y0, dy0, dy1),
            dequantizeCoord(m.x1, dx0, dx1),
            dequantizeCoord(m.y1, dy0, dy1),
          ] as [number, number, number, number],
          score: m.score,
        }))
        .sort((a, b) => (b.score - a.score) || (b.cellCount - a.cellCount) || (a.path.length - b.path.length) || compareStr(a.path, b.path))
        .slice(0, 32)

    for (let wStart = 0; wStart < toScan.length; wStart += SEARCH_WAVE_BLOCKS) {
      if (signal?.aborted || stopEarly) break
      const wave = toScan.slice(wStart, wStart + SEARCH_WAVE_BLOCKS)
      const softCache = wStart > 0
      const loaded = await this.loadBlocksParallel(wave, signal, softCache)
      if (signal?.aborted) break

      for (let wi = 0; wi < wave.length; wi++) {
        if (signal?.aborted) break
        const bi = wave[wi]
        scannedBlocks += 1
        const blk = loaded.get(bi)
        if (!blk) {
          failedBlocks += 1
          continue
        }
        let blockMatched = false
        for (let pi = 0; pi < blk.parents.length; pi++) {
          const pStr = blk.parents[pi]
          const pLower = pStr.toLowerCase()
          if (scopePrefixLower && pLower !== scopePrefixLower && !pLower.startsWith(`${scopePrefixLower}${sep}`)) {
            continue
          }
          const start = blk.parentOffsets[pi]
          const end = start + blk.parentCounts[pi]

          if (isEmptyQ) {
            for (let ci = start; ci < end; ci++) {
              if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
              if (bboxQ) {
                const x = dx0 + (blk.xq[ci] / 65535) * (dx1 - dx0)
                const y = dy0 + (blk.yq[ci] / 65535) * (dy1 - dy0)
                if (x < rx0 || x > rx1 || y < ry0 || y > ry1) continue
              }
              blockMatched = true
              totalMatches += 1
              scoredHits.push({ score: 100, entry: this.makeEntry(pStr, blk.leaves[ci], blk.xq[ci], blk.yq[ci], blk.kinds[ci]) })
              if (scoredHits.length >= limit) {
                stopEarly = true
                break
              }
            }
            if (stopEarly) break
            continue
          }

          // Mode A: single plain path with sep -> O(1) parent pruning
          if (tokens.length === 1 && !tokens[0].hasWildcard && tokens[0].hasSep) {
            const t0 = tokens[0]
            const pHas = pLower.includes(t0.lower)
            const pTailOk = Boolean(pStr) && (!t0.parentTail || pLower.endsWith(t0.parentTail))
            if (!pHas && !pTailOk) continue
          }

          const allParentMatch = tokens.every(t => tokenMatchesSub(t, pLower))
          const modKeys: [string, number][] = []
          if (opts.includeModules && pStr) {
            if (tokens.length === 1 && !tokens[0].hasWildcard && !tokens[0].hasSep && allParentMatch) {
              const tl = tokens[0].lower
              const segs = pStr.split(sep)
              let accP = ''
              for (let si = 0; si < segs.length; si++) {
                accP = si === 0 ? segs[si] : `${accP}${sep}${segs[si]}`
                const sl = segs[si].toLowerCase()
                if (sl === tl) modKeys.push([accP, 400])
                else if (sl.startsWith(tl)) modKeys.push([accP, 300])
                else if (sl.includes(tl)) modKeys.push([accP, 200])
              }
            } else if (tokens.length === 1 && !tokens[0].hasWildcard && tokens[0].hasSep) {
              const needle = tokens[0].trimmed || tokens[0].lower
              const pos = needle ? pLower.indexOf(needle) : -1
              if (pos >= 0) {
                const after = pos + needle.length
                const nxt = pLower.indexOf(sep, after)
                const endIdx = (after >= pLower.length || pLower.startsWith(sep, after)) ? after : (nxt >= 0 ? nxt : pLower.length)
                if (endIdx > 0) modKeys.push([pStr.slice(0, endIdx), pLower.slice(0, endIdx) === needle ? 450 : 300])
              }
            } else if (allParentMatch) {
              const segs = pStr.split(sep)
              let accP = ''
              for (let si = 0; si < segs.length; si++) {
                accP = si === 0 ? segs[si] : `${accP}${sep}${segs[si]}`
                const accL = accP.toLowerCase()
                if (tokens.every(t => tokenMatchesSub(t, accL))) {
                  modKeys.push([accP, 260])
                  break
                }
              }
            }
          }

          let mCnt = 0
          let mx0 = 65535
          let my0 = 65535
          let mx1 = 0
          let my1 = 0
          let parentDescEmitted = 0

          for (let ci = start; ci < end; ci++) {
            if (((wantMask >> blk.kinds[ci]) & 1) === 0) continue
            const xq = blk.xq[ci]
            const yq = blk.yq[ci]
            if (bboxQ) {
              const x = dx0 + (xq / 65535) * (dx1 - dx0)
              const y = dy0 + (yq / 65535) * (dy1 - dy0)
              if (x < rx0 || x > rx1 || y < ry0 || y > ry1) continue
            }
            if (modKeys.length > 0) {
              mCnt += 1
              if (xq < mx0) mx0 = xq
              if (yq < my0) my0 = yq
              if (xq > mx1) mx1 = xq
              if (yq > my1) my1 = yq
            }
            const leaf = blk.leaves[ci]
            const lLower = leaf.toLowerCase()
            let score = 0

            if (tokens.length === 1 && !tokens[0].hasWildcard && !tokens[0].hasSep) {
              const tl = tokens[0].lower
              if (lLower === tl) score = pStr ? 400 : 500
              else if (lLower.startsWith(tl)) score = 300
              else if (lLower.includes(tl)) score = 200
              else if (allParentMatch) score = (pLower === tl || pLower.endsWith(`${sep}${tl}`)) ? 150 : 100
            } else if (tokens.length === 1 && !tokens[0].hasWildcard && tokens[0].hasSep) {
              const t0 = tokens[0]
              const pTailOk = Boolean(pStr) && (!t0.parentTail || pLower.endsWith(t0.parentTail))
              if (pTailOk && (!t0.leafPrefix || lLower.startsWith(t0.leafPrefix))) {
                if (!t0.leafPrefix) score = 260
                else if (lLower === t0.leafPrefix && pLower === t0.parentTail) score = 500
                else if (lLower === t0.leafPrefix) score = 450
                else score = 350
              } else if (allParentMatch) {
                score = 140
              }
            } else {
              const fullLower = pStr ? `${pLower}${sep}${lLower}` : lLower
              let ok = true
              for (let ti = 0; ti < tokens.length; ti++) {
                if (!tokenMatchesSub(tokens[ti], fullLower)) {
                  ok = false
                  break
                }
              }
              if (ok) {
                if (tokens.length === 1) {
                  const t0 = tokens[0]
                  if (tokenMatchesExact(t0, fullLower)) score = 480
                  else if (tokenMatchesExact(t0, lLower)) score = 400
                  else if (tokenMatchesSub(t0, lLower)) score = 260
                  else if (allParentMatch) score = 120
                  else score = 220
                } else {
                  let bestL = 0
                  for (let ti = 0; ti < tokens.length; ti++) {
                    const tk = tokens[ti]
                    if (tokenMatchesExact(tk, lLower)) bestL = Math.max(bestL, 400)
                    else if (!tk.hasWildcard && lLower.startsWith(tk.lower)) bestL = Math.max(bestL, 320)
                    else if (tokenMatchesSub(tk, lLower)) bestL = Math.max(bestL, 240)
                  }
                  score = bestL > 0 ? bestL : 120
                }
              }
            }

            if (score === 0) continue
            blockMatched = true
            totalMatches += 1
            if (score >= 500) hasExactFull = true
            const isDescOnly = score < 200
            if (isDescOnly && maxPerParentDesc > 0 && !(tokens.length === 1 && tokens[0].trailingSep)) {
              if (parentDescEmitted >= maxPerParentDesc) continue
              parentDescEmitted += 1
            }
            scoredHits.push({ score, entry: this.makeEntry(pStr, leaf, xq, yq, blk.kinds[ci]) })
            if (scoredHits.length >= keepCap * 2) {
              sortAndTrimHits(keepCap)
            }
          }

          if (mCnt > 0 && modKeys.length > 0) {
            for (const [mPath, mSc] of modKeys) {
              const ex = moduleMap.get(mPath)
              if (ex) {
                if (mSc > ex.score) ex.score = mSc
                ex.count += mCnt
                if (mx0 < ex.x0) ex.x0 = mx0
                if (my0 < ex.y0) ex.y0 = my0
                if (mx1 > ex.x1) ex.x1 = mx1
                if (my1 > ex.y1) ex.y1 = my1
              } else if (moduleMap.size < 2048) {
                moduleMap.set(mPath, { score: mSc, count: mCnt, x0: mx0, y0: my0, x1: mx1, y1: my1 })
              }
            }
          }
        }
        if (blockMatched && softCache) {
          this.touchBlock(bi, blk, false)
        }
        if (stopEarly) break
      }

      if (singlePlainPath && hasExactFull && wStart + wave.length >= priorityEnd) {
        stopEarly = true
      }

      if (!signal?.aborted && !stopEarly && wStart + SEARCH_WAVE_BLOCKS < toScan.length) {
        if (opts.onProgress) {
          sortAndTrimHits(keepCap)
          opts.onProgress({
            items: scoredHits.slice(0, limit).map(h => h.entry),
            modules: snapshotModules(),
            totalMatches,
            scannedBlocks,
            totalBlocks,
            eligibleBlocks,
            failedBlocks,
            truncated: false,
            engine: 'client',
          })
        }
        await yieldToMainThread()
      }
    }

    sortAndTrimHits(limit)
    const items = scoredHits.map(h => h.entry)
    return {
      items,
      modules: snapshotModules(),
      totalMatches,
      scannedBlocks,
      eligibleBlocks,
      totalBlocks,
      failedBlocks,
      truncated: Boolean(truncatedByCap || totalMatches > items.length || (isEmptyQ && scannedBlocks < eligibleBlocks)),
      engine: 'client',
    }
  }

  /**
   * Spatial bbox lookup for `get_cells{bbox:[x0,y0,x1,y1]}` / `near:[x,y]`.
   * Delegates to server-side Rust search when available, with client-side wave fallback.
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
    const totalBlocks = this.index.blocks.length
    if (!totalBlocks) {
      return { items: [], modules: [], totalMatches: 0, scannedBlocks: 0, eligibleBlocks: 0, totalBlocks: 0, failedBlocks: 0, truncated: false, engine: 'client' }
    }
    const sep = this.sep
    const query = trimSepEnds((opts?.query || '').trim().replace(/\\/g, ''), sep, true, false)
    const kindFilter = opts?.kindFilter ?? 'all'
    const scopePrefix = trimSepEnds((opts?.scopePrefix || '').trim().replace(/\\/g, ''), sep, true, true)
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 30))

    if (this.searchRemote && !this.remoteUnavailable && !this.preloaded && opts?.maxBlocks === undefined) {
      try {
        const remote = await this.searchRemote(
          {
            query,
            kindFilter,
            scopePrefix: scopePrefix || undefined,
            bboxUm,
            limit,
            includeModules: false,
          },
          signal,
        )
        return { ...remote, engine: 'server' }
      } catch (err) {
        if (signal?.aborted || isAbortLikeError(err)) throw err
        if (isRemoteFallbackStatus(err)) {
          this.remoteUnavailable = true
        }
      }
    }

    return this.searchCellsClientLocal(
      query,
      {
        kindFilter,
        scopePrefix,
        limit,
        maxBlocks: opts?.maxBlocks,
        includeModules: false,
        bboxUm,
      },
      signal,
    )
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
    const sep = this.sep
    const prefs = Array.from(
      new Set(
        (opts?.preferredPrefixes || [])
          .map(p => p.trim().replace(/\\/g, '').replace(/^\/+|\/+$/g, ''))
          .filter(Boolean),
      ),
    )

    const preferredIdx: number[] = []
    const otherIdx: number[] = []
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      if (!blockCanMatchKindMask(b, wantMask)) continue
      const [bx0, by0, bx1, by1] = b.bbox_q
      if (bx1 < qMinX || bx0 > qMaxX || by1 < qMinY || by0 > qMaxY) continue
      const isPref = prefs.length > 0 && prefs.some(pref => {
        const pPrefix = `${pref}${sep}`
        const hi = `${pPrefix}\uffff`
        const overlapsDirect = compareStr(b.first_parent, pref) <= 0 && compareStr(b.last_parent, pref) >= 0
        const overlapsSub = compareStr(b.last_parent, pPrefix) >= 0 && compareStr(b.first_parent, hi) <= 0
        return overlapsDirect || overlapsSub
      })
      if (isPref) preferredIdx.push(i)
      else otherIdx.push(i)
    }

    // Prioritize tightest local spatial blocks first (small local submodule before chip-wide glue/clock blocks)
    const sortByTightBbox = (a: number, b: number): number => {
      const [ax0, ay0, ax1, ay1] = blocks[a].bbox_q
      const [bx0, by0, bx1, by1] = blocks[b].bbox_q
      const areaA = (ax1 - ax0 + 1) * (ay1 - ay0 + 1)
      const areaB = (bx1 - bx0 + 1) * (by1 - by0 + 1)
      if (areaA !== areaB) return areaA - areaB
      return (blocks[a].part_no - blocks[b].part_no) || (blocks[a].offset - blocks[b].offset)
    }
    if (preferredIdx.length > 1) preferredIdx.sort(sortByTightBbox)
    if (otherIdx.length > 1) otherIdx.sort(sortByTightBbox)
    return { preferredIdx, otherIdx, prefs, wantMask }
  }

  private exactOriginStopUm(maxDistUm: number): number {
    const [x0, y0, x1, y1] = this.index.die_bbox_um
    const qStep = Math.hypot((x1 - x0) / 65535, (y1 - y0) / 65535)
    return Math.min(maxDistUm, Math.max(0.15, qStep * 1.6))
  }

  private scanBlocksForNearest(
    blocks: Iterable<DecodedCellNameBlock>,
    xUm: number,
    yUm: number,
    maxDistUm: number,
    wantMask: number,
    prefs: string[],
    requirePreferredPrefix: boolean,
  ): { entry: ResolvedCellNameEntry; distUm: number; matchedPrefix: boolean; blockIndex: number } | null {
    const [x0, y0, x1, y1] = this.index.die_bbox_um
    const sep = this.sep
    const maxD2 = maxDistUm * maxDistUm
    let bestPrefD2 = maxD2
    let bestPrefHit: ResolvedCellNameEntry | null = null
    let bestPrefBlockIdx = -1
    let bestAnyD2 = maxD2
    let bestAnyHit: ResolvedCellNameEntry | null = null
    let bestAnyBlockIdx = -1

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
              bestPrefBlockIdx = blk.blockIndex
            }
          } else if (d2 <= bestAnyD2) {
            bestAnyD2 = d2
            bestAnyHit = this.makeEntry(pStr, blk.leaves[ci], blk.xq[ci], blk.yq[ci], blk.kinds[ci])
            bestAnyBlockIdx = blk.blockIndex
          }
        }
      }
    }
    if (bestPrefHit) {
      return { entry: bestPrefHit, distUm: Math.sqrt(bestPrefD2), matchedPrefix: true, blockIndex: bestPrefBlockIdx }
    }
    if (!requirePreferredPrefix && bestAnyHit) {
      return { entry: bestAnyHit, distUm: Math.sqrt(bestAnyD2), matchedPrefix: false, blockIndex: bestAnyBlockIdx }
    }
    return null
  }

  /**
   * Synchronous cache-only spatial lookup for zero-latency cell hover popover.
   * Always checks ALL already-cached overlapping blocks before reporting `needsFetch`,
   * never dropping cached hits behind an arbitrary alphabetical `slice(0, maxBlocks)`.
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
    const totalBlocks = this.index.blocks.length
    if (!totalBlocks) {
      return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: false }
    }
    const { preferredIdx, otherIdx, prefs, wantMask } = this.collectSpatialCandidates(xUm, yUm, maxDistUm, opts)
    const maxUncached = opts?.maxBlocks !== undefined ? Math.max(1, opts.maxBlocks) : totalBlocks
    const requirePref = Boolean(opts?.requirePreferredPrefix && prefs.length > 0)
    const exactStopUm = this.exactOriginStopUm(maxDistUm)

    // 1) Check ALL cached preferred blocks first (0 ms RAM scan)
    const cachedPref: DecodedCellNameBlock[] = []
    let uncachedPrefCount = 0
    for (const bi of preferredIdx) {
      const blk = this.blockCache.get(bi)
      if (blk) cachedPref.push(blk)
      else uncachedPrefCount += 1
    }
    const prefHit = cachedPref.length > 0
      ? this.scanBlocksForNearest(cachedPref, xUm, yUm, maxDistUm, wantMask, prefs, requirePref)
      : null
    const prefExactOrComplete = Boolean(
      prefHit && (prefHit.matchedPrefix || prefs.length === 0) && (prefHit.distUm <= exactStopUm || uncachedPrefCount === 0),
    )
    if (prefExactOrComplete && prefHit) {
      return { entry: prefHit.entry, distUm: prefHit.distUm, matchedPrefix: prefHit.matchedPrefix, needsFetch: false }
    }
    if (uncachedPrefCount > 0 && maxUncached > 0) {
      return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: true }
    }
    if (prefHit && (prefHit.matchedPrefix || prefs.length === 0)) {
      return { entry: prefHit.entry, distUm: prefHit.distUm, matchedPrefix: prefHit.matchedPrefix, needsFetch: false }
    }
    if (requirePref) {
      return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: false }
    }
    const fallbackFromPref = prefHit

    // 2) Check ALL cached fallback blocks (e.g. rolled-up `(top)` cells or cross-module hits)
    const cachedOther: DecodedCellNameBlock[] = []
    let uncachedOtherCount = 0
    for (const bi of otherIdx) {
      const blk = this.blockCache.get(bi)
      if (blk) cachedOther.push(blk)
      else uncachedOtherCount += 1
    }
    const otherHit = cachedOther.length > 0
      ? this.scanBlocksForNearest(cachedOther, xUm, yUm, maxDistUm, wantMask, prefs, false)
      : null
    const bestFallback = otherHit && (!fallbackFromPref || otherHit.distUm < fallbackFromPref.distUm)
      ? otherHit
      : fallbackFromPref
    if (bestFallback && (bestFallback.distUm <= exactStopUm || uncachedOtherCount === 0)) {
      return { entry: bestFallback.entry, distUm: bestFallback.distUm, matchedPrefix: bestFallback.matchedPrefix, needsFetch: false }
    }
    if (uncachedOtherCount > 0 && maxUncached > 0) {
      return { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: true }
    }
    return bestFallback
      ? { entry: bestFallback.entry, distUm: bestFallback.distUm, matchedPrefix: bestFallback.matchedPrefix, needsFetch: false }
      : { entry: null, distUm: Infinity, matchedPrefix: false, needsFetch: false }
  }

  /**
   * Exhaustive wave-streaming spatial lookup for zoomed-in canvas hover/click:
   * - Scans ALL already-cached overlapping blocks first (0 ms).
   * - Streams uncached overlapping blocks sorted by tightest `bbox_q` area in small waves (8 blocks),
   *   stopping immediately upon an exact-origin hit while keeping LRU cache under 64 MiB.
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
    const totalBlocks = this.index.blocks.length
    if (!totalBlocks) return null
    const { preferredIdx, otherIdx, prefs, wantMask } = this.collectSpatialCandidates(xUm, yUm, maxDistUm, opts)
    const maxUncached = opts?.maxBlocks !== undefined ? Math.max(1, opts.maxBlocks) : totalBlocks
    const requirePref = Boolean(opts?.requirePreferredPrefix && prefs.length > 0)
    const exactStopUm = this.exactOriginStopUm(maxDistUm)

    let uncachedFetched = 0

    const searchPhase = async (
      indices: number[],
      phaseRequirePref: boolean,
      alwaysSoftCache: boolean,
    ): Promise<{ entry: ResolvedCellNameEntry; distUm: number; matchedPrefix: boolean } | null> => {
      if (!indices.length) return null
      const cachedBlocks: DecodedCellNameBlock[] = []
      const uncached: number[] = []
      for (const bi of indices) {
        const blk = this.blockCache.get(bi)
        if (blk) cachedBlocks.push(blk)
        else uncached.push(bi)
      }

      const wantPrefEarlyStop = prefs.length > 0 && !alwaysSoftCache
      let best: { entry: ResolvedCellNameEntry; distUm: number; matchedPrefix: boolean } | null = null
      const isBetter = (cand: { distUm: number; matchedPrefix: boolean }): boolean => {
        if (!best) return true
        if (cand.matchedPrefix !== best.matchedPrefix) return cand.matchedPrefix
        return cand.distUm < best.distUm
      }
      const canStopEarly = (cur: { distUm: number; matchedPrefix: boolean } | null): boolean =>
        Boolean(cur && cur.distUm <= exactStopUm && (!wantPrefEarlyStop || cur.matchedPrefix))

      if (cachedBlocks.length > 0) {
        const hit = this.scanBlocksForNearest(cachedBlocks, xUm, yUm, maxDistUm, wantMask, prefs, phaseRequirePref)
        if (hit && isBetter(hit)) {
          best = { entry: hit.entry, distUm: hit.distUm, matchedPrefix: hit.matchedPrefix }
          if (canStopEarly(best)) return best
        }
      }

      const budget = Math.max(0, maxUncached - uncachedFetched)
      const toFetch = uncached.slice(0, budget)
      for (let wStart = 0; wStart < toFetch.length; wStart += SPATIAL_WAVE_BLOCKS) {
        if (signal?.aborted) return null
        const wave = toFetch.slice(wStart, wStart + SPATIAL_WAVE_BLOCKS)
        const softCache = alwaysSoftCache || wStart > 0
        uncachedFetched += wave.length
        const loaded = await this.loadBlocksParallel(wave, signal, softCache)
        if (signal?.aborted) return null
        const waveBlocks: DecodedCellNameBlock[] = []
        for (const bi of wave) {
          const blk = loaded.get(bi)
          if (blk) waveBlocks.push(blk)
        }
        if (waveBlocks.length > 0) {
          const curMaxDist = best && (!wantPrefEarlyStop || best.matchedPrefix) ? best.distUm : maxDistUm
          const hit = this.scanBlocksForNearest(waveBlocks, xUm, yUm, curMaxDist, wantMask, prefs, phaseRequirePref)
          if (hit && isBetter(hit)) {
            best = { entry: hit.entry, distUm: hit.distUm, matchedPrefix: hit.matchedPrefix }
            if (softCache) {
              const winBlk = loaded.get(hit.blockIndex)
              if (winBlk) this.touchBlock(hit.blockIndex, winBlk, false)
            }
            if (canStopEarly(best)) return best
          }
        }
        if (wStart + SPATIAL_WAVE_BLOCKS < toFetch.length && !signal?.aborted) {
          await yieldToMainThread()
        }
      }
      return best
    }

    let fallbackFromPref: { entry: ResolvedCellNameEntry; distUm: number } | null = null
    if (preferredIdx.length > 0) {
      const prefBest = await searchPhase(preferredIdx, requirePref, false)
      if (signal?.aborted) return null
      if (prefBest && (prefBest.matchedPrefix || prefs.length === 0)) return prefBest.entry
      if (prefBest) fallbackFromPref = prefBest
      if (requirePref) return null
    } else if (requirePref) {
      return null
    }

    const otherBest = await searchPhase(otherIdx, false, true)
    if (signal?.aborted) return null
    if (otherBest && (!fallbackFromPref || otherBest.distUm < fallbackFromPref.distUm)) {
      return otherBest.entry
    }
    return fallbackFromPref ? fallbackFromPref.entry : null
  }
}

export async function loadCellNamePackStore(
  summary: CellNamePackSummary,
  fetchBytes: FetchArtifactBytes,
  fetchSlice: FetchArtifactSlice,
  signal?: AbortSignal,
  fetchMultiSlices?: FetchMultiArtifactSlices | null,
  searchRemote?: SearchCellsRemoteFn | null,
): Promise<CellNamePackStore> {
  const indexBuf = await fetchBytes(summary.index_artifact_id, signal)
  const index = await decodeCellNameIndexFrame(indexBuf)
  const store = new CellNamePackStore(index, summary, fetchSlice, undefined, fetchMultiSlices, searchRemote)
  if (index.hier_tree) {
    await store.loadHierTree(signal).catch(() => {})
  }
  return store
}

