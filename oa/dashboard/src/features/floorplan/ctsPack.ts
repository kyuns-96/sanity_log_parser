/**
 * Browser loader, decoder & synthetic demo builder for Clock Tree Pack (`DAFPCTS1` v1).
 *
 * Binary contract matches `common/floorplan/cts_pack.py` verbatim (alignment-ordered SoA).
 * Uses native `DecompressionStream('deflate')` with zero external libraries.
 */

import type { FloorplanScene } from './floorplanApi'
import type { FetchArtifactSlices } from './packSliceClient'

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

  isClockSdc(clockId: number): boolean {
    const ck = this.clockById.get(clockId)
    return Boolean(ck && (ck.clock_origin === undefined || ck.clock_origin === 'sdc'))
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
  fetchSlices?: FetchArtifactSlices,
): Promise<CtsPackStore> {
  const idxBuf = await fetchBinary(summary.index_artifact_id, signal)
  const idxBody = parseFrame(idxBuf, 1)
  const idxJsonBytes = await inflateZlib(idxBody)
  const index = JSON.parse(new TextDecoder().decode(idxJsonBytes)) as CtsPackIndex

  const partArtifactByNo = new Map<number, string>(summary.parts.map(p => [p.part_no, p.artifact_id]))
  const partBodies = new Map<number, Uint8Array>()
  const blockSlices = new Map<number, Uint8Array>()
  if (fetchSlices) {
    const byPart = new Map<number, { blockIndex: number; offset: number; length: number }[]>()
    for (let bi = 0; bi < index.blocks.length; bi++) {
      const blk = index.blocks[bi]
      const list = byPart.get(blk.part_no)
      const item = { blockIndex: bi, offset: CTS_HEADER_SIZE + blk.offset, length: blk.length }
      if (list) list.push(item)
      else byPart.set(blk.part_no, [item])
    }
    await Promise.all(
      Array.from(byPart.entries()).map(async ([partNo, items]) => {
        const aid = partArtifactByNo.get(partNo)
        if (!aid) return
        const slices = await fetchSlices(aid, items.map(it => [it.offset, it.length]), signal)
        for (let i = 0; i < items.length; i++) {
          blockSlices.set(items[i].blockIndex, slices[i])
        }
      }),
    )
  } else {
    await Promise.all(
      summary.parts.map(async p => {
        const pBuf = await fetchBinary(p.artifact_id, signal)
        partBodies.set(p.part_no, parseFrame(pBuf, 2))
      }),
    )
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

  for (let blkIdx = 0; blkIdx < index.blocks.length; blkIdx++) {
    const blk = index.blocks[blkIdx]
    const compressedSlice = fetchSlices
      ? blockSlices.get(blkIdx)
      : partBodies.get(blk.part_no)?.subarray(blk.offset, blk.offset + blk.length)
    if (!compressedSlice) continue
    const raw = await inflateZlib(compressedSlice)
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

  // Realistic 4-level Master -> Generated -> Generated -> Generated demo clock tree (9 clocks, 2 root masters)
  //   0: clk_pll_main [M] (1.0ns)
  //      ├─ 1: clk_core [G /1] (1.0ns)
  //      │   ├─ 2: clk_l1_div2 [G /2] (2.0ns, Q0 L1 + SRAM Macros)
  //      │   ├─ 3: clk_alu_cg [G icg] (1.0ns, Q1/Q2 ALU FENCE)
  //      │   └─ 4: clk_vec_cg [G icg] (1.0ns, Q3 Shader/Vector)
  //      │       └─ 5: clk_vec_pipe_cg [G icg] (1.0ns, late skew hotspot branch)
  //      └─ 6: clk_bus_div2 [G /2] (2.0ns)
  //          └─ 7: clk_apb_div4 [G /2] (4.0ns)
  //              └─ 8: clk_csr_cg [G icg] (4.0ns)
  //   9: clk_mbist_ref [M] (2.0ns)
  //      └─ 10: clk_mbist_div2 [G /2] (4.0ns)
  const isTopScope = scene.scope_kind === 'top'
  const clockDefs: {
    id: number; name: string; parent: number | null; gen: boolean; rule: string; periodNs: number
    tool: 'fc' | 'innovus'; rootPin: string; rx: number; ry: number; sgs: string[]
  }[] = [
    { id: 0, name: isTopScope ? 'clk_soc_pll' : 'clk_pll_main', parent: null, gen: false, rule: '', periodNs: 0.8, tool: 'fc', rootPin: '', rx: 0, ry: 0, sgs: ['sg_core_top'] },
    { id: 1, name: isTopScope ? 'clk_soc_core' : 'clk_core', parent: 0, gen: true, rule: '/1', periodNs: 0.8, tool: 'fc', rootPin: 'u_cmu/u_core_mux/Z', rx: 0, ry: 0, sgs: ['sg_core_top', 'sg_core_bot'] },
    { id: 2, name: 'clk_l1_div2', parent: 1, gen: true, rule: '/2', periodNs: 1.6, tool: 'fc', rootPin: 'u_cmu/u_l1_div/Q', rx: 0, ry: 0, sgs: ['sg_core_top'] },
    { id: 3, name: 'clk_alu_cg', parent: 1, gen: true, rule: 'icg', periodNs: 0.8, tool: 'fc', rootPin: 'u_alu/u_icg_root/ECK', rx: 0, ry: 0, sgs: ['sg_core_top', 'sg_core_bot'] },
    { id: 4, name: 'clk_vec_cg', parent: 1, gen: true, rule: 'icg', periodNs: 0.8, tool: 'fc', rootPin: 'u_vec/u_icg_root/ECK', rx: 0, ry: 0, sgs: ['sg_core_bot'] },
    { id: 5, name: 'clk_vec_pipe_cg', parent: 4, gen: true, rule: 'icg', periodNs: 0.8, tool: 'fc', rootPin: 'u_vec/u_pipe_icg/ECK', rx: 0, ry: 0, sgs: ['sg_core_bot'] },
    { id: 6, name: isTopScope ? 'clk_peri_ahb' : 'clk_bus_div2', parent: 0, gen: true, rule: '/2', periodNs: 1.6, tool: 'fc', rootPin: 'u_cmu/u_bus_div/Q', rx: 0, ry: 0, sgs: ['sg_bus_csr'] },
    { id: 7, name: 'clk_apb_div4', parent: 6, gen: true, rule: '/2', periodNs: 3.2, tool: 'fc', rootPin: 'u_bus/u_apb_div/Q', rx: 0, ry: 0, sgs: ['sg_bus_csr'] },
    { id: 8, name: 'clk_csr_cg', parent: 7, gen: true, rule: 'icg', periodNs: 3.2, tool: 'fc', rootPin: 'u_csr/u_icg/ECK', rx: 0, ry: 0, sgs: ['sg_bus_csr'] },
    { id: 9, name: 'clk_mbist_ref', parent: null, gen: false, rule: '', periodNs: 2.0, tool: 'innovus', rootPin: 'mbist_clk_i', rx: 0, ry: 0, sgs: ['sg_mbist'] },
    { id: 10, name: 'clk_mbist_div2', parent: 9, gen: true, rule: '/2', periodNs: 4.0, tool: 'innovus', rootPin: 'u_mbist/u_div2/Q', rx: 0, ry: 0, sgs: ['sg_mbist'] },
  ]
  const numClocks = clockDefs.length

  const pllMacro = scene.macros.find(m => /pll|cmu|clk/i.test(m.inst_name) || /pll/i.test(m.master))
  const c0RootX = pllMacro ? pllMacro.llx + pllMacro.width * 0.7 : dx0 + dw * 0.18
  const c0RootY = pllMacro ? pllMacro.lly + pllMacro.height * 0.8 : dy0 + dh * 0.16
  const c0CenterX = dx0 + dw * 0.50
  const c0CenterY = dy0 + dh * 0.50
  clockDefs[0].rootPin = pllMacro ? `${pllMacro.inst_name}/CLKOUT` : 'clk_pll_main'
  clockDefs[0].rx = c0RootX; clockDefs[0].ry = c0RootY
  clockDefs[1].rx = c0CenterX; clockDefs[1].ry = c0CenterY

  const root0Id = nextId++
  tNodes.push({
    id: root0Id, parentId: -1, clockId: 0, sgId: 0, depth: 0, role: CTS_ROLE_ROOT,
    x: c0RootX, y: c0RootY, arr: 0, slew: 16, fo: 2, sinkCnt: 0, bid: locateBound(c0RootX, c0RootY), flags: 0,
  })
  // Depth 1: Center H-tree trunk root buffer (clk_core generated from clk_pll_main)
  const l1Id = nextId++
  tNodes.push({
    id: l1Id, parentId: root0Id, clockId: 1, sgId: 0, depth: 1, role: CTS_ROLE_BUF,
    x: c0CenterX, y: c0CenterY, arr: 88, slew: 22, fo: 4, sinkCnt: 0, bid: locateBound(c0CenterX, c0CenterY), flags: 0,
  })
  addManhattanRoute(1, c0RootX, c0RootY, c0CenterX, c0CenterY, 0, 5, 4, 3, CTS_ROUTE_FLAG_TRUNK | CTS_ROUTE_FLAG_NDR | CTS_ROUTE_FLAG_SHIELD, false)

  // Depth 2: 4 H-tree quadrant splitters mapping cleanly to generated child clocks
  //   qi=0 -> clk_l1_div2 (id 2)
  //   qi=1,2 -> clk_alu_cg (id 3)
  //   qi=3 -> clk_vec_cg (id 4), with deep hotspot leaf branch -> clk_vec_pipe_cg (id 5)
  const quads: [number, number][] = [
    [dx0 + dw * 0.28, dy0 + dh * 0.70],
    [dx0 + dw * 0.72, dy0 + dh * 0.70],
    [dx0 + dw * 0.28, dy0 + dh * 0.30],
    [dx0 + dw * 0.72, dy0 + dh * 0.30],
  ]
  const l4LeafDrivers: { node: TempNode; clockId: number; boundTarget: number; region: [number, number, number, number]; extraDelay: number }[] = []

  quads.forEach(([qx, qy], qi) => {
    const qCid = qi === 0 ? 2 : (qi === 3 ? 4 : 3)
    if (clockDefs[qCid].rx === 0) { clockDefs[qCid].rx = qx; clockDefs[qCid].ry = qy }
    const l2Id = nextId++
    const l2Arr = 165 + (qi === 3 ? 14 : qi * 3)
    const bid2 = locateBound(qx, qy)
    tNodes.push({
      id: l2Id, parentId: l1Id, clockId: qCid, sgId: qi < 2 ? 0 : 1, depth: 2,
      role: qi === 0 ? CTS_ROLE_DIV : (qi % 2 === 0 ? CTS_ROLE_INV : CTS_ROLE_BUF),
      x: qx, y: qy, arr: l2Arr, slew: 25, fo: 2, sinkCnt: 0, bid: bid2, flags: 0,
    })
    addManhattanRoute(qCid, c0CenterX, c0CenterY, qx, qy, 1, 5, 4, 3, CTS_ROUTE_FLAG_TRUNK | CTS_ROUTE_FLAG_NDR, true)

    for (let s = 0; s < 2; s++) {
      const sx = qx + (s === 0 ? -dw * 0.11 : dw * 0.11)
      const sy = qy + (qi < 2 ? (s === 0 ? 0.08 : -0.07) * dh : (s === 0 ? 0.07 : -0.08) * dh)
      const l3Id = nextId++
      const l3Arr = l2Arr + 72 + (s * 4) + (qi === 3 && s === 1 ? 18 : 0)
      tNodes.push({
        id: l3Id, parentId: l2Id, clockId: qCid, sgId: qi < 2 ? 0 : 1, depth: 3, role: (qi === 1 && s === 0) ? CTS_ROLE_MUX : CTS_ROLE_INV,
        x: sx, y: sy, arr: l3Arr, slew: 28, fo: 2, sinkCnt: 0, bid: locateBound(sx, sy), flags: 0,
      })
      addManhattanRoute(qCid, qx, qy, sx, sy, 2, 4, 3, 2, CTS_ROUTE_FLAG_TRUNK | CTS_ROUTE_FLAG_NDR, false)

      for (let g = 0; g < 2; g++) {
        const gx = Math.max(dx0 + dw * 0.08, Math.min(dx1 - dw * 0.08, sx + (g === 0 ? -0.065 : 0.065) * dw))
        const gy = Math.max(dy0 + dh * 0.08, Math.min(dy1 - dh * 0.08, sy + (g === 0 ? 0.05 : -0.05) * dh))
        const isPipeGen = qi === 3 && s === 1
        const gCid = isPipeGen ? 5 : qCid
        if (isPipeGen && clockDefs[5].rx === 0) { clockDefs[5].rx = gx; clockDefs[5].ry = gy }
        const l4Id = nextId++
        const l4Arr = l3Arr + 66 + (g * 5)
        const icgNode: TempNode = {
          id: l4Id, parentId: l3Id, clockId: gCid, sgId: qi < 2 ? 0 : 1, depth: 4, role: CTS_ROLE_ICG,
          x: gx, y: gy, arr: l4Arr, slew: 31, fo: 2, sinkCnt: 0, bid: locateBound(gx, gy), flags: 0,
        }
        tNodes.push(icgNode)
        addManhattanRoute(gCid, sx, sy, gx, gy, 3, 3, 2, 2, CTS_ROUTE_FLAG_TRUNK, true)

        for (let b = 0; b < 2; b++) {
          const bx = Math.max(dx0 + dw * 0.06, Math.min(dx1 - dw * 0.06, gx + (b === 0 ? -0.045 : 0.045) * dw))
          const by = Math.max(dy0 + dh * 0.06, Math.min(dy1 - dh * 0.06, gy + (b === 0 ? -0.04 : 0.04) * dh))
          const extraD = (qi === 3 && s === 1 && g === 1 && b === 1) ? 26 : 0
          const l5Id = nextId++
          const bNode: TempNode = {
            id: l5Id, parentId: l4Id, clockId: gCid, sgId: qi < 2 ? 0 : 1, depth: 5, role: CTS_ROLE_BUF,
            x: bx, y: by, arr: l4Arr + 58 + extraD, slew: 34 + (extraD > 0 ? 11 : 0), fo: 96, sinkCnt: 0,
            bid: locateBound(bx, by), flags: extraD > 0 ? CTS_NODE_FLAG_SLEW_VIOL : 0,
          }
          tNodes.push(bNode)
          addManhattanRoute(gCid, gx, gy, bx, by, 4, 2, 1, 1, CTS_ROUTE_FLAG_TRUNK, b % 2 === 0)
          const bTarget = qi === 0 ? 1 : (qi === 1 || qi === 2 ? 0 : CTS_NO_BOUND)
          l4LeafDrivers.push({
            node: bNode,
            clockId: gCid,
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

  for (const drv of l4LeafDrivers) {
    const [rx0, ry0, rx1, ry1] = drv.region
    const nSinks = 95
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
        oob = rand() < 0.08
        if (!oob) bid = locateBound(sx, sy)
      }
      let flg = 0
      if (oob) flg |= CTS_SINK_FLAG_OUT_OF_BOUND
      if (slew > 48) flg |= CTS_SINK_FLAG_SLEW_VIOL
      tSinks.push({
        parentId: drv.node.id, clockId: drv.clockId, sgId: drv.node.sgId, depth: drv.extraDelay > 0 ? 6 : 5,
        x: sx, y: sy, arr, skew: 0, slew, bid, flags: flg,
      })
      if (k % 2 === 0) {
        addManhattanRoute(drv.clockId, drv.node.x, drv.node.y, sx, sy, 5, 1, 0, 0, CTS_ROUTE_FLAG_LEAF, k % 4 === 0)
      }
    }
  }

  // Attach Hard Macro SRAM CLK pins to nearest leaf driver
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
      parentId: bestDrv.node.id, clockId: bestDrv.clockId, sgId: bestDrv.node.sgId, depth: 6,
      x: mx, y: my, arr, skew: 0, slew, bid, flags: CTS_SINK_FLAG_MACRO_CLK,
    })
    addManhattanRoute(bestDrv.clockId, bestDrv.node.x, bestDrv.node.y, mx, my, 5, 2, 1, 1, CTS_ROUTE_FLAG_TRUNK, true)
    macroSinks.push({
      macro_inst: mac.inst_name, pin_name: 'CLK', clock_id: bestDrv.clockId, parent_node_id: bestDrv.node.id,
      depth: 6, x: Number(mx.toFixed(2)), y: Number(my.toFixed(2)),
      arrival_ps: Number(arr.toFixed(1)), skew_ps: 0, slew_ps: Number(slew.toFixed(1)),
      bound_id: bid, out_of_bound: false,
    })
  }

  // Multi-level Peripheral Generated Chain under clk_pll_main (0 -> 6 clk_bus_div2 -> 7 clk_apb_div4 -> 8 clk_csr_cg)
  const b1L1 = nextId++
  const b1x = dx0 + dw * 0.24
  const b1y = dy0 + dh * 0.22
  clockDefs[6].rx = b1x; clockDefs[6].ry = b1y
  tNodes.push({
    id: b1L1, parentId: root0Id, clockId: 6, sgId: 2, depth: 1, role: CTS_ROLE_DIV,
    x: b1x, y: b1y, arr: 76, slew: 22, fo: 3, sinkCnt: 0, bid: locateBound(b1x, b1y), flags: 0,
  })
  addManhattanRoute(6, c0RootX, c0RootY, b1x, b1y, 0, 4, 3, 2, CTS_ROUTE_FLAG_TRUNK | CTS_ROUTE_FLAG_NDR, true)

  const busTaps: { x: number; y: number; cid: number; role: number }[] = [
    { x: dx0 + dw * 0.30, y: dy0 + dh * 0.18, cid: 6, role: CTS_ROLE_BUF },
    { x: dx0 + dw * 0.44, y: dy0 + dh * 0.22, cid: 7, role: CTS_ROLE_DIV },
    { x: dx0 + dw * 0.50, y: dy0 + dh * 0.14, cid: 8, role: CTS_ROLE_ICG },
  ]
  let apbDivNodeId = b1L1
  busTaps.forEach(({ x: tx, y: ty, cid: tapCid, role: tapRole }, ti) => {
    const pNodeId = tapCid === 8 ? apbDivNodeId : b1L1
    const tapId = nextId++
    if (tapCid === 7) { apbDivNodeId = tapId; clockDefs[7].rx = tx; clockDefs[7].ry = ty }
    if (tapCid === 8) { clockDefs[8].rx = tx; clockDefs[8].ry = ty }
    const arr2 = 148 + ti * 14
    tNodes.push({
      id: tapId, parentId: pNodeId, clockId: tapCid, sgId: 2, depth: tapCid === 8 ? 3 : 2, role: tapRole,
      x: tx, y: ty, arr: arr2, slew: 26, fo: 2, sinkCnt: 0, bid: locateBound(tx, ty), flags: 0,
    })
    addManhattanRoute(tapCid, b1x, b1y, tx, ty, 1, 3, 2, 2, CTS_ROUTE_FLAG_TRUNK, ti % 2 === 0)
    for (let k = 0; k < 2; k++) {
      const lx = tx + (k === 0 ? -0.05 : 0.05) * dw
      const ly = ty + (k === 0 ? -0.04 : 0.04) * dh
      const l3Id = nextId++
      const arr3 = arr2 + 54 + k * 4
      const l3Depth = tapCid === 8 ? 4 : 3
      tNodes.push({
        id: l3Id, parentId: tapId, clockId: tapCid, sgId: 2, depth: l3Depth, role: CTS_ROLE_BUF,
        x: lx, y: ly, arr: arr3, slew: 29, fo: 70, sinkCnt: 0, bid: locateBound(lx, ly), flags: 0,
      })
      addManhattanRoute(tapCid, tx, ty, lx, ly, 2, 2, 1, 1, CTS_ROUTE_FLAG_TRUNK, true)
      for (let s = 0; s < 85; s++) {
        let sx = 0
        let sy = 0
        let placed = false
        for (let attempt = 0; attempt < 6; attempt++) {
          const cx = Math.max(dx0 + 20, Math.min(dx1 - 20, lx + (rand() - 0.5) * dw * 0.14))
          const cy = Math.max(dy0 + 20, Math.min(dy1 - 20, ly + (rand() - 0.5) * dh * 0.13))
          if (!insideMacro(cx, cy)) { sx = cx; sy = cy; placed = true; break }
        }
        if (!placed) continue
        const d = Math.hypot(sx - lx, sy - ly)
        const arr = arr3 + 30 + d * 0.12 + (rand() - 0.5) * 10
        const oob = !inBoundBox(2, sx, sy) && rand() < 0.06
        const bid = oob ? 2 : locateBound(sx, sy)
        tSinks.push({
          parentId: l3Id, clockId: tapCid, sgId: 2, depth: l3Depth + 1,
          x: sx, y: sy, arr, skew: 0, slew: 31 + rand() * 6, bid,
          flags: oob ? CTS_SINK_FLAG_OUT_OF_BOUND : 0,
        })
        if (s % 2 === 0) {
          addManhattanRoute(tapCid, lx, ly, sx, sy, 3, 1, 0, 0, CTS_ROUTE_FLAG_LEAF, s % 4 === 0)
        }
      }
    }
  })

  // Secondary Independent Master Clock 9 (clk_mbist_ref [M] -> 10 clk_mbist_div2 [G /2])
  const mbRootX = dx0 + dw * 0.04
  const mbRootY = dy0 + dh * 0.86
  clockDefs[9].rx = mbRootX; clockDefs[9].ry = mbRootY
  const mbRootId = nextId++
  tNodes.push({
    id: mbRootId, parentId: -1, clockId: 9, sgId: 3, depth: 0, role: CTS_ROLE_ROOT,
    x: mbRootX, y: mbRootY, arr: 0, slew: 18, fo: 2, sinkCnt: 0, bid: locateBound(mbRootX, mbRootY), flags: 0,
  })
  const mbDivX = dx0 + dw * 0.16
  const mbDivY = dy0 + dh * 0.78
  clockDefs[10].rx = mbDivX; clockDefs[10].ry = mbDivY
  const mbDivId = nextId++
  tNodes.push({
    id: mbDivId, parentId: mbRootId, clockId: 10, sgId: 3, depth: 1, role: CTS_ROLE_DIV,
    x: mbDivX, y: mbDivY, arr: 64, slew: 23, fo: 2, sinkCnt: 0, bid: locateBound(mbDivX, mbDivY), flags: 0,
  })
  addManhattanRoute(10, mbRootX, mbRootY, mbDivX, mbDivY, 0, 4, 3, 2, CTS_ROUTE_FLAG_TRUNK, true)
  for (let k = 0; k < 2; k++) {
    const bx = mbDivX + (k === 0 ? 0.06 : 0.16) * dw
    const by = mbDivY + (k === 0 ? 0.05 : -0.05) * dh
    const bId = nextId++
    tNodes.push({
      id: bId, parentId: mbDivId, clockId: 10, sgId: 3, depth: 2, role: CTS_ROLE_BUF,
      x: bx, y: by, arr: 122 + k * 6, slew: 27, fo: 60, sinkCnt: 0, bid: locateBound(bx, by), flags: 0,
    })
    addManhattanRoute(10, mbDivX, mbDivY, bx, by, 1, 3, 2, 1, CTS_ROUTE_FLAG_TRUNK, false)
    for (let s = 0; s < 65; s++) {
      let sx = 0
      let sy = 0
      let placed = false
      for (let attempt = 0; attempt < 20; attempt++) {
        const spreadX = attempt < 8 ? dw * 0.18 : dw * 0.48
        const spreadY = attempt < 8 ? dh * 0.14 : dh * 0.42
        const cx = Math.max(dx0 + 20, Math.min(dx1 - 20, bx + (rand() - 0.5) * spreadX))
        const cy = Math.max(dy0 + 20, Math.min(dy1 - 20, by + (rand() - 0.5) * spreadY))
        if (!insideMacro(cx, cy)) { sx = cx; sy = cy; placed = true; break }
      }
      if (!placed) continue
      const arr = 152 + k * 6 + Math.hypot(sx - bx, sy - by) * 0.11 + (rand() - 0.5) * 9
      tSinks.push({
        parentId: bId, clockId: 10, sgId: 3, depth: 3,
        x: sx, y: sy, arr, skew: 0, slew: 28 + rand() * 5, bid: locateBound(sx, sy), flags: 0,
      })
    }
  }

  // Compute medians, skew, outlier flags, bound counts, and subtree sink totals across all 11 clocks
  const arrsByClock: number[][] = Array.from({ length: numClocks }, () => [])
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
  const skewsByClock: number[][] = Array.from({ length: numClocks }, () => [])
  const depthHistByClock: number[][] = Array.from({ length: numClocks }, () => [0, 0, 0, 0, 0, 0, 0])
  const oobByClock: number[] = Array(numClocks).fill(0)
  const maxSlewByClock: number[] = Array(numClocks).fill(0)
  const minDepthByClock: number[] = Array(numClocks).fill(255)
  const maxDepthByClock: number[] = Array(numClocks).fill(0)

  for (const sk of tSinks) {
    sk.skew = sk.arr - medByClock[sk.clockId]
    skewsByClock[sk.clockId].push(sk.skew)
    if (Math.abs(sk.skew) > Math.max(14, gskewByClock[sk.clockId] * 0.35)) {
      sk.flags |= CTS_SINK_FLAG_SKEW_OUTLIER
    }
    if (sk.slew > maxSlewByClock[sk.clockId]) maxSlewByClock[sk.clockId] = sk.slew
    if (sk.depth < depthHistByClock[sk.clockId].length) depthHistByClock[sk.clockId][sk.depth]++
    if (sk.depth < minDepthByClock[sk.clockId]) minDepthByClock[sk.clockId] = sk.depth
    if (sk.depth > maxDepthByClock[sk.clockId]) maxDepthByClock[sk.clockId] = sk.depth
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

  const resolveMaster = (cid: number): number | null => {
    let cur = clockDefs[cid].parent
    if (cur === null) return null
    let top = cur
    while (cur !== null) { top = cur; cur = clockDefs[cur].parent }
    return top
  }

  const clocks: CtsClockSummary[] = clockDefs.map(def => {
    const arrs = arrsByClock[def.id]
    const hasArr = arrs.length > 0
    return {
      id: def.id,
      name: def.name,
      root_pin: def.rootPin,
      root_x: Number(def.rx.toFixed(2)),
      root_y: Number(def.ry.toFixed(2)),
      is_generated: def.gen,
      parent_clock_id: def.parent,
      master_clock_id: resolveMaster(def.id),
      gen_rule: def.rule,
      period_ns: def.periodNs,
      source_tool: def.tool,
      corner: 'ss_0p75v_125c',
      has_timing: hasArr,
      cell_count: tNodes.filter(n => n.clockId === def.id).length,
      sink_count: arrs.length,
      macro_sink_count: macroSinks.filter(m => m.clock_id === def.id).length,
      route_seg_count: tRoutes.filter(r => r.clockId === def.id).length,
      trunk_seg_count: tRoutes.filter(r => r.clockId === def.id && (r.flags & CTS_ROUTE_FLAG_TRUNK)).length,
      min_depth: minDepthByClock[def.id] === 255 ? 0 : minDepthByClock[def.id],
      max_depth: maxDepthByClock[def.id],
      min_latency_ps: hasArr ? Number(Math.min(...arrs).toFixed(1)) : null,
      median_latency_ps: hasArr ? Number(medByClock[def.id].toFixed(1)) : null,
      max_latency_ps: hasArr ? Number(Math.max(...arrs).toFixed(1)) : null,
      global_skew_ps: hasArr ? Number(gskewByClock[def.id].toFixed(1)) : null,
      max_slew_ps: maxSlewByClock[def.id] > 0 ? Number(maxSlewByClock[def.id].toFixed(1)) : null,
      out_of_bound_sinks: oobByClock[def.id],
      depth_hist: depthHistByClock[def.id],
      latency_hist: hasArr ? buildHist(arrs, 20) : null,
      skew_hist: hasArr ? buildHist(skewsByClock[def.id], 20) : null,
      skew_groups: def.sgs,
    }
  })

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
  const demoEnc = new TextEncoder()
  const demoNameChunks: Uint8Array[] = []
  const demoNameOffsets = new Uint32Array(sLen + 1)
  let demoNameBytesTotal = 0
  const demoSeqByGroup = new Map<string, number>()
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
  const demoMacroInstByCoord = new Map<string, string>()
  for (const ms of macroSinks) {
    demoMacroInstByCoord.set(`${ms.clock_id}:${ms.x.toFixed(2)}:${ms.y.toFixed(2)}`, ms.macro_inst)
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
    let instName = ''
    if (sk.flags & CTS_SINK_FLAG_MACRO_CLK) {
      instName = demoMacroInstByCoord.get(`${sk.clockId}:${sk.x.toFixed(2)}:${sk.y.toFixed(2)}`) || ''
    } else {
      const clkDef = clockDefs[sk.clockId]
      const domTag = clkDef ? clkDef.name.replace(/^clk_/, '') : `c${sk.clockId}`
      const grpKey = `${domTag}/${sk.parentId}`
      const seq = demoSeqByGroup.get(grpKey) || 0
      demoSeqByGroup.set(grpKey, seq + 1)
      const isLatch = (sk.flags & CTS_SINK_FLAG_LATCH) !== 0
      instName = `u_${domTag}/u_leaf_${sk.parentId}/${isLatch ? 'u_lat_q' : 'u_ff_q'}_reg_${seq}`
    }
    const encoded = instName ? demoEnc.encode(instName) : new Uint8Array(0)
    demoNameChunks.push(encoded)
    demoNameBytesTotal += encoded.byteLength
    demoNameOffsets[i + 1] = demoNameBytesTotal
  })
  if (demoNameBytesTotal > 0) {
    const mergedNames = new Uint8Array(demoNameBytesTotal)
    let cursor = 0
    for (const chunk of demoNameChunks) {
      if (chunk.byteLength > 0) {
        mergedNames.set(chunk, cursor)
        cursor += chunk.byteLength
      }
    }
    dSinks.nameBytes = mergedNames
    dSinks.nameOffsets = demoNameOffsets
  }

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
    skew_groups: ['sg_core_top', 'sg_core_bot', 'sg_bus_csr', 'sg_mbist'],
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
      out_of_bound_sinks: oobByClock.reduce((a, b) => a + b, 0),
      uncompressed_bytes: nLen * 33 + sLen * 24 + rLen * 14,
    },
  }

  return new CtsPackStore(index, dNodes, dSinks, dRoutes)
}
