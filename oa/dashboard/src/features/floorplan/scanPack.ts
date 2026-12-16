/**
 * Browser loader, decoder, live OCC clustering engine, and on-demand Scan Chain polyline store
 * for `DAFPSCAN` v1 (`common/floorplan/scan_pack.py`).
 *
 * Uses native `DecompressionStream('deflate')` via `binaryPackCommon.ts` with zero external deps.
 */

import { decodeDafpJsonIndex, inflateZlib, PartBodyCache } from './binaryPackCommon'
import type { FetchMultiArtifactSlices } from './packSliceClient'

export const SCAN_PACK_MAGIC = 'DAFPSCAN'
export const SCAN_HEADER_SIZE = 16

export const SCAN_NODE_FLAG_ORDERED = 0x01
export const SCAN_NODE_FLAG_CROSS_MACRO = 0x02
export const SCAN_NODE_FLAG_LONG_HOP = 0x04
export const SCAN_NODE_FLAG_ENDPOINT = 0x08

const SCAN_PACK_FRAME_SPEC = {
  magic: SCAN_PACK_MAGIC,
  label: 'Scan pack',
} as const

export type ScanElementKind =
  | 'occ'
  | 'edt_decomp'
  | 'edt_comp'
  | 'edt'
  | 'wbr'
  | 'lockup'
  | 'sib'
  | 'pse'
  | 'other'

export type ScanElementKindFilter = 'all' | ScanElementKind
export type ScanPanelTab = 'occ' | 'chains' | 'elements'

export interface ScanPackSummary {
  pack_id: string
  format_version: number
  design_stage?: string | null
  index_artifact_id: string
  parts: { part_no: number; artifact_id: string; byte_length: number }[]
  source_tool: 'def' | 'tessent' | 'dftmax' | 'fc' | 'innovus' | 'mixed'
  has_scan_def: boolean
  occ_count: number
  occ_cluster_count: number
  occ_clustered_count: number
  edt_count: number
  wbr_count: number
  lockup_count: number
  chain_count: number
  partition_count: number
  total_scan_ffs: number
  total_scan_bits: number
  total_wirelength_um: number
  mean_detour_ratio: number
  total_long_hops: number
  total_cross_macro_hops: number
  imbalance_pct: number
  total_bytes: number
}

export interface ScanElementEntry {
  id: number
  kind: ScanElementKind
  name: string
  hier_path: string
  clock_domain: string | null
  cell_count: number
  bbox_um: [number, number, number, number]
  cx_um: number
  cy_um: number
  intra_span_um: number
  nearest_peer_um: number | null
  nearest_peer_id: number | null
  cluster_id: number | null
  cts_root_um: [number, number] | null
  cts_dist_um: number | null
  nearest_pin_name: string | null
  nearest_pin_um: number | null
  nearest_pin_pos_um: [number, number] | null
  in_macro_channel: boolean
  note: string | null
}

export interface OccClusterEntry {
  cluster_id: number
  occ_ids: number[]
  size: number
  bbox_um: [number, number, number, number]
  cx_um: number
  cy_um: number
  span_um: number
  mean_pair_um: number
  min_pair_um: number
  clock_domains: string[]
}

export interface OccClusterSummary {
  occ_count: number
  default_threshold_um: number
  clustered_occ_count: number
  cluster_count: number
  max_cluster_size: number
  min_pair_um: number | null
  median_nnd_um: number | null
  max_pair_um: number | null
  hull_bbox_um: [number, number, number, number] | null
  spread_area_ratio: number
  clusters: OccClusterEntry[]
}

export interface ScanChainSummary {
  id: number
  name: string
  partition: string | null
  start_name: string | null
  stop_name: string | null
  node_count: number
  ff_count: number
  bit_count: number
  ordered_count: number
  floating_count: number
  unresolved_count: number
  bbox_um: [number, number, number, number] | null
  total_wl_um: number
  mst_lb_um: number
  detour_ratio: number
  mean_hop_um: number
  p95_hop_um: number
  max_hop_um: number
  long_hop_count: number
  cross_macro_hop_count: number
  part_no: number | null
  offset: number
  length: number
}

export interface ScanLongHopEntry {
  chain_id: number
  chain_name: string
  hop_index: number
  x0_um: number
  y0_um: number
  x1_um: number
  y1_um: number
  manhattan_um: number
  crosses_macro: boolean
  crossed_macro_name: string | null
}

export interface ScanPartitionSummary {
  name: string
  chain_count: number
  ff_count: number
  bit_count: number
  total_wl_um: number
  bbox_um: [number, number, number, number] | null
}

export interface ScanPackTotals {
  occ_count: number
  occ_cluster_count: number
  occ_clustered_count: number
  edt_count: number
  wbr_count: number
  lockup_count: number
  sib_count: number
  pse_count: number
  other_dft_count: number
  chain_count: number
  partition_count: number
  total_scan_ffs: number
  total_scan_bits: number
  unresolved_scan_ffs: number
  min_chain_bits: number
  median_chain_bits: number
  max_chain_bits: number
  imbalance_pct: number
  total_wirelength_um: number
  mean_detour_ratio: number
  p95_hop_um: number
  max_hop_um: number
  total_long_hops: number
  total_cross_macro_hops: number
  long_hop_threshold_um: number
  non_scan_ff_count: number | null
  scan_coverage_pct: number | null
}

export interface ScanPackIndex {
  format: 'design-atlas.fp-scan'
  format_version: 1
  pack_id: string
  fp_ver: string
  design_stage?: string | null
  design_name: string
  source_tool: 'def' | 'tessent' | 'dftmax' | 'fc' | 'innovus' | 'mixed'
  has_scan_def: boolean
  die_bbox_um: [number, number, number, number]
  occ_analysis: OccClusterSummary
  occ_elements: ScanElementEntry[]
  dft_elements: ScanElementEntry[]
  chains: ScanChainSummary[]
  long_hops: ScanLongHopEntry[]
  partitions: ScanPartitionSummary[]
  parts: { part_no: number; sha256: string; byte_length: number }[]
  totals: ScanPackTotals
}

export interface DecodedScanChainPolyline {
  chainId: number
  xs: Float32Array
  ys: Float32Array
  flags: Uint8Array
}

export interface ScanViewState {
  enabled: boolean
  showOcc: boolean
  showOccClusters: boolean
  showOccCtsLinks: boolean
  showChains: boolean
  showLongHops: boolean
  showCrossMacroOnly: boolean
  showDftElements: boolean
  elementKind: ScanElementKindFilter
  partition: string | null
  selectedChainIds: number[]
  selectedClusterId: number | null
  highlightedHop: { chainId: number; hopIndex: number } | null
  occClusterThresholdUm: number | null
}

export const DEFAULT_SCAN_VIEW_STATE: ScanViewState = {
  enabled: false,
  showOcc: true,
  showOccClusters: true,
  showOccCtsLinks: true,
  showChains: true,
  showLongHops: true,
  showCrossMacroOnly: false,
  showDftElements: true,
  elementKind: 'all',
  partition: null,
  selectedChainIds: [],
  selectedClusterId: null,
  highlightedHop: null,
  occClusterThresholdUm: null,
}

export const SCAN_ELEMENT_META: Record<ScanElementKind, { label: string; short: string; color: string }> = {
  occ: { label: 'OCC Controller', short: 'OCC', color: '#f97316' },
  edt_decomp: { label: 'EDT Decompressor', short: 'DECOMP', color: '#06b6d4' },
  edt_comp: { label: 'EDT Compactor', short: 'COMP', color: '#0ea5e9' },
  edt: { label: 'EDT Codec', short: 'EDT', color: '#0284c7' },
  wbr: { label: 'Wrapper (WBR)', short: 'WBR', color: '#10b981' },
  lockup: { label: 'Lockup Latch', short: 'LOCKUP', color: '#eab308' },
  sib: { label: 'IJTAG SIB', short: 'SIB', color: '#a855f7' },
  pse: { label: 'Pipelined SE', short: 'PSE', color: '#ec4899' },
  other: { label: 'Other DFT', short: 'DFT', color: '#94a3b8' },
}

export const SCAN_CHAIN_PALETTE = [
  '#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#22d3ee', '#c084fc', '#4ade80',
  '#f472b6', '#60a5fa', '#facc15', '#2dd4bf',
]

/** Recompute single-linkage OCC clusters live in browser for any user threshold (mirrors Python verbatim). */
export function recomputeOccClusters(
  occs: ScanElementEntry[],
  dieBboxUm: [number, number, number, number],
  thresholdUm: number,
): { summary: OccClusterSummary; clusterByOccId: Map<number, number> } {
  const [x0, y0, x1, y1] = dieBboxUm
  const dieArea = Math.max(1e-6, (x1 - x0) * (y1 - y0))
  const thresh = Math.max(1.0, thresholdUm)
  const n = occs.length
  const clusterByOccId = new Map<number, number>()
  if (n === 0) {
    return {
      summary: {
        occ_count: 0,
        default_threshold_um: thresh,
        clustered_occ_count: 0,
        cluster_count: 0,
        max_cluster_size: 0,
        min_pair_um: null,
        median_nnd_um: null,
        max_pair_um: null,
        hull_bbox_um: null,
        spread_area_ratio: 0,
        clusters: [],
      },
      clusterByOccId,
    }
  }

  const adj: number[][] = Array.from({ length: n }, () => [])
  const nnds: number[] = []
  let minPair: number | null = null
  let maxPair: number | null = null

  for (let i = 0; i < n; i++) {
    let bestD = Infinity
    const xi = occs[i].cx_um
    const yi = occs[i].cy_um
    for (let j = 0; j < n; j++) {
      if (i === j) continue
      const d = Math.hypot(xi - occs[j].cx_um, yi - occs[j].cy_um)
      if (d < bestD) bestD = d
      if (j > i) {
        if (minPair === null || d < minPair) minPair = d
        if (maxPair === null || d > maxPair) maxPair = d
        if (d <= thresh) {
          adj[i].push(j)
          adj[j].push(i)
        }
      }
    }
    if (Number.isFinite(bestD)) nnds.push(bestD)
  }

  const visited = new Uint8Array(n)
  const rawComps: number[][] = []
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue
    const comp: number[] = []
    const queue: number[] = [i]
    visited[i] = 1
    for (let qh = 0; qh < queue.length; qh++) {
      const u = queue[qh]
      comp.push(u)
      for (const v of adj[u]) {
        if (!visited[v]) {
          visited[v] = 1
          queue.push(v)
        }
      }
    }
    if (comp.length >= 2) {
      comp.sort((a, b) => a - b)
      rawComps.push(comp)
    }
  }

  const built: { sortKey: [number, number, number]; comp: number[]; entry: OccClusterEntry }[] = []
  for (const comp of rawComps) {
    let bx0 = Infinity
    let by0 = Infinity
    let bx1 = -Infinity
    let by1 = -Infinity
    let sx = 0
    let sy = 0
    const domains = new Set<string>()
    for (const idx of comp) {
      const e = occs[idx]
      bx0 = Math.min(bx0, e.bbox_um[0])
      by0 = Math.min(by0, e.bbox_um[1])
      bx1 = Math.max(bx1, e.bbox_um[2])
      by1 = Math.max(by1, e.bbox_um[3])
      sx += e.cx_um
      sy += e.cy_um
      if (e.clock_domain) domains.add(e.clock_domain)
    }
    const span = Math.hypot(bx1 - bx0, by1 - by0)
    let pairSum = 0
    let pairCnt = 0
    let pairMin = Infinity
    for (let a = 0; a < comp.length; a++) {
      for (let b = a + 1; b < comp.length; b++) {
        const d = Math.hypot(occs[comp[a]].cx_um - occs[comp[b]].cx_um, occs[comp[a]].cy_um - occs[comp[b]].cy_um)
        pairSum += d
        pairCnt++
        if (d < pairMin) pairMin = d
      }
    }
    const occIds = comp.map(idx => occs[idx].id)
    built.push({
      sortKey: [-comp.length, span, occIds[0]],
      comp,
      entry: {
        cluster_id: 0,
        occ_ids: occIds,
        size: comp.length,
        bbox_um: [round2(bx0), round2(by0), round2(bx1), round2(by1)],
        cx_um: round2(sx / comp.length),
        cy_um: round2(sy / comp.length),
        span_um: round2(span),
        mean_pair_um: round2(pairCnt > 0 ? pairSum / pairCnt : 0),
        min_pair_um: round2(Number.isFinite(pairMin) ? pairMin : 0),
        clock_domains: Array.from(domains).sort(),
      },
    })
  }
  built.sort((a, b) => (a.sortKey[0] - b.sortKey[0]) || (a.sortKey[1] - b.sortKey[1]) || (a.sortKey[2] - b.sortKey[2]))

  const clusters: OccClusterEntry[] = []
  let clusteredCount = 0
  built.forEach((b, cid) => {
    clusters.push({ ...b.entry, cluster_id: cid })
    for (const idx of b.comp) {
      clusterByOccId.set(occs[idx].id, cid)
      clusteredCount++
    }
  })

  let hx0 = Infinity
  let hy0 = Infinity
  let hx1 = -Infinity
  let hy1 = -Infinity
  for (const e of occs) {
    hx0 = Math.min(hx0, e.bbox_um[0])
    hy0 = Math.min(hy0, e.bbox_um[1])
    hx1 = Math.max(hx1, e.bbox_um[2])
    hy1 = Math.max(hy1, e.bbox_um[3])
  }
  const hullArea = Math.max(0, hx1 - hx0) * Math.max(0, hy1 - hy0)
  nnds.sort((a, b) => a - b)
  const mid = Math.floor(nnds.length / 2)
  const medianNnd = nnds.length === 0
    ? null
    : round2(nnds.length % 2 === 1 ? nnds[mid] : 0.5 * (nnds[mid - 1] + nnds[mid]))

  return {
    summary: {
      occ_count: n,
      default_threshold_um: round2(thresh),
      clustered_occ_count: clusteredCount,
      cluster_count: clusters.length,
      max_cluster_size: clusters.reduce((m, c) => Math.max(m, c.size), 0),
      min_pair_um: minPair !== null ? round2(minPair) : null,
      median_nnd_um: medianNnd,
      max_pair_um: maxPair !== null ? round2(maxPair) : null,
      hull_bbox_um: [round2(hx0), round2(hy0), round2(hx1), round2(hy1)],
      spread_area_ratio: Math.min(1, Math.max(0, Math.round((hullArea / dieArea) * 10000) / 10000)),
      clusters,
    },
    clusterByOccId,
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}

export async function decodeScanChainPolyline(
  compBytes: Uint8Array,
  chainId: number,
  dieBboxUm: [number, number, number, number],
): Promise<DecodedScanChainPolyline> {
  const raw = await inflateZlib(compBytes)
  if (raw.byteLength < 6) throw new Error('Truncated scan chain polyline')
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const n = dv.getUint32(0, true)
  const ver = dv.getUint16(4, true)
  if (ver !== 1) throw new Error(`Unsupported scan chain polyline version ${ver}`)
  const expected = 6 + n * 5
  if (raw.byteLength !== expected) throw new Error('Scan chain polyline length mismatch')
  const [x0, y0, x1, y1] = dieBboxUm
  const dx = Math.max(1e-9, x1 - x0)
  const dy = Math.max(1e-9, y1 - y0)
  const xs = new Float32Array(n)
  const ys = new Float32Array(n)
  const flags = new Uint8Array(n)
  const xOff = 6
  const yOff = 6 + n * 2
  const fOff = 6 + n * 4
  for (let i = 0; i < n; i++) {
    const xq = dv.getUint16(xOff + i * 2, true)
    const yq = dv.getUint16(yOff + i * 2, true)
    xs[i] = x0 + (xq / 65535) * dx
    ys[i] = y0 + (yq / 65535) * dy
    flags[i] = raw[fOff + i]
  }
  return { chainId, xs, ys, flags }
}

export type FetchScanBinary = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>

export class ScanPackStore {
  readonly index: ScanPackIndex
  readonly chainById: Map<number, ScanChainSummary>
  readonly occById: Map<number, ScanElementEntry>
  private readonly polylines = new Map<number, DecodedScanChainPolyline>()
  private readonly inflight = new Map<number, Promise<DecodedScanChainPolyline | null>>()
  private readonly parts: PartBodyCache
  private readonly clusterCache = new Map<number, { summary: OccClusterSummary; clusterByOccId: Map<number, number> }>()
  private disposed = false

  constructor(
    index: ScanPackIndex,
    opts?: {
      summary?: ScanPackSummary | null
      fetchBinary?: FetchScanBinary | null
      fetchMultiSlices?: FetchMultiArtifactSlices | null
    },
  ) {
    this.index = index
    this.chainById = new Map(index.chains.map(c => [c.id, c]))
    this.occById = new Map(index.occ_elements.map(o => [o.id, o]))
    this.parts = new PartBodyCache({
      frameSpec: SCAN_PACK_FRAME_SPEC,
      fetchBytes: opts?.fetchBinary ?? null,
      fetchMultiSlices: opts?.fetchMultiSlices ?? null,
      headerSize: SCAN_HEADER_SIZE,
    })
    this.parts.addParts(opts?.summary?.parts)
  }

  dispose(): void {
    this.disposed = true
    this.parts.dispose()
    this.polylines.clear()
    this.inflight.clear()
    this.clusterCache.clear()
  }

  getOccAnalysis(thresholdUm?: number | null): { summary: OccClusterSummary; clusterByOccId: Map<number, number> } {
    const defT = this.index.occ_analysis.default_threshold_um
    const effT = thresholdUm && Number.isFinite(thresholdUm) && thresholdUm > 0 ? round2(thresholdUm) : defT
    if (Math.abs(effT - defT) < 0.05) {
      const m = new Map<number, number>()
      for (const el of this.index.occ_elements) {
        if (el.cluster_id !== null && el.cluster_id !== undefined) m.set(el.id, el.cluster_id)
      }
      return { summary: this.index.occ_analysis, clusterByOccId: m }
    }
    const cached = this.clusterCache.get(effT)
    if (cached) return cached
    const res = recomputeOccClusters(this.index.occ_elements, this.index.die_bbox_um, effT)
    if (this.clusterCache.size > 32) this.clusterCache.clear()
    this.clusterCache.set(effT, res)
    return res
  }

  getPolyline(chainId: number): DecodedScanChainPolyline | null {
    return this.polylines.get(chainId) ?? null
  }

  async preloadChainPolylines(chainIds: number[], signal?: AbortSignal): Promise<Map<number, DecodedScanChainPolyline>> {
    const out = new Map<number, DecodedScanChainPolyline>()
    const toLoad: ScanChainSummary[] = []
    for (const cid of chainIds) {
      const hit = this.polylines.get(cid)
      if (hit) {
        out.set(cid, hit)
        continue
      }
      const ch = this.chainById.get(cid)
      if (ch && ch.part_no !== null && ch.length > 0) toLoad.push(ch)
    }
    if (toLoad.length === 0 || this.disposed) return out

    try {
      const slices = await Promise.all(
        toLoad.map(ch => this.parts.loadSlice(ch.part_no as number, ch.offset, ch.length, signal)),
      )
      if (this.disposed || signal?.aborted) return out
      await Promise.all(
        toLoad.map(async (ch, i) => {
          const sl = slices[i]
          if (!sl || sl.byteLength === 0) return
          try {
            const poly = await decodeScanChainPolyline(sl, ch.id, this.index.die_bbox_um)
            if (!this.disposed) {
              this.polylines.set(ch.id, poly)
              out.set(ch.id, poly)
            }
          } catch {
            // Skip corrupted individual chain slice cleanly
          }
        }),
      )
    } catch {
      // Aborted or network failure
    }
    return out
  }
}

export async function loadScanPackStore(
  summary: ScanPackSummary,
  fetchBinary: FetchScanBinary,
  signal?: AbortSignal,
  fetchMultiSlices?: FetchMultiArtifactSlices | null,
): Promise<ScanPackStore> {
  const idxBuf = await fetchBinary(summary.index_artifact_id, signal)
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const index = await decodeDafpJsonIndex<ScanPackIndex>(idxBuf, SCAN_PACK_FRAME_SPEC)
  return new ScanPackStore(index, {
    summary,
    fetchBinary,
    fetchMultiSlices,
  })
}
