/**
 * Browser loader, decoder & synthetic demo builder for anonymized Clock Tree Pack (`DAFPCTS1` v1).
 *
 * Binary contract matches `common/floorplan/cts_pack.py` verbatim (alignment-ordered SoA).
 * Uses native `DecompressionStream('deflate')` with zero external libraries.
 */

import type { FloorplanScene } from './floorplanApi'

export const CTS_PACK_MAGIC = 'DAFPCTS1'
export const CTS_HEADER_SIZE = 16
export const CTS_NO_TIMING_I32 = -2147483648
export const CTS_NO_SKEW_I16 = -32768
export const CTS_NO_BOUND = 65535
export const CTS_NO_SKEW_GROUP = 65535

export const CTS_ROLE_ROOT = 0
export const CTS_ROLE_BUF = 1
export const CTS_ROLE_INV = 2
export const CTS_ROLE_ICG = 3
export const CTS_ROLE_MUX = 4
export const CTS_ROLE_DIV = 5
export const CTS_ROLE_LOGIC = 6

export const CTS_ROLE_LABELS: readonly string[] = ['Root', 'BUF', 'INV', 'ICG', 'MUX', 'DIV', 'Logic']
export const CTS_ROLE_COLORS: readonly string[] = ['#1e3a8a', '#2563eb', '#0891b2', '#9333ea', '#d97706', '#059669', '#64748b']

export const CTS_NODE_FLAG_RECONVERGENT = 1 << 0
export const CTS_NODE_FLAG_OUT_OF_BOUND = 1 << 1
export const CTS_NODE_FLAG_SLEW_VIOL = 1 << 2

export const CTS_SINK_FLAG_MACRO_CLK = 1 << 0
export const CTS_SINK_FLAG_LATCH = 1 << 1
export const CTS_SINK_FLAG_OUT_OF_BOUND = 1 << 2
export const CTS_SINK_FLAG_SKEW_OUTLIER = 1 << 3
export const CTS_SINK_FLAG_SLEW_VIOL = 1 << 4

export const CTS_ROUTE_FLAG_TRUNK = 1 << 0
export const CTS_ROUTE_FLAG_LEAF = 1 << 1
export const CTS_ROUTE_FLAG_NDR = 1 << 2
export const CTS_ROUTE_FLAG_SHIELD = 1 << 3

/** High-contrast discrete EDA depth palette (Level 0 → Level 11+). */
export const CTS_DEPTH_PALETTE: readonly string[] = [
  '#1d4ed8', // L0 Root - deep blue
  '#0284c7', // L1 - sky/azure
  '#0d9488', // L2 - teal
  '#16a34a', // L3 - emerald
  '#65a30d', // L4 - lime
  '#d97706', // L5 - amber
  '#ea580c', // L6 - orange
  '#dc2626', // L7 - crimson
  '#c026d3', // L8 - fuchsia
  '#7c3aed', // L9 - violet
  '#4f46e5', // L10 - indigo
  '#be123c', // L11+ - rose
]

/** Classic EDA metal-layer palette (M2..M9). */
export const CTS_METAL_PALETTE: readonly string[] = [
  '#2563eb', // M2
  '#dc2626', // M3
  '#16a34a', // M4
  '#d97706', // M5
  '#7c3aed', // M6
  '#0891b2', // M7
  '#db2777', // M8
  '#4f46e5', // M9
]

export const CTS_CLOCK_PALETTE: readonly string[] = [
  '#2563eb',
  '#9333ea',
  '#059669',
  '#ea580c',
  '#0284c7',
  '#dc2626',
  '#ca8a04',
  '#db2777',
]

export type CtsColorMode = 'depth' | 'latency' | 'skew' | 'slew' | 'clock' | 'bound'
export type CtsRouteColorMode = 'metal' | 'depth' | 'clock' | 'trunk_leaf'

export interface CtsViewState {
  enabled: boolean
  clockId: number | null // null = all clocks
  colorBy: CtsColorMode
  routeColorBy: CtsRouteColorMode
  showBounds: boolean
  showClockCells: boolean
  showSinks: boolean
  showTrunkRoutes: boolean
  showLeafRoutes: boolean
  showMacroSinks: boolean
  highlightNdrShield: boolean
  selectedDepth: number | null
  selectedBoundId: number | null
  selectedNodeId: number | null
  selectedSinkIdx: number | null
  latencyRangePs: [number, number] | null
  skewRangePs: [number, number] | null
}

export const DEFAULT_CTS_VIEW_STATE: CtsViewState = {
  enabled: false,
  clockId: null,
  colorBy: 'depth',
  routeColorBy: 'depth',
  showBounds: true,
  showClockCells: false,
  showSinks: true,
  showTrunkRoutes: false,
  showLeafRoutes: false,
  showMacroSinks: true,
  highlightNdrShield: false,
  selectedDepth: null,
  selectedBoundId: null,
  selectedNodeId: null,
  selectedSinkIdx: null,
  latencyRangePs: null,
  skewRangePs: null,
}

export interface CtsPackSummary {
  pack_id: string
  format_version: number
  index_artifact_id: string
  parts: { part_no: number; artifact_id: string; byte_length: number }[]
  source_tool: 'icc2' | 'fc' | 'innovus' | 'def' | 'mixed'
  routing_mode: 'full' | 'trunk' | 'none'
  corner: string
  clock_count: number
  bound_count: number
  node_count: number
  sink_count: number
  route_seg_count: number
  max_depth: number
  global_worst_skew_ps: number | null
  out_of_bound_sinks: number
  total_bytes: number
}

export interface CtsHistogram {
  min_val: number
  bin_width: number
  counts: number[]
}

export interface CtsClockSummary {
  id: number
  name: string
  root_pin: string
  root_x: number
  root_y: number
  source_tool: 'icc2' | 'fc' | 'innovus' | 'def' | 'mixed'
  corner: string
  has_timing: boolean
  cell_count: number
  sink_count: number
  macro_sink_count: number
  route_seg_count: number
  trunk_seg_count: number
  min_depth: number
  max_depth: number
  min_latency_ps: number | null
  median_latency_ps: number | null
  max_latency_ps: number | null
  global_skew_ps: number | null
  max_slew_ps: number | null
  out_of_bound_sinks: number
  depth_hist: number[]
  latency_hist: CtsHistogram | null
  skew_hist: CtsHistogram | null
  skew_groups: string[]
}

export interface CtsBoundSummary {
  id: number
  name: string
  bound_type: 'fence' | 'guide' | 'soft' | 'exclusive' | 'movebound' | 'region'
  polygons: [number, number][][]
  member_patterns: string[]
  sink_count: number
  violation_sink_count: number
  clock_cell_count: number
}

export interface CtsMacroSink {
  macro_inst: string
  pin_name: string
  clock_id: number
  parent_node_id: number
  depth: number
  x: number
  y: number
  arrival_ps: number | null
  skew_ps: number | null
  slew_ps: number | null
  bound_id: number
  out_of_bound: boolean
}

export interface CtsPackBlockRef {
  kind: 'nodes' | 'sinks' | 'routes'
  part_no: number
  offset: number
  length: number
  item_count: number
}

export interface CtsPackIndex {
  format: 'design-atlas.fp-cts'
  format_version: 1
  pack_id: string
  fp_ver: string
  design_name: string
  source_tool: 'icc2' | 'fc' | 'innovus' | 'def' | 'mixed'
  routing_mode: 'full' | 'trunk' | 'none'
  corner: string
  die_bbox_um: [number, number, number, number]
  metal_layers: string[]
  wire_widths_um: number[]
  skew_groups: string[]
  clocks: CtsClockSummary[]
  bounds: CtsBoundSummary[]
  macro_sinks: CtsMacroSink[]
  blocks: CtsPackBlockRef[]
  parts: { part_no: number; sha256: string; byte_length: number }[]
  totals: {
    clock_count: number
    bound_count: number
    node_count: number
    sink_count: number
    macro_sink_count: number
    route_seg_count: number
    trunk_seg_count: number
    max_depth: number
    global_worst_skew_ps: number | null
    out_of_bound_sinks: number
    uncompressed_bytes: number
  }
}

export interface DecodedCtsNodes {
  count: number
  nodeId: Uint32Array
  parentId: Int32Array
  arrivalPs: Float32Array // NaN if unavailable
  sinkCount: Uint32Array
  clockId: Uint16Array
  skewGroupId: Uint16Array
  xUm: Float32Array
  yUm: Float32Array
  slewPs: Float32Array
  fanout: Uint16Array
  boundId: Uint16Array
  depth: Uint8Array
  role: Uint8Array
  flags: Uint8Array
}

export interface DecodedCtsSinks {
  count: number
  parentNodeId: Int32Array
  arrivalPs: Float32Array // NaN if unavailable
  clockId: Uint16Array
  skewGroupId: Uint16Array
  xUm: Float32Array
  yUm: Float32Array
  skewPs: Float32Array // NaN if unavailable
  slewPs: Float32Array
  boundId: Uint16Array
  depth: Uint8Array
  flags: Uint8Array
}

export interface DecodedCtsRoutes {
  count: number
  clockId: Uint16Array
  x0Um: Float32Array
  y0Um: Float32Array
  x1Um: Float32Array
  y1Um: Float32Array
  depth: Uint8Array
  layerIdx: Uint8Array
  widthIdx: Uint8Array
  flags: Uint8Array
}

export interface CtsSinkRecord {
  sinkIdx: number
  label: string
  macroInst: string | null
  kind: 'FF' | 'Latch' | 'Macro CLK'
  sinkRole: 'Implicit Sink' | 'Macro Sink'
  clockId: number
  clockName: string
  skewGroupId: number
  skewGroupName: string
  depth: number
  arrivalPs: number | null
  skewPs: number | null
  slewPs: number | null
  boundId: number
  boundName: string
  outOfBound: boolean
  skewOutlier: boolean
  slewViol: boolean
  parentNodeId: number
  parentDepth: number | null
  parentRoleLabel: string
  xUm: number
  yUm: number
}

export interface CtsPathStage {
  kind: 'node' | 'sink'
  idLabel: string
  roleLabel: string
  depth: number
  arrivalPs: number | null
  stageDelayPs: number | null
  slewPs: number | null
  xUm: number
  yUm: number
  nodeId: number | null
}

export class CtsPackStore {
  readonly index: CtsPackIndex
  readonly nodes: DecodedCtsNodes
  readonly sinks: DecodedCtsSinks
  readonly routes: DecodedCtsRoutes
  readonly nodeIdxById: Map<number, number>
  readonly childrenByNodeId: Map<number, number[]>
  readonly rootsByClockId: Map<number, number[]>
  readonly clockNameById: Map<number, string>
  readonly boundNameById: Map<number, string>
  readonly macroSinkBySinkIdx: Map<number, CtsMacroSink>

  constructor(index: CtsPackIndex, nodes: DecodedCtsNodes, sinks: DecodedCtsSinks, routes: DecodedCtsRoutes) {
    this.index = index
    this.nodes = nodes
    this.sinks = sinks
    this.routes = routes
    this.nodeIdxById = new Map()
    this.childrenByNodeId = new Map()
    this.rootsByClockId = new Map()
    this.clockNameById = new Map(index.clocks.map(c => [c.id, c.name]))
    this.boundNameById = new Map(index.bounds.map(b => [b.id, b.name]))
    this.macroSinkBySinkIdx = new Map()

    for (let i = 0; i < nodes.count; i++) {
      const nid = nodes.nodeId[i]
      const pid = nodes.parentId[i]
      const cid = nodes.clockId[i]
      this.nodeIdxById.set(nid, i)
      if (pid < 0) {
        const list = this.rootsByClockId.get(cid) || []
        list.push(nid)
        this.rootsByClockId.set(cid, list)
      } else {
        const list = this.childrenByNodeId.get(pid) || []
        list.push(nid)
        this.childrenByNodeId.set(pid, list)
      }
    }

    // Match indexed Hard Macro CLK pin entries to their corresponding SoA sink indices
    if (index.macro_sinks.length > 0 && sinks.count > 0) {
      const usedMacro = new Uint8Array(index.macro_sinks.length)
      for (let i = 0; i < sinks.count; i++) {
        if ((sinks.flags[i] & CTS_SINK_FLAG_MACRO_CLK) === 0) continue
        const sx = sinks.xUm[i]
        const sy = sinks.yUm[i]
        const scid = sinks.clockId[i]
        let bestIdx = -1
        let bestD2 = Infinity
        for (let j = 0; j < index.macro_sinks.length; j++) {
          if (usedMacro[j]) continue
          const ms = index.macro_sinks[j]
          if (ms.clock_id !== scid) continue
          const d2 = (ms.x - sx) ** 2 + (ms.y - sy) ** 2
          if (d2 < bestD2) {
            bestD2 = d2
            bestIdx = j
          }
        }
        if (bestIdx >= 0 && bestD2 < 25) {
          usedMacro[bestIdx] = 1
          this.macroSinkBySinkIdx.set(i, index.macro_sinks[bestIdx])
        }
      }
    }
  }

  collectSubtreeNodeIds(rootNodeId: number): Set<number> {
    const out = new Set<number>()
    const stack = [rootNodeId]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (out.has(cur)) continue
      out.add(cur)
      const kids = this.childrenByNodeId.get(cur)
      if (kids) {
        for (const k of kids) stack.push(k)
      }
    }
    return out
  }

  getNodeAncestors(nodeId: number): number[] {
    const chain: number[] = []
    const seen = new Set<number>()
    let cur = nodeId
    while (cur >= 0 && !seen.has(cur)) {
      seen.add(cur)
      chain.push(cur)
      const idx = this.nodeIdxById.get(cur)
      if (idx === undefined) break
      cur = this.nodes.parentId[idx]
    }
    return chain.reverse()
  }

  getSinkRecord(sinkIdx: number): CtsSinkRecord | null {
    const s = this.sinks
    if (sinkIdx < 0 || sinkIdx >= s.count) return null
    const flg = s.flags[sinkIdx]
    const isMacro = (flg & CTS_SINK_FLAG_MACRO_CLK) !== 0
    const isLatch = (flg & CTS_SINK_FLAG_LATCH) !== 0
    const ms = isMacro ? this.macroSinkBySinkIdx.get(sinkIdx) : undefined
    const kind: CtsSinkRecord['kind'] = isMacro ? 'Macro CLK' : isLatch ? 'Latch' : 'FF'
    const label = ms
      ? `${ms.macro_inst}/${ms.pin_name}`
      : isMacro
        ? `MACRO_CLK #${String(sinkIdx + 1).padStart(4, '0')}`
        : isLatch
          ? `LATCH #${String(sinkIdx + 1).padStart(4, '0')}`
          : `FF #${String(sinkIdx + 1).padStart(4, '0')}`
    const cid = s.clockId[sinkIdx]
    const sgId = s.skewGroupId[sinkIdx]
    const bid = s.boundId[sinkIdx]
    const pNid = s.parentNodeId[sinkIdx]
    const pIdx = this.nodeIdxById.get(pNid)
    const arr = s.arrivalPs[sinkIdx]
    const skw = s.skewPs[sinkIdx]
    const slw = s.slewPs[sinkIdx]
    return {
      sinkIdx,
      label,
      macroInst: ms ? ms.macro_inst : null,
      kind,
      sinkRole: isMacro ? 'Macro Sink' : 'Implicit Sink',
      clockId: cid,
      clockName: this.clockNameById.get(cid) || `clk_${cid}`,
      skewGroupId: sgId,
      skewGroupName: sgId !== CTS_NO_SKEW_GROUP ? (this.index.skew_groups[sgId] || `sg_${sgId}`) : 'default',
      depth: s.depth[sinkIdx],
      arrivalPs: Number.isFinite(arr) ? Number(arr.toFixed(1)) : null,
      skewPs: Number.isFinite(skw) ? Number(skw.toFixed(1)) : null,
      slewPs: slw > 0 ? Number(slw.toFixed(1)) : null,
      boundId: bid,
      boundName: bid !== CTS_NO_BOUND ? (this.boundNameById.get(bid) || `BND_${bid}`) : '—',
      outOfBound: (flg & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0,
      skewOutlier: (flg & CTS_SINK_FLAG_SKEW_OUTLIER) !== 0,
      slewViol: (flg & CTS_SINK_FLAG_SLEW_VIOL) !== 0,
      parentNodeId: pNid,
      parentDepth: pIdx !== undefined ? this.nodes.depth[pIdx] : null,
      parentRoleLabel: pIdx !== undefined ? (CTS_ROLE_LABELS[this.nodes.role[pIdx]] || 'Cell') : '—',
      xUm: Number(s.xUm[sinkIdx].toFixed(1)),
      yUm: Number(s.yUm[sinkIdx].toFixed(1)),
    }
  }

  getSinkPathToRoot(sinkIdx: number): CtsPathStage[] {
    const rec = this.getSinkRecord(sinkIdx)
    if (!rec) return []
    const stages: CtsPathStage[] = []
    let prevArr: number | null = null
    if (rec.parentNodeId >= 0) {
      const anc = this.getNodeAncestors(rec.parentNodeId)
      for (const nid of anc) {
        const idx = this.nodeIdxById.get(nid)
        if (idx === undefined) continue
        const arrRaw = this.nodes.arrivalPs[idx]
        const arr = Number.isFinite(arrRaw) ? Number(arrRaw.toFixed(1)) : null
        const delta = arr !== null && prevArr !== null ? Number((arr - prevArr).toFixed(1)) : (arr !== null ? arr : null)
        prevArr = arr
        stages.push({
          kind: 'node',
          idLabel: `N#${nid}`,
          roleLabel: CTS_ROLE_LABELS[this.nodes.role[idx]] || 'BUF',
          depth: this.nodes.depth[idx],
          arrivalPs: arr,
          stageDelayPs: delta,
          slewPs: this.nodes.slewPs[idx] > 0 ? Number(this.nodes.slewPs[idx].toFixed(1)) : null,
          xUm: this.nodes.xUm[idx],
          yUm: this.nodes.yUm[idx],
          nodeId: nid,
        })
      }
    }
    const sinkDelta = rec.arrivalPs !== null && prevArr !== null ? Number((rec.arrivalPs - prevArr).toFixed(1)) : null
    stages.push({
      kind: 'sink',
      idLabel: rec.label,
      roleLabel: rec.kind,
      depth: rec.depth,
      arrivalPs: rec.arrivalPs,
      stageDelayPs: sinkDelta,
      slewPs: rec.slewPs,
      xUm: rec.xUm,
      yUm: rec.yUm,
      nodeId: null,
    })
    return stages
  }

  findNearestSink(
    xUm: number,
    yUm: number,
    maxDistUm: number,
    view: CtsViewState,
    subtreeNodeIds: Set<number> | null,
  ): number | null {
    if (!view.enabled || !view.showSinks) return null
    const s = this.sinks
    const maxD2 = maxDistUm * maxDistUm
    const hasSubtree = Boolean(subtreeNodeIds && subtreeNodeIds.size > 0)
    let bestIdx = -1
    let bestD2 = maxD2
    for (let i = 0; i < s.count; i++) {
      if (view.clockId !== null && s.clockId[i] !== view.clockId) continue
      const isMacro = (s.flags[i] & CTS_SINK_FLAG_MACRO_CLK) !== 0
      if (isMacro && !view.showMacroSinks) continue
      if (view.selectedDepth !== null && s.depth[i] !== view.selectedDepth) continue
      if (view.selectedBoundId !== null && s.boundId[i] !== view.selectedBoundId) continue
      if (hasSubtree && !subtreeNodeIds!.has(s.parentNodeId[i])) continue
      const arr = s.arrivalPs[i]
      if (view.latencyRangePs && Number.isFinite(arr) && (arr < view.latencyRangePs[0] || arr > view.latencyRangePs[1])) continue
      const skw = s.skewPs[i]
      if (view.skewRangePs && Number.isFinite(skw) && (skw < view.skewRangePs[0] || skw > view.skewRangePs[1])) continue
      const dx = s.xUm[i] - xUm
      const dy = s.yUm[i] - yUm
      const d2 = dx * dx + dy * dy
      if (d2 <= bestD2) {
        bestD2 = d2
        bestIdx = i
      }
    }
    return bestIdx >= 0 ? bestIdx : null
  }
}

export function depthColorHex(depth: number): string {
  return CTS_DEPTH_PALETTE[Math.max(0, Math.min(CTS_DEPTH_PALETTE.length - 1, depth))]
}

export function metalColorHex(layerName: string, layerIdx: number): string {
  const m = /(\d+)/.exec(layerName)
  if (m) {
    const num = Math.max(0, parseInt(m[1], 10) - 2)
    return CTS_METAL_PALETTE[num % CTS_METAL_PALETTE.length]
  }
  return CTS_METAL_PALETTE[Math.abs(layerIdx) % CTS_METAL_PALETTE.length]
}

export function clockColorHex(clockId: number): string {
  return CTS_CLOCK_PALETTE[Math.abs(clockId) % CTS_CLOCK_PALETTE.length]
}

/** Continuous EDA latency/slew spectrum (0 = deep blue, 0.25 = cyan, 0.5 = green, 0.75 = amber, 1 = red). */
export function spectrumRgb(tRaw: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, tRaw))
  const stops: [number, number, number][] = [
    [0.11, 0.31, 0.85], // blue
    [0.03, 0.57, 0.70], // cyan
    [0.09, 0.64, 0.29], // green
    [0.92, 0.70, 0.03], // yellow/amber
    [0.86, 0.15, 0.15], // red
  ]
  const pos = t * (stops.length - 1)
  const i = Math.min(stops.length - 2, Math.floor(pos))
  const f = pos - i
  const a = stops[i]
  const b = stops[i + 1]
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]
}

/** Diverging EDA skew colormap (-1 = early cool blue, 0 = balanced teal/emerald, +1 = late vivid red). */
export function divergingSkewRgb(normRaw: number): [number, number, number] {
  const n = Math.max(-1, Math.min(1, normRaw))
  if (n < 0) {
    const f = 1 + n // 0 at -1 (early), 1 at 0
    return [0.11 + (0.09 - 0.11) * f, 0.31 + (0.64 - 0.31) * f, 0.85 + (0.45 - 0.85) * f]
  }
  const f = n
  return [0.09 + (0.88 - 0.09) * f, 0.64 + (0.14 - 0.64) * f, 0.45 + (0.14 - 0.45) * f]
}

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
  if (buf.byteLength < CTS_HEADER_SIZE) throw new Error('CTS pack frame truncated')
  const view = new DataView(buf)
  const magic = String.fromCharCode(...new Uint8Array(buf, 0, 8))
  if (magic !== CTS_PACK_MAGIC) throw new Error(`Invalid CTS pack magic: ${magic}`)
  const version = view.getUint16(8, true)
  const atype = view.getUint16(10, true)
  const bodyLen = view.getUint32(12, true)
  if (version !== 1 || atype !== expectedType || bodyLen !== buf.byteLength - CTS_HEADER_SIZE) {
    throw new Error('CTS pack frame header mismatch')
  }
  return new Uint8Array(buf, CTS_HEADER_SIZE, bodyLen)
}

function dequant(q: number, lo: number, span: number): number {
  return lo + (q / 65535) * span
}

function emptyNodes(): DecodedCtsNodes {
  return {
    count: 0,
    nodeId: new Uint32Array(0),
    parentId: new Int32Array(0),
    arrivalPs: new Float32Array(0),
    sinkCount: new Uint32Array(0),
    clockId: new Uint16Array(0),
    skewGroupId: new Uint16Array(0),
    xUm: new Float32Array(0),
    yUm: new Float32Array(0),
    slewPs: new Float32Array(0),
    fanout: new Uint16Array(0),
    boundId: new Uint16Array(0),
    depth: new Uint8Array(0),
    role: new Uint8Array(0),
    flags: new Uint8Array(0),
  }
}

function emptySinks(): DecodedCtsSinks {
  return {
    count: 0,
    parentNodeId: new Int32Array(0),
    arrivalPs: new Float32Array(0),
    clockId: new Uint16Array(0),
    skewGroupId: new Uint16Array(0),
    xUm: new Float32Array(0),
    yUm: new Float32Array(0),
    skewPs: new Float32Array(0),
    slewPs: new Float32Array(0),
    boundId: new Uint16Array(0),
    depth: new Uint8Array(0),
    flags: new Uint8Array(0),
  }
}

function emptyRoutes(): DecodedCtsRoutes {
  return {
    count: 0,
    clockId: new Uint16Array(0),
    x0Um: new Float32Array(0),
    y0Um: new Float32Array(0),
    x1Um: new Float32Array(0),
    y1Um: new Float32Array(0),
    depth: new Uint8Array(0),
    layerIdx: new Uint8Array(0),
    widthIdx: new Uint8Array(0),
    flags: new Uint8Array(0),
  }
}

export async function loadCtsPackStore(
  summary: CtsPackSummary,
  fetchBinary: (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>,
  signal?: AbortSignal,
): Promise<CtsPackStore> {
  const idxBuf = await fetchBinary(summary.index_artifact_id, signal)
  const idxBody = parseFrame(idxBuf, 1)
  const idxJsonBytes = await inflateZlib(idxBody)
  const index = JSON.parse(new TextDecoder().decode(idxJsonBytes)) as CtsPackIndex

  const partBodies = new Map<number, Uint8Array>()
  await Promise.all(
    summary.parts.map(async p => {
      const pBuf = await fetchBinary(p.artifact_id, signal)
      partBodies.set(p.part_no, parseFrame(pBuf, 2))
    }),
  )

  const [x0, y0, x1, y1] = index.die_bbox_um
  const dx = Math.max(1e-6, x1 - x0)
  const dy = Math.max(1e-6, y1 - y0)

  let totalNodes = 0
  let totalSinks = 0
  let totalRoutes = 0
  for (const blk of index.blocks) {
    if (blk.kind === 'nodes') totalNodes += blk.item_count
    else if (blk.kind === 'sinks') totalSinks += blk.item_count
    else if (blk.kind === 'routes') totalRoutes += blk.item_count
  }

  const nodes: DecodedCtsNodes = totalNodes > 0 ? {
    count: totalNodes,
    nodeId: new Uint32Array(totalNodes),
    parentId: new Int32Array(totalNodes),
    arrivalPs: new Float32Array(totalNodes),
    sinkCount: new Uint32Array(totalNodes),
    clockId: new Uint16Array(totalNodes),
    skewGroupId: new Uint16Array(totalNodes),
    xUm: new Float32Array(totalNodes),
    yUm: new Float32Array(totalNodes),
    slewPs: new Float32Array(totalNodes),
    fanout: new Uint16Array(totalNodes),
    boundId: new Uint16Array(totalNodes),
    depth: new Uint8Array(totalNodes),
    role: new Uint8Array(totalNodes),
    flags: new Uint8Array(totalNodes),
  } : emptyNodes()

  const sinks: DecodedCtsSinks = totalSinks > 0 ? {
    count: totalSinks,
    parentNodeId: new Int32Array(totalSinks),
    arrivalPs: new Float32Array(totalSinks),
    clockId: new Uint16Array(totalSinks),
    skewGroupId: new Uint16Array(totalSinks),
    xUm: new Float32Array(totalSinks),
    yUm: new Float32Array(totalSinks),
    skewPs: new Float32Array(totalSinks),
    slewPs: new Float32Array(totalSinks),
    boundId: new Uint16Array(totalSinks),
    depth: new Uint8Array(totalSinks),
    flags: new Uint8Array(totalSinks),
  } : emptySinks()

  const routes: DecodedCtsRoutes = totalRoutes > 0 ? {
    count: totalRoutes,
    clockId: new Uint16Array(totalRoutes),
    x0Um: new Float32Array(totalRoutes),
    y0Um: new Float32Array(totalRoutes),
    x1Um: new Float32Array(totalRoutes),
    y1Um: new Float32Array(totalRoutes),
    depth: new Uint8Array(totalRoutes),
    layerIdx: new Uint8Array(totalRoutes),
    widthIdx: new Uint8Array(totalRoutes),
    flags: new Uint8Array(totalRoutes),
  } : emptyRoutes()

  let nOff = 0
  let sOff = 0
  let rOff = 0

  for (const blk of index.blocks) {
    const pBody = partBodies.get(blk.part_no)
    if (!pBody) continue
    const raw = await inflateZlib(pBody.subarray(blk.offset, blk.offset + blk.length))
    const ab = raw.buffer
    const base = raw.byteOffset
    const n = new DataView(ab, base, 4).getUint32(0, true)
    let off = base + 4

    if (blk.kind === 'nodes') {
      const nodeId = new Uint32Array(ab, off, n); off += n * 4
      const parentId = new Int32Array(ab, off, n); off += n * 4
      const arrQ = new Int32Array(ab, off, n); off += n * 4
      const sinkCnt = new Uint32Array(ab, off, n); off += n * 4
      const cid = new Uint16Array(ab, off, n); off += n * 2
      const sgid = new Uint16Array(ab, off, n); off += n * 2
      const xq = new Uint16Array(ab, off, n); off += n * 2
      const yq = new Uint16Array(ab, off, n); off += n * 2
      const slewQ = new Uint16Array(ab, off, n); off += n * 2
      const fo = new Uint16Array(ab, off, n); off += n * 2
      const bid = new Uint16Array(ab, off, n); off += n * 2
      const dep = new Uint8Array(ab, off, n); off += n
      const role = new Uint8Array(ab, off, n); off += n
      const flg = new Uint8Array(ab, off, n)

      nodes.nodeId.set(nodeId, nOff)
      nodes.parentId.set(parentId, nOff)
      nodes.sinkCount.set(sinkCnt, nOff)
      nodes.clockId.set(cid, nOff)
      nodes.skewGroupId.set(sgid, nOff)
      nodes.fanout.set(fo, nOff)
      nodes.boundId.set(bid, nOff)
      nodes.depth.set(dep, nOff)
      nodes.role.set(role, nOff)
      nodes.flags.set(flg, nOff)
      for (let i = 0; i < n; i++) {
        nodes.arrivalPs[nOff + i] = arrQ[i] === CTS_NO_TIMING_I32 ? Number.NaN : arrQ[i] * 0.1
        nodes.slewPs[nOff + i] = slewQ[i] * 0.1
        nodes.xUm[nOff + i] = dequant(xq[i], x0, dx)
        nodes.yUm[nOff + i] = dequant(yq[i], y0, dy)
      }
      nOff += n
    } else if (blk.kind === 'sinks') {
      const parentId = new Int32Array(ab, off, n); off += n * 4
      const arrQ = new Int32Array(ab, off, n); off += n * 4
      const cid = new Uint16Array(ab, off, n); off += n * 2
      const sgid = new Uint16Array(ab, off, n); off += n * 2
      const xq = new Uint16Array(ab, off, n); off += n * 2
      const yq = new Uint16Array(ab, off, n); off += n * 2
      const skewQ = new Int16Array(ab, off, n); off += n * 2
      const slewQ = new Uint16Array(ab, off, n); off += n * 2
      const bid = new Uint16Array(ab, off, n); off += n * 2
      const dep = new Uint8Array(ab, off, n); off += n
      const flg = new Uint8Array(ab, off, n)

      sinks.parentNodeId.set(parentId, sOff)
      sinks.clockId.set(cid, sOff)
      sinks.skewGroupId.set(sgid, sOff)
      sinks.boundId.set(bid, sOff)
      sinks.depth.set(dep, sOff)
      sinks.flags.set(flg, sOff)
      for (let i = 0; i < n; i++) {
        sinks.arrivalPs[sOff + i] = arrQ[i] === CTS_NO_TIMING_I32 ? Number.NaN : arrQ[i] * 0.1
        sinks.skewPs[sOff + i] = skewQ[i] === CTS_NO_SKEW_I16 ? Number.NaN : skewQ[i] * 0.1
        sinks.slewPs[sOff + i] = slewQ[i] * 0.1
        sinks.xUm[sOff + i] = dequant(xq[i], x0, dx)
        sinks.yUm[sOff + i] = dequant(yq[i], y0, dy)
      }
      sOff += n
    } else if (blk.kind === 'routes') {
      const cid = new Uint16Array(ab, off, n); off += n * 2
      const x0q = new Uint16Array(ab, off, n); off += n * 2
      const y0q = new Uint16Array(ab, off, n); off += n * 2
      const x1q = new Uint16Array(ab, off, n); off += n * 2
      const y1q = new Uint16Array(ab, off, n); off += n * 2
      const dep = new Uint8Array(ab, off, n); off += n
      const lay = new Uint8Array(ab, off, n); off += n
      const wid = new Uint8Array(ab, off, n); off += n
      const flg = new Uint8Array(ab, off, n)

      routes.clockId.set(cid, rOff)
      routes.depth.set(dep, rOff)
      routes.layerIdx.set(lay, rOff)
      routes.widthIdx.set(wid, rOff)
      routes.flags.set(flg, rOff)
      for (let i = 0; i < n; i++) {
        routes.x0Um[rOff + i] = dequant(x0q[i], x0, dx)
        routes.y0Um[rOff + i] = dequant(y0q[i], y0, dy)
        routes.x1Um[rOff + i] = dequant(x1q[i], x0, dx)
        routes.y1Um[rOff + i] = dequant(y1q[i], y0, dy)
      }
      rOff += n
    }
  }

  return new CtsPackStore(index, nodes, sinks, routes)
}

// ── Synthetic Demo CTS Pack Generator (for `?demo=1&page=floorplan`) ─────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function buildHist(vals: number[], bins = 20): CtsHistogram | null {
  if (!vals.length) return null
  let lo = Infinity
  let hi = -Infinity
  for (const v of vals) {
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  const span = Math.max(1, hi - lo)
  const bw = Number((span / bins).toFixed(2))
  const counts = new Array<number>(bins).fill(0)
  for (const v of vals) {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor((v - lo) / bw)))
    counts[idx]++
  }
  return { min_val: Number(lo.toFixed(1)), bin_width: bw, counts }
}

export function buildDemoCtsPackStore(scene: FloorplanScene): CtsPackStore {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dw = dx1 - dx0
  const dh = dy1 - dy0
  const rand = mulberry32(scene.scope_kind === 'top' ? 20261130 : 20261131)
  const metalLayers = ['M2', 'M3', 'M4', 'M5', 'M6', 'M7']
  const wireWidths = [0.08, 0.14, 0.24, 0.42]

  // Floorplan bounds tailored to demo die
  const bounds: CtsBoundSummary[] = scene.scope_kind === 'top'
    ? [
        {
          id: 0, name: 'BND_CPU_CLUSTER_FENCE', bound_type: 'fence',
          polygons: [[[dx0 + dw * 0.06, dy0 + dh * 0.50], [dx0 + dw * 0.48, dy0 + dh * 0.50], [dx0 + dw * 0.48, dy0 + dh * 0.94], [dx0 + dw * 0.06, dy0 + dh * 0.94]]],
          member_patterns: ['u_cpu/*'], sink_count: 0, violation_sink_count: 0, clock_cell_count: 0,
        },
        {
          id: 1, name: 'BND_NPU_GPU_EXCLUSIVE', bound_type: 'exclusive',
          polygons: [[[dx0 + dw * 0.52, dy0 + dh * 0.42], [dx0 + dw * 0.94, dy0 + dh * 0.42], [dx0 + dw * 0.94, dy0 + dh * 0.94], [dx0 + dw * 0.52, dy0 + dh * 0.94]]],
          member_patterns: ['u_gpu/*', 'u_npu/*'], sink_count: 0, violation_sink_count: 0, clock_cell_count: 0,
        },
        {
          id: 2, name: 'BND_NOC_GUIDE', bound_type: 'guide',
          polygons: [[[dx0 + dw * 0.18, dy0 + dh * 0.12], [dx0 + dw * 0.82, dy0 + dh * 0.12], [dx0 + dw * 0.82, dy0 + dh * 0.40], [dx0 + dw * 0.18, dy0 + dh * 0.40]]],
          member_patterns: ['u_noc/*', 'u_peri/*'], sink_count: 0, violation_sink_count: 0, clock_cell_count: 0,
        },
      ]
    : [
        {
          id: 0, name: 'BND_ALU_FENCE', bound_type: 'fence',
          polygons: [[[dx0 + dw * 0.30, dy0 + dh * 0.30], [dx0 + dw * 0.72, dy0 + dh * 0.30], [dx0 + dw * 0.72, dy0 + dh * 0.72], [dx0 + dw * 0.30, dy0 + dh * 0.72]]],
          member_patterns: ['u_alu_cluster/*'], sink_count: 0, violation_sink_count: 0, clock_cell_count: 0,
        },
        {
          id: 1, name: 'BND_L1_GUIDE', bound_type: 'guide',
          polygons: [[[dx0 + dw * 0.03, dy0 + dh * 0.38], [dx0 + dw * 0.36, dy0 + dh * 0.38], [dx0 + dw * 0.36, dy0 + dh * 0.96], [dx0 + dw * 0.03, dy0 + dh * 0.96]]],
          member_patterns: ['u_l1/*'], sink_count: 0, violation_sink_count: 0, clock_cell_count: 0,
        },
        {
          id: 2, name: 'BND_CSR_SOFT', bound_type: 'soft',
          polygons: [[[dx0 + dw * 0.22, dy0 + dh * 0.05], [dx0 + dw * 0.56, dy0 + dh * 0.05], [dx0 + dw * 0.56, dy0 + dh * 0.32], [dx0 + dw * 0.22, dy0 + dh * 0.32]]],
          member_patterns: ['u_csr_if/*', 'u_warp/*'], sink_count: 0, violation_sink_count: 0, clock_cell_count: 0,
        },
      ]

  const inBoundBox = (bid: number, x: number, y: number): boolean => {
    const p = bounds[bid].polygons[0]
    return x >= p[0][0] && x <= p[2][0] && y >= p[0][1] && y <= p[2][1]
  }
  const locateBound = (x: number, y: number): number => {
    for (let i = 0; i < bounds.length; i++) if (inBoundBox(i, x, y)) return i
    return CTS_NO_BOUND
  }

  interface TempNode {
    id: number; parentId: number; clockId: number; sgId: number; depth: number; role: number
    x: number; y: number; arr: number; slew: number; fo: number; sinkCnt: number; bid: number; flags: number
  }
  interface TempSink {
    parentId: number; clockId: number; sgId: number; depth: number; x: number; y: number
    arr: number; skew: number; slew: number; bid: number; flags: number
  }
  interface TempRoute {
    clockId: number; x0: number; y0: number; x1: number; y1: number
    depth: number; layerIdx: number; widthIdx: number; flags: number
  }

  const tNodes: TempNode[] = []
  const tSinks: TempSink[] = []
  const tRoutes: TempRoute[] = []
  const macroSinks: CtsMacroSink[] = []
  let nextId = 1

  const addManhattanRoute = (
    clockId: number, x0: number, y0: number, x1: number, y1: number,
    depth: number, layerH: number, layerV: number, widthIdx: number, flags: number, hvFirst = true,
  ) => {
    const mx = hvFirst ? x1 : x0
    const my = hvFirst ? y0 : y1
    if (Math.abs(mx - x0) > 0.2 || Math.abs(my - y0) > 0.2) {
      tRoutes.push({ clockId, x0, y0, x1: mx, y1: my, depth, layerIdx: hvFirst ? layerH : layerV, widthIdx, flags })
    }
    if (Math.abs(x1 - mx) > 0.2 || Math.abs(y1 - my) > 0.2) {
      tRoutes.push({ clockId, x0: mx, y0: my, x1, y1, depth, layerIdx: hvFirst ? layerV : layerH, widthIdx, flags })
    }
  }

  // Clock 0: clk_core (H-tree + Spine + ICG + Full Leaf Routing)
  const pllMacro = scene.macros.find(m => /pll|cmu|clk/i.test(m.inst_name) || /pll/i.test(m.master))
  const c0RootX = pllMacro ? pllMacro.llx + pllMacro.width * 0.7 : dx0 + dw * 0.18
  const c0RootY = pllMacro ? pllMacro.lly + pllMacro.height * 0.8 : dy0 + dh * 0.16
  const c0CenterX = dx0 + dw * 0.50
  const c0CenterY = dy0 + dh * 0.50

  const root0Id = nextId++
  tNodes.push({
    id: root0Id, parentId: -1, clockId: 0, sgId: 0, depth: 0, role: CTS_ROLE_ROOT,
    x: c0RootX, y: c0RootY, arr: 0, slew: 16, fo: 1, sinkCnt: 0, bid: locateBound(c0RootX, c0RootY), flags: 0,
  })
  // Depth 1: Center H-tree trunk root buffer (M7/M6 NDR+Shield)
  const l1Id = nextId++
  tNodes.push({
    id: l1Id, parentId: root0Id, clockId: 0, sgId: 0, depth: 1, role: CTS_ROLE_BUF,
    x: c0CenterX, y: c0CenterY, arr: 88, slew: 22, fo: 4, sinkCnt: 0, bid: locateBound(c0CenterX, c0CenterY), flags: 0,
  })
  addManhattanRoute(0, c0RootX, c0RootY, c0CenterX, c0CenterY, 0, 5, 4, 3, CTS_ROUTE_FLAG_TRUNK | CTS_ROUTE_FLAG_NDR | CTS_ROUTE_FLAG_SHIELD, false)

  // Depth 2: 4 H-tree quadrant splitters
  const quads: [number, number][] = [
    [dx0 + dw * 0.28, dy0 + dh * 0.70],
    [dx0 + dw * 0.72, dy0 + dh * 0.70],
    [dx0 + dw * 0.28, dy0 + dh * 0.30],
    [dx0 + dw * 0.72, dy0 + dh * 0.30],
  ]
  const l4LeafDrivers: { node: TempNode; boundTarget: number; region: [number, number, number, number]; extraDelay: number }[] = []

  quads.forEach(([qx, qy], qi) => {
    const l2Id = nextId++
    const l2Arr = 165 + (qi === 3 ? 14 : qi * 3)
    const bid2 = locateBound(qx, qy)
    tNodes.push({
      id: l2Id, parentId: l1Id, clockId: 0, sgId: 0, depth: 2, role: qi % 2 === 0 ? CTS_ROLE_INV : CTS_ROLE_BUF,
      x: qx, y: qy, arr: l2Arr, slew: 25, fo: 2, sinkCnt: 0, bid: bid2, flags: 0,
    })
    addManhattanRoute(0, c0CenterX, c0CenterY, qx, qy, 1, 5, 4, 3, CTS_ROUTE_FLAG_TRUNK | CTS_ROUTE_FLAG_NDR, true)

    // Depth 3: 2 sub-spine inverters/muxes per quadrant (8 total)
    for (let s = 0; s < 2; s++) {
      const sx = qx + (s === 0 ? -dw * 0.11 : dw * 0.11)
      const sy = qy + (qi < 2 ? (s === 0 ? 0.08 : -0.07) * dh : (s === 0 ? 0.07 : -0.08) * dh)
      const l3Id = nextId++
      const l3Arr = l2Arr + 72 + (s * 4) + (qi === 3 && s === 1 ? 18 : 0)
      tNodes.push({
        id: l3Id, parentId: l2Id, clockId: 0, sgId: 0, depth: 3, role: (qi === 1 && s === 0) ? CTS_ROLE_MUX : CTS_ROLE_INV,
        x: sx, y: sy, arr: l3Arr, slew: 28, fo: 2, sinkCnt: 0, bid: locateBound(sx, sy), flags: 0,
      })
      addManhattanRoute(0, qx, qy, sx, sy, 2, 4, 3, 2, CTS_ROUTE_FLAG_TRUNK | CTS_ROUTE_FLAG_NDR, false)

      // Depth 4: 2 ICGs per sub-spine (16 ICGs)
      for (let g = 0; g < 2; g++) {
        const gx = Math.max(dx0 + dw * 0.08, Math.min(dx1 - dw * 0.08, sx + (g === 0 ? -0.065 : 0.065) * dw))
        const gy = Math.max(dy0 + dh * 0.08, Math.min(dy1 - dh * 0.08, sy + (g === 0 ? 0.05 : -0.05) * dh))
        const l4Id = nextId++
        const l4Arr = l3Arr + 66 + (g * 5)
        const icgNode: TempNode = {
          id: l4Id, parentId: l3Id, clockId: 0, sgId: qi < 2 ? 0 : 1, depth: 4, role: CTS_ROLE_ICG,
          x: gx, y: gy, arr: l4Arr, slew: 31, fo: 2, sinkCnt: 0, bid: locateBound(gx, gy), flags: 0,
        }
        tNodes.push(icgNode)
        addManhattanRoute(0, sx, sy, gx, gy, 3, 3, 2, 2, CTS_ROUTE_FLAG_TRUNK, true)

        // Depth 5: 2 leaf clock buffers under each ICG (32 leaf buffers)
        for (let b = 0; b < 2; b++) {
          const bx = Math.max(dx0 + dw * 0.06, Math.min(dx1 - dw * 0.06, gx + (b === 0 ? -0.045 : 0.045) * dw))
          const by = Math.max(dy0 + dh * 0.06, Math.min(dy1 - dh * 0.06, gy + (b === 0 ? -0.04 : 0.04) * dh))
          const extraD = (qi === 3 && s === 1 && g === 1 && b === 1) ? 26 : 0 // deliberate late skew hotspot!
          const l5Id = nextId++
          const bNode: TempNode = {
            id: l5Id, parentId: l4Id, clockId: 0, sgId: qi < 2 ? 0 : 1, depth: 5, role: CTS_ROLE_BUF,
            x: bx, y: by, arr: l4Arr + 58 + extraD, slew: 34 + (extraD > 0 ? 11 : 0), fo: 96, sinkCnt: 0,
            bid: locateBound(bx, by), flags: extraD > 0 ? CTS_NODE_FLAG_SLEW_VIOL : 0,
          }
          tNodes.push(bNode)
          addManhattanRoute(0, gx, gy, bx, by, 4, 2, 1, 1, CTS_ROUTE_FLAG_TRUNK, b % 2 === 0)
          const bTarget = qi === 0 ? 1 : (qi === 1 || qi === 2 ? 0 : CTS_NO_BOUND)
          l4LeafDrivers.push({
            node: bNode,
            boundTarget: bTarget,
            region: [bx - dw * 0.08, by - dh * 0.08, bx + dw * 0.08, by + dh * 0.08],
            extraDelay: extraD,
          })
        }
      }
    }
  })

  // Macro bounding boxes so synthetic std-cell FF sinks sit cleanly in std-cell placement channels (never inside Hard Macros)
  const macroBoxes = scene.macros.map(mac => {
    const ow = (mac.orient === 'E' || mac.orient === 'W' || mac.orient === 'FE' || mac.orient === 'FW') ? mac.height : mac.width
    const oh = (mac.orient === 'E' || mac.orient === 'W' || mac.orient === 'FE' || mac.orient === 'FW') ? mac.width : mac.height
    return [mac.llx - 4, mac.lly - 4, mac.llx + ow + 4, mac.lly + oh + 4] as [number, number, number, number]
  })
  const insideMacro = (px: number, py: number) => {
    for (const [mx0, my0, mx1, my1] of macroBoxes) {
      if (px >= mx0 && px <= mx1 && py >= my0 && py <= my1) return true
    }
    return false
  }

  // Generate FF sinks + FULL leaf wire stubs for clk_core (outside Hard Macros, L5/L6 branches)
  for (const drv of l4LeafDrivers) {
    const [rx0, ry0, rx1, ry1] = drv.region
    const nSinks = 100
    for (let k = 0; k < nSinks; k++) {
      let sx = 0
      let sy = 0
      let placed = false
      for (let attempt = 0; attempt < 6; attempt++) {
        const cx = Math.max(dx0 + 18, Math.min(dx1 - 18, rx0 + rand() * (rx1 - rx0)))
        const cy = Math.max(dy0 + 18, Math.min(dy1 - 18, ry0 + rand() * (ry1 - ry0)))
        if (!insideMacro(cx, cy)) {
          sx = cx
          sy = cy
          placed = true
          break
        }
      }
      if (!placed) continue
      const dist = Math.hypot(sx - drv.node.x, sy - drv.node.y)
      const arr = drv.node.arr + 34 + dist * 0.14 + (rand() - 0.5) * 14
      const slew = drv.node.slew + 4 + dist * 0.04 + rand() * 5
      let bid = drv.boundTarget !== CTS_NO_BOUND ? drv.boundTarget : locateBound(sx, sy)
      let oob = false
      if (drv.boundTarget !== CTS_NO_BOUND && !inBoundBox(drv.boundTarget, sx, sy)) {
        oob = rand() < 0.08 // realistic out-of-bound sinks violating FENCE/GUIDE
        if (!oob) bid = locateBound(sx, sy)
      }
      let flg = 0
      if (oob) flg |= CTS_SINK_FLAG_OUT_OF_BOUND
      if (slew > 48) flg |= CTS_SINK_FLAG_SLEW_VIOL
      tSinks.push({
        parentId: drv.node.id, clockId: 0, sgId: drv.node.sgId, depth: drv.extraDelay > 0 ? 6 : 5,
        x: sx, y: sy, arr, skew: 0, slew, bid, flags: flg,
      })
      // FULL leaf clock wire segments (connect every 2nd sink directly via M3/M2 stub + trunk comb)
      if (k % 2 === 0) {
        addManhattanRoute(0, drv.node.x, drv.node.y, sx, sy, 5, 1, 0, 0, CTS_ROUTE_FLAG_LEAF, k % 4 === 0)
      }
    }
  }

  // Attach Hard Macro SRAM CLK pins to nearest clk_core leaf driver
  for (const mac of scene.macros) {
    if (mac.kind !== 'sram') continue
    const ow = (mac.orient === 'E' || mac.orient === 'W' || mac.orient === 'FE' || mac.orient === 'FW') ? mac.height : mac.width
    const oh = (mac.orient === 'E' || mac.orient === 'W' || mac.orient === 'FE' || mac.orient === 'FW') ? mac.width : mac.height
    const mx = mac.llx + ow * 0.5
    const my = mac.lly + oh * 0.15
    let bestDrv = l4LeafDrivers[0]
    let bestD = Infinity
    for (const d of l4LeafDrivers) {
      const dd = Math.hypot(mx - d.node.x, my - d.node.y)
      if (dd < bestD) { bestD = dd; bestDrv = d }
    }
    const arr = bestDrv.node.arr + 42 + bestD * 0.12
    const slew = bestDrv.node.slew + 6
    const bid = locateBound(mx, my)
    tSinks.push({
      parentId: bestDrv.node.id, clockId: 0, sgId: 0, depth: 6,
      x: mx, y: my, arr, skew: 0, slew, bid, flags: CTS_SINK_FLAG_MACRO_CLK,
    })
    addManhattanRoute(0, bestDrv.node.x, bestDrv.node.y, mx, my, 5, 2, 1, 1, CTS_ROUTE_FLAG_TRUNK, true)
    macroSinks.push({
      macro_inst: mac.inst_name, pin_name: 'CLK', clock_id: 0, parent_node_id: bestDrv.node.id,
      depth: 6, x: Number(mx.toFixed(2)), y: Number(my.toFixed(2)),
      arrival_ps: Number(arr.toFixed(1)), skew_ps: 0, slew_ps: Number(slew.toFixed(1)),
      bound_id: bid, out_of_bound: false,
    })
  }

  // Clock 1: clk_bus (Depth 0..4 Async Bridge / CSR peripheral clock)
  const c1RootX = dx0 + dw * 0.02
  const c1RootY = dy0 + dh * 0.24
  const root1Id = nextId++
  tNodes.push({
    id: root1Id, parentId: -1, clockId: 1, sgId: 2, depth: 0, role: CTS_ROLE_ROOT,
    x: c1RootX, y: c1RootY, arr: 0, slew: 18, fo: 1, sinkCnt: 0, bid: CTS_NO_BOUND, flags: 0,
  })
  const b1L1 = nextId++
  const b1x = dx0 + dw * 0.24
  const b1y = dy0 + dh * 0.22
  tNodes.push({
    id: b1L1, parentId: root1Id, clockId: 1, sgId: 2, depth: 1, role: CTS_ROLE_DIV,
    x: b1x, y: b1y, arr: 76, slew: 22, fo: 3, sinkCnt: 0, bid: locateBound(b1x, b1y), flags: 0,
  })
  addManhattanRoute(1, c1RootX, c1RootY, b1x, b1y, 0, 4, 3, 2, CTS_ROUTE_FLAG_TRUNK | CTS_ROUTE_FLAG_NDR, true)

  const busTaps: [number, number][] = [
    [dx0 + dw * 0.30, dy0 + dh * 0.18],
    [dx0 + dw * 0.44, dy0 + dh * 0.22],
    [dx0 + dw * 0.50, dy0 + dh * 0.14],
  ]
  busTaps.forEach(([tx, ty], ti) => {
    const icgId = nextId++
    const arr2 = 148 + ti * 8
    tNodes.push({
      id: icgId, parentId: b1L1, clockId: 1, sgId: 2, depth: 2, role: CTS_ROLE_ICG,
      x: tx, y: ty, arr: arr2, slew: 26, fo: 2, sinkCnt: 0, bid: locateBound(tx, ty), flags: 0,
    })
    addManhattanRoute(1, b1x, b1y, tx, ty, 1, 3, 2, 2, CTS_ROUTE_FLAG_TRUNK, ti % 2 === 0)
    for (let k = 0; k < 2; k++) {
      const lx = tx + (k === 0 ? -0.05 : 0.05) * dw
      const ly = ty + (k === 0 ? -0.04 : 0.04) * dh
      const l3Id = nextId++
      const arr3 = arr2 + 54 + k * 4
      tNodes.push({
        id: l3Id, parentId: icgId, clockId: 1, sgId: 2, depth: 3, role: CTS_ROLE_BUF,
        x: lx, y: ly, arr: arr3, slew: 29, fo: 80, sinkCnt: 0, bid: locateBound(lx, ly), flags: 0,
      })
      addManhattanRoute(1, tx, ty, lx, ly, 2, 2, 1, 1, CTS_ROUTE_FLAG_TRUNK, true)
      for (let s = 0; s < 90; s++) {
        let sx = 0
        let sy = 0
        let placed = false
        for (let attempt = 0; attempt < 6; attempt++) {
          const cx = Math.max(dx0 + 20, Math.min(dx1 - 20, lx + (rand() - 0.5) * dw * 0.15))
          const cy = Math.max(dy0 + 20, Math.min(dy1 - 20, ly + (rand() - 0.5) * dh * 0.14))
          if (!insideMacro(cx, cy)) {
            sx = cx
            sy = cy
            placed = true
            break
          }
        }
        if (!placed) continue
        const d = Math.hypot(sx - lx, sy - ly)
        const arr = arr3 + 30 + d * 0.12 + (rand() - 0.5) * 10
        const oob = !inBoundBox(2, sx, sy) && rand() < 0.06
        const bid = oob ? 2 : locateBound(sx, sy)
        tSinks.push({
          parentId: l3Id, clockId: 1, sgId: 2, depth: 4,
          x: sx, y: sy, arr, skew: 0, slew: 31 + rand() * 6, bid,
          flags: oob ? CTS_SINK_FLAG_OUT_OF_BOUND : 0,
        })
        if (s % 2 === 0) {
          addManhattanRoute(1, lx, ly, sx, sy, 3, 1, 0, 0, CTS_ROUTE_FLAG_LEAF, s % 4 === 0)
        }
      }
    }
  })

  // Compute medians, skew, outlier flags, bound counts, and subtree sink totals
  const arrsByClock: number[][] = [[], []]
  for (const sk of tSinks) arrsByClock[sk.clockId].push(sk.arr)
  const medByClock = arrsByClock.map(arr => {
    const s = [...arr].sort((a, b) => a - b)
    return s.length ? s[Math.floor(s.length / 2)] : 0
  })
  const gskewByClock = arrsByClock.map(arr => {
    if (!arr.length) return 0
    let lo = Infinity, hi = -Infinity
    for (const v of arr) { if (v < lo) lo = v; if (v > hi) hi = v }
    return hi - lo
  })

  const directSinks = new Map<number, number>()
  const childMap = new Map<number, number[]>()
  for (const nd of tNodes) {
    if (nd.bid !== CTS_NO_BOUND && bounds[nd.bid]) bounds[nd.bid].clock_cell_count++
    if (nd.parentId >= 0) {
      const list = childMap.get(nd.parentId) || []
      list.push(nd.id)
      childMap.set(nd.parentId, list)
    }
  }
  const skewsByClock: number[][] = [[], []]
  const depthHistByClock: number[][] = [[0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0]]
  const oobByClock = [0, 0]
  const maxSlewByClock = [0, 0]

  for (const sk of tSinks) {
    sk.skew = sk.arr - medByClock[sk.clockId]
    skewsByClock[sk.clockId].push(sk.skew)
    if (Math.abs(sk.skew) > Math.max(14, gskewByClock[sk.clockId] * 0.35)) {
      sk.flags |= CTS_SINK_FLAG_SKEW_OUTLIER
    }
    if (sk.slew > maxSlewByClock[sk.clockId]) maxSlewByClock[sk.clockId] = sk.slew
    if (sk.depth < depthHistByClock[sk.clockId].length) depthHistByClock[sk.clockId][sk.depth]++
    if (sk.flags & CTS_SINK_FLAG_OUT_OF_BOUND) oobByClock[sk.clockId]++
    if (sk.bid !== CTS_NO_BOUND && bounds[sk.bid]) {
      bounds[sk.bid].sink_count++
      if (sk.flags & CTS_SINK_FLAG_OUT_OF_BOUND) bounds[sk.bid].violation_sink_count++
    }
    directSinks.set(sk.parentId, (directSinks.get(sk.parentId) || 0) + 1)
  }
  for (const ms of macroSinks) {
    if (ms.arrival_ps !== null) ms.skew_ps = Number((ms.arrival_ps - medByClock[ms.clock_id]).toFixed(1))
  }

  const subCache = new Map<number, number>()
  const calcSub = (nid: number): number => {
    const c = subCache.get(nid)
    if (c !== undefined) return c
    let tot = directSinks.get(nid) || 0
    for (const ch of childMap.get(nid) || []) tot += calcSub(ch)
    subCache.set(nid, tot)
    return tot
  }
  for (const nd of tNodes) nd.sinkCnt = calcSub(nd.id)

  const clocks: CtsClockSummary[] = [
    {
      id: 0, name: scene.scope_kind === 'top' ? 'clk_soc_main' : 'clk_core',
      root_pin: pllMacro ? `${pllMacro.inst_name}/CLKOUT` : 'clk_core',
      root_x: Number(c0RootX.toFixed(2)), root_y: Number(c0RootY.toFixed(2)),
      source_tool: 'fc', corner: 'ss_0p75v_125c', has_timing: true,
      cell_count: tNodes.filter(n => n.clockId === 0).length,
      sink_count: arrsByClock[0].length,
      macro_sink_count: macroSinks.length,
      route_seg_count: tRoutes.filter(r => r.clockId === 0).length,
      trunk_seg_count: tRoutes.filter(r => r.clockId === 0 && (r.flags & CTS_ROUTE_FLAG_TRUNK)).length,
      min_depth: 5, max_depth: 6,
      min_latency_ps: Number(Math.min(...arrsByClock[0]).toFixed(1)),
      median_latency_ps: Number(medByClock[0].toFixed(1)),
      max_latency_ps: Number(Math.max(...arrsByClock[0]).toFixed(1)),
      global_skew_ps: Number(gskewByClock[0].toFixed(1)),
      max_slew_ps: Number(maxSlewByClock[0].toFixed(1)),
      out_of_bound_sinks: oobByClock[0],
      depth_hist: depthHistByClock[0],
      latency_hist: buildHist(arrsByClock[0], 20),
      skew_hist: buildHist(skewsByClock[0], 20),
      skew_groups: ['sg_core_top', 'sg_core_bot'],
    },
    {
      id: 1, name: scene.scope_kind === 'top' ? 'clk_peri_ahb' : 'clk_bus',
      root_pin: 'clk_bus',
      root_x: Number(c1RootX.toFixed(2)), root_y: Number(c1RootY.toFixed(2)),
      source_tool: 'innovus', corner: 'ss_0p75v_125c', has_timing: true,
      cell_count: tNodes.filter(n => n.clockId === 1).length,
      sink_count: arrsByClock[1].length,
      macro_sink_count: 0,
      route_seg_count: tRoutes.filter(r => r.clockId === 1).length,
      trunk_seg_count: tRoutes.filter(r => r.clockId === 1 && (r.flags & CTS_ROUTE_FLAG_TRUNK)).length,
      min_depth: 4, max_depth: 4,
      min_latency_ps: Number(Math.min(...arrsByClock[1]).toFixed(1)),
      median_latency_ps: Number(medByClock[1].toFixed(1)),
      max_latency_ps: Number(Math.max(...arrsByClock[1]).toFixed(1)),
      global_skew_ps: Number(gskewByClock[1].toFixed(1)),
      max_slew_ps: Number(maxSlewByClock[1].toFixed(1)),
      out_of_bound_sinks: oobByClock[1],
      depth_hist: depthHistByClock[1],
      latency_hist: buildHist(arrsByClock[1], 18),
      skew_hist: buildHist(skewsByClock[1], 18),
      skew_groups: ['sg_bus_csr'],
    },
  ]

  // Pack into typed arrays
  const nLen = tNodes.length
  const dNodes: DecodedCtsNodes = {
    count: nLen,
    nodeId: new Uint32Array(nLen),
    parentId: new Int32Array(nLen),
    arrivalPs: new Float32Array(nLen),
    sinkCount: new Uint32Array(nLen),
    clockId: new Uint16Array(nLen),
    skewGroupId: new Uint16Array(nLen),
    xUm: new Float32Array(nLen),
    yUm: new Float32Array(nLen),
    slewPs: new Float32Array(nLen),
    fanout: new Uint16Array(nLen),
    boundId: new Uint16Array(nLen),
    depth: new Uint8Array(nLen),
    role: new Uint8Array(nLen),
    flags: new Uint8Array(nLen),
  }
  tNodes.forEach((nd, i) => {
    dNodes.nodeId[i] = nd.id
    dNodes.parentId[i] = nd.parentId
    dNodes.arrivalPs[i] = nd.arr
    dNodes.sinkCount[i] = nd.sinkCnt
    dNodes.clockId[i] = nd.clockId
    dNodes.skewGroupId[i] = nd.sgId
    dNodes.xUm[i] = nd.x
    dNodes.yUm[i] = nd.y
    dNodes.slewPs[i] = nd.slew
    dNodes.fanout[i] = nd.fo
    dNodes.boundId[i] = nd.bid
    dNodes.depth[i] = nd.depth
    dNodes.role[i] = nd.role
    dNodes.flags[i] = nd.flags
  })

  const sLen = tSinks.length
  const dSinks: DecodedCtsSinks = {
    count: sLen,
    parentNodeId: new Int32Array(sLen),
    arrivalPs: new Float32Array(sLen),
    clockId: new Uint16Array(sLen),
    skewGroupId: new Uint16Array(sLen),
    xUm: new Float32Array(sLen),
    yUm: new Float32Array(sLen),
    skewPs: new Float32Array(sLen),
    slewPs: new Float32Array(sLen),
    boundId: new Uint16Array(sLen),
    depth: new Uint8Array(sLen),
    flags: new Uint8Array(sLen),
  }
  tSinks.forEach((sk, i) => {
    dSinks.parentNodeId[i] = sk.parentId
    dSinks.arrivalPs[i] = sk.arr
    dSinks.clockId[i] = sk.clockId
    dSinks.skewGroupId[i] = sk.sgId
    dSinks.xUm[i] = sk.x
    dSinks.yUm[i] = sk.y
    dSinks.skewPs[i] = sk.skew
    dSinks.slewPs[i] = sk.slew
    dSinks.boundId[i] = sk.bid
    dSinks.depth[i] = sk.depth
    dSinks.flags[i] = sk.flags
  })

  const rLen = tRoutes.length
  const dRoutes: DecodedCtsRoutes = {
    count: rLen,
    clockId: new Uint16Array(rLen),
    x0Um: new Float32Array(rLen),
    y0Um: new Float32Array(rLen),
    x1Um: new Float32Array(rLen),
    y1Um: new Float32Array(rLen),
    depth: new Uint8Array(rLen),
    layerIdx: new Uint8Array(rLen),
    widthIdx: new Uint8Array(rLen),
    flags: new Uint8Array(rLen),
  }
  tRoutes.forEach((rt, i) => {
    dRoutes.clockId[i] = rt.clockId
    dRoutes.x0Um[i] = rt.x0
    dRoutes.y0Um[i] = rt.y0
    dRoutes.x1Um[i] = rt.x1
    dRoutes.y1Um[i] = rt.y1
    dRoutes.depth[i] = rt.depth
    dRoutes.layerIdx[i] = rt.layerIdx
    dRoutes.widthIdx[i] = rt.widthIdx
    dRoutes.flags[i] = rt.flags
  })

  const index: CtsPackIndex = {
    format: 'design-atlas.fp-cts',
    format_version: 1,
    pack_id: `demo-cts-${scene.design_name}`,
    fp_ver: scene.fp_ver,
    design_name: scene.design_name,
    source_tool: 'mixed',
    routing_mode: 'full',
    corner: 'ss_0p75v_125c',
    die_bbox_um: scene.die_bbox,
    metal_layers: metalLayers,
    wire_widths_um: wireWidths,
    skew_groups: ['sg_core_top', 'sg_core_bot', 'sg_bus_csr'],
    clocks,
    bounds,
    macro_sinks: macroSinks,
    blocks: [],
    parts: [],
    totals: {
      clock_count: clocks.length,
      bound_count: bounds.length,
      node_count: nLen,
      sink_count: sLen,
      macro_sink_count: macroSinks.length,
      route_seg_count: rLen,
      trunk_seg_count: tRoutes.filter(r => r.flags & CTS_ROUTE_FLAG_TRUNK).length,
      max_depth: 6,
      global_worst_skew_ps: Number(Math.max(...gskewByClock).toFixed(1)),
      out_of_bound_sinks: oobByClock[0] + oobByClock[1],
      uncompressed_bytes: nLen * 33 + sLen * 24 + rLen * 14,
    },
  }

  return new CtsPackStore(index, dNodes, dSinks, dRoutes)
}
