/**
 * Browser loader and decoder for Clock Tree Pack (`DAFPCTS1` v1).
 *
 * Binary contract matches `common/floorplan/cts_pack.py` verbatim (alignment-ordered SoA).
 * Uses native `DecompressionStream('deflate')` with zero external libraries.
 */

import { DAFP_ARTIFACT_TYPE_PART, decodeDafpJsonIndex, inflateZlib, unpackDafpFrame } from './binaryPackCommon'
import type { FetchMultiArtifactSlices, MultiArtifactSliceItem } from './packSliceClient'

export const CTS_PACK_MAGIC = 'DAFPCTS1'
export const CTS_HEADER_SIZE = 16
export const CTS_NO_TIMING_I32 = -2147483648
export const CTS_NO_SKEW_I16 = -32768
export const CTS_NO_BOUND = 65535
export const CTS_NO_SKEW_GROUP = 65535
const CTS_TEXT_DECODER = new TextDecoder('utf-8')

export const CTS_ROLE_ROOT = 0
export const CTS_ROLE_BUF = 1
export const CTS_ROLE_INV = 2
export const CTS_ROLE_ICG = 3
export const CTS_ROLE_MUX = 4
export const CTS_ROLE_DIV = 5

export const CTS_ROLE_LABELS: readonly string[] = ['Root', 'BUF', 'INV', 'ICG', 'MUX', 'DIV', 'Logic']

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

/** Luminous discrete EDA depth palette tuned for dark canvas & UI surfaces. */
export const CTS_DEPTH_PALETTE_DARK: readonly string[] = [
  '#60a5fa', // L0 Root - bright blue
  '#38bdf8', // L1 - sky
  '#2dd4bf', // L2 - teal
  '#4ade80', // L3 - emerald
  '#a3e635', // L4 - lime
  '#fbbf24', // L5 - amber
  '#fb923c', // L6 - orange
  '#f87171', // L7 - coral red
  '#e879f9', // L8 - fuchsia
  '#a78bfa', // L9 - violet
  '#818cf8', // L10 - indigo
  '#fb7185', // L11+ - rose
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

export const CTS_METAL_PALETTE_DARK: readonly string[] = [
  '#60a5fa', // M2
  '#f87171', // M3
  '#4ade80', // M4
  '#fbbf24', // M5
  '#a78bfa', // M6
  '#22d3ee', // M7
  '#f472b6', // M8
  '#818cf8', // M9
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

export const CTS_CLOCK_PALETTE_DARK: readonly string[] = [
  '#60a5fa',
  '#c084fc',
  '#34d399',
  '#fb923c',
  '#38bdf8',
  '#f87171',
  '#facc15',
  '#f472b6',
]

/** High-contrast 16-color categorical palette for Clock Subtree / ICG domains. */
export const CTS_BRANCH_PALETTE: readonly string[] = [
  '#2563eb', // blue
  '#ea580c', // orange
  '#059669', // emerald
  '#9333ea', // purple
  '#dc2626', // red
  '#0891b2', // cyan
  '#ca8a04', // amber
  '#db2777', // pink
  '#4f46e5', // indigo
  '#16a34a', // green
  '#d97706', // ochre
  '#0284c7', // sky
  '#c026d3', // fuchsia
  '#65a30d', // lime
  '#e11d48', // rose
  '#0d9488', // teal
]

export const CTS_BRANCH_PALETTE_DARK: readonly string[] = [
  '#60a5fa', // blue
  '#fb923c', // orange
  '#34d399', // emerald
  '#c084fc', // purple
  '#f87171', // red
  '#22d3ee', // cyan
  '#facc15', // yellow
  '#f472b6', // pink
  '#818cf8', // indigo
  '#4ade80', // green
  '#fbbf24', // amber
  '#38bdf8', // sky
  '#e879f9', // fuchsia
  '#a3e635', // lime
  '#fb7185', // rose
  '#2dd4bf', // teal
]

export type CtsColorMode = 'depth' | 'subtree' | 'icg' | 'latency' | 'skew' | 'slew' | 'clock' | 'bound'
export type CtsRouteColorMode = 'metal' | 'depth' | 'clock' | 'trunk_leaf'

export interface CtsDepthRange {
  min: number
  max: number
}

export interface CtsDepthScale {
  absMin: number
  absMax: number
  scaleMin: number
  scaleMax: number
  maxNodeDepth: number
  presentDepths: number[]
  chipDepths: number[]
  depthCounts: Uint32Array
  totalSinks: number
}

export interface CtsTimingScale {
  hasLatency: boolean
  hasSkew: boolean
  hasSlew: boolean
  minLat: number
  maxLat: number
  latSpan: number
  absMinLat: number
  absMaxLat: number
  maxAbsSkew: number
  absMaxSkew: number
  minSlew: number
  maxSlew: number
  slewSpan: number
  isClipped: boolean
}

export interface CtsColorGroupItem {
  groupIdx: number
  nodeId: number
  depth: number
  role: number
  label: string
  sinkCount: number
  clockId: number
}

export interface CtsGroupColoring {
  kind: 'subtree' | 'icg'
  /** Maps dense node index (0..nodes.count-1) -> groupIdx (0..groups.length-1), or -1 if ungrouped. */
  nodeIdxToGroup: Int16Array
  groups: CtsColorGroupItem[]
  ungroupedSinkCount: number
}

export interface CtsViewState {
  enabled: boolean
  clockId: number | null // null = all clocks
  clockName?: string | null // optional clock name for cross-project re-binding
  includeDerivedClocks?: boolean // default true: selecting a Master/parent clock includes all descendant generated clocks
  longestPathClockIds?: number[] // multi-selected target clocks for routing-shaped longest path overlay
  longestPathClockNames?: string[] // optional target clock names for cross-project re-binding / preset persistence
  showLongestPathGenPoints?: boolean // default true: show generated clock point markers on longest paths
  showLongestPathSinks?: boolean // default true: show sink pins/cells belonging to selected longest-path clocks
  colorBy: CtsColorMode
  subtreeBuckets?: number // target branch count for colorBy === 'subtree' (default 12)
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
  boundName?: string | null // optional bound name for cross-project re-binding
  selectedNodeId: number | null
  selectedSinkIdx: number | null
  latencyRangePs: [number, number] | null
  skewRangePs: [number, number] | null
}

export const DEFAULT_CTS_VIEW_STATE: CtsViewState = {
  enabled: false,
  clockId: null,
  includeDerivedClocks: true,
  longestPathClockIds: [],
  showLongestPathGenPoints: true,
  showLongestPathSinks: true,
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

export type CtsClockOrigin =
  | 'sdc'
  | 'def'
  | 'inferred_port'
  | 'inferred_macro'
  | 'inferred_pll'
  | 'inferred_divider'
  | 'inferred_source'

export type CtsClockPolicyMode = 'sdc_strict' | 'include_inferred' | 'def_infer'

export type CtsUnmatchedClockKind =
  | 'unmatched_port'
  | 'inferred_macro'
  | 'inferred_pll'
  | 'inferred_divider'
  | 'inferred_source'

export interface CtsUnmatchedClockSummary {
  kind: CtsUnmatchedClockKind
  source_label: string
  root_x: number
  root_y: number
  bbox_um?: [number, number, number, number] | null
  parent_clock_ids?: number[]
  net_count: number
  cell_count: number
  sink_count: number
  macro_sink_count: number
  route_seg_count: number
  wirelength_um: number
  metal_layers: string[]
  promoted_clock_id?: number | null
}

export interface CtsClockSummary {
  id: number
  name: string
  root_pin: string
  root_x: number
  root_y: number
  is_generated?: boolean
  clock_origin?: CtsClockOrigin
  parent_clock_id?: number | null
  parent_clock_ids?: number[]
  master_clock_id?: number | null
  gen_rule?: string
  period_ns?: number | null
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

export interface CtsClockSet {
  id: number
  clock_ids: number[]
  primary_clock_id: number
  depth_offsets?: number[]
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
  kind: 'nodes' | 'sinks' | 'routes' | 'sink_names'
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
  clock_sets?: CtsClockSet[]
  clock_policy?: CtsClockPolicyMode | null
  unmatched_clock_nets?: CtsUnmatchedClockSummary[]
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
  nameBytes?: Uint8Array | null
  nameOffsets?: Uint32Array | null // length = count + 1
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
  clockIds: number[]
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

export interface CtsClockFamilyTotals {
  clockId: number
  directSinks: number
  directOob: number
  familySinks: number
  directCells: number
  familyCells: number
  familyOob: number
  descendantCount: number
  minDepth: number
  maxDepth: number
  minLat: number | null
  maxLat: number | null
  globalSkew: number | null
  maxSlew: number | null
}

export interface CtsSharedJoinInfo {
  /** Node IDs where a physical `clock_set`/cross-clock join occurs (wiring marker only — never parent/generated). */
  joinNodeIds: number[]
  /** Other real clock IDs sharing physical `clock_set`/join nodes with this clock. */
  sharedPeerClockIds: number[]
}

export class CtsPackStore {
  readonly index: CtsPackIndex
  readonly nodes: DecodedCtsNodes
  readonly sinks: DecodedCtsSinks
  readonly routes: DecodedCtsRoutes
  readonly nodeIdxById: Map<number, number>
  readonly childrenByNodeId: Map<number, number[]>
  readonly rootsByClockId: Map<number, number[]>
  readonly clockById: Map<number, CtsClockSummary>
  readonly clockSetById: Map<number, CtsClockSet>
  readonly clockSetDepthOffsetById: Map<number, Map<number, number>>
  readonly sharedJoinNodeIds: Set<number>
  readonly sharedJoinByClockId: Map<number, CtsSharedJoinInfo>
  readonly clockNameById: Map<number, string>
  readonly boundNameById: Map<number, string>
  readonly macroSinkBySinkIdx: Map<number, CtsMacroSink>
  readonly parentClockIdById: Map<number, number | null>
  readonly parentClockIdsById: Map<number, number[]>
  readonly primaryChildClockIdsById: Map<number, number[]>
  readonly childClockIdsById: Map<number, number[]>
  readonly rootClockIds: number[]
  readonly clockDepthById: Map<number, number>
  readonly clockFamilyTotalsById: Map<number, CtsClockFamilyTotals>
  readonly sinkPhysicalId: Int32Array
  readonly uniqueSinkCount: number
  readonly duplicateSinkCount: number
  readonly uniqueOobSinkCount: number
  readonly orderedClockIds: number[]
  readonly hasTiming: boolean
  readonly hasSkewTiming: boolean
  readonly hasSinkNames: boolean
  private readonly depthScaleCache = new Map<string, CtsDepthScale>()
  private readonly timingScaleCache = new Map<string, CtsTimingScale>()
  private readonly subtreeColorCache = new Map<string, CtsGroupColoring>()
  private readonly icgColorCache = new Map<string, CtsGroupColoring>()
  private nearestIcgNodeIdx: Int32Array | null = null
  private readonly fallbackSinkNames = new Map<number, string>()
  private readonly fallbackSinkNameMissed = new Set<number>()
  private fallbackSinkNameVersion = 0
  private readonly fallbackSinkNameListeners = new Set<() => void>()

  constructor(index: CtsPackIndex, nodes: DecodedCtsNodes, sinks: DecodedCtsSinks, routes: DecodedCtsRoutes) {
    this.index = index
    this.nodes = nodes
    this.sinks = sinks
    this.routes = routes
    this.hasSinkNames = Boolean(sinks.nameBytes && sinks.nameBytes.byteLength > 0 && sinks.nameOffsets && sinks.nameOffsets.length >= sinks.count + 1)
    this.nodeIdxById = new Map()
    this.childrenByNodeId = new Map()
    this.rootsByClockId = new Map()
    this.clockById = new Map(index.clocks.map(c => [c.id, c]))
    this.clockSetById = new Map((index.clock_sets || []).map(cs => [cs.id, cs]))
    this.clockSetDepthOffsetById = new Map()
    this.sharedJoinNodeIds = new Set()
    this.sharedJoinByClockId = new Map()
    this.clockNameById = new Map(index.clocks.map(c => [c.id, c.name]))
    for (const cs of index.clock_sets || []) {
      const names = cs.clock_ids.map(id => this.clockNameById.get(id) || `clk_${id}`)
      this.clockNameById.set(cs.id, names.join(' + '))
      if (cs.depth_offsets && cs.depth_offsets.length === cs.clock_ids.length) {
        const om = new Map<number, number>()
        for (let i = 0; i < cs.clock_ids.length; i++) {
          const off = cs.depth_offsets[i]
          if (off) om.set(cs.clock_ids[i], off)
        }
        if (om.size > 0) this.clockSetDepthOffsetById.set(cs.id, om)
      }
    }
    this.boundNameById = new Map(index.bounds.map(b => [b.id, b.name]))
    this.macroSinkBySinkIdx = new Map()
    this.parentClockIdById = new Map()
    this.parentClockIdsById = new Map()
    this.primaryChildClockIdsById = new Map()
    this.childClockIdsById = new Map()
    this.rootClockIds = []
    this.clockDepthById = new Map()
    this.clockFamilyTotalsById = new Map()

    for (let i = 0; i < nodes.count; i++) {
      this.nodeIdxById.set(nodes.nodeId[i], i)
    }

    const sharedJoinNodesAcc = new Map<number, Set<number>>()
    const sharedPeerClocksAcc = new Map<number, Set<number>>()
    const recordSharedJoin = (cid: number, nid: number | null, peers: Iterable<number>) => {
      if (nid !== null) {
        this.sharedJoinNodeIds.add(nid)
        let nset = sharedJoinNodesAcc.get(cid)
        if (!nset) {
          nset = new Set()
          sharedJoinNodesAcc.set(cid, nset)
        }
        nset.add(nid)
      }
      let pset = sharedPeerClocksAcc.get(cid)
      if (!pset) {
        pset = new Set()
        sharedPeerClocksAcc.set(cid, pset)
      }
      for (const peer of peers) {
        if (peer !== cid && this.clockById.has(peer)) pset.add(peer)
      }
    }

    for (const cs of index.clock_sets || []) {
      for (const mcid of cs.clock_ids) {
        recordSharedJoin(mcid, null, cs.clock_ids)
      }
    }

    for (let i = 0; i < nodes.count; i++) {
      const nid = nodes.nodeId[i]
      const pid = nodes.parentId[i]
      const rawCid = nodes.clockId[i]
      const members = this.getMemberClockIds(rawCid)
      const isSharedSet = this.clockSetById.has(rawCid)
      if (pid < 0) {
        for (const mcid of members) {
          const list = this.rootsByClockId.get(mcid) || []
          list.push(nid)
          this.rootsByClockId.set(mcid, list)
          if (isSharedSet) recordSharedJoin(mcid, nid, members)
        }
      } else {
        const list = this.childrenByNodeId.get(pid) || []
        list.push(nid)
        this.childrenByNodeId.set(pid, list)
        const pIdx = this.nodeIdxById.get(pid)
        if (pIdx !== undefined) {
          const parentRawCid = nodes.clockId[pIdx]
          const parentMembers = this.getMemberClockIds(parentRawCid)
          const parentSet = new Set(parentMembers)
          for (const mcid of members) {
            if (!parentSet.has(mcid)) {
              // Register cross-clock / shared-MUX entry nodes as local tree roots AND shared/join markers only
              // (NEVER infer clock hierarchy `parent` or `is_generated` from physical node/clock_set transitions).
              const rlist = this.rootsByClockId.get(mcid) || []
              rlist.push(nid)
              this.rootsByClockId.set(mcid, rlist)
              recordSharedJoin(mcid, nid, [...parentMembers, ...members])
              for (const pm of parentMembers) {
                if (pm !== mcid) recordSharedJoin(pm, nid, [mcid, ...members])
              }
            }
          }
          if (isSharedSet && parentRawCid !== rawCid) {
            for (const mcid of members) recordSharedJoin(mcid, nid, [...parentMembers, ...members])
          }
        }
      }
    }

    for (const ck of index.clocks) {
      const nset = sharedJoinNodesAcc.get(ck.id)
      const pset = sharedPeerClocksAcc.get(ck.id)
      if ((nset && nset.size > 0) || (pset && pset.size > 0)) {
        this.sharedJoinByClockId.set(ck.id, {
          joinNodeIds: nset ? Array.from(nset) : [],
          sharedPeerClockIds: pset ? Array.from(pset) : [],
        })
      }
    }

    // Build cycle-safe clock hierarchy DAG strictly from SDC declarations (`clock_origin === 'sdc'`).
    // Clocks without explicit SDC declaration stay roots; DEF/SDC conflicts always defer to SDC.
    const isSdcDeclared = (ck: CtsClockSummary | undefined): boolean =>
      Boolean(ck && (ck.clock_origin === undefined || ck.clock_origin === 'sdc'))

    const rawParentsById = new Map<number, number[]>()
    for (const ck of index.clocks) {
      const plist: number[] = []
      if (isSdcDeclared(ck) && Boolean(ck.is_generated)) {
        if (
          ck.parent_clock_id !== undefined &&
          ck.parent_clock_id !== null &&
          ck.parent_clock_id !== ck.id &&
          isSdcDeclared(this.clockById.get(ck.parent_clock_id))
        ) {
          plist.push(ck.parent_clock_id)
        }
        if (Array.isArray(ck.parent_clock_ids)) {
          for (const pid of ck.parent_clock_ids) {
            if (pid !== ck.id && isSdcDeclared(this.clockById.get(pid)) && !plist.includes(pid)) {
              plist.push(pid)
            }
          }
        }
      }
      rawParentsById.set(ck.id, plist)
      this.parentClockIdsById.set(ck.id, [])
    }

    const canReachParent = (startCid: number, targetCid: number): boolean => {
      const stack = [startCid]
      const seen = new Set<number>()
      while (stack.length > 0) {
        const cur = stack.pop()!
        if (cur === targetCid) return true
        if (seen.has(cur)) continue
        seen.add(cur)
        for (const nxt of this.parentClockIdsById.get(cur) || []) {
          if (!seen.has(nxt)) stack.push(nxt)
        }
      }
      return false
    }

    for (const ck of index.clocks) {
      const accepted: number[] = []
      for (const pid of rawParentsById.get(ck.id) || []) {
        if (pid === ck.id || accepted.includes(pid)) continue
        if (canReachParent(pid, ck.id)) continue
        accepted.push(pid)
        this.parentClockIdsById.get(ck.id)!.push(pid)
      }
      this.parentClockIdById.set(ck.id, accepted.length > 0 ? accepted[0] : null)
    }

    for (const ck of index.clocks) {
      const parents = this.parentClockIdsById.get(ck.id) || []
      const primaryParent = this.parentClockIdById.get(ck.id) ?? null
      if (parents.length === 0) {
        this.rootClockIds.push(ck.id)
      } else {
        for (const pCid of parents) {
          const kids = this.childClockIdsById.get(pCid) || []
          if (!kids.includes(ck.id)) kids.push(ck.id)
          this.childClockIdsById.set(pCid, kids)
        }
        if (primaryParent !== null) {
          const pkids = this.primaryChildClockIdsById.get(primaryParent) || []
          if (!pkids.includes(ck.id)) pkids.push(ck.id)
          this.primaryChildClockIdsById.set(primaryParent, pkids)
        }
      }
    }

    // Compute longest-path DAG depth per clock so every parent sits strictly left of its multi-parent child
    const depthMemo = new Map<number, number>()
    const computingDepth = new Set<number>()
    const resolveClockDepth = (cid: number): number => {
      const cached = depthMemo.get(cid)
      if (cached !== undefined) return cached
      if (computingDepth.has(cid)) return 0
      computingDepth.add(cid)
      const parents = this.parentClockIdsById.get(cid) || []
      let d = 0
      for (const p of parents) {
        d = Math.max(d, resolveClockDepth(p) + 1)
      }
      computingDepth.delete(cid)
      depthMemo.set(cid, d)
      return d
    }
    for (const ck of index.clocks) {
      this.clockDepthById.set(ck.id, resolveClockDepth(ck.id))
    }

    // Match indexed Hard Macro CLK pin entries to their corresponding SoA sink indices BEFORE physical dedupe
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

    // Assign dense physical sink pin IDs so duplicate sink pins (same-clock, ancestor/descendant,
    // or muxed multi-clock) are NEVER double-counted in totals, hierarchy roll-ups, or tables.
    this.sinkPhysicalId = new Int32Array(sinks.count)
    const [dx0, dy0, dx1, dy1] = index.die_bbox_um
    const spanX = Math.max(1e-6, dx1 - dx0)
    const spanY = Math.max(1e-6, dy1 - dy0)
    const macroKeyToPid = new Map<string, number>()
    const coordKeyToPid = new Map<number, number>()
    const sinkIndicesByClockId = new Map<number, number[]>()
    let nextPhysId = 0

    for (let i = 0; i < sinks.count; i++) {
      const memberCids = this.getMemberClockIds(sinks.clockId[i])
      for (let m = 0; m < memberCids.length; m++) {
        const cid = memberCids[m]
        let clist = sinkIndicesByClockId.get(cid)
        if (!clist) {
          clist = []
          sinkIndicesByClockId.set(cid, clist)
        }
        clist.push(i)
      }

      const ms = this.macroSinkBySinkIdx.get(i)
      let pid: number | undefined
      if (ms) {
        const mkey = `${ms.macro_inst}\0${(ms.pin_name || 'CLK').toUpperCase()}`
        pid = macroKeyToPid.get(mkey)
        if (pid === undefined) {
          pid = nextPhysId++
          macroKeyToPid.set(mkey, pid)
        }
      } else {
        const qx = Math.max(0, Math.min(65535, Math.round(((sinks.xUm[i] - dx0) / spanX) * 65535)))
        const qy = Math.max(0, Math.min(65535, Math.round(((sinks.yUm[i] - dy0) / spanY) * 65535)))
        const kindBits = (sinks.flags[i] & CTS_SINK_FLAG_MACRO_CLK ? 2 : 0) | (sinks.flags[i] & CTS_SINK_FLAG_LATCH ? 1 : 0)
        // 34-bit safe integer key (<= 2^53 - 1): zero string allocations for 500K+ std-cell sinks
        const ckey = ((kindBits * 65536) + qx) * 65536 + qy
        pid = coordKeyToPid.get(ckey)
        if (pid === undefined) {
          pid = nextPhysId++
          coordKeyToPid.set(ckey, pid)
        }
      }
      this.sinkPhysicalId[i] = pid
    }

    if (sinks.count > 0) {
      this.uniqueSinkCount = nextPhysId
      this.duplicateSinkCount = Math.max(0, sinks.count - nextPhysId)
      const oobSeen = new Uint8Array(nextPhysId)
      let oobTotal = 0
      for (let i = 0; i < sinks.count; i++) {
        if ((sinks.flags[i] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0) {
          const pid = this.sinkPhysicalId[i]
          if (!oobSeen[pid]) {
            oobSeen[pid] = 1
            oobTotal++
          }
        }
      }
      this.uniqueOobSinkCount = oobTotal
    } else {
      this.uniqueSinkCount = index.totals.sink_count
      this.duplicateSinkCount = 0
      this.uniqueOobSinkCount = index.totals.out_of_bound_sinks
    }

    // Precompute deduplicated per-clock & rolled-up family totals (zero double-counting across M -> G -> G or MUX sets)
    const seenStamp = new Int32Array(Math.max(1, nextPhysId))
    const seenOobStamp = new Int32Array(Math.max(1, nextPhysId))
    let stamp = 0
    const nodeCountByRawClockId = new Map<number, number>()
    for (let i = 0; i < nodes.count; i++) {
      const rcid = nodes.clockId[i]
      nodeCountByRawClockId.set(rcid, (nodeCountByRawClockId.get(rcid) ?? 0) + 1)
    }

    for (const ck of index.clocks) {
      const fam = this.collectClockFamilyIds(ck.id)
      let directSinks = ck.sink_count
      let directOob = ck.out_of_bound_sinks
      let famSinks = 0
      let famCells = 0
      let famOob = 0
      let minD = 255
      let maxD = 0
      let minL = Infinity
      let maxL = -Infinity
      let maxSl = 0

      if (sinks.count > 0) {
        const directList = sinkIndicesByClockId.get(ck.id)
        if (directList && directList.length > 0) {
          stamp++
          let dCnt = 0
          let dOob = 0
          for (let k = 0; k < directList.length; k++) {
            const si = directList[k]
            const pid = this.sinkPhysicalId[si]
            if (seenStamp[pid] !== stamp) {
              seenStamp[pid] = stamp
              dCnt++
            }
            if ((sinks.flags[si] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0 && seenOobStamp[pid] !== stamp) {
              seenOobStamp[pid] = stamp
              dOob++
            }
          }
          directSinks = dCnt
          directOob = dOob
        } else {
          directSinks = 0
          directOob = 0
        }

        stamp++
        for (const id of fam) {
          const list = sinkIndicesByClockId.get(id)
          if (!list) continue
          for (let k = 0; k < list.length; k++) {
            const si = list[k]
            const pid = this.sinkPhysicalId[si]
            if (seenStamp[pid] !== stamp) {
              seenStamp[pid] = stamp
              famSinks++
            }
            if ((sinks.flags[si] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0 && seenOobStamp[pid] !== stamp) {
              seenOobStamp[pid] = stamp
              famOob++
            }
          }
        }
      }

      if (nodes.count > 0) {
        for (const rcid of this.expandWithSharedClockSets(fam)) {
          famCells += nodeCountByRawClockId.get(rcid) ?? 0
        }
      }

      for (const id of fam) {
        const c = this.clockById.get(id)
        if (!c) continue
        if (sinks.count === 0) {
          famSinks += c.sink_count
          famOob += c.out_of_bound_sinks
        }
        if (nodes.count === 0) famCells += c.cell_count
        if (c.sink_count > 0) {
          if (c.min_depth < minD) minD = c.min_depth
          if (c.max_depth > maxD) maxD = c.max_depth
        }
        if (c.min_latency_ps !== null && c.min_latency_ps < minL) minL = c.min_latency_ps
        if (c.max_latency_ps !== null && c.max_latency_ps > maxL) maxL = c.max_latency_ps
        if (c.max_slew_ps !== null && c.max_slew_ps > maxSl) maxSl = c.max_slew_ps
      }
      const finMinL = Number.isFinite(minL) ? Number(minL.toFixed(1)) : null
      const finMaxL = Number.isFinite(maxL) ? Number(maxL.toFixed(1)) : null
      this.clockFamilyTotalsById.set(ck.id, {
        clockId: ck.id,
        directSinks,
        directOob,
        familySinks: famSinks,
        directCells: ck.cell_count,
        familyCells: famCells,
        familyOob: famOob,
        descendantCount: Math.max(0, fam.size - 1),
        minDepth: minD === 255 ? ck.min_depth : minD,
        maxDepth: maxD,
        minLat: finMinL,
        maxLat: finMaxL,
        globalSkew: finMinL !== null && finMaxL !== null ? Number((finMaxL - finMinL).toFixed(1)) : ck.global_skew_ps,
        maxSlew: maxSl > 0 ? Number(maxSl.toFixed(1)) : ck.max_slew_ps,
      })
    }

    // Sort clock hierarchy siblings (roots and each parent's children) descending by unique sink count
    const compareClocksBySinksDesc = (aId: number, bId: number): number => {
      const fa = this.clockFamilyTotalsById.get(aId)
      const fb = this.clockFamilyTotalsById.get(bId)
      const sa = fa ? fa.familySinks : (this.clockById.get(aId)?.sink_count ?? 0)
      const sb = fb ? fb.familySinks : (this.clockById.get(bId)?.sink_count ?? 0)
      if (sb !== sa) return sb - sa
      const da = fa ? fa.directSinks : (this.clockById.get(aId)?.sink_count ?? 0)
      const db = fb ? fb.directSinks : (this.clockById.get(bId)?.sink_count ?? 0)
      if (db !== da) return db - da
      return (this.clockNameById.get(aId) || '').localeCompare(this.clockNameById.get(bId) || '')
    }
    this.rootClockIds.sort(compareClocksBySinksDesc)
    for (const kids of this.childClockIdsById.values()) {
      kids.sort(compareClocksBySinksDesc)
    }
    for (const pkids of this.primaryChildClockIdsById.values()) {
      pkids.sort(compareClocksBySinksDesc)
    }

    const ordered: number[] = []
    const visitedOrder = new Set<number>()
    const walkOrder = (cid: number) => {
      if (visitedOrder.has(cid)) return
      visitedOrder.add(cid)
      ordered.push(cid)
      for (const ch of this.primaryChildClockIdsById.get(cid) || []) walkOrder(ch)
    }
    for (const rid of this.rootClockIds) walkOrder(rid)
    const remainingIds = index.clocks.map(c => c.id).filter(id => !visitedOrder.has(id)).sort(compareClocksBySinksDesc)
    for (const id of remainingIds) walkOrder(id)
    this.orderedClockIds = ordered

    let hasLat = index.clocks.some(c => c.has_timing && c.min_latency_ps !== null)
    let hasSkw = index.clocks.some(c => c.has_timing && c.global_skew_ps !== null)
    if ((!hasLat || !hasSkw) && sinks.count > 0) {
      const stride = Math.max(1, Math.floor(sinks.count / 2048))
      for (let i = 0; i < sinks.count; i += stride) {
        if (!hasLat && Number.isFinite(sinks.arrivalPs[i])) hasLat = true
        if (!hasSkw && Number.isFinite(sinks.skewPs[i])) hasSkw = true
        if (hasLat && hasSkw) break
      }
    }
    this.hasTiming = hasLat || hasSkw
    this.hasSkewTiming = hasSkw
  }

  /** Recommended default color mode: Skew when timing exists, else Latency, else adaptive Depth. */
  getRecommendedColorMode(): CtsColorMode {
    if (this.hasSkewTiming) return 'skew'
    if (this.hasTiming) return 'latency'
    return 'depth'
  }

  getMemberClockIds(rawClockId: number): number[] {
    const cs = this.clockSetById.get(rawClockId)
    return cs ? cs.clock_ids : [rawClockId]
  }

  getPrimaryClockId(rawClockId: number): number {
    const cs = this.clockSetById.get(rawClockId)
    return cs ? cs.primary_clock_id : rawClockId
  }

  /** Resolve effective per-clock depth for shared MUX clock_sets with zero binary SoA bloat. */
  getEffectiveDepth(rawClockId: number, baseDepth: number, targetClockId?: number | null): number {
    if (targetClockId === null || targetClockId === undefined) return baseDepth
    const om = this.clockSetDepthOffsetById.get(rawClockId)
    if (!om) return baseDepth
    const direct = om.get(targetClockId)
    if (direct !== undefined) return Math.max(0, Math.min(255, baseDepth + direct))
    // If a parent/ancestor clock is selected with includeDerivedClocks, check if one of its descendants is in the set
    const cs = this.clockSetById.get(rawClockId)
    if (cs) {
      const fam = this.collectClockFamilyIds(targetClockId)
      for (let i = 0; i < cs.clock_ids.length; i++) {
        const mid = cs.clock_ids[i]
        if (fam.has(mid)) {
          const off = om.get(mid) ?? 0
          return Math.max(0, Math.min(255, baseDepth + off))
        }
      }
    }
    return baseDepth
  }

  expandWithSharedClockSets(realClockIds: Set<number>): Set<number> {
    if (this.clockSetById.size === 0) return realClockIds
    const out = new Set<number>(realClockIds)
    for (const cs of this.clockSetById.values()) {
      for (let i = 0; i < cs.clock_ids.length; i++) {
        if (realClockIds.has(cs.clock_ids[i])) {
          out.add(cs.id)
          break
        }
      }
    }
    return out
  }

  isBetterSinkRepresentative(candIdx: number, prevIdx: number): boolean {
    const s = this.sinks
    const dCand = this.clockDepthById.get(this.getPrimaryClockId(s.clockId[candIdx])) ?? 0
    const dPrev = this.clockDepthById.get(this.getPrimaryClockId(s.clockId[prevIdx])) ?? 0
    if (dCand !== dPrev) return dCand > dPrev
    const oobCand = (s.flags[candIdx] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0 ? 1 : 0
    const oobPrev = (s.flags[prevIdx] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0 ? 1 : 0
    if (oobCand !== oobPrev) return oobCand > oobPrev
    const aCand = s.arrivalPs[candIdx]
    const aPrev = s.arrivalPs[prevIdx]
    if (Number.isFinite(aCand) !== Number.isFinite(aPrev)) return Number.isFinite(aCand)
    if (Number.isFinite(aCand) && aCand !== aPrev) return aCand > aPrev
    return s.slewPs[candIdx] > s.slewPs[prevIdx]
  }

  getOrderedClockSummaries(): CtsClockSummary[] {
    const out: CtsClockSummary[] = []
    for (const cid of this.orderedClockIds) {
      const ck = this.clockById.get(cid)
      if (!ck) continue
      const fam = this.clockFamilyTotalsById.get(cid)
      out.push(
        fam
          ? {
              ...ck,
              sink_count: fam.descendantCount > 0 ? fam.familySinks : fam.directSinks,
              out_of_bound_sinks: fam.descendantCount > 0 ? fam.familyOob : fam.directOob,
            }
          : ck,
      )
    }
    return out
  }

  collectClockFamilyIds(clockId: number): Set<number> {
    const out = new Set<number>()
    const stack = [clockId]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (out.has(cur)) continue
      out.add(cur)
      for (const ch of this.childClockIdsById.get(cur) || []) stack.push(ch)
    }
    return out
  }

  collectActiveRawClockIds(clockId: number, includeDerived = true): Set<number> {
    const base = includeDerived ? this.collectClockFamilyIds(clockId) : new Set([clockId])
    return this.expandWithSharedClockSets(base)
  }

  resolveActiveClockIds(view: CtsViewState): Set<number> | null {
    if (view.clockId === null) return null
    return this.collectActiveRawClockIds(view.clockId, view.includeDerivedClocks !== false)
  }

  getClockAncestorChain(clockId: number): CtsClockSummary[] {
    const chain: CtsClockSummary[] = []
    const seen = new Set<number>()
    let cur: number | null = clockId
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur)
      const ck = this.clockById.get(cur)
      if (ck) chain.push(ck)
      cur = this.parentClockIdById.get(cur) ?? null
    }
    return chain.reverse()
  }

  isClockInferred(clockId: number): boolean {
    const ck = this.clockById.get(clockId)
    return Boolean(ck?.clock_origin && ck.clock_origin.startsWith('inferred_'))
  }

  isClockGenerated(clockId: number): boolean {
    const ck = this.clockById.get(clockId)
    if (!ck) return false
    if (ck.clock_origin !== undefined && ck.clock_origin !== 'sdc') return false
    return Boolean(ck.is_generated)
  }

  isSharedJoinNode(nodeId: number): boolean {
    return this.sharedJoinNodeIds.has(nodeId)
  }

  getSharedPeerClockIds(clockId: number): number[] {
    return this.sharedJoinByClockId.get(clockId)?.sharedPeerClockIds || []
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

  getFallbackSinkNameVersion(): number {
    return this.fallbackSinkNameVersion
  }

  subscribeFallbackSinkNames(listener: () => void): () => void {
    this.fallbackSinkNameListeners.add(listener)
    return () => {
      this.fallbackSinkNameListeners.delete(listener)
    }
  }

  needsFallbackSinkName(sinkIdx: number): boolean {
    if (this.hasSinkNames) return false
    const s = this.sinks
    if (sinkIdx < 0 || sinkIdx >= s.count) return false
    if ((s.flags[sinkIdx] & CTS_SINK_FLAG_MACRO_CLK) !== 0 && this.macroSinkBySinkIdx.has(sinkIdx)) return false
    if (this.fallbackSinkNames.has(sinkIdx) || this.fallbackSinkNameMissed.has(sinkIdx)) return false
    return !this.getSinkInstName(sinkIdx)
  }

  setFallbackSinkName(sinkIdx: number, name: string | null): boolean {
    if (sinkIdx < 0 || sinkIdx >= this.sinks.count) return false
    const clean = (name || '').trim()
    if (!clean) {
      this.fallbackSinkNameMissed.add(sinkIdx)
      return false
    }
    this.fallbackSinkNameMissed.delete(sinkIdx)
    if (this.fallbackSinkNames.get(sinkIdx) === clean) return false
    this.fallbackSinkNames.set(sinkIdx, clean)
    return true
  }

  notifyFallbackSinkNamesChanged(): void {
    this.fallbackSinkNameVersion++
    for (const fn of this.fallbackSinkNameListeners) fn()
  }

  getSinkInstName(sinkIdx: number): string {
    const s = this.sinks
    if (sinkIdx < 0 || sinkIdx >= s.count) return ''
    if (s.nameBytes && s.nameOffsets) {
      const start = s.nameOffsets[sinkIdx]
      const end = s.nameOffsets[sinkIdx + 1]
      if (end > start) return CTS_TEXT_DECODER.decode(s.nameBytes.subarray(start, end))
    }
    return this.fallbackSinkNames.get(sinkIdx) || ''
  }

  getSinkLabel(sinkIdx: number): string {
    const s = this.sinks
    if (sinkIdx < 0 || sinkIdx >= s.count) return ''
    const flg = s.flags[sinkIdx]
    const isMacro = (flg & CTS_SINK_FLAG_MACRO_CLK) !== 0
    const isLatch = (flg & CTS_SINK_FLAG_LATCH) !== 0
    const ms = isMacro ? this.macroSinkBySinkIdx.get(sinkIdx) : undefined
    if (ms) return `${ms.macro_inst}/${ms.pin_name}`
    const instName = this.getSinkInstName(sinkIdx)
    if (instName) return instName
    if (isMacro) return `MACRO_CLK #${String(sinkIdx + 1).padStart(4, '0')}`
    if (isLatch) return `LATCH #${String(sinkIdx + 1).padStart(4, '0')}`
    return `FF #${String(sinkIdx + 1).padStart(4, '0')}`
  }

  getSinkRecord(sinkIdx: number): CtsSinkRecord | null {
    const s = this.sinks
    if (sinkIdx < 0 || sinkIdx >= s.count) return null
    const flg = s.flags[sinkIdx]
    const isMacro = (flg & CTS_SINK_FLAG_MACRO_CLK) !== 0
    const isLatch = (flg & CTS_SINK_FLAG_LATCH) !== 0
    const ms = isMacro ? this.macroSinkBySinkIdx.get(sinkIdx) : undefined
    const kind: CtsSinkRecord['kind'] = isMacro ? 'Macro CLK' : isLatch ? 'Latch' : 'FF'
    const label = this.getSinkLabel(sinkIdx)
    const rawCid = s.clockId[sinkIdx]
    const cid = this.getPrimaryClockId(rawCid)
    const clockIds = this.getMemberClockIds(rawCid)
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
      clockIds,
      clockName: this.clockNameById.get(rawCid) || this.clockNameById.get(cid) || `clk_${cid}`,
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
      xUm: Number(s.xUm[sinkIdx].toFixed(4)),
      yUm: Number(s.yUm[sinkIdx].toFixed(4)),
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
    const activeClockIds = this.resolveActiveClockIds(view)
    const hasSubtree = Boolean(subtreeNodeIds && subtreeNodeIds.size > 0)
    let bestIdx = -1
    let bestD2 = maxD2
    for (let i = 0; i < s.count; i++) {
      if (activeClockIds !== null && !activeClockIds.has(s.clockId[i])) continue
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

  /**
   * Find nearest clock sink pin/cell belonging to a selected Longest Path clock map
   * (works even when full CTS overlay `view.enabled` is false, e.g. Step 3 CMU review).
   */
  findNearestSinkForClockMap(
    xUm: number,
    yUm: number,
    maxDistUm: number,
    rawClockToTargetClock: Map<number, number> | null | undefined,
  ): number | null {
    if (!rawClockToTargetClock || rawClockToTargetClock.size === 0) return null
    const s = this.sinks
    const maxD2 = maxDistUm * maxDistUm
    let bestIdx = -1
    let bestD2 = maxD2
    for (let i = 0; i < s.count; i++) {
      if (!rawClockToTargetClock.has(s.clockId[i])) continue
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

  /**
   * Compute adaptive sink depth range (P2..P98 clipped when outliers stretch the span beyond 14 levels)
   * so deep trees (e.g. L60~L70 sinks, or macro CLK at L4 + FF sinks at L60~L70) span the full palette.
   */
  resolveDepthScale(view: Pick<CtsViewState, 'clockId' | 'includeDerivedClocks'>): CtsDepthScale {
    const key = `${view.clockId ?? 'all'}:${view.includeDerivedClocks !== false ? 1 : 0}`
    const cached = this.depthScaleCache.get(key)
    if (cached) return cached

    const activeClockIds = this.resolveActiveClockIds({
      ...DEFAULT_CTS_VIEW_STATE,
      clockId: view.clockId,
      includeDerivedClocks: view.includeDerivedClocks,
    })
    const s = this.sinks
    const counts = new Uint32Array(256)
    let totalSinks = 0
    for (let i = 0; i < s.count; i++) {
      const cid = s.clockId[i]
      if (activeClockIds !== null && !activeClockIds.has(cid)) continue
      const dep = this.getEffectiveDepth(cid, s.depth[i], view.clockId)
      counts[dep]++
      totalSinks++
    }

    const presentDepths: number[] = []
    for (let d = 0; d < 256; d++) {
      if (counts[d] > 0) presentDepths.push(d)
    }

    let maxNodeDepth = 0
    if (activeClockIds === null) {
      maxNodeDepth = this.index.totals.max_depth
    } else {
      for (const ck of this.index.clocks) {
        if (activeClockIds.has(ck.id) && ck.max_depth > maxNodeDepth) maxNodeDepth = ck.max_depth
      }
    }
    if (presentDepths.length > 0 && presentDepths[presentDepths.length - 1] > maxNodeDepth) {
      maxNodeDepth = presentDepths[presentDepths.length - 1]
    }

    let absMin = 0
    let absMax = maxNodeDepth
    let scaleMin = 0
    let scaleMax = maxNodeDepth

    if (presentDepths.length > 0) {
      absMin = presentDepths[0]
      absMax = presentDepths[presentDepths.length - 1]
      if (absMax - absMin <= 14 || totalSinks < 25) {
        scaleMin = absMin
        scaleMax = absMax
      } else {
        const loTarget = Math.max(1, Math.floor(totalSinks * 0.02))
        const hiTarget = Math.max(loTarget, Math.ceil(totalSinks * 0.98))
        let acc = 0
        scaleMin = absMin
        scaleMax = absMax
        let foundLo = false
        for (let k = 0; k < presentDepths.length; k++) {
          const d = presentDepths[k]
          acc += counts[d]
          if (!foundLo && acc >= loTarget) {
            scaleMin = d
            foundLo = true
          }
          if (acc >= hiTarget) {
            scaleMax = d
            break
          }
        }
        if (scaleMax <= scaleMin) {
          scaleMin = absMin
          scaleMax = absMax
        }
      }
    } else {
      let minFallback = 255
      let maxFallback = 0
      for (const ck of this.index.clocks) {
        if (activeClockIds !== null && !activeClockIds.has(ck.id)) continue
        if (ck.min_depth < minFallback) minFallback = ck.min_depth
        if (ck.max_depth > maxFallback) maxFallback = ck.max_depth
      }
      absMin = minFallback === 255 ? 0 : minFallback
      absMax = maxFallback
      scaleMin = absMin
      scaleMax = absMax
      for (let d = absMin; d <= absMax; d++) presentDepths.push(d)
    }

    let chipDepths: number[]
    if (presentDepths.length <= 14) {
      chipDepths = presentDepths
    } else {
      const inWindow = presentDepths.filter(d => d >= scaleMin && d <= scaleMax)
      const picked = new Set<number>([absMin, absMax])
      const src = inWindow.length > 0 ? inWindow : presentDepths
      const budget = 12
      if (src.length <= budget) {
        for (const d of src) picked.add(d)
      } else {
        for (let i = 0; i < budget; i++) {
          const idx = Math.round((i / (budget - 1)) * (src.length - 1))
          picked.add(src[idx])
        }
      }
      chipDepths = [...picked].sort((a, b) => a - b)
    }

    const res: CtsDepthScale = {
      absMin,
      absMax,
      scaleMin,
      scaleMax,
      maxNodeDepth,
      presentDepths,
      chipDepths,
      depthCounts: counts,
      totalSinks,
    }
    this.depthScaleCache.set(key, res)
    return res
  }

  /**
   * Compute P2..P98 percentile timing bounds via strided sampling (<= 16K samples, <1ms on 500K sinks)
   * so isolated timing outliers never flatten the color contrast of the main distribution.
   */
  resolveTimingScale(view: Pick<CtsViewState, 'clockId' | 'includeDerivedClocks'>): CtsTimingScale {
    const key = `${view.clockId ?? 'all'}:${view.includeDerivedClocks !== false ? 1 : 0}`
    const cached = this.timingScaleCache.get(key)
    if (cached) return cached

    const activeClockIds = this.resolveActiveClockIds({
      ...DEFAULT_CTS_VIEW_STATE,
      clockId: view.clockId,
      includeDerivedClocks: view.includeDerivedClocks,
    })
    const activeClocks = activeClockIds === null
      ? this.index.clocks
      : this.index.clocks.filter(c => activeClockIds.has(c.id))

    let metaMinLat = Infinity
    let metaMaxLat = -Infinity
    let metaMaxSkew = 0
    let metaMaxSlew = 0
    for (const c of activeClocks) {
      if (c.min_latency_ps !== null && c.min_latency_ps < metaMinLat) metaMinLat = c.min_latency_ps
      if (c.max_latency_ps !== null && c.max_latency_ps > metaMaxLat) metaMaxLat = c.max_latency_ps
      if (c.global_skew_ps !== null && c.global_skew_ps * 0.6 > metaMaxSkew) metaMaxSkew = c.global_skew_ps * 0.6
      if (c.max_slew_ps !== null && c.max_slew_ps > metaMaxSlew) metaMaxSlew = c.max_slew_ps
    }

    const s = this.sinks
    const latSamples: number[] = []
    const absSkewSamples: number[] = []
    const slewSamples: number[] = []
    let absMinLat = Infinity
    let absMaxLat = -Infinity
    let absMaxSkew = 0
    let absMaxSlew = 0

    if (s.count > 0) {
      const stride = Math.max(1, Math.floor(s.count / 16384))
      for (let i = 0; i < s.count; i += stride) {
        if (activeClockIds !== null && !activeClockIds.has(s.clockId[i])) continue
        const arr = s.arrivalPs[i]
        if (Number.isFinite(arr)) {
          latSamples.push(arr)
          if (arr < absMinLat) absMinLat = arr
          if (arr > absMaxLat) absMaxLat = arr
        }
        const skw = s.skewPs[i]
        if (Number.isFinite(skw)) {
          const a = Math.abs(skw)
          absSkewSamples.push(a)
          if (a > absMaxSkew) absMaxSkew = a
        }
        const slw = s.slewPs[i]
        if (Number.isFinite(slw) && slw > 0) {
          slewSamples.push(slw)
          if (slw > absMaxSlew) absMaxSlew = slw
        }
      }
      // If active clock had sparse sinks missed by stride, fall back to a full scan of matching sinks
      if (activeClockIds !== null && latSamples.length === 0 && absSkewSamples.length === 0 && stride > 1) {
        for (let i = 0; i < s.count; i++) {
          if (!activeClockIds.has(s.clockId[i])) continue
          const arr = s.arrivalPs[i]
          if (Number.isFinite(arr)) {
            latSamples.push(arr)
            if (arr < absMinLat) absMinLat = arr
            if (arr > absMaxLat) absMaxLat = arr
          }
          const skw = s.skewPs[i]
          if (Number.isFinite(skw)) {
            const a = Math.abs(skw)
            absSkewSamples.push(a)
            if (a > absMaxSkew) absMaxSkew = a
          }
          const slw = s.slewPs[i]
          if (Number.isFinite(slw) && slw > 0) {
            slewSamples.push(slw)
            if (slw > absMaxSlew) absMaxSlew = slw
          }
          if (latSamples.length >= 16384) break
        }
      }
    }

    const pickPct = (sorted: number[], p: number): number => {
      if (sorted.length === 0) return 0
      const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1))))
      return sorted[idx]
    }

    let isClipped = false
    let minLat = Number.isFinite(metaMinLat) ? metaMinLat : 0
    let maxLat = Number.isFinite(metaMaxLat) ? metaMaxLat : 100
    const hasLatency = latSamples.length > 0 || (Number.isFinite(metaMinLat) && Number.isFinite(metaMaxLat))
    if (latSamples.length >= 20) {
      latSamples.sort((a, b) => a - b)
      const p2 = pickPct(latSamples, 0.02)
      const p98 = pickPct(latSamples, 0.98)
      if (p98 - p2 >= 1) {
        minLat = p2
        maxLat = p98
        if (p2 > absMinLat + 0.5 || p98 < absMaxLat - 0.5) isClipped = true
      } else {
        minLat = absMinLat
        maxLat = absMaxLat
      }
    } else if (latSamples.length > 0) {
      minLat = absMinLat
      maxLat = absMaxLat
    } else {
      absMinLat = minLat
      absMaxLat = maxLat
    }
    if (!Number.isFinite(minLat) || !Number.isFinite(maxLat) || maxLat <= minLat) {
      minLat = Number.isFinite(minLat) ? minLat : 0
      maxLat = minLat + 100
    }

    const hasSkew = absSkewSamples.length > 0 || metaMaxSkew > 0
    let maxAbsSkew = Math.max(10, metaMaxSkew || 20)
    if (absSkewSamples.length >= 20) {
      absSkewSamples.sort((a, b) => a - b)
      const p98 = pickPct(absSkewSamples, 0.98)
      if (p98 >= 1) {
        maxAbsSkew = Math.max(5, p98)
        if (p98 < absMaxSkew - 0.5) isClipped = true
      } else if (absMaxSkew > 0) {
        maxAbsSkew = Math.max(5, absMaxSkew)
      }
    } else if (absMaxSkew > 0) {
      maxAbsSkew = Math.max(5, absMaxSkew)
    } else {
      absMaxSkew = maxAbsSkew
    }

    const hasSlew = slewSamples.length > 0 || metaMaxSlew > 0
    let minSlew = 0
    let maxSlew = Math.max(10, metaMaxSlew || 40)
    if (slewSamples.length >= 20) {
      slewSamples.sort((a, b) => a - b)
      const p2 = pickPct(slewSamples, 0.02)
      const p98 = pickPct(slewSamples, 0.98)
      if (p98 - p2 >= 1) {
        minSlew = p2
        maxSlew = p98
      } else {
        minSlew = 0
        maxSlew = Math.max(1, absMaxSlew)
      }
    } else if (absMaxSlew > 0) {
      minSlew = 0
      maxSlew = Math.max(1, absMaxSlew)
    }

    const res: CtsTimingScale = {
      hasLatency,
      hasSkew,
      hasSlew,
      minLat,
      maxLat,
      latSpan: Math.max(1, maxLat - minLat),
      absMinLat: Number.isFinite(absMinLat) ? absMinLat : minLat,
      absMaxLat: Number.isFinite(absMaxLat) ? absMaxLat : maxLat,
      maxAbsSkew: Math.max(1, maxAbsSkew),
      absMaxSkew: Math.max(maxAbsSkew, absMaxSkew),
      minSlew,
      maxSlew,
      slewSpan: Math.max(1, maxSlew - minSlew),
      isClipped,
    }
    this.timingScaleCache.set(key, res)
    return res
  }

  /**
   * Partition the active clock tree into balanced major trunk subtrees via greedy largest-subtree splitting.
   * Works cleanly for both shallow (L8) and deep (L70) trees by collapsing fanout-1 buffer chains automatically.
   */
  resolveSubtreeColoring(
    view: Pick<CtsViewState, 'clockId' | 'includeDerivedClocks' | 'subtreeBuckets'>,
  ): CtsGroupColoring {
    const targetK = Math.max(4, Math.min(24, Math.round(view.subtreeBuckets ?? 12)))
    const key = `${view.clockId ?? 'all'}:${view.includeDerivedClocks !== false ? 1 : 0}:${targetK}`
    const cached = this.subtreeColorCache.get(key)
    if (cached) return cached

    const nd = this.nodes
    const s = this.sinks
    const nCount = nd.count
    const nodeIdxToGroup = new Int16Array(nCount)
    nodeIdxToGroup.fill(-1)

    if (nCount === 0 || s.count === 0) {
      const empty: CtsGroupColoring = { kind: 'subtree', nodeIdxToGroup, groups: [], ungroupedSinkCount: s.count }
      this.subtreeColorCache.set(key, empty)
      return empty
    }

    const activeClockIds = this.resolveActiveClockIds({
      ...DEFAULT_CTS_VIEW_STATE,
      clockId: view.clockId,
      includeDerivedClocks: view.includeDerivedClocks,
    })

    // 1. Direct active sink counts per node
    const directSinks = new Uint32Array(nCount)
    let ungrouped = 0
    for (let i = 0; i < s.count; i++) {
      if (activeClockIds !== null && !activeClockIds.has(s.clockId[i])) continue
      const pIdx = this.nodeIdxById.get(s.parentNodeId[i])
      if (pIdx !== undefined) directSinks[pIdx]++
      else ungrouped++
    }

    // 2. Bottom-up subtree sink aggregation via Kahn's topological order (cycle-safe, non-recursive)
    const parentIdxArr = new Int32Array(nCount)
    const childDeg = new Uint32Array(nCount)
    const activeNode = new Uint8Array(nCount)
    for (let i = 0; i < nCount; i++) {
      const isAct = activeClockIds === null || activeClockIds.has(nd.clockId[i])
      activeNode[i] = isAct ? 1 : 0
      const pid = nd.parentId[i]
      const pIdx = pid >= 0 ? (this.nodeIdxById.get(pid) ?? -1) : -1
      if (pIdx >= 0 && pIdx !== i && activeNode[i]) {
        parentIdxArr[i] = pIdx
      } else {
        parentIdxArr[i] = -1
      }
    }
    for (let i = 0; i < nCount; i++) {
      const pIdx = parentIdxArr[i]
      if (pIdx >= 0 && activeNode[pIdx]) {
        childDeg[pIdx]++
      } else {
        parentIdxArr[i] = -1
      }
    }

    const subtreeSinks = new Uint32Array(directSinks)
    const queue = new Int32Array(nCount)
    let qHead = 0
    let qTail = 0
    for (let i = 0; i < nCount; i++) {
      if (childDeg[i] === 0) queue[qTail++] = i
    }
    while (qHead < qTail) {
      const idx = queue[qHead++]
      const pIdx = parentIdxArr[idx]
      if (pIdx >= 0) {
        subtreeSinks[pIdx] += subtreeSinks[idx]
        if (childDeg[pIdx] > 0) {
          childDeg[pIdx]--
          if (childDeg[pIdx] === 0) queue[qTail++] = pIdx
        }
      }
    }

    const activeKidsOf = (idx: number): number[] => {
      const rawKids = this.childrenByNodeId.get(nd.nodeId[idx])
      if (!rawKids || rawKids.length === 0) return []
      const out: number[] = []
      for (let k = 0; k < rawKids.length; k++) {
        const cIdx = this.nodeIdxById.get(rawKids[k])
        if (cIdx !== undefined && parentIdxArr[cIdx] === idx && subtreeSinks[cIdx] > 0) {
          out.push(cIdx)
        }
      }
      return out
    }

    // Collapse fanout-1 buffer chains down to the actual branching node
    const compressChain = (startIdx: number): number => {
      let cur = startIdx
      let guard = 0
      while (guard++ < 512) {
        if (directSinks[cur] > 0) break
        const kids = activeKidsOf(cur)
        if (kids.length !== 1) break
        cur = kids[0]
      }
      return cur
    }

    // 3. Collect starting active roots
    const frontierSet = new Set<number>()
    const frontier: number[] = []
    for (let i = 0; i < nCount; i++) {
      if (parentIdxArr[i] < 0 && subtreeSinks[i] > 0) {
        if (!frontierSet.has(i)) {
          frontierSet.add(i)
          frontier.push(i)
        }
      }
    }

    // 4. Greedily split the largest splittable subtree until we reach targetK
    //    Collapse fanout-1 chains ONLY when finding the next real branch point to split,
    //    so each resulting branch keeps its true entry node (e.g. L17 ICG) and covers its entire chain.
    const unsplit = new Set<number>()
    while (frontier.length < targetK) {
      let bestPos = -1
      let bestSinks = 0
      for (let i = 0; i < frontier.length; i++) {
        const idx = frontier[i]
        if (unsplit.has(idx)) continue
        if (subtreeSinks[idx] > bestSinks) {
          bestSinks = subtreeSinks[idx]
          bestPos = i
        }
      }
      if (bestPos < 0 || bestSinks <= 1) break
      const idx = frontier[bestPos]
      const splitAt = compressChain(idx)
      const kids = activeKidsOf(splitAt)
      if (kids.length === 0 || (kids.length === 1 && directSinks[splitAt] === 0)) {
        unsplit.add(idx)
        continue
      }
      // If splitting a huge fanout leaf node would explode well past targetK, stop splitting that node
      if (frontier.length - 1 + kids.length > targetK + 8 && frontier.length >= 4) {
        unsplit.add(idx)
        continue
      }
      frontier.splice(bestPos, 1)
      frontierSet.delete(idx)
      for (const kIdx of kids) {
        if (!frontierSet.has(kIdx)) {
          frontierSet.add(kIdx)
          frontier.push(kIdx)
        }
      }
    }

    // Keep groups sorted by sink count descending and cap to 24 labeled groups (rest merge into nearest palette slot)
    frontier.sort((a, b) => subtreeSinks[b] - subtreeSinks[a])
    const groups: CtsColorGroupItem[] = []
    for (let g = 0; g < frontier.length; g++) {
      const rootIdx = frontier[g]
      const rootNid = nd.nodeId[rootIdx]
      const rawCid = nd.clockId[rootIdx]
      const effDep = this.getEffectiveDepth(rawCid, nd.depth[rootIdx], view.clockId)
      const role = nd.role[rootIdx]
      const roleLbl = CTS_ROLE_LABELS[role] || 'BUF'
      groups.push({
        groupIdx: g,
        nodeId: rootNid,
        depth: effDep,
        role,
        label: `B${g + 1} · L${effDep} ${roleLbl}`,
        sinkCount: subtreeSinks[rootIdx],
        clockId: this.getPrimaryClockId(rawCid),
      })
      // Propagate groupIdx to all descendants of rootIdx
      const stack = [rootIdx]
      while (stack.length > 0) {
        const cur = stack.pop()!
        if (nodeIdxToGroup[cur] !== -1) continue
        nodeIdxToGroup[cur] = g
        const kids = this.childrenByNodeId.get(nd.nodeId[cur])
        if (!kids) continue
        for (let k = 0; k < kids.length; k++) {
          const cIdx = this.nodeIdxById.get(kids[k])
          if (cIdx !== undefined && parentIdxArr[cIdx] === cur && nodeIdxToGroup[cIdx] === -1) {
            stack.push(cIdx)
          }
        }
      }
    }

    // For any split ancestor node above the frontier (or nodes with direct sinks alongside child branches),
    // inherit the group of their heaviest grouped child so clock cells and direct sinks never lose color.
    for (let q = 0; q < qTail; q++) {
      const idx = queue[q]
      if (nodeIdxToGroup[idx] !== -1 || !activeNode[idx] || subtreeSinks[idx] === 0) continue
      const kids = this.childrenByNodeId.get(nd.nodeId[idx])
      if (!kids) continue
      let bestG = -1
      let bestCnt = -1
      for (let k = 0; k < kids.length; k++) {
        const cIdx = this.nodeIdxById.get(kids[k])
        if (cIdx !== undefined && nodeIdxToGroup[cIdx] !== -1 && subtreeSinks[cIdx] > bestCnt) {
          bestCnt = subtreeSinks[cIdx]
          bestG = nodeIdxToGroup[cIdx]
        }
      }
      if (bestG !== -1) nodeIdxToGroup[idx] = bestG
    }

    const res: CtsGroupColoring = {
      kind: 'subtree',
      nodeIdxToGroup,
      groups,
      ungroupedSinkCount: ungrouped,
    }
    this.subtreeColorCache.set(key, res)
    return res
  }

  /**
   * Color every sink and clock cell by its nearest enclosing ICG (Integrated Clock Gating cell).
   * Ungated sinks receive groupIdx = -1 (neutral slate) so gated vs ungated regions pop immediately.
   */
  resolveIcgColoring(view: Pick<CtsViewState, 'clockId' | 'includeDerivedClocks'>): CtsGroupColoring {
    const key = `${view.clockId ?? 'all'}:${view.includeDerivedClocks !== false ? 1 : 0}`
    const cached = this.icgColorCache.get(key)
    if (cached) return cached

    const nd = this.nodes
    const s = this.sinks
    const nCount = nd.count
    const nodeIdxToGroup = new Int16Array(nCount)
    nodeIdxToGroup.fill(-1)

    if (nCount === 0) {
      const empty: CtsGroupColoring = { kind: 'icg', nodeIdxToGroup, groups: [], ungroupedSinkCount: s.count }
      this.icgColorCache.set(key, empty)
      return empty
    }

    // Lazily memoize nearest enclosing ICG node index for every node once per store
    if (!this.nearestIcgNodeIdx) {
      const nearest = new Int32Array(nCount)
      nearest.fill(-2) // -2 = unvisited, -1 = none
      const path: number[] = []
      for (let i = 0; i < nCount; i++) {
        if (nearest[i] !== -2) continue
        path.length = 0
        let cur = i
        let found = -1
        let guard = 0
        while (cur >= 0 && guard++ < 512) {
          if (nearest[cur] !== -2) {
            found = nearest[cur]
            break
          }
          if (nd.role[cur] === CTS_ROLE_ICG) {
            found = cur
            nearest[cur] = cur
            break
          }
          path.push(cur)
          nearest[cur] = -1 // cycle guard
          const pid = nd.parentId[cur]
          cur = pid >= 0 ? (this.nodeIdxById.get(pid) ?? -1) : -1
        }
        for (let k = 0; k < path.length; k++) {
          nearest[path[k]] = found
        }
      }
      this.nearestIcgNodeIdx = nearest
    }

    const nearest = this.nearestIcgNodeIdx
    const activeClockIds = this.resolveActiveClockIds({
      ...DEFAULT_CTS_VIEW_STATE,
      clockId: view.clockId,
      includeDerivedClocks: view.includeDerivedClocks,
    })

    const icgSinkCounts = new Map<number, number>()
    let ungrouped = 0
    for (let i = 0; i < s.count; i++) {
      if (activeClockIds !== null && !activeClockIds.has(s.clockId[i])) continue
      const pIdx = this.nodeIdxById.get(s.parentNodeId[i])
      const icgIdx = pIdx !== undefined ? nearest[pIdx] : -1
      if (icgIdx >= 0) {
        icgSinkCounts.set(icgIdx, (icgSinkCounts.get(icgIdx) ?? 0) + 1)
      } else {
        ungrouped++
      }
    }

    const sortedIcgs = [...icgSinkCounts.entries()].sort((a, b) => b[1] - a[1])
    const icgIdxToGroup = new Map<number, number>()
    const groups: CtsColorGroupItem[] = []
    for (let g = 0; g < sortedIcgs.length; g++) {
      const [icgIdx, cnt] = sortedIcgs[g]
      icgIdxToGroup.set(icgIdx, g)
      const rawCid = nd.clockId[icgIdx]
      const effDep = this.getEffectiveDepth(rawCid, nd.depth[icgIdx], view.clockId)
      groups.push({
        groupIdx: g,
        nodeId: nd.nodeId[icgIdx],
        depth: effDep,
        role: CTS_ROLE_ICG,
        label: `ICG #${g + 1} · L${effDep}`,
        sinkCount: cnt,
        clockId: this.getPrimaryClockId(rawCid),
      })
    }

    for (let i = 0; i < nCount; i++) {
      const icgIdx = nearest[i]
      if (icgIdx >= 0) {
        const g = icgIdxToGroup.get(icgIdx)
        if (g !== undefined) nodeIdxToGroup[i] = g
      }
    }

    const res: CtsGroupColoring = {
      kind: 'icg',
      nodeIdxToGroup,
      groups,
      ungroupedSinkCount: ungrouped,
    }
    this.icgColorCache.set(key, res)
    return res
  }
}

export function rgbToHex(rgb: [number, number, number]): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0')
  return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`
}

export function branchColorHex(groupIdx: number, darkMode = false): string {
  if (groupIdx < 0) return darkMode ? '#64748b' : '#94a3b8'
  const pal = darkMode ? CTS_BRANCH_PALETTE_DARK : CTS_BRANCH_PALETTE
  return pal[Math.abs(groupIdx) % pal.length]
}

export function depthColorHex(depth: number, darkMode = false, range?: CtsDepthRange | null): string {
  const pal = darkMode ? CTS_DEPTH_PALETTE_DARK : CTS_DEPTH_PALETTE
  if (range) {
    const span = range.max - range.min
    if (span <= 0) return pal[0]
    const t = Math.max(0, Math.min(1, (depth - range.min) / span))
    if (span < pal.length) {
      return pal[Math.round(t * (pal.length - 1))]
    }
    return rgbToHex(spectrumRgb(t, darkMode))
  }
  return pal[Math.max(0, Math.min(pal.length - 1, depth))]
}

export function metalColorHex(layerName: string, layerIdx: number, darkMode = false): string {
  const pal = darkMode ? CTS_METAL_PALETTE_DARK : CTS_METAL_PALETTE
  const m = /(\d+)/.exec(layerName)
  if (m) {
    const num = Math.max(0, parseInt(m[1], 10) - 2)
    return pal[num % pal.length]
  }
  return pal[Math.abs(layerIdx) % pal.length]
}

export function clockColorHex(clockId: number, darkMode = false): string {
  const pal = darkMode ? CTS_CLOCK_PALETTE_DARK : CTS_CLOCK_PALETTE
  return pal[Math.abs(clockId) % pal.length]
}

/** Continuous EDA latency/slew spectrum (0 = blue, 0.25 = cyan, 0.5 = green, 0.75 = amber, 1 = red). */
export function spectrumRgb(tRaw: number, darkMode = false): [number, number, number] {
  const t = Math.max(0, Math.min(1, tRaw))
  const stops: [number, number, number][] = darkMode
    ? [
        [0.38, 0.65, 0.98], // bright blue (#60a5fa)
        [0.22, 0.74, 0.97], // sky/cyan (#38bdf8)
        [0.29, 0.87, 0.50], // bright emerald (#4ade80)
        [0.98, 0.80, 0.08], // bright amber (#facc15)
        [0.97, 0.44, 0.44], // coral red (#f87171)
      ]
    : [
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
export function divergingSkewRgb(normRaw: number, darkMode = false): [number, number, number] {
  const n = Math.max(-1, Math.min(1, normRaw))
  if (darkMode) {
    if (n < 0) {
      const f = 1 + n // 0 at -1 (early), 1 at 0
      return [0.38 + (0.20 - 0.38) * f, 0.65 + (0.83 - 0.65) * f, 0.98 + (0.60 - 0.98) * f]
    }
    const f = n
    return [0.20 + (0.97 - 0.20) * f, 0.83 + (0.44 - 0.83) * f, 0.60 + (0.44 - 0.60) * f]
  }
  if (n < 0) {
    const f = 1 + n // 0 at -1 (early), 1 at 0
    return [0.11 + (0.09 - 0.11) * f, 0.31 + (0.64 - 0.31) * f, 0.85 + (0.45 - 0.85) * f]
  }
  const f = n
  return [0.09 + (0.88 - 0.09) * f, 0.64 + (0.14 - 0.64) * f, 0.45 + (0.14 - 0.45) * f]
}

const CTS_PACK_FRAME_SPEC = {
  magic: CTS_PACK_MAGIC,
  label: 'CTS pack',
} as const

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
  fetchMultiSlices?: FetchMultiArtifactSlices,
): Promise<CtsPackStore> {
  const idxBuf = await fetchBinary(summary.index_artifact_id, signal)
  const index = await decodeDafpJsonIndex<CtsPackIndex>(idxBuf, CTS_PACK_FRAME_SPEC)

  const partBodies = new Map<number, Uint8Array>()
  const parts = summary.parts
  if (parts.length > 0) {
    let loadedViaSlices = false
    if (fetchMultiSlices && parts.every(p => p.byte_length > CTS_HEADER_SIZE)) {
      try {
        const items: MultiArtifactSliceItem[] = parts.map(p => ({
          artifactId: p.artifact_id,
          slices: [[CTS_HEADER_SIZE, p.byte_length - CTS_HEADER_SIZE]] as const,
        }))
        const sliceRes = await fetchMultiSlices(items, signal)
        for (let i = 0; i < parts.length; i++) {
          const body = sliceRes[i]?.[0]
          if (!body) throw new Error('Missing CTS part slice')
          partBodies.set(parts[i].part_no, body)
        }
        loadedViaSlices = true
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err
        partBodies.clear()
      }
    }
    if (!loadedViaSlices) {
      const maxConcurrency = Math.min(4, parts.length)
      let nextIdx = 0
      const worker = async () => {
        while (true) {
          const idx = nextIdx++
          if (idx >= parts.length) return
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
          const p = parts[idx]
          const pBuf = await fetchBinary(p.artifact_id, signal)
          partBodies.set(
            p.part_no,
            unpackDafpFrame(pBuf, { ...CTS_PACK_FRAME_SPEC, expectedArtifactType: DAFP_ARTIFACT_TYPE_PART }).body,
          )
        }
      }
      await Promise.all(Array.from({ length: maxConcurrency }, () => worker()))
    }
  }

  const [x0, y0, x1, y1] = index.die_bbox_um
  const dx = Math.max(1e-6, x1 - x0)
  const dy = Math.max(1e-6, y1 - y0)

  let totalNodes = 0
  let totalSinks = 0
  let totalRoutes = 0
  let totalSinkNames = 0
  for (const blk of index.blocks) {
    if (blk.kind === 'nodes') totalNodes += blk.item_count
    else if (blk.kind === 'sinks') totalSinks += blk.item_count
    else if (blk.kind === 'routes') totalRoutes += blk.item_count
    else if (blk.kind === 'sink_names') totalSinkNames += blk.item_count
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
  let snOff = 0
  const hasSinkNameBlocks = totalSinkNames > 0 && totalSinks > 0
  let nameBuf: Uint8Array | null = hasSinkNameBlocks
    ? new Uint8Array(Math.min(Math.max(4096, totalSinks * 32), 32 * 1024 * 1024))
    : null
  const nameOffsets: Uint32Array | null = hasSinkNameBlocks ? new Uint32Array(totalSinks + 1) : null
  let nameByteLen = 0
  const ensureNameCapacity = (needed: number) => {
    if (!nameBuf || needed <= nameBuf.byteLength) return
    let nextCap = nameBuf.byteLength || 4096
    while (nextCap < needed) nextCap *= 2
    const grown = new Uint8Array(nextCap)
    grown.set(nameBuf.subarray(0, nameByteLen), 0)
    nameBuf = grown
  }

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
    } else if (blk.kind === 'sink_names' && nameBuf && nameOffsets) {
      const dv = new DataView(ab, base, raw.byteLength)
      let relOff = 4
      let prevStart = 0
      let prevLen = 0
      const limit = Math.min(n, totalSinks - snOff)
      for (let i = 0; i < limit; i++) {
        if (relOff + 4 > raw.byteLength) break
        const prefixLen = dv.getUint16(relOff, true); relOff += 2
        const suffixLen = dv.getUint16(relOff, true); relOff += 2
        const totalLen = prefixLen + suffixLen
        if (totalLen === 0 || prefixLen > prevLen || relOff + suffixLen > raw.byteLength) {
          nameOffsets[snOff + 1] = nameByteLen
          snOff++
          if (relOff + suffixLen > raw.byteLength) break
          continue
        }
        ensureNameCapacity(nameByteLen + totalLen)
        if (prefixLen > 0) {
          nameBuf.copyWithin(nameByteLen, prevStart, prevStart + prefixLen)
        }
        if (suffixLen > 0) {
          nameBuf.set(raw.subarray(relOff, relOff + suffixLen), nameByteLen + prefixLen)
          relOff += suffixLen
        }
        prevStart = nameByteLen
        prevLen = totalLen
        nameByteLen += totalLen
        nameOffsets[snOff + 1] = nameByteLen
        snOff++
      }
    }
  }

  if (nameBuf && nameOffsets && snOff > 0) {
    for (let k = snOff; k < totalSinks; k++) {
      nameOffsets[k + 1] = nameByteLen
    }
    sinks.nameBytes = nameBuf.slice(0, nameByteLen)
    sinks.nameOffsets = nameOffsets
  }

  return new CtsPackStore(index, nodes, sinks, routes)
}

