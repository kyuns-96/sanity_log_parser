/**
 * Client-side loader, zlib decompressor (`DecompressionStream('deflate')`),
 * hierarchy tree builder, and LRU cache for `DAFPCELL` v1 std-cell packs.
 */

import {
  decodeDafpJsonIndex,
  inflateZlib,
  PartBodyCache,
  readLeU16Array,
  startPartPrefetch,
  type PartPrefetchHandle,
} from './binaryPackCommon'
import type { CellPackSummary } from './floorplanApi'
import type { FetchMultiArtifactSlices } from './packSliceClient'

export { inflateZlib }

export const CELL_PACK_MAGIC = 'DAFPCELL'
export const CELL_PACK_HEADER_SIZE = 16
export const CELL_PACK_SIZE_MASK = 0x3fff
export const CELL_PACK_KIND_SHIFT = 14
export const CELL_PACK_VT_MASK = 0x0f
export const CELL_PACK_DRIVE_SHIFT = 4
export const CELL_PACK_DRIVE_MASK = 0x07
export const CELL_PACK_CLOCK_BIT = 0x80
export const CELL_SCOPE_BIT_COMB = 1
export const CELL_SCOPE_BIT_FF = 2
export const CELL_SCOPE_BIT_LAT = 4
export const CELL_SCOPE_BIT_CLK = 8
export const CELL_SCOPE_MASK_ALL = 15

export function cellMatchesScopeMask(kindCode: number, rawAttr: number | undefined, scopeMask: number): boolean {
  const mask = scopeMask & CELL_SCOPE_MASK_ALL
  if (mask === CELL_SCOPE_MASK_ALL) return true
  if (kindCode === 1) return (mask & CELL_SCOPE_BIT_FF) !== 0
  if (kindCode === 2) return (mask & CELL_SCOPE_BIT_LAT) !== 0
  if (rawAttr !== undefined && (rawAttr & CELL_PACK_CLOCK_BIT) !== 0) {
    return (mask & CELL_SCOPE_BIT_CLK) !== 0
  }
  return (mask & CELL_SCOPE_BIT_COMB) !== 0
}

export type CellPackKindChannelName = 'comb' | 'ff' | 'lat' | 'clk'

export interface CellPackKindRasterIndex {
  raster: [number, number]
  pixel_um: number
  channels: CellPackKindChannelName[]
  blocks: [number, number, number, number, number, number, number, number][]
}

export interface KindRasterBlockMeta {
  channelIdx: number
  channel: CellPackKindChannelName
  partNo: number
  offset: number
  length: number
  bx: number
  by: number
  bw: number
  bh: number
}

export interface DecodedKindRasterBlock {
  channelIdx: number
  channel: CellPackKindChannelName
  bx: number
  by: number
  bw: number
  bh: number
  data: Uint8Array
}

export type CellPackKindVtChannelName =
  | 'comb_lvt' | 'comb_lvt_llp' | 'comb_rvt' | 'comb_rvt_llp' | 'comb_hvt' | 'comb_hvt_llp' | 'comb_slvt' | 'comb_slvt_llp' | 'comb_other'
  | 'ff_lvt' | 'ff_lvt_llp' | 'ff_rvt' | 'ff_rvt_llp' | 'ff_hvt' | 'ff_hvt_llp' | 'ff_slvt' | 'ff_slvt_llp' | 'ff_other'

export interface CellPackKindVtRasterIndex {
  raster: [number, number]
  pixel_um: number
  channels: CellPackKindVtChannelName[]
  blocks: [number, number, number, number, number, number, number, number][]
}

export interface KindVtRasterBlockMeta {
  channelIdx: number
  channel: CellPackKindVtChannelName
  partNo: number
  offset: number
  length: number
  bx: number
  by: number
  bw: number
  bh: number
}

export interface DecodedKindVtRasterBlock {
  channelIdx: number
  channel: CellPackKindVtChannelName
  bx: number
  by: number
  bw: number
  bh: number
  data: Uint8Array
}

export type CellPackKindDriveChannelName =
  | 'comb_sub1x' | 'comb_d1_d3' | 'comb_d4_d7' | 'comb_d8_plus' | 'comb_other'
  | 'ff_sub1x' | 'ff_d1_d3' | 'ff_d4_d7' | 'ff_d8_plus' | 'ff_other'

export interface CellPackKindDriveRasterIndex {
  raster: [number, number]
  pixel_um: number
  channels: CellPackKindDriveChannelName[]
  blocks: [number, number, number, number, number, number, number, number][]
}

export interface KindDriveRasterBlockMeta {
  channelIdx: number
  channel: CellPackKindDriveChannelName
  partNo: number
  offset: number
  length: number
  bx: number
  by: number
  bw: number
  bh: number
}

export interface DecodedKindDriveRasterBlock {
  channelIdx: number
  channel: CellPackKindDriveChannelName
  bx: number
  by: number
  bw: number
  bh: number
  data: Uint8Array
}

export type CellPackDriveChannelName =
  | 'sub1x'
  | 'd1_d3'
  | 'd4_d7'
  | 'd8_plus'
  | 'clk_d4_d7'
  | 'clk_d8_plus'
  | 'clk_other'
  | 'other'

export interface CellPackDriveRasterIndex {
  raster: [number, number]
  pixel_um: number
  channels: CellPackDriveChannelName[]
  // [channel_idx, part_no, offset, length, bx, by, bw, bh]
  blocks: [number, number, number, number, number, number, number, number][]
}

export interface DriveRasterBlockMeta {
  channelIdx: number
  channel: CellPackDriveChannelName
  partNo: number
  offset: number
  length: number
  bx: number
  by: number
  bw: number
  bh: number
}

export interface DecodedDriveRasterBlock {
  channelIdx: number
  channel: CellPackDriveChannelName
  bx: number
  by: number
  bw: number
  bh: number
  data: Uint8Array
}

export type CellPackVtChannelName =
  | 'lvt'
  | 'lvt_llp'
  | 'rvt'
  | 'rvt_llp'
  | 'hvt'
  | 'hvt_llp'
  | 'slvt'
  | 'slvt_llp'
  | 'other'

export interface CellPackVtRasterIndex {
  raster: [number, number]
  pixel_um: number
  channels: CellPackVtChannelName[]
  // [channel_idx, part_no, offset, length, bx, by, bw, bh]
  blocks: [number, number, number, number, number, number, number, number][]
}

export interface VtRasterBlockMeta {
  channelIdx: number
  channel: CellPackVtChannelName
  partNo: number
  offset: number
  length: number
  bx: number
  by: number
  bw: number
  bh: number
}

export interface DecodedVtRasterBlock {
  channelIdx: number
  channel: CellPackVtChannelName
  bx: number
  by: number
  bw: number
  bh: number
  data: Uint8Array
}

export function decodeCellVtCode(attr: number): number {
  return attr & CELL_PACK_VT_MASK
}

export function decodeCellDriveCode(attr: number): number {
  return (attr >> CELL_PACK_DRIVE_SHIFT) & CELL_PACK_DRIVE_MASK
}

export function decodeCellIsClock(attr: number): boolean {
  return (attr & CELL_PACK_CLOCK_BIT) !== 0
}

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
  ff_area_um2?: number
  lat_area_um2?: number
  clk_count?: number
  clk_area_um2?: number
}

export interface CellPackPartRef {
  part_no: number
  sha256: string
  byte_length: number
}

export interface CellPackIndex {
  format: 'design-atlas.fp-cells'
  format_version: 1 | 2 | 3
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
  vt_raster?: CellPackVtRasterIndex | null
  drive_raster?: CellPackDriveRasterIndex | null
  kind_raster?: CellPackKindRasterIndex | null
  kind_vt_raster?: CellPackKindVtRasterIndex | null
  kind_drive_raster?: CellPackKindDriveRasterIndex | null
  // [node_id, cx, cy, part_no, offset, length, cell_count]
  chunks: [number, number, number, number, number, number, number][]
  parts: CellPackPartRef[]
  totals: {
    cell_count: number
    cell_area_um2: number
    uncompressed_bytes: number
    ff_count?: number
    lat_count?: number
    ff_area_um2?: number
    lat_area_um2?: number
    clk_count?: number
    clk_area_um2?: number
  }
}

export interface CellTreeNode {
  node: CellPackNode
  children: CellTreeNode[]
  subtreeCellCount: number
  subtreeAreaUm2: number
  subtreeFfCount: number
  subtreeLatCount: number
  subtreeClkCount: number
  subtreeFfAreaUm2: number
  subtreeLatAreaUm2: number
  subtreeClkAreaUm2: number
  subtreeCombAreaUm2: number
  hasSubtreeKindAreas: boolean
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
  /** Per-cell `u8 attr` array for `DAFPCELL` v3+ (`low 4b = vt_code`, `high 4b = drive_code`), else `null`. */
  attrs: Uint8Array | null
  byteSize: number
}

export type FetchArtifactBytes = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>

const MAX_CACHE_BYTES = 384 * 1024 * 1024 // 384 MiB client LRU cap (well under 512 MB target)

const CELL_PACK_FRAME_SPEC = {
  magic: CELL_PACK_MAGIC,
  label: 'Cell pack',
  allowedVersions: [1, 2, 3],
} as const

export const MAX_MULTI_SELECT_CELLS = 250_000

function round4(v: number): number {
  return Math.round(v * 1e4) * 1e-4
}

interface ChunkSpatialIndex {
  minX: number
  minY: number
  maxX: number
  maxY: number
  maxW: number
  maxH: number
  gridDim: number
  invStepX: number
  invStepY: number
  offsets: Int32Array | null
  indices: Uint32Array | null
}

export function decodeIndexFrame(buf: ArrayBuffer): Promise<CellPackIndex> {
  return decodeDafpJsonIndex<CellPackIndex>(buf, CELL_PACK_FRAME_SPEC)
}

export function buildCellTree(nodes: CellPackNode[]): {
  roots: CellTreeNode[]
  byId: Map<number, CellTreeNode>
  byPath: Map<string, CellTreeNode>
} {
  const byId = new Map<number, CellTreeNode>()
  const byPath = new Map<string, CellTreeNode>()
  for (const node of nodes) {
    const hasKindArea =
      node.ff_area_um2 !== undefined
      || node.lat_area_um2 !== undefined
      || node.clk_area_um2 !== undefined
    const ffA = node.ff_area_um2 ?? 0
    const latA = node.lat_area_um2 ?? 0
    const clkA = node.clk_area_um2 ?? 0
    const entry: CellTreeNode = {
      node,
      children: [],
      subtreeCellCount: node.cell_count,
      subtreeAreaUm2: node.cell_area_um2,
      subtreeFfCount: node.ff_count ?? 0,
      subtreeLatCount: node.lat_count ?? 0,
      subtreeClkCount: node.clk_count ?? 0,
      subtreeFfAreaUm2: ffA,
      subtreeLatAreaUm2: latA,
      subtreeClkAreaUm2: clkA,
      subtreeCombAreaUm2: hasKindArea ? Math.max(0, node.cell_area_um2 - ffA - latA - clkA) : 0,
      hasSubtreeKindAreas: hasKindArea,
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
    let clks = t.node.clk_count ?? 0
    let ffA = t.node.ff_area_um2 ?? 0
    let latA = t.node.lat_area_um2 ?? 0
    let clkA = t.node.clk_area_um2 ?? 0
    let hasKindA = t.hasSubtreeKindAreas
    const desc: number[] = [t.node.id]
    for (const ch of t.children) {
      rollup(ch)
      cells += ch.subtreeCellCount
      area += ch.subtreeAreaUm2
      ffs += ch.subtreeFfCount
      lats += ch.subtreeLatCount
      clks += ch.subtreeClkCount
      ffA += ch.subtreeFfAreaUm2
      latA += ch.subtreeLatAreaUm2
      clkA += ch.subtreeClkAreaUm2
      if (ch.hasSubtreeKindAreas) hasKindA = true
      for (const id of ch.descendantIds) desc.push(id)
    }
    t.children.sort((a, b) => b.subtreeAreaUm2 - a.subtreeAreaUm2 || a.node.name.localeCompare(b.node.name))
    t.subtreeCellCount = cells
    t.subtreeAreaUm2 = area
    t.subtreeFfCount = ffs
    t.subtreeLatCount = lats
    t.subtreeClkCount = clks
    t.subtreeFfAreaUm2 = ffA
    t.subtreeLatAreaUm2 = latA
    t.subtreeClkAreaUm2 = clkA
    t.subtreeCombAreaUm2 = hasKindA ? Math.max(0, area - ffA - latA - clkA) : 0
    t.hasSubtreeKindAreas = hasKindA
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
  vtCode?: number
  driveCode?: number
  isClock?: boolean
  moduleCellCount: number
  moduleAreaUm2: number
}

export function computeTypicalCellHeightUm(
  sizeTableDbu: readonly [number, number][],
  dbu: number,
): number {
  if (!sizeTableDbu.length || !(dbu > 0)) return 1.5
  const heights: number[] = []
  for (let i = 0; i < sizeTableDbu.length; i++) {
    const h = sizeTableDbu[i][1]
    if (h > 0) heights.push(h)
  }
  if (!heights.length) return 1.5
  heights.sort((a, b) => a - b)
  const medianDbu = heights[(heights.length - 1) >> 1]
  return Math.max(0.05, medianDbu / dbu)
}

export class CellPackStore {
  readonly index: CellPackIndex
  readonly hasCellKinds: boolean
  readonly hasCellAttrs: boolean
  readonly hasVtRaster: boolean
  readonly hasDriveRaster: boolean
  readonly hasKindRaster: boolean
  readonly hasKindVtRaster: boolean
  readonly hasKindDriveRaster: boolean
  readonly avgCellHeightUm: number
  readonly maxCellWidthUm: number
  readonly maxCellHeightUm: number
  readonly treeRoots: CellTreeNode[]
  readonly treeById: Map<number, CellTreeNode>
  readonly treeByPath: Map<string, CellTreeNode>
  readonly coverageMetaByNode = new Map<number, CovBlockMeta>()
  readonly vtRasterMetaByChannel = new Map<CellPackVtChannelName, VtRasterBlockMeta>()
  readonly driveRasterMetaByChannel = new Map<CellPackDriveChannelName, DriveRasterBlockMeta>()
  readonly kindRasterMetaByChannel = new Map<CellPackKindChannelName, KindRasterBlockMeta>()
  readonly kindVtRasterMetaByChannel = new Map<CellPackKindVtChannelName, KindVtRasterBlockMeta>()
  readonly kindDriveRasterMetaByChannel = new Map<CellPackKindDriveChannelName, KindDriveRasterBlockMeta>()
  readonly chunksMetaByNode = new Map<number, ChunkBlockMeta[]>()
  readonly chunksMetaByIndex: ChunkBlockMeta[] = []
  readonly partArtifactIds: Map<number, string>
  private readonly chunksByGridKey = new Map<number, ChunkBlockMeta[]>()
  private readonly anchorByPath = new Map<string, PathPlacementAnchor>()

  private readonly covCache = new Map<number, DecodedCoverageBlock>()
  private readonly covInflight = new Set<number>()
  private _coverageRev = 0
  private loadedMetaCovCount = 0
  private readonly nodeIdSetCache = new WeakMap<readonly number[], ReadonlySet<number>>()
  private readonly vtRasterCache = new Map<CellPackVtChannelName, DecodedVtRasterBlock>()
  private readonly vtRasterInflight = new Set<CellPackVtChannelName>()
  private readonly driveRasterCache = new Map<CellPackDriveChannelName, DecodedDriveRasterBlock>()
  private readonly driveRasterInflight = new Set<CellPackDriveChannelName>()
  private readonly kindRasterCache = new Map<CellPackKindChannelName, DecodedKindRasterBlock>()
  private readonly kindRasterInflight = new Set<CellPackKindChannelName>()
  private readonly kindVtRasterCache = new Map<CellPackKindVtChannelName, DecodedKindVtRasterBlock>()
  private readonly kindVtRasterInflight = new Set<CellPackKindVtChannelName>()
  private readonly kindDriveRasterCache = new Map<CellPackKindDriveChannelName, DecodedKindDriveRasterBlock>()
  private readonly kindDriveRasterInflight = new Set<CellPackKindDriveChannelName>()
  private readonly chunkCache = new Map<string, DecodedChunkBlock>()
  private readonly chunkInflight = new Set<string>()
  private readonly chunkSpatialCache = new WeakMap<DecodedChunkBlock, ChunkSpatialIndex>()
  private _chunkDecodeRev = 0
  private readonly parts: PartBodyCache
  private readonly pendingListeners = new Set<(pending: boolean) => void>()
  private lastNotifiedPending = false
  private disposed = false

  constructor(
    index: CellPackIndex,
    summary: CellPackSummary | null,
    fetchBytes: FetchArtifactBytes | null,
    preloaded?: {
      coverage?: Map<number, DecodedCoverageBlock>
      vtRaster?: Map<CellPackVtChannelName, DecodedVtRasterBlock>
      driveRaster?: Map<CellPackDriveChannelName, DecodedDriveRasterBlock>
      chunks?: Map<string, DecodedChunkBlock>
    },
    fetchMultiSlices?: FetchMultiArtifactSlices | null,
    prefetchedParts?: PartPrefetchHandle | null,
  ) {
    this.index = index
    this.hasCellKinds = index.format_version >= 2
    this.hasCellAttrs = index.format_version >= 3
    this.hasVtRaster = Boolean(index.vt_raster && index.vt_raster.channels.length > 0 && index.vt_raster.blocks.length > 0)
    this.hasDriveRaster = Boolean(index.drive_raster && index.drive_raster.channels.length > 0 && index.drive_raster.blocks.length > 0)
    this.hasKindRaster = Boolean(index.kind_raster && index.kind_raster.channels.length > 0 && index.kind_raster.blocks.length > 0)
    this.hasKindVtRaster = Boolean(index.kind_vt_raster && index.kind_vt_raster.channels.length > 0 && index.kind_vt_raster.blocks.length > 0)
    this.hasKindDriveRaster = Boolean(index.kind_drive_raster && index.kind_drive_raster.channels.length > 0 && index.kind_drive_raster.blocks.length > 0)
    const sizes = index.size_table_dbu
    this.avgCellHeightUm = computeTypicalCellHeightUm(sizes, index.dbu)
    let maxW = 0
    let maxH = 0
    for (let i = 0; i < sizes.length; i++) {
      const [w, h] = sizes[i]
      if (w > maxW) maxW = w
      if (h > maxH) maxH = h
    }
    this.maxCellWidthUm = maxW > 0 && index.dbu > 0 ? maxW / index.dbu : this.avgCellHeightUm
    this.maxCellHeightUm = maxH > 0 && index.dbu > 0 ? maxH / index.dbu : this.avgCellHeightUm
    this.parts = new PartBodyCache({
      frameSpec: CELL_PACK_FRAME_SPEC,
      fetchBytes,
      fetchMultiSlices,
      maxCacheBytes: MAX_CACHE_BYTES,
      headerSize: CELL_PACK_HEADER_SIZE,
      primaryCache: this.chunkCache,
      onPendingChange: () => this.notifyPendingLoads(),
    })
    this.partArtifactIds = this.parts.partArtifactIds
    this.parts.addParts(summary?.parts)
    if (prefetchedParts) {
      this.parts.adoptPrefetched(prefetchedParts)
    }
    const built = buildCellTree(index.nodes)
    this.treeRoots = built.roots
    this.treeById = built.byId
    this.treeByPath = built.byPath

    for (const blk of index.coverage.blocks) {
      const [nodeId, partNo, offset, length, bx, by, bw, bh] = blk
      this.coverageMetaByNode.set(nodeId, { nodeId, partNo, offset, length, bx, by, bw, bh })
    }
    if (index.vt_raster) {
      const chs = index.vt_raster.channels
      for (const blk of index.vt_raster.blocks) {
        const [channelIdx, partNo, offset, length, bx, by, bw, bh] = blk
        const channel = chs[channelIdx]
        if (!channel) continue
        this.vtRasterMetaByChannel.set(channel, { channelIdx, channel, partNo, offset, length, bx, by, bw, bh })
      }
    }
    if (index.drive_raster) {
      const chs = index.drive_raster.channels
      for (const blk of index.drive_raster.blocks) {
        const [channelIdx, partNo, offset, length, bx, by, bw, bh] = blk
        const channel = chs[channelIdx]
        if (!channel) continue
        this.driveRasterMetaByChannel.set(channel, { channelIdx, channel, partNo, offset, length, bx, by, bw, bh })
      }
    }
    if (index.kind_raster) {
      const chs = index.kind_raster.channels
      for (const blk of index.kind_raster.blocks) {
        const [channelIdx, partNo, offset, length, bx, by, bw, bh] = blk
        const channel = chs[channelIdx]
        if (!channel) continue
        this.kindRasterMetaByChannel.set(channel, { channelIdx, channel, partNo, offset, length, bx, by, bw, bh })
      }
    }
    if (index.kind_vt_raster) {
      const chs = index.kind_vt_raster.channels
      for (const blk of index.kind_vt_raster.blocks) {
        const [channelIdx, partNo, offset, length, bx, by, bw, bh] = blk
        const channel = chs[channelIdx]
        if (!channel) continue
        this.kindVtRasterMetaByChannel.set(channel, { channelIdx, channel, partNo, offset, length, bx, by, bw, bh })
      }
    }
    if (index.kind_drive_raster) {
      const chs = index.kind_drive_raster.channels
      for (const blk of index.kind_drive_raster.blocks) {
        const [channelIdx, partNo, offset, length, bx, by, bw, bh] = blk
        const channel = chs[channelIdx]
        if (!channel) continue
        this.kindDriveRasterMetaByChannel.set(channel, { channelIdx, channel, partNo, offset, length, bx, by, bw, bh })
      }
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
      const list = this.chunksMetaByNode.get(nodeId)
      if (list) list.push(meta)
      else this.chunksMetaByNode.set(nodeId, [meta])
      const gKey = cy * gx + cx
      const gList = this.chunksByGridKey.get(gKey)
      if (gList) gList.push(meta)
      else this.chunksByGridKey.set(gKey, [meta])
    }
    if (preloaded?.coverage) {
      for (const [k, v] of preloaded.coverage) {
        if (this.coverageMetaByNode.has(k) && !this.covCache.has(k)) this.loadedMetaCovCount += 1
        this.covCache.set(k, v)
      }
      if (preloaded.coverage.size > 0) this._coverageRev += 1
    }
    if (preloaded?.vtRaster) {
      for (const [k, v] of preloaded.vtRaster) this.vtRasterCache.set(k, v)
    }
    if (preloaded?.driveRaster) {
      for (const [k, v] of preloaded.driveRaster) this.driveRasterCache.set(k, v)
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

  private covReadyListeners = new Set<() => void>()
  private chunkReadyListeners = new Set<() => void>()
  private vtRasterReadyListeners = new Set<() => void>()
  private driveRasterReadyListeners = new Set<() => void>()
  private kindRasterReadyListeners = new Set<() => void>()
  private kindVtRasterReadyListeners = new Set<() => void>()
  private kindDriveRasterReadyListeners = new Set<() => void>()

  private notifyCovReady(): void {
    if (!this.covReadyListeners.size) return
    const list = Array.from(this.covReadyListeners)
    this.covReadyListeners.clear()
    for (const cb of list) cb()
  }

  private notifyChunkReady(): void {
    if (!this.chunkReadyListeners.size) return
    const list = Array.from(this.chunkReadyListeners)
    this.chunkReadyListeners.clear()
    for (const cb of list) cb()
  }

  private notifyVtRasterReady(): void {
    if (!this.vtRasterReadyListeners.size) return
    const list = Array.from(this.vtRasterReadyListeners)
    this.vtRasterReadyListeners.clear()
    for (const cb of list) cb()
  }

  private notifyDriveRasterReady(): void {
    if (!this.driveRasterReadyListeners.size) return
    const list = Array.from(this.driveRasterReadyListeners)
    this.driveRasterReadyListeners.clear()
    for (const cb of list) cb()
  }

  private notifyKindRasterReady(): void {
    if (!this.kindRasterReadyListeners.size) return
    const list = Array.from(this.kindRasterReadyListeners)
    this.kindRasterReadyListeners.clear()
    for (const cb of list) cb()
  }

  private notifyKindVtRasterReady(): void {
    if (!this.kindVtRasterReadyListeners.size) return
    const list = Array.from(this.kindVtRasterReadyListeners)
    this.kindVtRasterReadyListeners.clear()
    for (const cb of list) cb()
  }

  private notifyKindDriveRasterReady(): void {
    if (!this.kindDriveRasterReadyListeners.size) return
    const list = Array.from(this.kindDriveRasterReadyListeners)
    this.kindDriveRasterReadyListeners.clear()
    for (const cb of list) cb()
  }

  dispose(): void {
    this.disposed = true
    this.parts.dispose()
    this.covCache.clear()
    this.covInflight.clear()
    this.loadedMetaCovCount = 0
    this.covReadyListeners.clear()
    this.chunkReadyListeners.clear()
    this.vtRasterCache.clear()
    this.vtRasterInflight.clear()
    this.vtRasterReadyListeners.clear()
    this.driveRasterCache.clear()
    this.driveRasterInflight.clear()
    this.driveRasterReadyListeners.clear()
    this.kindRasterCache.clear()
    this.kindRasterInflight.clear()
    this.kindRasterReadyListeners.clear()
    this.kindVtRasterCache.clear()
    this.kindVtRasterInflight.clear()
    this.kindVtRasterReadyListeners.clear()
    this.kindDriveRasterCache.clear()
    this.kindDriveRasterInflight.clear()
    this.kindDriveRasterReadyListeners.clear()
    this.chunkCache.clear()
    this.chunkInflight.clear()
    this.notifyPendingLoads()
    this.pendingListeners.clear()
  }

  get hasPendingLoads(): boolean {
    return (
      this.parts.hasPendingParts
      || this.covInflight.size > 0
      || this.vtRasterInflight.size > 0
      || this.driveRasterInflight.size > 0
      || this.kindRasterInflight.size > 0
      || this.kindVtRasterInflight.size > 0
      || this.kindDriveRasterInflight.size > 0
      || this.chunkInflight.size > 0
    )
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
    // Guarantee any deferred renderer waiting for streaming settlement gets a final wakeup
    if (!pending && !this.disposed) {
      this.notifyChunkReady()
    }
  }

  /** Register a one-shot callback invoked when the next chunk batch finishes decoding or streaming settles. */
  registerChunkReadyListener(onReady: () => void): void {
    if (!this.disposed) this.chunkReadyListeners.add(onReady)
  }

  descendantIdsForPath(path: string): number[] {
    const hit = this.treeByPath.get(path)
    return hit ? hit.descendantIds : []
  }

  /**
   * Resolve the deepest ancestor node in `cell_pack` covering a deep-hierarchy `path`
   * (e.g. `u_cpu/u_core0/u_alu/u_mul` -> `u_cpu/u_core0`'s descendant IDs).
   * Used to narrow exact-box cell lookups when rendering deep modules from `cell_name_pack`.
   */
  findDeepestAncestorNodeIds(path: string): number[] | null {
    const sep = this.index.hier_separator || '/'
    let probe = path.trim()
    while (probe) {
      const hit = this.treeByPath.get(probe)
      if (hit) return hit.descendantIds
      const cut = probe.lastIndexOf(sep)
      if (cut <= 0) break
      probe = probe.slice(0, cut)
    }
    const top = this.treeByPath.get('(top)')
    return top ? top.descendantIds : null
  }

  /**
   * Zero-allocation O(1) lookup of an exact individual std-cell rect `(llx, lly, w, h)` in
   * already-decoded `cell_pack` chunks matching quantized DEF origin `(xUm, yUm)` within `tolUm`.
   * Writes `[llx, lly, w, h]` into `outRect` and returns `true` on match.
   */
  findCellBoxNearOrigin(
    xUm: number,
    yUm: number,
    tolUm: number,
    kindCode: number,
    outRect: Float64Array,
    allowedNodes?: ReadonlySet<number> | null,
  ): boolean {
    const [dx0, dy0] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx, gy] = this.index.chunk_grid
    const dbu = this.index.dbu
    const invDbu = 1 / dbu
    const qUm = this.index.pos_quantum_dbu * invDbu

    const cx = Math.max(0, Math.min(gx - 1, Math.floor((xUm * dbu - dx0) / spanX)))
    const cy = Math.max(0, Math.min(gy - 1, Math.floor((yUm * dbu - dy0) / spanY)))
    const metas = this.chunksByGridKey.get(cy * gx + cx)
    if (!metas || !metas.length) return false

    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const tol2 = tolUm * tolUm
    let bestD2 = tol2 + 1e-9
    let bestKindMatch = -1
    let found = false

    for (let m = 0; m < metas.length; m++) {
      const meta = metas[m]
      if (allowedNodes && !allowedNodes.has(meta.nodeId)) continue
      const dec = this.chunkCache.get(meta.key)
      if (!dec) continue
      const sp = this.getChunkSpatialIndex(dec)
      if (
        sp.maxX < sp.minX
        || xUm < sp.minX - tolUm
        || xUm > sp.maxX + tolUm
        || yUm < sp.minY - tolUm
        || yUm > sp.maxY + tolUm
      ) {
        continue
      }
      const origX = (dx0 + dec.cx * spanX) * invDbu
      const origY = (dy0 + dec.cy * spanY) * invDbu
      const xs = dec.xs
      const ys = dec.ys
      const sids = dec.sizeIdx

      const checkIdx = (i: number) => {
        const cx0 = origX + xs[i] * qUm
        const dx = cx0 - xUm
        if (dx > tolUm || dx < -tolUm) return
        const cy0 = origY + ys[i] * qUm
        const dy = cy0 - yUm
        if (dy > tolUm || dy < -tolUm) return
        const d2 = dx * dx + dy * dy
        if (d2 > tol2) return
        const rawSid = sids[i]
        const kc = hasKinds ? ((rawSid >> CELL_PACK_KIND_SHIFT) & 3) : 0
        const sid = hasKinds ? (rawSid & CELL_PACK_SIZE_MASK) : rawSid
        const sz = sizeTable[sid]
        if (!sz) return
        const km = hasKinds && kindCode >= 0 && kc === kindCode ? 1 : 0
        if (!found || km > bestKindMatch || (km === bestKindMatch && d2 < bestD2)) {
          found = true
          bestKindMatch = km
          bestD2 = d2
          outRect[0] = cx0
          outRect[1] = cy0
          outRect[2] = sz[0] * invDbu
          outRect[3] = sz[1] * invDbu
        }
      }

      if (sp.offsets && sp.indices && sp.gridDim > 0) {
        const gd = sp.gridDim
        const maxBin = gd - 1
        const bxMin = Math.max(0, Math.min(maxBin, Math.floor((xUm - tolUm - sp.minX) * sp.invStepX)))
        const bxMax = Math.max(0, Math.min(maxBin, Math.floor((xUm + tolUm - sp.minX) * sp.invStepX)))
        const byMin = Math.max(0, Math.min(maxBin, Math.floor((yUm - tolUm - sp.minY) * sp.invStepY)))
        const byMax = Math.max(0, Math.min(maxBin, Math.floor((yUm + tolUm - sp.minY) * sp.invStepY)))
        const offsets = sp.offsets
        const indices = sp.indices
        for (let by = byMin; by <= byMax; by++) {
          const bRow = by * gd
          for (let bx = bxMin; bx <= bxMax; bx++) {
            const b = bRow + bx
            const start = offsets[b]
            const end = offsets[b + 1]
            for (let kIdx = start; kIdx < end; kIdx++) {
              checkIdx(indices[kIdx])
            }
          }
        }
      } else {
        const n = dec.cellCount
        for (let i = 0; i < n; i++) checkIdx(i)
      }
    }
    return found
  }

  /** Monotonic revision incremented whenever an L0 coverage block finishes decoding. */
  get coverageRev(): number {
    return this._coverageRev
  }

  /** Monotonic revision incremented whenever any cell chunk finishes decoding. */
  get chunkDecodeRev(): number {
    return this._chunkDecodeRev
  }

  /** True once every L0 coverage block in the index is decoded and cached in RAM. */
  get allCoverageLoaded(): boolean {
    return this.loadedMetaCovCount >= this.coverageMetaByNode.size
  }

  private getNodeIdSet(nodeIds: readonly number[]): ReadonlySet<number> {
    let set = this.nodeIdSetCache.get(nodeIds)
    if (!set) {
      set = new Set<number>(nodeIds)
      this.nodeIdSetCache.set(nodeIds, set)
    }
    return set
  }

  getCoverage(nodeId: number): DecodedCoverageBlock | undefined {
    return this.covCache.get(nodeId)
  }

  getVtRasterChannel(channel: CellPackVtChannelName): DecodedVtRasterBlock | undefined {
    return this.vtRasterCache.get(channel)
  }

  get loadedVtRasterCount(): number {
    return this.vtRasterCache.size
  }

  get isVtRasterReady(): boolean {
    return this.hasVtRaster && this.vtRasterMetaByChannel.size > 0 && this.vtRasterCache.size >= this.vtRasterMetaByChannel.size
  }

  /** Request all zoom-out square-pixel Vth raster channel blocks; invokes `onReady` when decoded. */
  ensureVtRaster(onReady: () => void): void {
    if (!this.hasVtRaster || !this.parts.hasFetchers || this.disposed) return
    const missing: VtRasterBlockMeta[] = []
    let hasInflight = false
    for (const meta of this.vtRasterMetaByChannel.values()) {
      if (this.vtRasterCache.has(meta.channel)) continue
      if (this.vtRasterInflight.has(meta.channel)) {
        hasInflight = true
        continue
      }
      missing.push(meta)
    }
    if (hasInflight || missing.length > 0) {
      this.vtRasterReadyListeners.add(onReady)
    }
    if (!missing.length) return

    const commitVt = (m: VtRasterBlockMeta, raw: Uint8Array): boolean => {
      if (this.disposed || raw.byteLength !== m.bw * m.bh) return false
      this.vtRasterCache.set(m.channel, {
        channelIdx: m.channelIdx,
        channel: m.channel,
        bx: m.bx,
        by: m.by,
        bw: m.bw,
        bh: m.bh,
        data: raw,
      })
      this.parts.addCachedBytes(raw.byteLength)
      return true
    }

    this.parts.dispatchSliceBatch({
      items: missing,
      inflight: this.vtRasterInflight,
      getKey: m => m.channel,
      expectedLength: m => m.bw * m.bh,
      commitDecoded: commitVt,
      decodeItem: async (m, slice) => commitVt(m, await inflateZlib(slice, m.bw * m.bh)),
      onReady: () => this.notifyVtRasterReady(),
    })
  }

  getDriveRasterChannel(channel: CellPackDriveChannelName): DecodedDriveRasterBlock | undefined {
    return this.driveRasterCache.get(channel)
  }

  get loadedDriveRasterCount(): number {
    return this.driveRasterCache.size
  }

  get isDriveRasterReady(): boolean {
    return this.hasDriveRaster && this.driveRasterMetaByChannel.size > 0 && this.driveRasterCache.size >= this.driveRasterMetaByChannel.size
  }

  /** Request all zoom-out square-pixel Drive-Strength raster channel blocks; invokes `onReady` when decoded. */
  ensureDriveRaster(onReady: () => void): void {
    if (!this.hasDriveRaster || !this.parts.hasFetchers || this.disposed) return
    const missing: DriveRasterBlockMeta[] = []
    let hasInflight = false
    for (const meta of this.driveRasterMetaByChannel.values()) {
      if (this.driveRasterCache.has(meta.channel)) continue
      if (this.driveRasterInflight.has(meta.channel)) {
        hasInflight = true
        continue
      }
      missing.push(meta)
    }
    if (hasInflight || missing.length > 0) {
      this.driveRasterReadyListeners.add(onReady)
    }
    if (!missing.length) return

    const commitDrive = (m: DriveRasterBlockMeta, raw: Uint8Array): boolean => {
      if (this.disposed || raw.byteLength !== m.bw * m.bh) return false
      this.driveRasterCache.set(m.channel, {
        channelIdx: m.channelIdx,
        channel: m.channel,
        bx: m.bx,
        by: m.by,
        bw: m.bw,
        bh: m.bh,
        data: raw,
      })
      this.parts.addCachedBytes(raw.byteLength)
      return true
    }

    this.parts.dispatchSliceBatch({
      items: missing,
      inflight: this.driveRasterInflight,
      getKey: m => m.channel,
      expectedLength: m => m.bw * m.bh,
      commitDecoded: commitDrive,
      decodeItem: async (m, slice) => commitDrive(m, await inflateZlib(slice, m.bw * m.bh)),
      onReady: () => this.notifyDriveRasterReady(),
    })
  }

  getKindRasterChannel(channel: CellPackKindChannelName): DecodedKindRasterBlock | undefined {
    return this.kindRasterCache.get(channel)
  }

  get loadedKindRasterCount(): number {
    return this.kindRasterCache.size
  }

  get isKindRasterReady(): boolean {
    return this.hasKindRaster && this.kindRasterMetaByChannel.size > 0 && this.kindRasterCache.size >= this.kindRasterMetaByChannel.size
  }

  /** Request all Combi/FF/Latch/Clock coverage raster blocks (pixel-aligned with coverage.raster). */
  ensureKindRaster(onReady: () => void): void {
    if (!this.hasKindRaster || !this.parts.hasFetchers || this.disposed) return
    const missing: KindRasterBlockMeta[] = []
    let hasInflight = false
    for (const meta of this.kindRasterMetaByChannel.values()) {
      if (this.kindRasterCache.has(meta.channel)) continue
      if (this.kindRasterInflight.has(meta.channel)) {
        hasInflight = true
        continue
      }
      missing.push(meta)
    }
    if (hasInflight || missing.length > 0) {
      this.kindRasterReadyListeners.add(onReady)
    }
    if (!missing.length) return

    const commitKind = (m: KindRasterBlockMeta, raw: Uint8Array): boolean => {
      if (this.disposed || raw.byteLength !== m.bw * m.bh) return false
      this.kindRasterCache.set(m.channel, {
        channelIdx: m.channelIdx,
        channel: m.channel,
        bx: m.bx,
        by: m.by,
        bw: m.bw,
        bh: m.bh,
        data: raw,
      })
      this.parts.addCachedBytes(raw.byteLength)
      return true
    }

    this.parts.dispatchSliceBatch({
      items: missing,
      inflight: this.kindRasterInflight,
      getKey: m => m.channel,
      expectedLength: m => m.bw * m.bh,
      commitDecoded: commitKind,
      decodeItem: async (m, slice) => commitKind(m, await inflateZlib(slice, m.bw * m.bh)),
      onReady: () => this.notifyKindRasterReady(),
    })
  }

  getKindVtRasterChannel(channel: CellPackKindVtChannelName): DecodedKindVtRasterBlock | undefined {
    return this.kindVtRasterCache.get(channel)
  }

  get loadedKindVtRasterCount(): number {
    return this.kindVtRasterCache.size
  }

  get isKindVtRasterReady(): boolean {
    return this.hasKindVtRaster && this.kindVtRasterMetaByChannel.size > 0 && this.kindVtRasterCache.size >= this.kindVtRasterMetaByChannel.size
  }

  /** Request on-demand Combi/FF-split Vth raster channel blocks. */
  ensureKindVtRaster(onReady: () => void): void {
    if (!this.hasKindVtRaster || !this.parts.hasFetchers || this.disposed) return
    const missing: KindVtRasterBlockMeta[] = []
    let hasInflight = false
    for (const meta of this.kindVtRasterMetaByChannel.values()) {
      if (this.kindVtRasterCache.has(meta.channel)) continue
      if (this.kindVtRasterInflight.has(meta.channel)) {
        hasInflight = true
        continue
      }
      missing.push(meta)
    }
    if (hasInflight || missing.length > 0) {
      this.kindVtRasterReadyListeners.add(onReady)
    }
    if (!missing.length) return

    const commitKindVt = (m: KindVtRasterBlockMeta, raw: Uint8Array): boolean => {
      if (this.disposed || raw.byteLength !== m.bw * m.bh) return false
      this.kindVtRasterCache.set(m.channel, {
        channelIdx: m.channelIdx,
        channel: m.channel,
        bx: m.bx,
        by: m.by,
        bw: m.bw,
        bh: m.bh,
        data: raw,
      })
      this.parts.addCachedBytes(raw.byteLength)
      return true
    }

    this.parts.dispatchSliceBatch({
      items: missing,
      inflight: this.kindVtRasterInflight,
      getKey: m => m.channel,
      expectedLength: m => m.bw * m.bh,
      commitDecoded: commitKindVt,
      decodeItem: async (m, slice) => commitKindVt(m, await inflateZlib(slice, m.bw * m.bh)),
      onReady: () => this.notifyKindVtRasterReady(),
    })
  }

  getKindDriveRasterChannel(channel: CellPackKindDriveChannelName): DecodedKindDriveRasterBlock | undefined {
    return this.kindDriveRasterCache.get(channel)
  }

  get loadedKindDriveRasterCount(): number {
    return this.kindDriveRasterCache.size
  }

  get isKindDriveRasterReady(): boolean {
    return this.hasKindDriveRaster && this.kindDriveRasterMetaByChannel.size > 0 && this.kindDriveRasterCache.size >= this.kindDriveRasterMetaByChannel.size
  }

  /** Request on-demand Combi/FF-split Drive raster channel blocks. */
  ensureKindDriveRaster(onReady: () => void): void {
    if (!this.hasKindDriveRaster || !this.parts.hasFetchers || this.disposed) return
    const missing: KindDriveRasterBlockMeta[] = []
    let hasInflight = false
    for (const meta of this.kindDriveRasterMetaByChannel.values()) {
      if (this.kindDriveRasterCache.has(meta.channel)) continue
      if (this.kindDriveRasterInflight.has(meta.channel)) {
        hasInflight = true
        continue
      }
      missing.push(meta)
    }
    if (hasInflight || missing.length > 0) {
      this.kindDriveRasterReadyListeners.add(onReady)
    }
    if (!missing.length) return

    const commitKindDrive = (m: KindDriveRasterBlockMeta, raw: Uint8Array): boolean => {
      if (this.disposed || raw.byteLength !== m.bw * m.bh) return false
      this.kindDriveRasterCache.set(m.channel, {
        channelIdx: m.channelIdx,
        channel: m.channel,
        bx: m.bx,
        by: m.by,
        bw: m.bw,
        bh: m.bh,
        data: raw,
      })
      this.parts.addCachedBytes(raw.byteLength)
      return true
    }

    this.parts.dispatchSliceBatch({
      items: missing,
      inflight: this.kindDriveRasterInflight,
      getKey: m => m.channel,
      expectedLength: m => m.bw * m.bh,
      commitDecoded: commitKindDrive,
      decodeItem: async (m, slice) => commitKindDrive(m, await inflateZlib(slice, m.bw * m.bh)),
      onReady: () => this.notifyKindDriveRasterReady(),
    })
  }

  getChunk(key: string): DecodedChunkBlock | undefined {
    const hit = this.chunkCache.get(key)
    if (hit) {
      this.chunkCache.delete(key)
      this.chunkCache.set(key, hit)
    }
    return hit
  }

  /** Fast O(1) cache read without mutating LRU Map order (for bulk VBO builds / streaming scans). */
  peekChunk(key: string): DecodedChunkBlock | undefined {
    return this.chunkCache.get(key)
  }

  isChunkInflight(key: string): boolean {
    return this.chunkInflight.has(key)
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

  /** Request L0 coverage blocks for the given node IDs; invokes `onReady` when newly decoded. */
  ensureCoverage(nodeIds: number[], onReady: () => void): void {
    if (!this.parts.hasFetchers || this.disposed || this.allCoverageLoaded) return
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

    const commitCov = (m: CovBlockMeta, raw: Uint8Array): boolean => {
      if (this.disposed || raw.byteLength !== m.bw * m.bh) return false
      if (!this.covCache.has(m.nodeId) && this.coverageMetaByNode.has(m.nodeId)) {
        this.loadedMetaCovCount += 1
      }
      this.covCache.set(m.nodeId, {
        nodeId: m.nodeId,
        bx: m.bx,
        by: m.by,
        bw: m.bw,
        bh: m.bh,
        data: raw,
      })
      this._coverageRev += 1
      this.parts.addCachedBytes(raw.byteLength)
      return true
    }

    this.parts.dispatchSliceBatch({
      items: missing,
      inflight: this.covInflight,
      getKey: m => m.nodeId,
      expectedLength: m => m.bw * m.bh,
      commitDecoded: commitCov,
      decodeItem: async (m, slice) => commitCov(m, await inflateZlib(slice, m.bw * m.bh)),
      onReady: () => this.notifyCovReady(),
    })
  }

  /** Return chunk metadata overlapping CAD viewport `[vx0..vx1, vy0..vy1]` for `nodeIds`. */
  visibleChunksForNodes(nodeIds: number[], vx0: number, vy0: number, vx1: number, vy1: number): ChunkBlockMeta[] {
    return this.visibleChunksForNodesCapped(nodeIds, vx0, vy0, vx1, vy1, Infinity, Infinity)?.metas ?? []
  }

  /**
   * Viewport spatial chunk lookup with fast early bailout once `maxCells` or `maxChunks` is exceeded.
   * Returns `null` when over budget so large-die low-zoom passes stay on instant L0 coverage with O(1) overhead.
   */
  visibleChunksForNodesCapped(
    nodeIds: readonly number[],
    vx0: number,
    vy0: number,
    vx1: number,
    vy1: number,
    maxCells: number,
    maxChunks: number,
  ): { metas: ChunkBlockMeta[]; totalCells: number } | null {
    if (!nodeIds.length) return { metas: [], totalCells: 0 }
    const [dx0, dy0] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const [gx, gy] = this.index.chunk_grid
    const dbu = this.index.dbu
    const cxMin = Math.max(0, Math.floor((vx0 * dbu - dx0) / spanX) - 1)
    const cxMax = Math.min(gx - 1, Math.floor((vx1 * dbu - dx0) / spanX))
    const cyMin = Math.max(0, Math.floor((vy0 * dbu - dy0) / spanY) - 1)
    const cyMax = Math.min(gy - 1, Math.floor((vy1 * dbu - dy0) / spanY))
    if (cxMin > cxMax || cyMin > cyMax) return { metas: [], totalCells: 0 }

    const visGridCells = (cxMax - cxMin + 1) * (cyMax - cyMin + 1)
    const out: ChunkBlockMeta[] = []
    let totalCells = 0

    if (visGridCells <= 256 || nodeIds.length > 24) {
      const allowedSet = this.getNodeIdSet(nodeIds)
      for (let cy = cyMin; cy <= cyMax; cy++) {
        const rowBase = cy * gx
        for (let cx = cxMin; cx <= cxMax; cx++) {
          const metas = this.chunksByGridKey.get(rowBase + cx)
          if (!metas) continue
          for (let m = 0; m < metas.length; m++) {
            const ch = metas[m]
            if (!allowedSet.has(ch.nodeId)) continue
            totalCells += ch.cellCount
            if (totalCells > maxCells || out.length >= maxChunks) return null
            out.push(ch)
          }
        }
      }
      return { metas: out, totalCells }
    }

    for (let ni = 0; ni < nodeIds.length; ni++) {
      const list = this.chunksMetaByNode.get(nodeIds[ni])
      if (!list) continue
      for (let i = 0; i < list.length; i++) {
        const ch = list[i]
        if (ch.cx >= cxMin && ch.cx <= cxMax && ch.cy >= cyMin && ch.cy <= cyMax) {
          totalCells += ch.cellCount
          if (totalCells > maxCells || out.length >= maxChunks) return null
          out.push(ch)
        }
      }
    }
    return { metas: out, totalCells }
  }

  private getChunkSpatialIndex(dec: DecodedChunkBlock): ChunkSpatialIndex {
    const cached = this.chunkSpatialCache.get(dec)
    if (cached) return cached
    const [dx0, dy0] = this.index.die_bbox_dbu
    const [spanX, spanY] = this.index.chunk_span_dbu
    const invDbu = 1 / this.index.dbu
    const qUm = this.index.pos_quantum_dbu * invDbu
    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const origX = (dx0 + dec.cx * spanX) * invDbu
    const origY = (dy0 + dec.cy * spanY) * invDbu
    const n = dec.cellCount
    const xs = dec.xs
    const ys = dec.ys
    const sids = dec.sizeIdx

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let maxW = 0
    let maxH = 0
    for (let i = 0; i < n; i++) {
      const rawSid = sids[i]
      const sid = hasKinds ? (rawSid & CELL_PACK_SIZE_MASK) : rawSid
      const sz = sizeTable[sid]
      if (!sz) continue
      const cx0 = origX + xs[i] * qUm
      const cy0 = origY + ys[i] * qUm
      const cw = sz[0] * invDbu
      const ch = sz[1] * invDbu
      if (cx0 < minX) minX = cx0
      if (cy0 < minY) minY = cy0
      if (cx0 + cw > maxX) maxX = cx0 + cw
      if (cy0 + ch > maxY) maxY = cy0 + ch
      if (cw > maxW) maxW = cw
      if (ch > maxH) maxH = ch
    }

    if (!(minX < maxX) || !(minY < maxY)) {
      const empty: ChunkSpatialIndex = {
        minX: 0,
        minY: 0,
        maxX: -1,
        maxY: -1,
        maxW: 0,
        maxH: 0,
        gridDim: 0,
        invStepX: 0,
        invStepY: 0,
        offsets: null,
        indices: null,
      }
      this.chunkSpatialCache.set(dec, empty)
      return empty
    }

    if (n < 48) {
      const small: ChunkSpatialIndex = {
        minX,
        minY,
        maxX,
        maxY,
        maxW,
        maxH,
        gridDim: 0,
        invStepX: 0,
        invStepY: 0,
        offsets: null,
        indices: null,
      }
      this.chunkSpatialCache.set(dec, small)
      return small
    }

    const gridDim = n >= 512 ? 16 : 8
    const bucketCount = gridDim * gridDim
    const invStepX = gridDim / Math.max(maxX - minX, 1e-6)
    const invStepY = gridDim / Math.max(maxY - minY, 1e-6)
    const counts = new Int32Array(bucketCount)
    const cellBucket = new Uint16Array(n)
    const maxBin = gridDim - 1

    for (let i = 0; i < n; i++) {
      const cx0 = origX + xs[i] * qUm
      const cy0 = origY + ys[i] * qUm
      let bx = Math.floor((cx0 - minX) * invStepX)
      let by = Math.floor((cy0 - minY) * invStepY)
      if (bx < 0) bx = 0
      else if (bx > maxBin) bx = maxBin
      if (by < 0) by = 0
      else if (by > maxBin) by = maxBin
      const b = by * gridDim + bx
      cellBucket[i] = b
      counts[b] += 1
    }

    const offsets = new Int32Array(bucketCount + 1)
    for (let b = 0; b < bucketCount; b++) {
      offsets[b + 1] = offsets[b] + counts[b]
    }
    const cursor = offsets.slice(0, bucketCount)
    const indices = new Uint32Array(n)
    for (let i = 0; i < n; i++) {
      const b = cellBucket[i]
      indices[cursor[b]++] = i
    }

    const built: ChunkSpatialIndex = {
      minX,
      minY,
      maxX,
      maxY,
      maxW,
      maxH,
      gridDim,
      invStepX,
      invStepY,
      offsets,
      indices,
    }
    this.chunkSpatialCache.set(dec, built)
    return built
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

    const decodedCandidates: { dec: DecodedChunkBlock; sp: ChunkSpatialIndex }[] = []
    for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const metas = this.chunksByGridKey.get(rowBase + cx)
        if (!metas) continue
        for (let m = 0; m < metas.length; m++) {
          const dec = this.chunkCache.get(metas[m].key)
          if (!dec) continue
          const sp = this.getChunkSpatialIndex(dec)
          if (
            sp.maxX < sp.minX
            || xUm < sp.minX - padUm
            || xUm > sp.maxX + padUm
            || yUm < sp.minY - padUm
            || yUm > sp.maxY + padUm
          ) {
            continue
          }
          decodedCandidates.push({ dec, sp })
        }
      }
    }
    if (!decodedCandidates.length) return null

    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const kindMask = opts.kindMask ?? CELL_SCOPE_MASK_ALL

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

      const testCell = (
        dec: DecodedChunkBlock,
        origX: number,
        origY: number,
        xs: Uint16Array,
        ys: Uint16Array,
        sids: Uint16Array,
        i: number,
      ) => {
        const rawSid = sids[i]
        let kindCode = 0
        let sid = rawSid
        if (hasKinds) {
          kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
          if (!cellMatchesScopeMask(kindCode, dec.attrs?.[i], kindMask)) return
          sid = rawSid & CELL_PACK_SIZE_MASK
        }
        const sz = sizeTable[sid]
        if (!sz) return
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
          if (ex > effPad) return
          const ey = yUm < cy0 ? cy0 - yUm : yUm > cy1 ? yUm - cy1 : 0
          if (ey > effPad) return
          const ed2 = ex * ex + ey * ey
          const area = cw * ch
          if (!nearBest || ed2 < nearBest.metric - 1e-9 || (Math.abs(ed2 - nearBest.metric) <= 1e-9 && layerIndex < nearBest.layerIndex)) {
            nearBest = { layerIndex, chunkKey: dec.key, chunkIndex: dec.chunkIndex, cellIndex: i, nodeId: dec.nodeId, cx0, cy0, cw, ch, kindCode, metric: ed2, area }
          }
        }
      }

      for (let ci = 0; ci < decodedCandidates.length; ci++) {
        const { dec, sp } = decodedCandidates[ci]
        if (!allowedNodes.has(dec.nodeId)) continue
        const origX = (dx0 + dec.cx * spanX) * invDbu
        const origY = (dy0 + dec.cy * spanY) * invDbu
        const xs = dec.xs
        const ys = dec.ys
        const sids = dec.sizeIdx

        if (sp.offsets && sp.indices && sp.gridDim > 0) {
          const gd = sp.gridDim
          const maxBin = gd - 1
          const bxMin = Math.max(0, Math.min(maxBin, Math.floor((xUm - padUm - sp.maxW - sp.minX) * sp.invStepX)))
          const bxMax = Math.max(0, Math.min(maxBin, Math.floor((xUm + padUm - sp.minX) * sp.invStepX)))
          const byMin = Math.max(0, Math.min(maxBin, Math.floor((yUm - padUm - sp.maxH - sp.minY) * sp.invStepY)))
          const byMax = Math.max(0, Math.min(maxBin, Math.floor((yUm + padUm - sp.minY) * sp.invStepY)))
          const offsets = sp.offsets
          const indices = sp.indices
          for (let by = byMin; by <= byMax; by++) {
            const bRow = by * gd
            for (let bx = bxMin; bx <= bxMax; bx++) {
              const b = bRow + bx
              const start = offsets[b]
              const end = offsets[b + 1]
              for (let kIdx = start; kIdx < end; kIdx++) {
                testCell(dec, origX, origY, xs, ys, sids, indices[kIdx])
              }
            }
          }
        } else {
          const n = dec.cellCount
          for (let i = 0; i < n; i++) {
            testCell(dec, origX, origY, xs, ys, sids, i)
          }
        }
      }

      if (exactBest) {
        const eb = exactBest as CandidateHit
        const tree = this.treeById.get(eb.nodeId)
        const kind: CellPackCellKind = eb.kindCode === 1 ? 'ff' : eb.kindCode === 2 ? 'lat' : 'std'
        const rawAttr = this.chunkCache.get(eb.chunkKey)?.attrs?.[eb.cellIndex]
        return {
          layerIndex: eb.layerIndex,
          hit: {
            key: `${eb.chunkKey}#${eb.cellIndex}`,
            chunkIndex: eb.chunkIndex,
            cellIndex: eb.cellIndex,
            nodeId: eb.nodeId,
            nodePath: tree?.node.path ?? '(top)',
            nodeName: tree?.node.name ?? '(top)',
            llx: round4(eb.cx0),
            lly: round4(eb.cy0),
            width: round4(eb.cw),
            height: round4(eb.ch),
            areaUm2: round4(eb.cw * eb.ch),
            kind,
            hasCellKinds: hasKinds,
            ...(rawAttr !== undefined ? { vtCode: decodeCellVtCode(rawAttr), driveCode: decodeCellDriveCode(rawAttr), isClock: decodeCellIsClock(rawAttr) } : {}),
            moduleCellCount: tree?.subtreeCellCount ?? 0,
            moduleAreaUm2: tree?.subtreeAreaUm2 ?? 0,
          },
        }
      }
    }

    if (!nearBest) return null
    const nb = nearBest as CandidateHit
    const tree = this.treeById.get(nb.nodeId)
    const kind: CellPackCellKind = nb.kindCode === 1 ? 'ff' : nb.kindCode === 2 ? 'lat' : 'std'
    const nearAttr = this.chunkCache.get(nb.chunkKey)?.attrs?.[nb.cellIndex]
    return {
      layerIndex: nb.layerIndex,
      hit: {
        key: `${nb.chunkKey}#${nb.cellIndex}`,
        chunkIndex: nb.chunkIndex,
        cellIndex: nb.cellIndex,
        nodeId: nb.nodeId,
        nodePath: tree?.node.path ?? '(top)',
        nodeName: tree?.node.name ?? '(top)',
        llx: round4(nb.cx0),
        lly: round4(nb.cy0),
        width: round4(nb.cw),
        height: round4(nb.ch),
        areaUm2: round4(nb.cw * nb.ch),
        kind,
        hasCellKinds: hasKinds,
        ...(nearAttr !== undefined ? { vtCode: decodeCellVtCode(nearAttr), driveCode: decodeCellDriveCode(nearAttr), isClock: decodeCellIsClock(nearAttr) } : {}),
        moduleCellCount: tree?.subtreeCellCount ?? 0,
        moduleAreaUm2: tree?.subtreeAreaUm2 ?? 0,
      },
    }
  }

  /**
   * Synchronous rectangular hit-test over already-decoded cell chunks overlapping `[rx0..rx1, ry0..ry1]`.
   * Follows the active visual `nodeIdLayers` & `kindMask` filters so only visible cells are selected,
   * and returns any undecoded `missingChunks` overlapping the selection box so the caller can fetch
   * and incrementally complete selection without silently dropping tiles.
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
      onlyChunkKeys?: ReadonlySet<string>
    },
  ): { hits: CellPackCellHit[]; totalMatched: number; truncated: boolean; missingChunks: ChunkBlockMeta[] } {
    if (!opts.nodeIdLayers.length || rx1 <= rx0 || ry1 <= ry0) {
      return { hits: [], totalMatched: 0, truncated: false, missingChunks: [] }
    }
    const allowedNodes: ReadonlySet<number> = opts.nodeIdLayers.length === 1
      ? opts.nodeIdLayers[0]
      : (() => {
          const merged = new Set<number>()
          for (let li = 0; li < opts.nodeIdLayers.length; li++) {
            for (const nid of opts.nodeIdLayers[li]) merged.add(nid)
          }
          return merged
        })()
    if (!allowedNodes.size) return { hits: [], totalMatched: 0, truncated: false, missingChunks: [] }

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
      return { hits: [], totalMatched: 0, truncated: false, missingChunks: [] }
    }

    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const kindMask = opts.kindMask ?? CELL_SCOPE_MASK_ALL
    const enclose = opts.enclose
    const maxCells = Math.max(1, opts.maxCells ?? MAX_MULTI_SELECT_CELLS)
    const onlyChunkKeys = opts.onlyChunkKeys

    const hits: CellPackCellHit[] = []
    const missingChunks: ChunkBlockMeta[] = []
    const seenChunks = new Set<string>()
    let totalMatched = 0
    let hitCap = false

    outer: for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const metas = this.chunksByGridKey.get(rowBase + cx)
        if (!metas) continue
        for (let m = 0; m < metas.length; m++) {
          const meta = metas[m]
          if (!allowedNodes.has(meta.nodeId) || seenChunks.has(meta.key)) continue
          if (onlyChunkKeys && !onlyChunkKeys.has(meta.key)) continue
          seenChunks.add(meta.key)
          const dec = this.chunkCache.get(meta.key)
          if (!dec) {
            missingChunks.push(meta)
            continue
          }

          const cachedSpatial = this.chunkSpatialCache.get(dec)
          if (
            cachedSpatial
            && (cachedSpatial.maxX < cachedSpatial.minX
              || cachedSpatial.maxX < rx0
              || cachedSpatial.minX > rx1
              || cachedSpatial.maxY < ry0
              || cachedSpatial.minY > ry1)
          ) {
            continue
          }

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
          const attrs = dec.attrs

          for (let i = 0; i < n; i++) {
            const rawSid = sids[i]
            let kindCode = 0
            let sid = rawSid
            if (hasKinds) {
              kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
              if (!cellMatchesScopeMask(kindCode, attrs?.[i], kindMask)) continue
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
              const rawAttr = attrs?.[i]
              hits.push({
                key: `${dec.key}#${i}`,
                chunkIndex: dec.chunkIndex,
                cellIndex: i,
                nodeId: dec.nodeId,
                nodePath,
                nodeName,
                llx: round4(cx0),
                lly: round4(cy0),
                width: round4(cw),
                height: round4(ch),
                areaUm2: round4(cw * ch),
                kind,
                hasCellKinds: hasKinds,
                ...(rawAttr !== undefined ? { vtCode: decodeCellVtCode(rawAttr), driveCode: decodeCellDriveCode(rawAttr), isClock: decodeCellIsClock(rawAttr) } : {}),
                moduleCellCount,
                moduleAreaUm2,
              })
            } else {
              hitCap = true
              break outer
            }
          }
        }
      }
    }

    return { hits, totalMatched, truncated: hitCap || totalMatched > hits.length, missingChunks }
  }

  /** Fast synchronous count of already-decoded visible cells in `[rx0..rx1, ry0..ry1]` plus undecoded chunk metadata. */
  countCellsInRectDetailed(
    rx0: number,
    ry0: number,
    rx1: number,
    ry1: number,
    opts: {
      nodeIdLayers: ReadonlyArray<ReadonlySet<number>>
      kindMask?: number
      enclose: boolean
      maxCount?: number
    },
  ): { count: number; missingChunks: ChunkBlockMeta[] } {
    if (!opts.nodeIdLayers.length || rx1 <= rx0 || ry1 <= ry0) return { count: 0, missingChunks: [] }
    const allowedNodes: ReadonlySet<number> = opts.nodeIdLayers.length === 1
      ? opts.nodeIdLayers[0]
      : (() => {
          const merged = new Set<number>()
          for (let li = 0; li < opts.nodeIdLayers.length; li++) {
            for (const nid of opts.nodeIdLayers[li]) merged.add(nid)
          }
          return merged
        })()
    if (!allowedNodes.size) return { count: 0, missingChunks: [] }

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
    if (cxMin > cxMax || cyMin > cyMax) return { count: 0, missingChunks: [] }

    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const kindMask = opts.kindMask ?? CELL_SCOPE_MASK_ALL
    const enclose = opts.enclose
    const seenChunks = new Set<string>()
    const missingChunks: ChunkBlockMeta[] = []
    const maxCount = opts.maxCount ?? Infinity
    let count = 0

    outer: for (let cy = cyMin; cy <= cyMax; cy++) {
      const rowBase = cy * gx
      for (let cx = cxMin; cx <= cxMax; cx++) {
        const metas = this.chunksByGridKey.get(rowBase + cx)
        if (!metas) continue
        for (let m = 0; m < metas.length; m++) {
          const meta = metas[m]
          if (!allowedNodes.has(meta.nodeId) || seenChunks.has(meta.key)) continue
          seenChunks.add(meta.key)
          const dec = this.chunkCache.get(meta.key)
          if (!dec) {
            missingChunks.push(meta)
            continue
          }

          const cachedSpatial = this.chunkSpatialCache.get(dec)
          if (
            cachedSpatial
            && (cachedSpatial.maxX < cachedSpatial.minX
              || cachedSpatial.maxX < rx0
              || cachedSpatial.minX > rx1
              || cachedSpatial.maxY < ry0
              || cachedSpatial.minY > ry1)
          ) {
            continue
          }

          const origX = (dx0 + dec.cx * spanX) * invDbu
          const origY = (dy0 + dec.cy * spanY) * invDbu
          const n = dec.cellCount
          const xs = dec.xs
          const ys = dec.ys
          const sids = dec.sizeIdx
          const attrs = dec.attrs

          for (let i = 0; i < n; i++) {
            const rawSid = sids[i]
            let sid = rawSid
            if (hasKinds) {
              const kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
              if (!cellMatchesScopeMask(kindCode, attrs?.[i], kindMask)) continue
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
              if (count >= maxCount) break outer
            }
          }
        }
      }
    }
    return { count, missingChunks }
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
      /** Match `(xUm, yUm)` against the cell center instead of its lower-left origin. */
      anchor?: 'origin' | 'center'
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
    const isCentered = opts?.anchor === 'center'
    const exactTolUm = isCentered
      ? Math.max(0.03, qUm * 1.6)
      : Math.max(0.03, qUm * 1.6, (dieDiagUm / 65535) * 1.2)
    const exactTol2 = exactTolUm * exactTolUm

    const spanXUm = spanX * invDbu
    const spanYUm = spanY * invDbu
    const centerPadX = isCentered ? Math.min(spanXUm * 3, this.maxCellWidthUm * 0.5) : 0
    const centerPadY = isCentered ? Math.min(spanYUm * 3, this.maxCellHeightUm * 0.5) : 0
    const cxMin = Math.max(0, Math.min(
      Math.floor(((xUm - tolUm) * dbu - dx0) / spanX) - 1,
      Math.floor(((xUm - tolUm - centerPadX) * dbu - dx0) / spanX),
    ))
    const cxMax = Math.min(gx - 1, Math.floor(((xUm + tolUm) * dbu - dx0) / spanX))
    const cyMin = Math.max(0, Math.min(
      Math.floor(((yUm - tolUm) * dbu - dy0) / spanY) - 1,
      Math.floor(((yUm - tolUm - centerPadY) * dbu - dy0) / spanY),
    ))
    const cyMax = Math.min(gy - 1, Math.floor(((yUm + tolUm) * dbu - dy0) / spanY))
    if (cxMin > cxMax || cyMin > cyMax) {
      return { hit: null, missingChunks: [] }
    }

    const hasPrefPath = opts?.preferredPath !== undefined
    const prefPath = (opts?.preferredPath || '').trim()
    const sep = this.index.hier_separator || '/'
    const wantKindCode = opts?.kind === 'ff' ? 1 : opts?.kind === 'lat' ? 2 : opts?.kind === 'std' ? 0 : -1
    const sizeTable = this.index.size_table_dbu
    const hasKinds = this.hasCellKinds
    const halfDbu = isCentered ? invDbu * 0.5 : 0

    const preferredMissing: ChunkBlockMeta[] = []
    const fallbackMissing: ChunkBlockMeta[] = []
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
          const tree = this.treeById.get(meta.nodeId)
          const nodePath = tree?.node.path ?? '(top)'
          const pathMatch = prefPath
            ? Boolean(
                nodePath !== '(top)'
                && (prefPath === nodePath || prefPath.startsWith(`${nodePath}${sep}`) || nodePath.startsWith(`${prefPath}${sep}`)),
              )
            : (hasPrefPath && nodePath === '(top)')
          const dec = this.chunkCache.get(meta.key)
          if (!dec) {
            if (!seenMissing.has(meta.key)) {
              seenMissing.add(meta.key)
              if (pathMatch) preferredMissing.push(meta)
              else fallbackMissing.push(meta)
            }
            continue
          }
          const origX = (dx0 + dec.cx * spanX) * invDbu
          const origY = (dy0 + dec.cy * spanY) * invDbu
          const n = dec.cellCount
          const xs = dec.xs
          const ys = dec.ys
          const sids = dec.sizeIdx

          for (let i = 0; i < n; i++) {
            const rawSid = sids[i]
            const sz = sizeTable[hasKinds ? (rawSid & CELL_PACK_SIZE_MASK) : rawSid]
            if (!sz) continue
            const cx0 = origX + xs[i] * qUm
            const dx = cx0 + sz[0] * halfDbu - xUm
            if (dx * dx > tol2) continue
            const cy0 = origY + ys[i] * qUm
            const dy = cy0 + sz[1] * halfDbu - yUm
            const d2 = dx * dx + dy * dy
            if (d2 > tol2) continue

            const kindCode = hasKinds ? ((rawSid >> CELL_PACK_KIND_SHIFT) & 3) : 0
            const kindMatch = hasKinds && wantKindCode >= 0 && kindCode === wantKindCode
            const exactPos = d2 <= exactTol2
            const score = (exactPos ? 4 : 0) + (pathMatch ? 2 : 0) + (kindMatch ? 1 : 0)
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

    // Prioritize chunks whose hierarchy matches `preferredPath` first so focusing a searched cell
    // on a 2.5M-instance die fetches 1-2 targeted chunks instead of dozens of unrelated modules.
    const missingChunks = best
      ? (best.score >= 6
          ? []
          : (preferredMissing.length > 0 ? preferredMissing : (best.score >= 4 ? [] : fallbackMissing)))
      : (preferredMissing.length > 0 ? preferredMissing : fallbackMissing)

    if (!best) return { hit: null, missingChunks }
    const tree = this.treeById.get(best.nodeId)
    const kind: CellPackCellKind = best.kindCode === 1 ? 'ff' : best.kindCode === 2 ? 'lat' : 'std'
    const bestAttr = this.chunkCache.get(best.chunkKey)?.attrs?.[best.cellIndex]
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
        ...(bestAttr !== undefined ? { vtCode: decodeCellVtCode(bestAttr), driveCode: decodeCellDriveCode(bestAttr), isClock: decodeCellIsClock(bestAttr) } : {}),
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
    if (!this.parts.hasFetchers || this.disposed) return false

    this.chunkReadyListeners.add(onReady)

    const toFetch: ChunkBlockMeta[] = []
    for (const ch of missing) {
      if (!this.chunkInflight.has(ch.key)) toFetch.push(ch)
    }
    if (!toFetch.length) return false

    const bytesPerCell = this.hasCellAttrs ? 7 : 6
    const commitChunk = (ch: ChunkBlockMeta, raw: Uint8Array): boolean => {
      if (this.disposed) return false
      const n = ch.cellCount
      const hasAttrs = raw.byteLength === n * 7
      if (!hasAttrs && raw.byteLength !== n * 6) return false
      const n2 = n * 2
      const xs = readLeU16Array(raw, 0, n)
      const ys = readLeU16Array(raw, n2, n)
      const sizeIdx = readLeU16Array(raw, n2 * 2, n)
      const attrs = hasAttrs ? new Uint8Array(raw.buffer, raw.byteOffset + n * 6, n) : null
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
        attrs,
        byteSize: hasAttrs ? n * 7 : n * 6,
      }
      this.chunkCache.set(ch.key, decoded)
      this._chunkDecodeRev += 1
      this.parts.addCachedBytes(decoded.byteSize)
      return true
    }

    this.parts.dispatchSliceBatch({
      items: toFetch,
      inflight: this.chunkInflight,
      getKey: ch => ch.key,
      expectedLength: ch => ch.cellCount * bytesPerCell,
      commitDecoded: commitChunk,
      decodeItem: async (ch, slice) => commitChunk(ch, await inflateZlib(slice, ch.cellCount * bytesPerCell)),
      onReady: () => this.notifyChunkReady(),
    })
    return false
  }
}

export interface LoadCellPackOptions {
  /**
   * Overlap downloading the first data parts with index fetch + JSON decode so 1x real-cell
   * rendering starts immediately without serial index->render->part RTT delay.
   */
  prefetchParts?: boolean
}

export async function loadCellPackStore(
  summary: CellPackSummary,
  fetchBytes: FetchArtifactBytes,
  signal?: AbortSignal,
  fetchMultiSlices?: FetchMultiArtifactSlices | null,
  options?: LoadCellPackOptions,
): Promise<CellPackStore> {
  const indexPromise = fetchBytes(summary.index_artifact_id, signal)
  const prefetched = options?.prefetchParts && summary.parts?.length
    ? startPartPrefetch({
        parts: summary.parts,
        fetchBytes,
        frameSpec: CELL_PACK_FRAME_SPEC,
        signal,
        maxParts: 4,
      })
    : null
  try {
    const indexBuf = await indexPromise
    const index = await decodeIndexFrame(indexBuf)
    if (signal?.aborted) {
      prefetched?.abort()
      throw new DOMException('Aborted', 'AbortError')
    }
    return new CellPackStore(index, summary, fetchBytes, undefined, fetchMultiSlices, prefetched)
  } catch (err) {
    prefetched?.abort()
    throw err
  }
}

