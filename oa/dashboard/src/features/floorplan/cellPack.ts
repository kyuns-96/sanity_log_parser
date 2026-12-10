/**
 * Client-side loader, zlib decompressor (`DecompressionStream('deflate')`),
 * hierarchy tree builder, and LRU cache for `DAFPCELL` v1 std-cell packs.
 *
 * Also synthesizes a realistic row-based demo cell pack for `?demo=1` so the
 * exact WebGL2 area-accumulation & 1px-border pipeline works without a backend.
 */

import { orientedSize, type CellPackSummary, type FloorplanScene } from './floorplanApi'
import type { FetchMultiArtifactSlices, MultiArtifactSliceItem } from './packSliceClient'

export const CELL_PACK_MAGIC = 'DAFPCELL'
export const CELL_PACK_HEADER_SIZE = 16
export const ARTIFACT_TYPE_INDEX = 1
export const ARTIFACT_TYPE_PART = 2
export const CELL_PACK_SIZE_MASK = 0x3fff
export const CELL_PACK_KIND_SHIFT = 14

export interface CellPackNode {
  id: number
  parent: number
  name: string
  path: string
  depth: number
  cell_count: number
  cell_area_um2: number
  ff_count?: number
  lat_count?: number
}

export interface CellPackPartRef {
  part_no: number
  sha256: string
  byte_length: number
}

export interface CellPackIndex {
  format: 'design-atlas.fp-cells'
  format_version: 1 | 2
  pack_id: string
  fp_ver: string
  design_name: string
  dbu: number
  die_bbox_dbu: [number, number, number, number]
  chunk_grid: [number, number]
  chunk_span_dbu: [number, number]
  pos_quantum_dbu: number
  hier_separator: string
  hier_depth: number
  size_table_dbu: [number, number][]
  nodes: CellPackNode[]
  coverage: {
    raster: [number, number]
    pixel_um: number
    // [node_id, part_no, offset, length, bx, by, bw, bh]
    blocks: [number, number, number, number, number, number, number, number][]
  }
  // [node_id, cx, cy, part_no, offset, length, cell_count]
  chunks: [number, number, number, number, number, number, number][]
  parts: CellPackPartRef[]
  totals: {
    cell_count: number
    cell_area_um2: number
    uncompressed_bytes: number
    ff_count?: number
    lat_count?: number
  }
}

export interface CellTreeNode {
  node: CellPackNode
  children: CellTreeNode[]
  subtreeCellCount: number
  subtreeAreaUm2: number
  subtreeFfCount: number
  subtreeLatCount: number
  descendantIds: number[]
}

export interface PathPlacementAnchor {
  /** Real peak-density core coordinate in µm (guaranteed to sit on actual cells, never empty gaps). */
  x: number
  y: number
  /** Union bounding box [x0, y0, x1, y1] in µm across this path's descendant cells. */
  bbox: [number, number, number, number]
}

export interface CovBlockMeta {
  nodeId: number
  partNo: number
  offset: number
  length: number
  bx: number
  by: number
  bw: number
  bh: number
}

export interface ChunkBlockMeta {
  key: string
  /** 0-based positional index into `CellPackIndex.chunks` (aligned 1:1 with `PinPackIndex.chunks`). */
  chunkIndex: number
  nodeId: number
  cx: number
  cy: number
  partNo: number
  offset: number
  length: number
  cellCount: number
}

export interface DecodedCoverageBlock {
  nodeId: number
  bx: number
  by: number
  bw: number
  bh: number
  data: Uint8Array
}

export interface DecodedChunkBlock {
  key: string
  /** 0-based positional index into `CellPackIndex.chunks` (aligned 1:1 with `PinPackIndex.chunks`). */
  chunkIndex: number
  nodeId: number
  cx: number
  cy: number
  cellCount: number
  xs: Uint16Array
  ys: Uint16Array
  sizeIdx: Uint16Array
  byteSize: number
}

export type FetchArtifactBytes = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>

const MAX_CACHE_BYTES = 384 * 1024 * 1024 // 384 MiB client LRU cap (well under 512 MB target)

export function unpackCellPackFrame(buf: ArrayBuffer): { artifactType: number; body: Uint8Array } {
  if (buf.byteLength < CELL_PACK_HEADER_SIZE) {
    throw new Error('Cell pack artifact is truncated.')
  }
  const view = new DataView(buf)
  let magic = ''
  for (let i = 0; i < 8; i++) magic += String.fromCharCode(view.getUint8(i))
  if (magic !== CELL_PACK_MAGIC) {
    throw new Error(`Invalid cell pack magic: ${magic}`)
  }
  const version = view.getUint16(8, true)
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported cell pack version: ${version}`)
  }
  const artifactType = view.getUint16(10, true)
  const bodyLength = view.getUint32(12, true)
  if (bodyLength !== buf.byteLength - CELL_PACK_HEADER_SIZE) {
    throw new Error(`Cell pack body length mismatch (${bodyLength} vs ${buf.byteLength - CELL_PACK_HEADER_SIZE}).`)
  }
  return { artifactType, body: new Uint8Array(buf, CELL_PACK_HEADER_SIZE, bodyLength) }
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

export async function inflateZlib(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser does not support DecompressionStream("deflate").')
  }
  const part = (compressed.buffer instanceof ArrayBuffer
    && compressed.byteOffset === 0
    && compressed.byteLength === compressed.buffer.byteLength)
    ? compressed.buffer
    : compressed.slice().buffer
  const stream = new Blob([part]).stream().pipeThrough(new DecompressionStream('deflate'))
  const outBuf = await new Response(stream).arrayBuffer()
  return new Uint8Array(outBuf)
}

export async function decodeIndexFrame(buf: ArrayBuffer): Promise<CellPackIndex> {
  const { artifactType, body } = unpackCellPackFrame(buf)
  if (artifactType !== ARTIFACT_TYPE_INDEX) {
    throw new Error('Expected cell pack index frame (artifact_type=1).')
  }
  const raw = await inflateZlib(body)
  const jsonText = new TextDecoder('utf-8').decode(raw)
  return JSON.parse(jsonText) as CellPackIndex
}

export function buildCellTree(nodes: CellPackNode[]): {
  roots: CellTreeNode[]
  byId: Map<number, CellTreeNode>
  byPath: Map<string, CellTreeNode>
} {
  const byId = new Map<number, CellTreeNode>()
  const byPath = new Map<string, CellTreeNode>()
  for (const node of nodes) {
    const entry: CellTreeNode = {
      node,
      children: [],
      subtreeCellCount: node.cell_count,
      subtreeAreaUm2: node.cell_area_um2,
      subtreeFfCount: node.ff_count ?? 0,
      subtreeLatCount: node.lat_count ?? 0,
      descendantIds: [node.id],
    }
    byId.set(node.id, entry)
    byPath.set(node.path, entry)
  }
  const roots: CellTreeNode[] = []
  for (const entry of byId.values()) {
    const parent = entry.node.parent >= 0 ? byId.get(entry.node.parent) : undefined
    if (parent) parent.children.push(entry)
    else roots.push(entry)
  }

  const rollup = (t: CellTreeNode): void => {
    let cells = t.node.cell_count
    let area = t.node.cell_area_um2
    let ffs = t.node.ff_count ?? 0
    let lats = t.node.lat_count ?? 0
    const desc: number[] = [t.node.id]
    for (const ch of t.children) {
      rollup(ch)
      cells += ch.subtreeCellCount
      area += ch.subtreeAreaUm2
      ffs += ch.subtreeFfCount
      lats += ch.subtreeLatCount
      for (const id of ch.descendantIds) desc.push(id)
    }
    t.children.sort((a, b) => b.subtreeAreaUm2 - a.subtreeAreaUm2 || a.node.name.localeCompare(b.node.name))
    t.subtreeCellCount = cells
    t.subtreeAreaUm2 = area
    t.subtreeFfCount = ffs
    t.subtreeLatCount = lats
    t.descendantIds = desc
  }
  for (const r of roots) rollup(r)
  roots.sort((a, b) => b.subtreeAreaUm2 - a.subtreeAreaUm2 || a.node.name.localeCompare(b.node.name))
  return { roots, byId, byPath }
}

export type CellPackCellKind = 'std' | 'ff' | 'lat'

export interface CellPackCellHit {
  /** Stable key identifying this physical cell instance inside the cell pack. */
  key: string
  /** 0-based positional index into `CellPackIndex.chunks` (aligned 1:1 with `PinPackIndex.chunks`). */
  chunkIndex: number
  /** 0-based cell ordinal inside that chunk block. */
  cellIndex: number
  nodeId: number
  nodePath: string
  nodeName: string
  llx: number
  lly: number
  width: number
  height: number
  areaUm2: number
  kind: CellPackCellKind
  hasCellKinds: boolean
  moduleCellCount: number
  moduleAreaUm2: number
}

export class CellPackStore {
  readonly index: CellPackIndex
  readonly hasCellKinds: boolean
  readonly avgCellHeightUm: number
  readonly treeRoots: CellTreeNode[]
  readonly treeById: Map<number, CellTreeNode>
  readonly treeByPath: Map<string, CellTreeNode>
  readonly coverageMetaByNode = new Map<number, CovBlockMeta>()
  readonly chunksMetaByNode = new Map<number, ChunkBlockMeta[]>()
  readonly chunksMetaByIndex: ChunkBlockMeta[] = []
  readonly partArtifactIds = new Map<number, string>()
  private readonly chunkIndexByKey = new Map<string, number>()
  private readonly chunksByGridKey = new Map<number, ChunkBlockMeta[]>()
  private readonly anchorByPath = new Map<string, PathPlacementAnchor>()

  private readonly fetchBytes: FetchArtifactBytes | null
  private readonly fetchMultiSlices: FetchMultiArtifactSlices | null
  private readonly partCache = new Map<number, Uint8Array>()
  private readonly partInflight = new Map<number, Promise<Uint8Array>>()
  private readonly covCache = new Map<number, DecodedCoverageBlock>()
  private readonly covInflight = new Set<number>()
  private readonly chunkCache = new Map<string, DecodedChunkBlock>()
  private readonly chunkInflight = new Set<string>()
  private readonly pendingListeners = new Set<(pending: boolean) => void>()
  private lastNotifiedPending = false
  private cachedBytes = 0
  private disposed = false

  constructor(
    index: CellPackIndex,
    summary: CellPackSummary | null,
    fetchBytes: FetchArtifactBytes | null,
    preloaded?: {
      coverage?: Map<number, DecodedCoverageBlock>
      chunks?: Map<string, DecodedChunkBlock>
    },
    fetchMultiSlices?: FetchMultiArtifactSlices | null,
  ) {
    this.index = index
    this.hasCellKinds = index.format_version >= 2
    const sizes = index.size_table_dbu
    if (sizes.length > 0) {
      let sumH = 0
      for (const [, h] of sizes) sumH += h
      this.avgCellHeightUm = Math.max(0.05, (sumH / sizes.length) / index.dbu)
    } else {
      this.avgCellHeightUm = 1.5
    }
    this.fetchBytes = fetchBytes
    this.fetchMultiSlices = fetchMultiSlices ?? null
    const built = buildCellTree(index.nodes)
    this.treeRoots = built.roots
    this.treeById = built.byId
    this.treeByPath = built.byPath

    if (summary) {
      for (const p of summary.parts) this.partArtifactIds.set(p.part_no, p.artifact_id)
    }
    for (const blk of index.coverage.blocks) {
      const [nodeId, partNo, offset, length, bx, by, bw, bh] = blk
      this.coverageMetaByNode.set(nodeId, { nodeId, partNo, offset, length, bx, by, bw, bh })
    }
    const [gx] = index.chunk_grid
    for (let chunkIndex = 0; chunkIndex < index.chunks.length; chunkIndex++) {
      const ch = index.chunks[chunkIndex]
      const [nodeId, cx, cy, partNo, offset, length, cellCount] = ch
      const meta: ChunkBlockMeta = {
        key: `${nodeId}:${cx}:${cy}:${offset}`,
        chunkIndex,
        nodeId,
        cx,
        cy,
        partNo,
        offset,
        length,
        cellCount,
      }
      this.chunksMetaByIndex.push(meta)
      this.chunkIndexByKey.set(meta.key, chunkIndex)
      const list = this.chunksMetaByNode.get(nodeId)
      if (list) list.push(meta)
      else this.chunksMetaByNode.set(nodeId, [meta])
      const gKey = cy * gx + cx
      const gList = this.chunksByGridKey.get(gKey)
      if (gList) gList.push(meta)
      else this.chunksByGridKey.set(gKey, [meta])
    }
    if (preloaded?.coverage) {
      for (const [k, v] of preloaded.coverage) this.covCache.set(k, v)
    }
    if (preloaded?.chunks) {
      for (const [k, v] of preloaded.chunks) this.chunkCache.set(k, v)
    }
    this.computeCentroids()
  }

  private computeCentroids(): void {
    const [dx0, dy0, dx1, dy1] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx] = this.index.chunk_grid
    const [rw, rh] = this.index.coverage.raster
    const invDbu = 1 / this.index.dbu
    const dieX0Um = dx0 * invDbu
    const dieY0Um = dy0 * invDbu
    const dieX1Um = dx1 * invDbu
    const dieY1Um = dy1 * invDbu
    const dieWUm = Math.max(dieX1Um - dieX0Um, 1e-6)
    const dieHUm = Math.max(dieY1Um - dieY0Um, 1e-6)
    const spanXUm = spanX * invDbu
    const spanYUm = spanY * invDbu

    for (const entry of this.treeByPath.values()) {
      let covX0 = Infinity
      let covY0 = Infinity
      let covX1 = -Infinity
      let covY1 = -Infinity
      const gridCounts = new Map<number, number>()
      let meanSx = 0
      let meanSy = 0
      let meanW = 0

      for (const nid of entry.descendantIds) {
        const cov = this.coverageMetaByNode.get(nid)
        if (cov && cov.bw > 0 && cov.bh > 0) {
          const x0 = dieX0Um + (cov.bx / rw) * dieWUm
          const y0 = dieY0Um + (cov.by / rh) * dieHUm
          const x1 = dieX0Um + ((cov.bx + cov.bw) / rw) * dieWUm
          const y1 = dieY0Um + ((cov.by + cov.bh) / rh) * dieHUm
          if (x0 < covX0) covX0 = x0
          if (y0 < covY0) covY0 = y0
          if (x1 > covX1) covX1 = x1
          if (y1 > covY1) covY1 = y1
        }
        const chunks = this.chunksMetaByNode.get(nid)
        if (chunks) {
          for (const ch of chunks) {
            const key = ch.cy * gx + ch.cx
            gridCounts.set(key, (gridCounts.get(key) || 0) + ch.cellCount)
            const cxUm = Math.min(dieX1Um, dieX0Um + (ch.cx + 0.5) * spanXUm)
            const cyUm = Math.min(dieY1Um, dieY0Um + (ch.cy + 0.5) * spanYUm)
            meanSx += cxUm * ch.cellCount
            meanSy += cyUm * ch.cellCount
            meanW += ch.cellCount
          }
        }
      }

      const hasCov = covX0 < covX1 && covY0 < covY1
      if (gridCounts.size === 0 && !hasCov) continue

      let ax: number
      let ay: number
      let bx0: number
      let by0: number
      let bx1: number
      let by1: number

      if (gridCounts.size <= 1 && hasCov) {
        ax = (covX0 + covX1) * 0.5
        ay = (covY0 + covY1) * 0.5
        bx0 = covX0
        by0 = covY0
        bx1 = covX1
        by1 = covY1
      } else if (gridCounts.size > 0) {
        const meanX = meanW > 0 ? meanSx / meanW : (dieX0Um + dieX1Um) * 0.5
        const meanY = meanW > 0 ? meanSy / meanW : (dieY0Um + dieY1Um) * 0.5
        // Pick the chunk with the highest 3x3 neighborhood cell density so the anchor always lands
        // squarely inside the primary dense cell cluster (never in an empty gap or inside a macro).
        let bestCx = 0
        let bestCy = 0
        let bestScore = -1
        let bestCenter = -1
        let bestDist = Infinity
        let chX0 = Infinity
        let chY0 = Infinity
        let chX1 = -Infinity
        let chY1 = -Infinity

        for (const [key, cnt] of gridCounts) {
          const cx = key % gx
          const cy = Math.floor(key / gx)
          const tx0 = dieX0Um + cx * spanXUm
          const ty0 = dieY0Um + cy * spanYUm
          const tx1 = Math.min(dieX1Um, tx0 + spanXUm)
          const ty1 = Math.min(dieY1Um, ty0 + spanYUm)
          if (tx0 < chX0) chX0 = tx0
          if (ty0 < chY0) chY0 = ty0
          if (tx1 > chX1) chX1 = tx1
          if (ty1 > chY1) chY1 = ty1

          let score = cnt * 4
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue
              const ncx = cx + dx
              const ncy = cy + dy
              if (ncx < 0 || ncx >= gx || ncy < 0) continue
              const ncnt = gridCounts.get(ncy * gx + ncx)
              if (ncnt) score += ncnt
            }
          }
          const cUmX = (tx0 + tx1) * 0.5
          const cUmY = (ty0 + ty1) * 0.5
          const d2 = (cUmX - meanX) ** 2 + (cUmY - meanY) ** 2
          if (
            score > bestScore
            || (score === bestScore && cnt > bestCenter)
            || (score === bestScore && cnt === bestCenter && d2 < bestDist)
          ) {
            bestScore = score
            bestCenter = cnt
            bestDist = d2
            bestCx = cx
            bestCy = cy
          }
        }

        // Refine within the winning 3x3 cluster, clamped strictly inside the winning chunk (& coverage bbox)
        const winX0 = dieX0Um + bestCx * spanXUm
        const winY0 = dieY0Um + bestCy * spanYUm
        const winX1 = Math.min(dieX1Um, winX0 + spanXUm)
        const winY1 = Math.min(dieY1Um, winY0 + spanYUm)
        let locSx = 0
        let locSy = 0
        let locW = 0
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const ncx = bestCx + dx
            const ncy = bestCy + dy
            if (ncx < 0 || ncx >= gx || ncy < 0) continue
            const ncnt = gridCounts.get(ncy * gx + ncx)
            if (!ncnt) continue
            const wt = dx === 0 && dy === 0 ? ncnt * 2 : ncnt
            const nx0 = dieX0Um + ncx * spanXUm
            const ny0 = dieY0Um + ncy * spanYUm
            const nx1 = Math.min(dieX1Um, nx0 + spanXUm)
            const ny1 = Math.min(dieY1Um, ny0 + spanYUm)
            locSx += (nx0 + nx1) * 0.5 * wt
            locSy += (ny0 + ny1) * 0.5 * wt
            locW += wt
          }
        }
        const rawAx = locW > 0 ? locSx / locW : (winX0 + winX1) * 0.5
        const rawAy = locW > 0 ? locSy / locW : (winY0 + winY1) * 0.5
        ax = Math.max(winX0, Math.min(winX1, rawAx))
        ay = Math.max(winY0, Math.min(winY1, rawAy))
        bx0 = hasCov ? covX0 : chX0
        by0 = hasCov ? covY0 : chY0
        bx1 = hasCov ? covX1 : chX1
        by1 = hasCov ? covY1 : chY1
        if (hasCov) {
          ax = Math.max(covX0, Math.min(covX1, ax))
          ay = Math.max(covY0, Math.min(covY1, ay))
        }
      } else {
        ax = (covX0 + covX1) * 0.5
        ay = (covY0 + covY1) * 0.5
        bx0 = covX0
        by0 = covY0
        bx1 = covX1
        by1 = covY1
      }

      this.anchorByPath.set(entry.node.path, {
        x: Number(ax.toFixed(2)),
        y: Number(ay.toFixed(2)),
        bbox: [Number(bx0.toFixed(2)), Number(by0.toFixed(2)), Number(bx1.toFixed(2)), Number(by1.toFixed(2))],
      })
    }
  }

  anchorForPath(path: string): PathPlacementAnchor | null {
    return this.anchorByPath.get(path) || null
  }

  centroidForPath(path: string): [number, number] | null {
    const a = this.anchorByPath.get(path)
    return a ? [a.x, a.y] : null
  }

  private covReadyListeners = new Set<() => void>()

  private notifyCovReady(): void {
    if (!this.covReadyListeners.size) return
    const list = Array.from(this.covReadyListeners)
    this.covReadyListeners.clear()
    for (const cb of list) cb()
  }

  dispose(): void {
    this.disposed = true
    this.partCache.clear()
    this.partInflight.clear()
    this.covCache.clear()
    this.covInflight.clear()
    this.covReadyListeners.clear()
    this.chunkCache.clear()
    this.chunkInflight.clear()
    this.cachedBytes = 0
    this.notifyPendingLoads()
    this.pendingListeners.clear()
  }

  get hasPendingLoads(): boolean {
    return this.partInflight.size > 0 || this.covInflight.size > 0 || this.chunkInflight.size > 0
  }

  subscribePendingLoads(listener: (pending: boolean) => void): () => void {
    this.pendingListeners.add(listener)
    listener(this.hasPendingLoads)
    return () => {
      this.pendingListeners.delete(listener)
    }
  }

  private notifyPendingLoads(): void {
    const pending = this.hasPendingLoads
    if (pending === this.lastNotifiedPending) return
    this.lastNotifiedPending = pending
    for (const listener of this.pendingListeners) listener(pending)
  }

  descendantIdsForPath(path: string): number[] {
    const hit = this.treeByPath.get(path)
    return hit ? hit.descendantIds : []
  }

  getCoverage(nodeId: number): DecodedCoverageBlock | undefined {
    const hit = this.covCache.get(nodeId)
    if (hit) {
      this.covCache.delete(nodeId)
      this.covCache.set(nodeId, hit)
    }
    return hit
  }

  getChunk(key: string): DecodedChunkBlock | undefined {
    const hit = this.chunkCache.get(key)
    if (hit) {
      this.chunkCache.delete(key)
      this.chunkCache.set(key, hit)
    }
    return hit
  }

  getChunkIndexByKey(key: string): number {
    return this.chunkIndexByKey.get(key) ?? -1
  }

  /** Return all chunk metadata entries overlapping CAD bbox `[vx0..vx1, vy0..vy1]`. */
  visibleChunksInBbox(vx0: number, vy0: number, vx1: number, vy1: number, allowedNodes?: ReadonlySet<number> | null): ChunkBlockMeta[] {
    const [dx0, dy0] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx, gy] = this.index.chunk_grid
    const dbu = this.index.dbu
    const cxMin = Math.max(0, Math.floor((vx0 * dbu - dx0) / spanX) - 1)
    const cxMax = Math.min(gx - 1, Math.floor((vx1 * dbu - dx0) / spanX))
    const cyMin = Math.max(0, Math.floor((vy0 * dbu - dy0) / spanY) - 1)
    const cyMax = Math.min(gy - 1, Math.floor((vy1 * dbu - dy0) / spanY))
    if (cxMin > cxMax || cyMin > cyMax) return []
    const out: ChunkBlockMeta[] = []
    for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const metas = this.chunksByGridKey.get(rowBase + cx)
        if (!metas) continue
        for (let m = 0; m < metas.length; m++) {
          const meta = metas[m]
          if (allowedNodes && !allowedNodes.has(meta.nodeId)) continue
          out.push(meta)
        }
      }
    }
    return out
  }

  private evictIfNeeded(): void {
    if (this.cachedBytes <= MAX_CACHE_BYTES) return
    for (const [key, ch] of this.chunkCache) {
      this.chunkCache.delete(key)
      this.cachedBytes -= ch.byteSize
      if (this.cachedBytes <= MAX_CACHE_BYTES * 0.8) break
    }
    if (this.cachedBytes > MAX_CACHE_BYTES) {
      for (const [pno, body] of this.partCache) {
        this.partCache.delete(pno)
        this.cachedBytes -= body.byteLength
        if (this.cachedBytes <= MAX_CACHE_BYTES * 0.8) break
      }
    }
  }

  private loadPartBody(partNo: number): Promise<Uint8Array> {
    const cached = this.partCache.get(partNo)
    if (cached) {
      this.partCache.delete(partNo)
      this.partCache.set(partNo, cached)
      return Promise.resolve(cached)
    }
    const inflight = this.partInflight.get(partNo)
    if (inflight) return inflight
    const aid = this.partArtifactIds.get(partNo)
    if (!aid || !this.fetchBytes) {
      return Promise.reject(new Error(`Missing artifact id for cell pack part ${partNo}.`))
    }
    const promise = this.fetchBytes(aid)
      .then(buf => {
        const { artifactType, body } = unpackCellPackFrame(buf)
        if (artifactType !== ARTIFACT_TYPE_PART) {
          throw new Error(`Expected cell pack data part frame for part ${partNo}.`)
        }
        // Copy body out of full frame ArrayBuffer so header overhead isn't retained if sliced
        const copy = new Uint8Array(body.byteLength)
        copy.set(body)
        this.partCache.set(partNo, copy)
        this.cachedBytes += copy.byteLength
        this.evictIfNeeded()
        return copy
      })
      .finally(() => {
        this.partInflight.delete(partNo)
        this.notifyPendingLoads()
      })
    this.partInflight.set(partNo, promise)
    this.notifyPendingLoads()
    return promise
  }

  /** Request L0 coverage blocks for the given node IDs; invokes `onReady` when newly decoded. */
  ensureCoverage(nodeIds: number[], onReady: () => void): void {
    if ((!this.fetchMultiSlices && !this.fetchBytes) || this.disposed) return
    const missing: CovBlockMeta[] = []
    let hasInflight = false
    for (const nid of nodeIds) {
      if (this.covCache.has(nid)) continue
      if (this.covInflight.has(nid)) {
        hasInflight = true
        continue
      }
      const meta = this.coverageMetaByNode.get(nid)
      if (meta) missing.push(meta)
    }
    if (hasInflight || missing.length > 0) {
      this.covReadyListeners.add(onReady)
    }
    if (!missing.length) return

    const byPart = new Map<number, CovBlockMeta[]>()
    for (const m of missing) {
      this.covInflight.add(m.nodeId)
      const list = byPart.get(m.partNo)
      if (list) list.push(m)
      else byPart.set(m.partNo, [m])
    }
    this.notifyPendingLoads()

    const decodeCovList = async (metas: CovBlockMeta[], slices: Uint8Array[]): Promise<boolean> => {
      let decodedAny = false
      const CONCURRENCY = 16
      for (let start = 0; start < metas.length; start += CONCURRENCY) {
        if (this.disposed) return decodedAny
        const batch = metas.slice(start, start + CONCURRENCY)
        await Promise.all(
          batch.map(async (m, offsetIdx) => {
            try {
              const raw = await inflateZlib(slices[start + offsetIdx])
              if (this.disposed) return
              if (raw.byteLength === m.bw * m.bh) {
                this.covCache.set(m.nodeId, {
                  nodeId: m.nodeId,
                  bx: m.bx,
                  by: m.by,
                  bw: m.bw,
                  bh: m.bh,
                  data: raw,
                })
                this.cachedBytes += raw.byteLength
                decodedAny = true
              }
            } catch {
              // Skip failed block
            } finally {
              this.covInflight.delete(m.nodeId)
            }
          }),
        )
      }
      return decodedAny
    }

    if (this.fetchMultiSlices) {
      const sliceItems: MultiArtifactSliceItem[] = []
      const sliceMetas: CovBlockMeta[][] = []
      const cachedParts: [CovBlockMeta[], Uint8Array][] = []

      for (const [partNo, metas] of byPart) {
        const cachedBody = this.partCache.get(partNo)
        if (cachedBody) {
          cachedParts.push([metas, cachedBody])
          continue
        }
        const aid = this.partArtifactIds.get(partNo)
        if (aid) {
          sliceItems.push({
            artifactId: aid,
            slices: metas.map(m => [CELL_PACK_HEADER_SIZE + m.offset, m.length] as const),
          })
          sliceMetas.push(metas)
        } else {
          for (const m of metas) this.covInflight.delete(m.nodeId)
        }
      }

      if (cachedParts.length > 0) {
        const allCachedMetas = cachedParts.flatMap(([ms]) => ms)
        const allCachedSlices = cachedParts.flatMap(([ms, body]) => ms.map(m => body.subarray(m.offset, m.offset + m.length)))
        void decodeCovList(allCachedMetas, allCachedSlices)
          .then(decodedAny => {
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              this.notifyCovReady()
            }
          })
          .finally(() => {
            for (const m of allCachedMetas) this.covInflight.delete(m.nodeId)
            this.notifyPendingLoads()
          })
      }

      if (sliceItems.length > 0) {
        const flatMetas = sliceMetas.flat()
        void this.fetchMultiSlices(sliceItems)
          .then(async groups => {
            if (this.disposed) return
            const flatSlices: Uint8Array[] = []
            for (const g of groups) {
              for (const s of g) flatSlices.push(s)
            }
            const decodedAny = await decodeCovList(flatMetas, flatSlices)
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              this.notifyCovReady()
            }
          })
          .catch(() => {
            // Clear inflight markers in finally
          })
          .finally(() => {
            for (const m of flatMetas) this.covInflight.delete(m.nodeId)
            this.notifyPendingLoads()
          })
      } else if (cachedParts.length === 0) {
        this.notifyPendingLoads()
      }
      return
    }

    for (const [partNo, metas] of byPart) {
      void this.loadPartBody(partNo)
        .then(async body => {
          if (this.disposed) return
          try {
            const decodedAny = await decodeCovList(
              metas,
              metas.map(m => body.subarray(m.offset, m.offset + m.length)),
            )
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              this.notifyCovReady()
            }
          } finally {
            for (const m of metas) this.covInflight.delete(m.nodeId)
            this.notifyPendingLoads()
          }
        })
        .catch(() => {
          for (const m of metas) this.covInflight.delete(m.nodeId)
          this.notifyPendingLoads()
        })
    }
  }

  /** Return chunk metadata overlapping CAD viewport `[vx0..vx1, vy0..vy1]` for `nodeIds`. */
  visibleChunksForNodes(nodeIds: number[], vx0: number, vy0: number, vx1: number, vy1: number): ChunkBlockMeta[] {
    const [dx0, dy0] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx, gy] = this.index.chunk_grid
    const dbu = this.index.dbu
    const cxMin = Math.max(0, Math.floor((vx0 * dbu - dx0) / spanX) - 1)
    const cxMax = Math.min(gx - 1, Math.floor((vx1 * dbu - dx0) / spanX))
    const cyMin = Math.max(0, Math.floor((vy0 * dbu - dy0) / spanY) - 1)
    const cyMax = Math.min(gy - 1, Math.floor((vy1 * dbu - dy0) / spanY))
    const out: ChunkBlockMeta[] = []
    for (const nid of nodeIds) {
      const list = this.chunksMetaByNode.get(nid)
      if (!list) continue
      for (const ch of list) {
        if (ch.cx >= cxMin && ch.cx <= cxMax && ch.cy >= cyMin && ch.cy <= cyMax) {
          out.push(ch)
        }
      }
    }
    return out
  }

  /**
   * Synchronous point-in-rectangle hit-test over already-decoded cell chunks at `(xUm, yUm)`.
   * Inspects ONLY chunks already in `chunkCache` (zero network fetches) following the caller's
   * visual-priority `nodeIdLayers` order (topmost highlight layers first, background outline last).
   */
  findCellAt(
    xUm: number,
    yUm: number,
    opts: {
      nodeIdLayers: ReadonlyArray<ReadonlySet<number>>
      kindMask?: number
      padUm?: number
    },
  ): { hit: CellPackCellHit; layerIndex: number } | null {
    if (!opts.nodeIdLayers.length) return null
    const [dx0, dy0, dx1, dy1] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx, gy] = this.index.chunk_grid
    const dbu = this.index.dbu
    const invDbu = 1 / dbu
    const qUm = this.index.pos_quantum_dbu * invDbu
    const padUm = Math.max(0, opts.padUm ?? 0)

    if (
      xUm < dx0 * invDbu - padUm
      || xUm > dx1 * invDbu + padUm
      || yUm < dy0 * invDbu - padUm
      || yUm > dy1 * invDbu + padUm
    ) {
      return null
    }

    const cxMin = Math.max(0, Math.floor(((xUm - padUm) * dbu - dx0) / spanX) - 1)
    const cxMax = Math.min(gx - 1, Math.floor(((xUm + padUm) * dbu - dx0) / spanX))
    const cyMin = Math.max(0, Math.floor(((yUm - padUm) * dbu - dy0) / spanY) - 1)
    const cyMax = Math.min(gy - 1, Math.floor(((yUm + padUm) * dbu - dy0) / spanY))

    const decodedCandidates: DecodedChunkBlock[] = []
    for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const metas = this.chunksByGridKey.get(rowBase + cx)
        if (!metas) continue
        for (let m = 0; m < metas.length; m++) {
          const dec = this.chunkCache.get(metas[m].key)
          if (dec) decodedCandidates.push(dec)
        }
      }
    }
    if (!decodedCandidates.length) return null

    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const kindMask = opts.kindMask ?? 7

    type CandidateHit = {
      layerIndex: number
      chunkKey: string
      chunkIndex: number
      cellIndex: number
      nodeId: number
      cx0: number
      cy0: number
      cw: number
      ch: number
      kindCode: number
      metric: number
      area: number
    }

    let nearBest: CandidateHit | null = null

    for (let layerIndex = 0; layerIndex < opts.nodeIdLayers.length; layerIndex++) {
      const allowedNodes = opts.nodeIdLayers[layerIndex]
      if (!allowedNodes.size) continue
      let exactBest: CandidateHit | null = null

      for (let ci = 0; ci < decodedCandidates.length; ci++) {
        const dec = decodedCandidates[ci]
        if (!allowedNodes.has(dec.nodeId)) continue
        const origX = (dx0 + dec.cx * spanX) * invDbu
        const origY = (dy0 + dec.cy * spanY) * invDbu
        const n = dec.cellCount
        const xs = dec.xs
        const ys = dec.ys
        const sids = dec.sizeIdx
        for (let i = 0; i < n; i++) {
          const rawSid = sids[i]
          let kindCode = 0
          let sid = rawSid
          if (hasKinds) {
            kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
            if (((kindMask >> kindCode) & 1) === 0) continue
            sid = rawSid & CELL_PACK_SIZE_MASK
          }
          const sz = sizeTable[sid]
          if (!sz) continue
          const cx0 = origX + xs[i] * qUm
          const cy0 = origY + ys[i] * qUm
          const cw = sz[0] * invDbu
          const ch = sz[1] * invDbu
          const cx1 = cx0 + cw
          const cy1 = cy0 + ch

          if (xUm >= cx0 && xUm <= cx1 && yUm >= cy0 && yUm <= cy1) {
            const dx = xUm - (cx0 + cw * 0.5)
            const dy = yUm - (cy0 + ch * 0.5)
            const d2 = dx * dx + dy * dy
            const area = cw * ch
            if (!exactBest || d2 < exactBest.metric - 1e-9 || (Math.abs(d2 - exactBest.metric) <= 1e-9 && area < exactBest.area)) {
              exactBest = { layerIndex, chunkKey: dec.key, chunkIndex: dec.chunkIndex, cellIndex: i, nodeId: dec.nodeId, cx0, cy0, cw, ch, kindCode, metric: d2, area }
            }
          } else if (!exactBest && padUm > 0) {
            const effPad = Math.min(padUm, Math.max(0.05, Math.min(cw, ch) * 0.35))
            const ex = xUm < cx0 ? cx0 - xUm : xUm > cx1 ? xUm - cx1 : 0
            if (ex > effPad) continue
            const ey = yUm < cy0 ? cy0 - yUm : yUm > cy1 ? yUm - cy1 : 0
            if (ey > effPad) continue
            const ed2 = ex * ex + ey * ey
            const area = cw * ch
            if (!nearBest || ed2 < nearBest.metric - 1e-9 || (Math.abs(ed2 - nearBest.metric) <= 1e-9 && layerIndex < nearBest.layerIndex)) {
              nearBest = { layerIndex, chunkKey: dec.key, chunkIndex: dec.chunkIndex, cellIndex: i, nodeId: dec.nodeId, cx0, cy0, cw, ch, kindCode, metric: ed2, area }
            }
          }
        }
      }

      if (exactBest) {
        const tree = this.treeById.get(exactBest.nodeId)
        const kind: CellPackCellKind = exactBest.kindCode === 1 ? 'ff' : exactBest.kindCode === 2 ? 'lat' : 'std'
        return {
          layerIndex: exactBest.layerIndex,
          hit: {
            key: `${exactBest.chunkKey}#${exactBest.cellIndex}`,
            chunkIndex: exactBest.chunkIndex,
            cellIndex: exactBest.cellIndex,
            nodeId: exactBest.nodeId,
            nodePath: tree?.node.path ?? '(top)',
            nodeName: tree?.node.name ?? '(top)',
            llx: Number(exactBest.cx0.toFixed(4)),
            lly: Number(exactBest.cy0.toFixed(4)),
            width: Number(exactBest.cw.toFixed(4)),
            height: Number(exactBest.ch.toFixed(4)),
            areaUm2: Number((exactBest.cw * exactBest.ch).toFixed(4)),
            kind,
            hasCellKinds: hasKinds,
            moduleCellCount: tree?.subtreeCellCount ?? 0,
            moduleAreaUm2: tree?.subtreeAreaUm2 ?? 0,
          },
        }
      }
    }

    if (!nearBest) return null
    const tree = this.treeById.get(nearBest.nodeId)
    const kind: CellPackCellKind = nearBest.kindCode === 1 ? 'ff' : nearBest.kindCode === 2 ? 'lat' : 'std'
    return {
      layerIndex: nearBest.layerIndex,
      hit: {
        key: `${nearBest.chunkKey}#${nearBest.cellIndex}`,
        chunkIndex: nearBest.chunkIndex,
        cellIndex: nearBest.cellIndex,
        nodeId: nearBest.nodeId,
        nodePath: tree?.node.path ?? '(top)',
        nodeName: tree?.node.name ?? '(top)',
        llx: Number(nearBest.cx0.toFixed(4)),
        lly: Number(nearBest.cy0.toFixed(4)),
        width: Number(nearBest.cw.toFixed(4)),
        height: Number(nearBest.ch.toFixed(4)),
        areaUm2: Number((nearBest.cw * nearBest.ch).toFixed(4)),
        kind,
        hasCellKinds: hasKinds,
        moduleCellCount: tree?.subtreeCellCount ?? 0,
        moduleAreaUm2: tree?.subtreeAreaUm2 ?? 0,
      },
    }
  }

  /**
   * Synchronous rectangular hit-test over already-decoded cell chunks overlapping `[rx0..rx1, ry0..ry1]`.
   * Follows the active visual `nodeIdLayers` & `kindMask` filters so only visible cells are selected.
   */
  findCellsInRect(
    rx0: number,
    ry0: number,
    rx1: number,
    ry1: number,
    opts: {
      nodeIdLayers: ReadonlyArray<ReadonlySet<number>>
      kindMask?: number
      enclose: boolean
      maxCells?: number
    },
  ): { hits: CellPackCellHit[]; totalMatched: number; truncated: boolean } {
    if (!opts.nodeIdLayers.length || rx1 <= rx0 || ry1 <= ry0) {
      return { hits: [], totalMatched: 0, truncated: false }
    }
    const allowedNodes = new Set<number>()
    for (let li = 0; li < opts.nodeIdLayers.length; li++) {
      for (const nid of opts.nodeIdLayers[li]) allowedNodes.add(nid)
    }
    if (!allowedNodes.size) return { hits: [], totalMatched: 0, truncated: false }

    const [dx0, dy0] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx, gy] = this.index.chunk_grid
    const dbu = this.index.dbu
    const invDbu = 1 / dbu
    const qUm = this.index.pos_quantum_dbu * invDbu

    const cxMin = Math.max(0, Math.floor((rx0 * dbu - dx0) / spanX) - 1)
    const cxMax = Math.min(gx - 1, Math.floor((rx1 * dbu - dx0) / spanX))
    const cyMin = Math.max(0, Math.floor((ry0 * dbu - dy0) / spanY) - 1)
    const cyMax = Math.min(gy - 1, Math.floor((ry1 * dbu - dy0) / spanY))
    if (cxMin > cxMax || cyMin > cyMax) {
      return { hits: [], totalMatched: 0, truncated: false }
    }

    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const kindMask = opts.kindMask ?? 7
    const enclose = opts.enclose
    const maxCells = Math.max(1, opts.maxCells ?? 20000)

    const hits: CellPackCellHit[] = []
    const seenChunks = new Set<string>()
    let totalMatched = 0

    for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const metas = this.chunksByGridKey.get(rowBase + cx)
        if (!metas) continue
        for (let m = 0; m < metas.length; m++) {
          const meta = metas[m]
          if (!allowedNodes.has(meta.nodeId) || seenChunks.has(meta.key)) continue
          seenChunks.add(meta.key)
          const dec = this.chunkCache.get(meta.key)
          if (!dec) continue

          const tree = this.treeById.get(dec.nodeId)
          const nodePath = tree?.node.path ?? '(top)'
          const nodeName = tree?.node.name ?? '(top)'
          const moduleCellCount = tree?.subtreeCellCount ?? 0
          const moduleAreaUm2 = tree?.subtreeAreaUm2 ?? 0
          const origX = (dx0 + dec.cx * spanX) * invDbu
          const origY = (dy0 + dec.cy * spanY) * invDbu
          const n = dec.cellCount
          const xs = dec.xs
          const ys = dec.ys
          const sids = dec.sizeIdx

          for (let i = 0; i < n; i++) {
            const rawSid = sids[i]
            let kindCode = 0
            let sid = rawSid
            if (hasKinds) {
              kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
              if (((kindMask >> kindCode) & 1) === 0) continue
              sid = rawSid & CELL_PACK_SIZE_MASK
            }
            const sz = sizeTable[sid]
            if (!sz) continue
            const cx0 = origX + xs[i] * qUm
            const cy0 = origY + ys[i] * qUm
            const cw = sz[0] * invDbu
            const ch = sz[1] * invDbu
            const cx1 = cx0 + cw
            const cy1 = cy0 + ch

            const matched = enclose
              ? (cx0 >= rx0 && cx1 <= rx1 && cy0 >= ry0 && cy1 <= ry1)
              : (cx0 < rx1 && cx1 > rx0 && cy0 < ry1 && cy1 > ry0)
            if (!matched) continue

            totalMatched++
            if (hits.length < maxCells) {
              const kind: CellPackCellKind = kindCode === 1 ? 'ff' : kindCode === 2 ? 'lat' : 'std'
              hits.push({
                key: `${dec.key}#${i}`,
                chunkIndex: dec.chunkIndex,
                cellIndex: i,
                nodeId: dec.nodeId,
                nodePath,
                nodeName,
                llx: Number(cx0.toFixed(4)),
                lly: Number(cy0.toFixed(4)),
                width: Number(cw.toFixed(4)),
                height: Number(ch.toFixed(4)),
                areaUm2: Number((cw * ch).toFixed(4)),
                kind,
                hasCellKinds: hasKinds,
                moduleCellCount,
                moduleAreaUm2,
              })
            }
          }
        }
      }
    }

    return { hits, totalMatched, truncated: totalMatched > hits.length }
  }

  /** Fast synchronous count of already-decoded visible cells in `[rx0..rx1, ry0..ry1]` for live marquee feedback. */
  countCellsInRect(
    rx0: number,
    ry0: number,
    rx1: number,
    ry1: number,
    opts: {
      nodeIdLayers: ReadonlyArray<ReadonlySet<number>>
      kindMask?: number
      enclose: boolean
    },
  ): number {
    if (!opts.nodeIdLayers.length || rx1 <= rx0 || ry1 <= ry0) return 0
    const allowedNodes = new Set<number>()
    for (let li = 0; li < opts.nodeIdLayers.length; li++) {
      for (const nid of opts.nodeIdLayers[li]) allowedNodes.add(nid)
    }
    if (!allowedNodes.size) return 0

    const [dx0, dy0] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx, gy] = this.index.chunk_grid
    const dbu = this.index.dbu
    const invDbu = 1 / dbu
    const qUm = this.index.pos_quantum_dbu * invDbu

    const cxMin = Math.max(0, Math.floor((rx0 * dbu - dx0) / spanX) - 1)
    const cxMax = Math.min(gx - 1, Math.floor((rx1 * dbu - dx0) / spanX))
    const cyMin = Math.max(0, Math.floor((ry0 * dbu - dy0) / spanY) - 1)
    const cyMax = Math.min(gy - 1, Math.floor((ry1 * dbu - dy0) / spanY))
    if (cxMin > cxMax || cyMin > cyMax) return 0

    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const kindMask = opts.kindMask ?? 7
    const enclose = opts.enclose
    const seenChunks = new Set<string>()
    let count = 0

    for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const metas = this.chunksByGridKey.get(rowBase + cx)
        if (!metas) continue
        for (let m = 0; m < metas.length; m++) {
          const meta = metas[m]
          if (!allowedNodes.has(meta.nodeId) || seenChunks.has(meta.key)) continue
          seenChunks.add(meta.key)
          const dec = this.chunkCache.get(meta.key)
          if (!dec) continue

          const origX = (dx0 + dec.cx * spanX) * invDbu
          const origY = (dy0 + dec.cy * spanY) * invDbu
          const n = dec.cellCount
          const xs = dec.xs
          const ys = dec.ys
          const sids = dec.sizeIdx

          for (let i = 0; i < n; i++) {
            const rawSid = sids[i]
            let sid = rawSid
            if (hasKinds) {
              const kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
              if (((kindMask >> kindCode) & 1) === 0) continue
              sid = rawSid & CELL_PACK_SIZE_MASK
            }
            const sz = sizeTable[sid]
            if (!sz) continue
            const cx0 = origX + xs[i] * qUm
            const cy0 = origY + ys[i] * qUm
            const cx1 = cx0 + sz[0] * invDbu
            const cy1 = cy0 + sz[1] * invDbu
            if (enclose ? (cx0 >= rx0 && cx1 <= rx1 && cy0 >= ry0 && cy1 <= ry1) : (cx0 < rx1 && cx1 > rx0 && cy0 < ry1 && cy1 > ry0)) {
              count++
            }
          }
        }
      }
    }
    return count
  }

  /**
   * Resolve exact physical cell geometry `(llx, lly, width, height)` for a cell-name origin `(xUm, yUm)`.
   * Returns any undecoded chunks covering that origin so the caller can fetch them on demand.
   */
  findCellByOrigin(
    xUm: number,
    yUm: number,
    opts?: {
      preferredPath?: string
      kind?: CellPackCellKind
      tolUm?: number
    },
  ): { hit: CellPackCellHit | null; missingChunks: ChunkBlockMeta[] } {
    const [dx0, dy0, dx1, dy1] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx, gy] = this.index.chunk_grid
    const dbu = this.index.dbu
    const invDbu = 1 / dbu
    const qUm = this.index.pos_quantum_dbu * invDbu
    const dieDiagUm = Math.hypot((dx1 - dx0) * invDbu, (dy1 - dy0) * invDbu)
    const tolUm = Math.max(0.25, opts?.tolUm ?? Math.max(0.35, (dieDiagUm / 65535) * 3.5))
    const tol2 = tolUm * tolUm

    const cxMin = Math.max(0, Math.floor(((xUm - tolUm) * dbu - dx0) / spanX) - 1)
    const cxMax = Math.min(gx - 1, Math.floor(((xUm + tolUm) * dbu - dx0) / spanX))
    const cyMin = Math.max(0, Math.floor(((yUm - tolUm) * dbu - dy0) / spanY) - 1)
    const cyMax = Math.min(gy - 1, Math.floor(((yUm + tolUm) * dbu - dy0) / spanY))
    if (cxMin > cxMax || cyMin > cyMax) {
      return { hit: null, missingChunks: [] }
    }

    const prefPath = (opts?.preferredPath || '').trim()
    const sep = this.index.hier_separator || '/'
    const wantKindCode = opts?.kind === 'ff' ? 1 : opts?.kind === 'lat' ? 2 : opts?.kind === 'std' ? 0 : -1
    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds

    const missingChunks: ChunkBlockMeta[] = []
    const seenMissing = new Set<string>()
    let best: {
      chunkKey: string
      chunkIndex: number
      cellIndex: number
      nodeId: number
      cx0: number
      cy0: number
      cw: number
      ch: number
      kindCode: number
      score: number
      d2: number
    } | null = null

    for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const metas = this.chunksByGridKey.get(rowBase + cx)
        if (!metas) continue
        for (let m = 0; m < metas.length; m++) {
          const meta = metas[m]
          const dec = this.chunkCache.get(meta.key)
          if (!dec) {
            if (!seenMissing.has(meta.key)) {
              seenMissing.add(meta.key)
              missingChunks.push(meta)
            }
            continue
          }
          const tree = this.treeById.get(dec.nodeId)
          const nodePath = tree?.node.path ?? '(top)'
          const pathMatch = Boolean(
            prefPath
            && nodePath !== '(top)'
            && (prefPath === nodePath || prefPath.startsWith(`${nodePath}${sep}`) || nodePath.startsWith(`${prefPath}${sep}`)),
          )
          const origX = (dx0 + dec.cx * spanX) * invDbu
          const origY = (dy0 + dec.cy * spanY) * invDbu
          const n = dec.cellCount
          const xs = dec.xs
          const ys = dec.ys
          const sids = dec.sizeIdx

          for (let i = 0; i < n; i++) {
            const cx0 = origX + xs[i] * qUm
            const dx = cx0 - xUm
            if (dx * dx > tol2) continue
            const cy0 = origY + ys[i] * qUm
            const dy = cy0 - yUm
            const d2 = dx * dx + dy * dy
            if (d2 > tol2) continue

            const rawSid = sids[i]
            const kindCode = hasKinds ? ((rawSid >> CELL_PACK_KIND_SHIFT) & 3) : 0
            const sid = hasKinds ? (rawSid & CELL_PACK_SIZE_MASK) : rawSid
            const sz = sizeTable[sid]
            if (!sz) continue
            const kindMatch = hasKinds && wantKindCode >= 0 && kindCode === wantKindCode
            const score = (pathMatch ? 2 : 0) + (kindMatch ? 1 : 0)
            if (!best || score > best.score || (score === best.score && d2 < best.d2)) {
              best = {
                chunkKey: dec.key,
                chunkIndex: dec.chunkIndex,
                cellIndex: i,
                nodeId: dec.nodeId,
                cx0,
                cy0,
                cw: sz[0] * invDbu,
                ch: sz[1] * invDbu,
                kindCode,
                score,
                d2,
              }
            }
          }
        }
      }
    }

    if (!best) return { hit: null, missingChunks }
    const tree = this.treeById.get(best.nodeId)
    const kind: CellPackCellKind = best.kindCode === 1 ? 'ff' : best.kindCode === 2 ? 'lat' : 'std'
    return {
      hit: {
        key: `${best.chunkKey}#${best.cellIndex}`,
        chunkIndex: best.chunkIndex,
        cellIndex: best.cellIndex,
        nodeId: best.nodeId,
        nodePath: tree?.node.path ?? '(top)',
        nodeName: tree?.node.name ?? '(top)',
        llx: Number(best.cx0.toFixed(4)),
        lly: Number(best.cy0.toFixed(4)),
        width: Number(best.cw.toFixed(4)),
        height: Number(best.ch.toFixed(4)),
        areaUm2: Number((best.cw * best.ch).toFixed(4)),
        kind,
        hasCellKinds: hasKinds,
        moduleCellCount: tree?.subtreeCellCount ?? 0,
        moduleAreaUm2: tree?.subtreeAreaUm2 ?? 0,
      },
      missingChunks,
    }
  }

  /** Ensure all visible chunks for `nodeIds` are decoded; returns true if all are already cached. */
  ensureVisibleChunks(chunks: ChunkBlockMeta[], onReady: () => void): boolean {
    const missing: ChunkBlockMeta[] = []
    for (const ch of chunks) {
      if (!this.chunkCache.has(ch.key)) missing.push(ch)
    }
    if (!missing.length) return true
    if ((!this.fetchMultiSlices && !this.fetchBytes) || this.disposed) return false

    const toFetch: ChunkBlockMeta[] = []
    for (const ch of missing) {
      if (!this.chunkInflight.has(ch.key)) {
        this.chunkInflight.add(ch.key)
        toFetch.push(ch)
      }
    }
    if (!toFetch.length) return false
    this.notifyPendingLoads()

    const byPart = new Map<number, ChunkBlockMeta[]>()
    for (const ch of toFetch) {
      const list = byPart.get(ch.partNo)
      if (list) list.push(ch)
      else byPart.set(ch.partNo, [ch])
    }

    const decodeChunkList = async (metas: ChunkBlockMeta[], slices: Uint8Array[]): Promise<boolean> => {
      let decodedAny = false
      const CONCURRENCY = 16
      for (let start = 0; start < metas.length; start += CONCURRENCY) {
        if (this.disposed) return decodedAny
        const batch = metas.slice(start, start + CONCURRENCY)
        await Promise.all(
          batch.map(async (ch, offsetIdx) => {
            try {
              const raw = await inflateZlib(slices[start + offsetIdx])
              if (this.disposed) return
              const n = ch.cellCount
              if (raw.byteLength === n * 6) {
                const n2 = n * 2
                let xs: Uint16Array
                let ys: Uint16Array
                let sizeIdx: Uint16Array
                if (IS_LITTLE_ENDIAN && (raw.byteOffset & 1) === 0) {
                  xs = new Uint16Array(raw.buffer, raw.byteOffset, n)
                  ys = new Uint16Array(raw.buffer, raw.byteOffset + n2, n)
                  sizeIdx = new Uint16Array(raw.buffer, raw.byteOffset + n2 * 2, n)
                } else {
                  xs = new Uint16Array(n)
                  ys = new Uint16Array(n)
                  sizeIdx = new Uint16Array(n)
                  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
                  for (let i = 0; i < n; i++) {
                    xs[i] = dv.getUint16(i * 2, true)
                    ys[i] = dv.getUint16(n2 + i * 2, true)
                    sizeIdx[i] = dv.getUint16(n2 * 2 + i * 2, true)
                  }
                }
                const decoded: DecodedChunkBlock = {
                  key: ch.key,
                  chunkIndex: ch.chunkIndex,
                  nodeId: ch.nodeId,
                  cx: ch.cx,
                  cy: ch.cy,
                  cellCount: n,
                  xs,
                  ys,
                  sizeIdx,
                  byteSize: n * 6,
                }
                this.chunkCache.set(ch.key, decoded)
                this.cachedBytes += decoded.byteSize
                decodedAny = true
              }
            } catch {
              // Skip failed chunk
            } finally {
              this.chunkInflight.delete(ch.key)
            }
          }),
        )
      }
      return decodedAny
    }

    if (this.fetchMultiSlices) {
      const sliceItems: MultiArtifactSliceItem[] = []
      const sliceMetas: ChunkBlockMeta[][] = []
      const cachedParts: [ChunkBlockMeta[], Uint8Array][] = []

      for (const [partNo, metas] of byPart) {
        const cachedBody = this.partCache.get(partNo)
        if (cachedBody) {
          cachedParts.push([metas, cachedBody])
          continue
        }
        const aid = this.partArtifactIds.get(partNo)
        if (aid) {
          sliceItems.push({
            artifactId: aid,
            slices: metas.map(ch => [CELL_PACK_HEADER_SIZE + ch.offset, ch.length] as const),
          })
          sliceMetas.push(metas)
        } else {
          for (const ch of metas) this.chunkInflight.delete(ch.key)
        }
      }

      if (cachedParts.length > 0) {
        const allCachedMetas = cachedParts.flatMap(([ms]) => ms)
        const allCachedSlices = cachedParts.flatMap(([ms, body]) => ms.map(ch => body.subarray(ch.offset, ch.offset + ch.length)))
        void decodeChunkList(allCachedMetas, allCachedSlices)
          .then(decodedAny => {
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              onReady()
            }
          })
          .finally(() => {
            for (const ch of allCachedMetas) this.chunkInflight.delete(ch.key)
            this.notifyPendingLoads()
          })
      }

      if (sliceItems.length > 0) {
        const flatMetas = sliceMetas.flat()
        void this.fetchMultiSlices(sliceItems)
          .then(async groups => {
            if (this.disposed) return
            const flatSlices: Uint8Array[] = []
            for (const g of groups) {
              for (const s of g) flatSlices.push(s)
            }
            const decodedAny = await decodeChunkList(flatMetas, flatSlices)
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              onReady()
            }
          })
          .catch(() => {
            // Clear inflight markers in finally
          })
          .finally(() => {
            for (const ch of flatMetas) this.chunkInflight.delete(ch.key)
            this.notifyPendingLoads()
          })
      } else if (cachedParts.length === 0) {
        this.notifyPendingLoads()
      }
      return false
    }

    for (const [partNo, metas] of byPart) {
      void this.loadPartBody(partNo)
        .then(async body => {
          if (this.disposed) return
          try {
            const decodedAny = await decodeChunkList(
              metas,
              metas.map(ch => body.subarray(ch.offset, ch.offset + ch.length)),
            )
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              onReady()
            }
          } finally {
            for (const ch of metas) this.chunkInflight.delete(ch.key)
            this.notifyPendingLoads()
          }
        })
        .catch(() => {
          for (const ch of metas) this.chunkInflight.delete(ch.key)
          this.notifyPendingLoads()
        })
    }
    return false
  }
}

export async function loadCellPackStore(
  summary: CellPackSummary,
  fetchBytes: FetchArtifactBytes,
  signal?: AbortSignal,
  fetchMultiSlices?: FetchMultiArtifactSlices | null,
): Promise<CellPackStore> {
  const indexBuf = await fetchBytes(summary.index_artifact_id, signal)
  const index = await decodeIndexFrame(indexBuf)
  const store = new CellPackStore(index, summary, fetchBytes, undefined, fetchMultiSlices)
  const covBlocks = index.coverage?.blocks
  if (!signal?.aborted && fetchMultiSlices && covBlocks && covBlocks.length > 0 && covBlocks.length <= 2048) {
    // Overlap L0 coverage slice load (IDB hit or 1 batched POST) with React state commit
    store.ensureCoverage(covBlocks.map(b => b[0]), () => {})
  }
  return store
}

/**
 * Build a realistic in-memory demo `CellPackStore` with standard-cell rows and exact cell bboxes
 * (never overlapping Hard Macros) so `?demo=1&page=floorplan` exercises the real EDA WebGL2 renderer.
 */
export function buildDemoCellPackStore(scene: FloorplanScene): CellPackStore {
  const dbu = 1000
  const [x0, y0, x1, y1] = scene.die_bbox
  const dieX0 = Math.round(x0 * dbu)
  const dieY0 = Math.round(y0 * dbu)
  const dieX1 = Math.max(dieX0 + dbu, Math.round(x1 * dbu))
  const dieY1 = Math.max(dieY0 + dbu, Math.round(y1 * dbu))
  const dieW = dieX1 - dieX0
  const dieH = dieY1 - dieY0
  const gx = 64
  const gy = 64
  const spanX = Math.max(1, Math.ceil(dieW / gx))
  const spanY = Math.max(1, Math.ceil(dieH / gy))
  const q = Math.max(1, Math.ceil(Math.max(spanX, spanY) / 65535))

  // Realistic standard-cell sizes (row height = 1.8 µm, widths 0.9..3.6 µm)
  const sizeTableDbu: [number, number][] = [
    [900, 1800],
    [1350, 1800],
    [1800, 1800],
    [2700, 1800],
    [3600, 1800],
  ]

  const macroBoxes = scene.macros.map(m => {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const [hl, hb, hr, ht] = m.halo_um
    return [m.llx - hl, m.lly - hb, m.llx + ow + hr, m.lly + oh + ht] as const
  })
  const overlapsMacro = (cx0: number, cy0: number, cx1: number, cy1: number) => {
    for (const [mx0, my0, mx1, my1] of macroBoxes) {
      if (cx0 < mx1 && cx1 > mx0 && cy0 < my1 && cy1 > my0) return true
    }
    return false
  }

  interface DemoSpec {
    id: number
    parent: number
    name: string
    path: string
    depth: number
    // [centerX, centerY, rx, ry, density]
    regions: [number, number, number, number, number][]
    maxCells?: number
  }
  const stepMatch = /@([a-z0-9_]+)$/i.exec(scene.fp_ver || '')
  const demoStepKey = (scene.design_stage || scene.eco_num || stepMatch?.[1] || '').toLowerCase()
  const stepDensityShift: Record<string, [number, number]> = {
    syn: [-0.14, 0.04],
    place: [-0.07, 0.06],
    cts: [0.02, -0.04],
    psyn: [0.08, -0.06],
    route: [0.11, -0.08],
    route_opt: [0.16, -0.10],
    chip_finish: [0.19, -0.11],
    eco00: [0.20, -0.10],
    eco01: [0.21, -0.09],
    eco02: [0.22, -0.08],
  }
  const [incShift, decShift] = stepDensityShift[demoStepKey] || [0, 0]
  const adj = (base: number, delta: number) => Math.max(0.18, Math.min(0.95, base + delta))

  const demoCmuName = `CMU_${(scene.design_name || 'GPU').trim().replace(/^BLK_/i, '').toUpperCase().replace(/[^A-Z0-9_]/g, '_') || 'GPU'}`
  const specs: DemoSpec[] = [
    { id: 0, parent: -1, name: 'u_alu_cluster', path: 'u_alu_cluster', depth: 1, regions: [] },
    { id: 1, parent: 0, name: 'u_mac', path: 'u_alu_cluster/u_mac', depth: 2, regions: [[600, 505, 160, 130, adj(0.72, incShift)], [500, 390, 85, 65, adj(0.55, incShift * 0.8)]] },
    { id: 2, parent: 0, name: 'u_regfile', path: 'u_alu_cluster/u_regfile', depth: 2, regions: [[745, 600, 95, 85, adj(0.65, incShift * 0.6)], [645, 395, 90, 55, adj(0.52, decShift)]] },
    { id: 3, parent: -1, name: 'u_tex', path: 'u_tex', depth: 1, regions: [] },
    { id: 4, parent: 3, name: 'u_filter', path: 'u_tex/u_filter', depth: 2, regions: [[855, 535, 62, 130, adj(0.68, incShift)]] },
    { id: 5, parent: 3, name: 'u_addr', path: 'u_tex/u_addr', depth: 2, regions: [[870, 315, 78, 52, adj(0.58, decShift * 1.1)]] },
    { id: 6, parent: -1, name: 'u_l1', path: 'u_l1', depth: 1, regions: [] },
    { id: 7, parent: 6, name: 'u_tag_ctrl', path: 'u_l1/u_tag_ctrl', depth: 2, regions: [[315, 530, 72, 105, adj(0.64, incShift * 0.5)]] },
    { id: 8, parent: 6, name: 'u_miss_q', path: 'u_l1/u_miss_q', depth: 2, regions: [[415, 690, 55, 65, adj(0.56, decShift * 1.4)]] },
    { id: 9, parent: -1, name: 'u_warp', path: 'u_warp', depth: 1, regions: [] },
    { id: 10, parent: 9, name: 'u_sched', path: 'u_warp/u_sched', depth: 2, regions: [[635, 195, 135, 48, adj(0.58, incShift * 0.7)], [805, 155, 65, 38, adj(0.48, decShift)]] },
    { id: 11, parent: -1, name: 'u_csr_if', path: 'u_csr_if', depth: 1, regions: [[292, 268, 22, 20, adj(0.52, incShift * 0.4)]], maxCells: 420 },
    { id: 12, parent: -1, name: 'u_mbist_0', path: 'u_mbist_0', depth: 1, regions: [[318, 492, 42, 56, adj(0.76, incShift * 0.4)]], maxCells: 1850 },
    { id: 13, parent: -1, name: 'u_mbist_1', path: 'u_mbist_1', depth: 1, regions: [[868, 588, 38, 60, adj(0.76, incShift * 0.4)]], maxCells: 1620 },
    { id: 14, parent: -1, name: 'u_mbist_2', path: 'u_mbist_2', depth: 1, regions: [[720, 142, 62, 36, adj(0.74, incShift * 0.4)]], maxCells: 1480 },
    { id: 15, parent: -1, name: demoCmuName, path: demoCmuName, depth: 1, regions: [] },
    { id: 16, parent: 15, name: 'u_clk_mux', path: `${demoCmuName}/u_clk_mux`, depth: 2, regions: [[432, 452, 34, 28, adj(0.76, incShift * 0.4)]], maxCells: 1250 },
    { id: 17, parent: 15, name: 'u_clk_div', path: `${demoCmuName}/u_clk_div`, depth: 2, regions: [[470, 442, 26, 26, adj(0.72, incShift * 0.4)]], maxCells: 900 },
    { id: 18, parent: 0, name: 'u_clk_gate', path: 'u_alu_cluster/u_clk_gate', depth: 2, regions: [[585, 480, 24, 22, adj(0.56, incShift * 0.3)]], maxCells: 580 },
    { id: 19, parent: 9, name: 'u_clk_ctrl', path: 'u_warp/u_clk_ctrl', depth: 2, regions: [[605, 200, 22, 18, adj(0.52, incShift * 0.3)]], maxCells: 440 },
  ]

  // Coverage raster dimensions (long side 1024)
  const rw = dieW >= dieH ? 1024 : Math.max(1, Math.round(1024 * (dieW / dieH)))
  const rh = dieW >= dieH ? Math.max(1, Math.round(1024 * (dieH / dieW))) : 1024
  const pixW = dieW / rw
  const pixH = dieH / rh
  const pixArea = pixW * pixH
  const pixelUm = Number((Math.max(pixW, pixH) / dbu).toFixed(4))

  const covMap = new Map<number, DecodedCoverageBlock>()
  const chunkMap = new Map<string, DecodedChunkBlock>()
  const covBlocksIndex: [number, number, number, number, number, number, number, number][] = []
  const chunkIndex: [number, number, number, number, number, number, number][] = []
  const nodes: CellPackNode[] = []
  let totalCells = 0
  let totalAreaUm2 = 0
  let totalFf = 0
  let totalLat = 0

  const rowH = 1.8
  let seed = 0x51a7c3d1
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }

  for (const sp of specs) {
    if (!sp.regions.length) {
      nodes.push({ id: sp.id, parent: sp.parent, name: sp.name, path: sp.path, depth: sp.depth, cell_count: 0, cell_area_um2: 0 })
      continue
    }
    const perChunk = new Map<string, { cx: number; cy: number; xs: number[]; ys: number[]; ss: number[] }>()
    const covAccum = new Float32Array(rw * rh)
    let minPx = rw
    let maxPx = -1
    let minPy = rh
    let maxPy = -1
    let nodeCells = 0
    let nodeArea = 0
    let nodeFf = 0
    let nodeLat = 0

    // Bounding box of all regions for this node
    let minX = x1
    let maxX = x0
    let minY = y1
    let maxY = y0
    for (const [bx, by, rx, ry] of sp.regions) {
      minX = Math.min(minX, Math.max(x0 + 2, bx - rx * 1.4))
      maxX = Math.max(maxX, Math.min(x1 - 2, bx + rx * 1.4))
      minY = Math.min(minY, Math.max(y0 + 2, by - ry * 1.4))
      maxY = Math.max(maxY, Math.min(y1 - 2, by + ry * 1.4))
    }

    const rowStart = Math.floor((minY - y0) / rowH)
    const rowEnd = Math.ceil((maxY - y0) / rowH)
    const limit = sp.maxCells ?? 40000

    outer: for (let r = rowStart; r <= rowEnd; r++) {
      const cyUm = y0 + r * rowH
      if (cyUm < y0 || cyUm + rowH > y1) continue
      let cxUm = minX + nextRand() * 1.35
      while (cxUm < maxX) {
        const sid = Math.floor(nextRand() * sizeTableDbu.length)
        const wUm = sizeTableDbu[sid][0] / dbu
        const hUm = sizeTableDbu[sid][1] / dbu
        const midX = cxUm + wUm * 0.5
        const midY = cyUm + hUm * 0.5
        let prob = 0
        for (const [bx, by, rx, ry, dens] of sp.regions) {
          const d2 = ((midX - bx) / rx) ** 2 + ((midY - by) / ry) ** 2
          if (d2 < 2.2) prob = Math.max(prob, dens * Math.exp(-d2 * 0.9))
        }
        if (prob > 0.08 && nextRand() < prob && !overlapsMacro(cxUm, cyUm, cxUm + wUm, cyUm + hUm)) {
          const ix = Math.round(cxUm * dbu)
          const iy = Math.round(cyUm * dbu)
          const cx = Math.max(0, Math.min(gx - 1, Math.floor((ix - dieX0) / spanX)))
          const cy = Math.max(0, Math.min(gy - 1, Math.floor((iy - dieY0) / spanY)))
          const xq = Math.max(0, Math.min(65535, Math.round((ix - dieX0 - cx * spanX) / q)))
          const yq = Math.max(0, Math.min(65535, Math.round((iy - dieY0 - cy * spanY) / q)))
          const ckey = `${cx}:${cy}`
          let bucket = perChunk.get(ckey)
          if (!bucket) {
            bucket = { cx, cy, xs: [], ys: [], ss: [] }
            perChunk.set(ckey, bucket)
          }
          const kindRand = nextRand()
          const cellKindCode = kindRand < 0.16 ? 1 : kindRand < 0.195 ? 2 : 0
          if (cellKindCode === 1) nodeFf++
          else if (cellKindCode === 2) nodeLat++
          bucket.xs.push(xq)
          bucket.ys.push(yq)
          bucket.ss.push((cellKindCode << CELL_PACK_KIND_SHIFT) | (sid & CELL_PACK_SIZE_MASK))

          // Accumulate exact overlap into L0 coverage raster
          const lx = ix - dieX0
          const ly = iy - dieY0
          const rxDbu = lx + sizeTableDbu[sid][0]
          const tyDbu = ly + sizeTableDbu[sid][1]
          const px0 = Math.max(0, Math.min(rw - 1, Math.floor(lx / pixW)))
          const px1 = Math.max(0, Math.min(rw - 1, Math.floor(rxDbu / pixW)))
          const py0 = Math.max(0, Math.min(rh - 1, Math.floor(ly / pixH)))
          const py1 = Math.max(0, Math.min(rh - 1, Math.floor(tyDbu / pixH)))
          for (let py = py0; py <= py1; py++) {
            const oy = Math.min(tyDbu, (py + 1) * pixH) - Math.max(ly, py * pixH)
            if (oy <= 0) continue
            for (let px = px0; px <= px1; px++) {
              const ox = Math.min(rxDbu, (px + 1) * pixW) - Math.max(lx, px * pixW)
              if (ox > 0) covAccum[py * rw + px] += (ox * oy) / pixArea
            }
          }
          if (px0 < minPx) minPx = px0
          if (px1 > maxPx) maxPx = px1
          if (py0 < minPy) minPy = py0
          if (py1 > maxPy) maxPy = py1

          nodeCells++
          nodeArea += wUm * hUm
          cxUm += wUm + 0.15
          if (nodeCells >= limit) break outer
        } else {
          cxUm += 1.8
        }
      }
    }

    nodes.push({
      id: sp.id,
      parent: sp.parent,
      name: sp.name,
      path: sp.path,
      depth: sp.depth,
      cell_count: nodeCells,
      cell_area_um2: Number(nodeArea.toFixed(2)),
      ff_count: nodeFf,
      lat_count: nodeLat,
    })
    totalCells += nodeCells
    totalAreaUm2 += nodeArea
    totalFf += nodeFf
    totalLat += nodeLat

    if (maxPx >= minPx && maxPy >= minPy) {
      const bw = maxPx - minPx + 1
      const bh = maxPy - minPy + 1
      const u8 = new Uint8Array(bw * bh)
      for (let py = minPy; py <= maxPy; py++) {
        const dstRow = (py - minPy) * bw
        const srcRow = py * rw
        for (let px = minPx; px <= maxPx; px++) {
          const val = covAccum[srcRow + px]
          if (val > 0) u8[dstRow + (px - minPx)] = Math.min(255, Math.max(1, Math.round(val * 255)))
        }
      }
      covMap.set(sp.id, { nodeId: sp.id, bx: minPx, by: minPy, bw, bh, data: u8 })
      covBlocksIndex.push([sp.id, 0, 0, 1, minPx, minPy, bw, bh])
    }

    let fakeOff = 1
    for (const bucket of perChunk.values()) {
      const n = bucket.xs.length
      if (!n) continue
      const key = `${sp.id}:${bucket.cx}:${bucket.cy}:${fakeOff}`
      const cIdx = chunkIndex.length
      chunkMap.set(key, {
        key,
        chunkIndex: cIdx,
        nodeId: sp.id,
        cx: bucket.cx,
        cy: bucket.cy,
        cellCount: n,
        xs: Uint16Array.from(bucket.xs),
        ys: Uint16Array.from(bucket.ys),
        sizeIdx: Uint16Array.from(bucket.ss),
        byteSize: n * 6,
      })
      chunkIndex.push([sp.id, bucket.cx, bucket.cy, 0, fakeOff, 1, n])
      fakeOff++
    }
  }

  const index: CellPackIndex = {
    format: 'design-atlas.fp-cells',
    format_version: 2,
    pack_id: `demo-${scene.design_name}-${scene.fp_ver}`,
    fp_ver: scene.fp_ver,
    design_name: scene.design_name,
    dbu,
    die_bbox_dbu: [dieX0, dieY0, dieX1, dieY1],
    chunk_grid: [gx, gy],
    chunk_span_dbu: [spanX, spanY],
    pos_quantum_dbu: q,
    hier_separator: '/',
    hier_depth: 2,
    size_table_dbu: sizeTableDbu,
    nodes,
    coverage: {
      raster: [rw, rh],
      pixel_um: pixelUm,
      blocks: covBlocksIndex,
    },
    chunks: chunkIndex,
    parts: [{ part_no: 0, sha256: '0'.repeat(64), byte_length: 1024 }],
    totals: {
      cell_count: totalCells,
      cell_area_um2: Number(totalAreaUm2.toFixed(2)),
      uncompressed_bytes: totalCells * 6,
      ff_count: totalFf,
      lat_count: totalLat,
    },
  }
  return new CellPackStore(index, null, null, { coverage: covMap, chunks: chunkMap })
}
