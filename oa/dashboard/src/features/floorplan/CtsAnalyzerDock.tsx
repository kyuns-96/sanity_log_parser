/**
 * Right-Navigation Clock Tree Analyzer Panel (`Sink Pins` & `Clock Tree` sub-tabs).
 *
 * Sub-tab `sinks`: **Sink Pins** (`Clock Tree Object List` / `Sink Pins` browser)
 *   - Compact hierarchical `<select>` clock filter + `하위 포함` family toggle (scales cleanly to 30+ clocks).
 *   - Zero-horizontal-scroll filterable, sortable table of ALL sink pins (FF / Latch / Hard Macro CLK)
 *     with Sink Pin, Clock, Skew Group, Bound, Level(Depth), Arrival(ps), Skew(ps), and Slew(ps).
 *   - Docked Selected Sink Path Inspector: `Master → Generated → Generated` derivation breadcrumb +
 *     full `Root → L1 → ... → Leaf Driver → Sink` stage delay breakdown + bidirectional Layout Cross-Probing.
 *
 * Sub-tab `tree`: **Clock Tree** (`Domain Tree` / `Latency Graph` / `Level Graph` / `Histogram` + Analysis Table)
 *   - Top card:
 *     1) `계층도` (Domain Tree): Left-to-right visual `Root Master → Generated → Generated` schematic
 *        showing `gen_rule` (`/2`, `icg`, `mux`), period, rolled-up sinks, Global Skew, and OOB status.
 *     2) `Latency Graph` / `Level Graph`: Family-aware Insertion-Delay graph with shaded
 *        Global Skew Window band, per-leaf Sink spread bars, and generated-clock branch labels.
 *     3) `히스토그램`: Family-aware interactive Latency / Skew / Depth bin filter.
 *   - Bottom card: Recursive collapsible multi-level Clock Tree Analysis table
 *     (`M` Root Master → `G` Generated → `G` Generated → `SG` Skew Groups) with quick search,
 *     expand/collapse all, and rolled-up family Sink/Skew/OOB totals.
 */

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Columns2,
  Crosshair,
  Link2,
  ListTree,
  Maximize2,
  Minimize2,
  Minus,
  Network,
  Plus,
  RotateCcw,
  Rows2,
  Scan,
  Search,
  X,
} from 'lucide-react'
import {
  CTS_NO_BOUND,
  CTS_NO_SKEW_GROUP,
  CTS_ROLE_BUF,
  CTS_ROLE_DIV,
  CTS_ROLE_ICG,
  CTS_ROLE_INV,
  CTS_ROLE_LABELS,
  CTS_ROLE_MUX,
  CTS_ROLE_ROOT,
  CTS_SINK_FLAG_MACRO_CLK,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  CTS_SINK_FLAG_SKEW_OUTLIER,
  CTS_SINK_FLAG_SLEW_VIOL,
  type CtsClockFamilyTotals,
  type CtsClockSummary,
  type CtsPackStore,
  type CtsSinkRecord,
  type CtsViewState,
  branchColorHex,
  clockColorHex,
  depthColorHex,
  divergingSkewRgb,
  spectrumRgb,
} from './ctsPack'
import {
  buildHorizontalCtsTreeLayout,
  computeNiceLatencyTicks,
  DEFAULT_CTS_TREE_LEAF_BUDGET,
  formatLatencyTick,
  MAX_CTS_TREE_NODES,
  type HorizontalTreeNode,
} from './ctsTreeLayout'
import type { CellPackStore } from './cellPack'
import type { CellNamePackStore } from './cellNamePack'
import { resolveLegacyCtsSinkNames, useCtsFallbackSinkNameVersion } from './ctsLegacySinkNames'

export type CtsDockTab = 'sinks' | 'tree'
export type CtsPanelTab = 'overview' | 'sinks' | 'tree'
export type CtsTreeGraphMode = 'hierarchy' | 'latency' | 'levels' | 'hist'

interface CtsAnalyzerDockProps {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  dockTab: CtsDockTab
  onDockTabChange: (tab: CtsDockTab) => void
  hoveredNodeId: number | null
  onHoverNode: (nodeId: number | null) => void
  hoveredSinkIdx: number | null
  onHoverSink: (sinkIdx: number | null) => void
  onFocusNodeInLayout?: (xUm: number, yUm: number) => void
  /** `'sidebar'` = right inspector panel (default), `'pane'` = full-height split viewport pane */
  layoutMode?: 'sidebar' | 'pane'
  /** Optional initial graph mode (e.g. `'latency'` when opened directly in a split pane) */
  initialGraphMode?: CtsTreeGraphMode
  /** Sidebar quick-split action to open CTS Tree in a large left/right or top/bottom split pane */
  onOpenInSplit?: (axis: 'row' | 'col', mode?: CtsTreeGraphMode) => void
  /** Optional cross-probing badge label when a split CTS Tree pane is linked to a layout pane */
  linkedLayoutLabel?: string
  cellPackStore?: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
}

type SinkFilterKind = 'all' | 'oob' | 'skew_outlier' | 'slew_viol' | 'macro' | 'ff'
type SinkSortKey = 'arrival' | 'skew_abs' | 'skew' | 'slew' | 'depth' | 'label' | 'bound' | 'clock'
type TreeGraphMode = CtsTreeGraphMode

interface GraphCamera {
  zoom: number
  panX: number
  panY: number
}

const TREE_RULER_H = 24
const TREE_MIN_ZOOM = 0.5
const TREE_MAX_ZOOM = 100
const DOMAIN_MAX_ZOOM = 40

interface SkewGroupRowStat {
  sgId: number
  name: string
  sinkCount: number
  minDepth: number
  maxDepth: number
  minLat: number | null
  maxLat: number | null
  skewPs: number | null
  maxSlew: number | null
  oobCount: number
}

interface OrderedClockItem {
  clock: CtsClockSummary
  depth: number
  isGenerated: boolean
  childIds: number[]
  family: CtsClockFamilyTotals
  selectPrefix: string
}

interface DomainCardLayout {
  clock: CtsClockSummary
  parentClockId: number | null
  depth: number
  isGenerated: boolean
  family: CtsClockFamilyTotals
  x: number
  y: number
  w: number
  h: number
}

function rgbCss(rgb: [number, number, number]): string {
  return `rgb(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)})`
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`
}

function buildInitialClockExpansion(store: CtsPackStore): Record<number, boolean> {
  const init: Record<number, boolean> = {}
  // For small/demo hierarchies (<=12 clocks), expand depth <= 2 so multi-level M -> G -> G -> G shows clearly.
  // For large chips (13-30+ clocks), expand only Root Masters (depth 0) so the table starts tidy and scannable.
  const maxAutoDepth = store.index.clocks.length <= 12 ? 2 : 0
  for (const ck of store.index.clocks) {
    const dep = store.clockDepthById.get(ck.id) ?? 0
    const hasKids = (store.primaryChildClockIdsById.get(ck.id)?.length ?? 0) > 0
    if (hasKids && dep <= maxAutoDepth) {
      init[ck.id] = true
    }
  }
  if (Object.keys(init).length === 0 && store.index.clocks[0]) {
    init[store.index.clocks[0].id] = true
  }
  return init
}

export function CtsAnalyzerDock({
  store,
  view,
  onViewChange,
  dockTab,
  onDockTabChange,
  hoveredNodeId,
  onHoverNode,
  hoveredSinkIdx,
  onHoverSink,
  onFocusNodeInLayout,
  layoutMode = 'sidebar',
  initialGraphMode,
  onOpenInSplit,
  linkedLayoutLabel,
  cellPackStore = null,
  cellNamePackStore = null,
}: CtsAnalyzerDockProps) {
  const fallbackNameVer = useCtsFallbackSinkNameVersion(store)
  const isPaneMode = layoutMode === 'pane'
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDarkTheme = colorTheme === 'dark'
  const hasHierarchy = useMemo(
    () => store.index.clocks.some(c => (store.parentClockIdById.get(c.id) ?? null) !== null),
    [store],
  )
  const [graphMode, setGraphMode] = useState<TreeGraphMode>(() => {
    if (initialGraphMode) return initialGraphMode
    return isPaneMode ? 'latency' : (hasHierarchy ? 'hierarchy' : 'latency')
  })
  const [showPaneClockTable, setShowPaneClockTable] = useState(false)
  const [histMetric, setHistMetric] = useState<'latency' | 'skew' | 'depth'>('latency')
  const [graphCam, setGraphCam] = useState<GraphCamera>({ zoom: 1, panX: 0, panY: 0 })
  const [isGraphExpanded, setIsGraphExpanded] = useState(false)
  const [isPanningGraph, setIsPanningGraph] = useState(false)
  const [graphViewport, setGraphViewport] = useState<{ w: number; h: number }>({ w: isPaneMode ? 760 : 420, h: isPaneMode ? 480 : 312 })
  const graphBoxRef = useRef<HTMLDivElement | null>(null)
  const panDragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startPanX: number
    startPanY: number
    moved: boolean
  } | null>(null)
  const didPanRef = useRef(false)
  const rawClipId = useId()
  const svgClipId = `fp-cts-clip-${rawClipId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const [showSinkBands, setShowSinkBands] = useState(true)
  const [clockQuery, setClockQuery] = useState('')
  const [expandedClocks, setExpandedClocks] = useState<Record<number, boolean>>(() => buildInitialClockExpansion(store))

  // Reset expansion state cleanly when switching to a different pack
  useEffect(() => {
    setExpandedClocks(buildInitialClockExpansion(store))
    setGraphMode(
      initialGraphMode
        ? initialGraphMode
        : isPaneMode
          ? 'latency'
          : (store.index.clocks.some(c => (store.parentClockIdById.get(c.id) ?? null) !== null) ? 'hierarchy' : 'latency'),
    )
  }, [store, initialGraphMode, isPaneMode])

  // Auto-expand ancestor clocks whenever a nested generated clock is selected
  useEffect(() => {
    if (view.clockId === null) return
    const chain = store.getClockAncestorChain(view.clockId)
    if (chain.length <= 1) return
    setExpandedClocks(prev => {
      let changed = false
      const next = { ...prev }
      for (let i = 0; i < chain.length - 1; i++) {
        if (!next[chain[i].id]) {
          next[chain[i].id] = true
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [store, view.clockId])

  // Sink Pins table controls (shared Skew Group filter links Clock Tree table ↔ Sink Pins table)
  const [sinkFilter, setSinkFilter] = useState<SinkFilterKind>('all')
  const [skewGroupFilter, setSkewGroupFilter] = useState<string>('all')
  const [sinkQuery, setSinkQuery] = useState('')
  const [sortKey, setSortKey] = useState<SinkSortKey>('arrival')
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc')
  const [rowLimit, setRowLimit] = useState(150)

  const includeDerived = view.includeDerivedClocks !== false
  const activeClockIds = useMemo(() => store.resolveActiveClockIds(view), [store, view])

  const activeClock = useMemo(() => {
    if (view.clockId !== null) {
      return store.clockById.get(view.clockId) || store.index.clocks[0] || null
    }
    const firstRootId = store.rootClockIds[0]
    return (firstRootId !== undefined ? store.clockById.get(firstRootId) : null) || store.index.clocks[0] || null
  }, [store, view.clockId])

  const activeClockFamily = useMemo(
    () => (activeClock ? store.clockFamilyTotalsById.get(activeClock.id) || null : null),
    [store, activeClock],
  )

  const effectiveClockId = view.clockId ?? (activeClock?.id ?? 0)

  const graphClockIds = useMemo(() => {
    if (activeClockIds !== null) return activeClockIds
    return store.collectActiveRawClockIds(effectiveClockId, includeDerived)
  }, [store, activeClockIds, includeDerived, effectiveClockId])

  const ancestorSet = useMemo(
    () => (view.selectedNodeId !== null ? new Set(store.getNodeAncestors(view.selectedNodeId)) : null),
    [store, view.selectedNodeId],
  )
  const subtreeSet = useMemo(
    () => (view.selectedNodeId !== null ? store.collectSubtreeNodeIds(view.selectedNodeId) : null),
    [store, view.selectedNodeId],
  )

  // ── Depth-first hierarchical clock ordering (for `<select>` dropdown & Tree Table) ──
  const orderedClocks = useMemo<OrderedClockItem[]>(() => {
    const out: OrderedClockItem[] = []
    const visited = new Set<number>()
    const walk = (cid: number, depth: number, ancestorHasNext: boolean[], isLast: boolean) => {
      if (visited.has(cid)) return
      visited.add(cid)
      const ck = store.clockById.get(cid)
      if (!ck) return
      const childIds = store.primaryChildClockIdsById.get(cid) || []
      const family = store.clockFamilyTotalsById.get(cid) || {
        clockId: cid,
        directSinks: ck.sink_count,
        directOob: ck.out_of_bound_sinks,
        familySinks: ck.sink_count,
        directCells: ck.cell_count,
        familyCells: ck.cell_count,
        familyOob: ck.out_of_bound_sinks,
        descendantCount: 0,
        minDepth: ck.min_depth,
        maxDepth: ck.max_depth,
        minLat: ck.min_latency_ps,
        maxLat: ck.max_latency_ps,
        globalSkew: ck.global_skew_ps,
        maxSlew: ck.max_slew_ps,
      }
      let prefix = ''
      if (depth > 0) {
        for (let i = 0; i < ancestorHasNext.length; i++) {
          prefix += ancestorHasNext[i] ? '│  ' : '   '
        }
        prefix += isLast ? '└─ ' : '├─ '
      }
      out.push({
        clock: ck,
        depth,
        isGenerated: store.isClockGenerated(cid),
        childIds,
        family,
        selectPrefix: prefix,
      })
      childIds.forEach((chId, idx) => {
        walk(chId, depth + 1, depth === 0 ? [] : [...ancestorHasNext, !isLast], idx === childIds.length - 1)
      })
    }
    store.rootClockIds.forEach((rid, idx) => walk(rid, 0, [], idx === store.rootClockIds.length - 1))
    // Defensive fallback if any clock wasn't reached
    for (const cid of store.orderedClockIds) {
      if (!visited.has(cid)) walk(cid, 0, [], true)
    }
    return out
  }, [store])

  const masterCount = store.rootClockIds.length
  const generatedCount = Math.max(0, store.index.clocks.length - masterCount)

  // ── Per-clock Skew Group breakdown (deduplicated by physical sink pin per clock) ──
  const skewGroupsByClockId = useMemo(() => {
    const s = store.sinks
    const bestIdxByClockPhys = new Map<number, Map<number, number>>()
    for (let i = 0; i < s.count; i++) {
      const memberCids = store.getMemberClockIds(s.clockId[i])
      const pid = store.sinkPhysicalId[i]
      for (let m = 0; m < memberCids.length; m++) {
        const cid = memberCids[m]
        let pmap = bestIdxByClockPhys.get(cid)
        if (!pmap) { pmap = new Map(); bestIdxByClockPhys.set(cid, pmap) }
        const prev = pmap.get(pid)
        if (prev === undefined || store.isBetterSinkRepresentative(i, prev)) {
          pmap.set(pid, i)
        }
      }
    }

    const byClockSg = new Map<number, Map<number, {
      count: number
      minD: number
      maxD: number
      minL: number
      maxL: number
      maxSlew: number
      oob: number
    }>>()

    for (const [cid, pmap] of bestIdxByClockPhys.entries()) {
      const sgMap = new Map<number, {
        count: number
        minD: number
        maxD: number
        minL: number
        maxL: number
        maxSlew: number
        oob: number
      }>()
      byClockSg.set(cid, sgMap)
      for (const i of pmap.values()) {
        const sgId = s.skewGroupId[i]
        let st = sgMap.get(sgId)
        if (!st) {
          st = { count: 0, minD: 255, maxD: 0, minL: Infinity, maxL: -Infinity, maxSlew: 0, oob: 0 }
          sgMap.set(sgId, st)
        }
        st.count++
        const dep = s.depth[i]
        if (dep < st.minD) st.minD = dep
        if (dep > st.maxD) st.maxD = dep
        const arr = s.arrivalPs[i]
        if (Number.isFinite(arr)) {
          if (arr < st.minL) st.minL = arr
          if (arr > st.maxL) st.maxL = arr
        }
        if (s.slewPs[i] > st.maxSlew) st.maxSlew = s.slewPs[i]
        if ((s.flags[i] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0) st.oob++
      }
    }

    const out = new Map<number, SkewGroupRowStat[]>()
    for (const ck of store.index.clocks) {
      const sgMap = byClockSg.get(ck.id)
      const skewGroups: SkewGroupRowStat[] = []
      if (sgMap) {
        for (const [sgId, st] of sgMap.entries()) {
          const name = sgId !== CTS_NO_SKEW_GROUP ? (store.index.skew_groups[sgId] || `sg_${sgId}`) : 'default'
          const minLat = Number.isFinite(st.minL) ? Number(st.minL.toFixed(1)) : null
          const maxLat = Number.isFinite(st.maxL) ? Number(st.maxL.toFixed(1)) : null
          skewGroups.push({
            sgId,
            name,
            sinkCount: st.count,
            minDepth: st.minD === 255 ? ck.min_depth : st.minD,
            maxDepth: st.maxD,
            minLat,
            maxLat,
            skewPs: minLat !== null && maxLat !== null ? Number((maxLat - minLat).toFixed(1)) : null,
            maxSlew: st.maxSlew > 0 ? Number(st.maxSlew.toFixed(1)) : null,
            oobCount: st.oob,
          })
        }
        skewGroups.sort((a, b) => b.sinkCount - a.sinkCount)
      }
      out.set(ck.id, skewGroups)
    }
    return out
  }, [store])

  // ── Visible rows for Clock Tree Analysis table (respecting collapse & search) ──
  const visibleClockTreeRows = useMemo(() => {
    const q = clockQuery.trim().toLowerCase()
    let allowedIds: Set<number> | null = null
    if (q) {
      allowedIds = new Set<number>()
      for (const item of orderedClocks) {
        const hay = `${item.clock.name} ${item.clock.gen_rule || ''} ${item.clock.root_pin || ''}`.toLowerCase()
        if (hay.includes(q)) {
          allowedIds.add(item.clock.id)
          for (const anc of store.getClockAncestorChain(item.clock.id)) {
            allowedIds.add(anc.id)
          }
        }
      }
    }

    const rows: OrderedClockItem[] = []
    for (const item of orderedClocks) {
      if (allowedIds && !allowedIds.has(item.clock.id)) continue
      if (!q && item.depth > 0) {
        // Hidden if any ancestor is collapsed
        const anc = store.getClockAncestorChain(item.clock.id)
        let hidden = false
        for (let i = 0; i < anc.length - 1; i++) {
          if (!expandedClocks[anc[i].id]) {
            hidden = true
            break
          }
        }
        if (hidden) continue
      }
      rows.push(item)
    }
    return rows
  }, [orderedClocks, clockQuery, expandedClocks, store])

  // ── Visual Domain Tree (`Master [M] -> Generated [G] -> Generated [G]`) SVG Layout ──
  const domainTreeGraph = useMemo(() => {
    const cardW = 152
    const cardH = 34
    const colGap = 24
    const rowGap = 6
    const padX = 10
    const padY = 10

    let leafCursor = 0
    const ySlotById = new Map<number, number>()
    const visited = new Set<number>()

    const placeY = (cid: number): number => {
      if (visited.has(cid)) return ySlotById.get(cid) ?? 0
      visited.add(cid)
      const kids = store.primaryChildClockIdsById.get(cid) || []
      if (kids.length === 0) {
        const slot = leafCursor++
        ySlotById.set(cid, slot)
        return slot
      }
      let first = Infinity
      let last = -Infinity
      for (const ch of kids) {
        const s = placeY(ch)
        if (s < first) first = s
        if (s > last) last = s
      }
      const mid = (first + last) * 0.5
      ySlotById.set(cid, mid)
      return mid
    }

    for (const rid of store.rootClockIds) {
      placeY(rid)
      leafCursor += 0.3 // subtle visual gap between separate Root Master families
    }
    for (const ck of store.index.clocks) {
      if (!visited.has(ck.id)) placeY(ck.id)
    }

    let maxDepth = 0
    const cards: DomainCardLayout[] = []
    const cardById = new Map<number, DomainCardLayout>()

    for (const item of orderedClocks) {
      const dep = store.clockDepthById.get(item.clock.id) ?? item.depth
      if (dep > maxDepth) maxDepth = dep
      const slot = ySlotById.get(item.clock.id) ?? 0
      const x = padX + dep * (cardW + colGap)
      const y = padY + slot * (cardH + rowGap)
      const card: DomainCardLayout = {
        clock: item.clock,
        parentClockId: store.parentClockIdById.get(item.clock.id) ?? null,
        depth: dep,
        isGenerated: item.isGenerated,
        family: item.family,
        x,
        y,
        w: cardW,
        h: cardH,
      }
      cards.push(card)
      cardById.set(item.clock.id, card)
    }

    const edges: [DomainCardLayout, DomainCardLayout][] = []
    for (const c of cards) {
      const parents = store.parentClockIdsById.get(c.clock.id) || (c.parentClockId !== null ? [c.parentClockId] : [])
      for (const pCid of parents) {
        const p = cardById.get(pCid)
        if (p) edges.push([p, c])
      }
    }

    const viewW = Math.max(360, padX * 2 + (maxDepth + 1) * cardW + maxDepth * colGap)
    const viewH = Math.max(176, padY * 2 + Math.max(1, leafCursor) * (cardH + rowGap))
    return {
      cards,
      edges,
      viewW,
      viewH,
    }
  }, [store, orderedClocks])

  // ── Sink Pins Window: fast SoA scan + sort + KPI summary (Family-Aware) ──
  const sinkTableModel = useMemo(() => {
    const s = store.sinks
    const q = sinkQuery.trim().toLowerCase()
    const hasSubtree = Boolean(subtreeSet && subtreeSet.size > 0)
    const sgTarget = skewGroupFilter === 'all' ? -1 : store.index.skew_groups.indexOf(skewGroupFilter)

    let totalInView = 0
    let cntOob = 0
    let cntSkewOut = 0
    let cntSlewViol = 0
    let cntMacro = 0
    let cntFf = 0

    let minLat = Infinity
    let maxLat = -Infinity
    let maxSlew = 0
    let worstLatIdx: number | null = null
    let worstSkewIdx: number | null = null
    let worstSkewAbs = -1
    let firstOobIdx: number | null = null

    // Deduplicate physical sink pins within the active view scope (never double-count shared/ancestor pins)
    const bestByPhys = new Map<number, number>()
    for (let i = 0; i < s.count; i++) {
      const cid = s.clockId[i]
      if (activeClockIds !== null && !activeClockIds.has(cid)) continue
      const dep = s.depth[i]
      if (view.selectedDepth !== null && dep !== view.selectedDepth) continue
      const bid = s.boundId[i]
      if (view.selectedBoundId !== null && bid !== view.selectedBoundId) continue
      if (hasSubtree && !subtreeSet!.has(s.parentNodeId[i])) continue
      const arr = s.arrivalPs[i]
      if (view.latencyRangePs && Number.isFinite(arr) && (arr < view.latencyRangePs[0] || arr > view.latencyRangePs[1])) continue
      const skw = s.skewPs[i]
      if (view.skewRangePs && Number.isFinite(skw) && (skw < view.skewRangePs[0] || skw > view.skewRangePs[1])) continue
      if (sgTarget >= 0 && s.skewGroupId[i] !== sgTarget) continue

      const pid = store.sinkPhysicalId[i]
      const prev = bestByPhys.get(pid)
      if (prev === undefined || store.isBetterSinkRepresentative(i, prev)) {
        bestByPhys.set(pid, i)
      }
    }

    const matched: number[] = []
    for (const i of bestByPhys.values()) {
      const cid = s.clockId[i]
      const dep = s.depth[i]
      const bid = s.boundId[i]
      const arr = s.arrivalPs[i]
      const skw = s.skewPs[i]
      const flg = s.flags[i]
      const isMacro = (flg & CTS_SINK_FLAG_MACRO_CLK) !== 0
      const isOob = (flg & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0
      const isSkewOut = (flg & CTS_SINK_FLAG_SKEW_OUTLIER) !== 0
      const isSlewViol = (flg & CTS_SINK_FLAG_SLEW_VIOL) !== 0

      totalInView++
      if (isOob) { cntOob++; if (firstOobIdx === null) firstOobIdx = i }
      if (isSkewOut) cntSkewOut++
      if (isSlewViol) cntSlewViol++
      if (isMacro) cntMacro++
      else cntFf++

      if (sinkFilter === 'oob' && !isOob) continue
      if (sinkFilter === 'skew_outlier' && !isSkewOut) continue
      if (sinkFilter === 'slew_viol' && !isSlewViol) continue
      if (sinkFilter === 'macro' && !isMacro) continue
      if (sinkFilter === 'ff' && isMacro) continue

      if (q) {
        const lbl = store.getSinkLabel(i)
        const clkName = store.clockNameById.get(cid) || ''
        const bName = bid !== CTS_NO_BOUND ? (store.boundNameById.get(bid) || '') : ''
        const sgIdx = s.skewGroupId[i]
        const sgName = sgIdx !== CTS_NO_SKEW_GROUP ? (store.index.skew_groups[sgIdx] || '') : ''
        const hay = `${lbl} ${clkName} ${bName} ${sgName} l${dep} n#${s.parentNodeId[i]}`.toLowerCase()
        if (!hay.includes(q)) continue
      }

      if (Number.isFinite(arr)) {
        if (arr < minLat) minLat = arr
        if (arr > maxLat) { maxLat = arr; worstLatIdx = i }
      }
      if (Number.isFinite(skw) && Math.abs(skw) > worstSkewAbs) {
        worstSkewAbs = Math.abs(skw)
        worstSkewIdx = i
      }
      if (s.slewPs[i] > maxSlew) maxSlew = s.slewPs[i]
      matched.push(i)
    }

    const dir = sortDir === 'desc' ? -1 : 1
    const sortLabelCache = sortKey === 'label' ? new Map<number, string>() : null
    const getSortLabel = (idx: number): string => {
      if (!sortLabelCache) return ''
      let lbl = sortLabelCache.get(idx)
      if (lbl === undefined) {
        lbl = store.getSinkLabel(idx)
        sortLabelCache.set(idx, lbl)
      }
      return lbl
    }
    matched.sort((a, b) => {
      if (sortKey === 'label') {
        const la = getSortLabel(a)
        const lb = getSortLabel(b)
        if (la !== lb) return (la < lb ? -1 : 1) * dir
        return a - b
      }
      let va = 0
      let vb = 0
      if (sortKey === 'arrival') {
        va = Number.isFinite(s.arrivalPs[a]) ? s.arrivalPs[a] : -1e9
        vb = Number.isFinite(s.arrivalPs[b]) ? s.arrivalPs[b] : -1e9
      } else if (sortKey === 'skew_abs') {
        va = Number.isFinite(s.skewPs[a]) ? Math.abs(s.skewPs[a]) : -1e9
        vb = Number.isFinite(s.skewPs[b]) ? Math.abs(s.skewPs[b]) : -1e9
      } else if (sortKey === 'skew') {
        va = Number.isFinite(s.skewPs[a]) ? s.skewPs[a] : -1e9
        vb = Number.isFinite(s.skewPs[b]) ? s.skewPs[b] : -1e9
      } else if (sortKey === 'slew') {
        va = s.slewPs[a]
        vb = s.slewPs[b]
      } else if (sortKey === 'depth') {
        va = s.depth[a]
        vb = s.depth[b]
      } else if (sortKey === 'clock') {
        va = s.clockId[a]
        vb = s.clockId[b]
      } else if (sortKey === 'bound') {
        const oa = (s.flags[a] & CTS_SINK_FLAG_OUT_OF_BOUND) ? 1 : 0
        const ob = (s.flags[b] & CTS_SINK_FLAG_OUT_OF_BOUND) ? 1 : 0
        if (oa !== ob) return (oa - ob) * dir
        va = s.boundId[a] === CTS_NO_BOUND ? 99999 : s.boundId[a]
        vb = s.boundId[b] === CTS_NO_BOUND ? 99999 : s.boundId[b]
      }
      if (va !== vb) return (va - vb) * dir
      return a - b
    })

    const rows: CtsSinkRecord[] = []
    const take = Math.min(matched.length, rowLimit)
    for (let k = 0; k < take; k++) {
      const rec = store.getSinkRecord(matched[k])
      if (rec) rows.push(rec)
    }

    return {
      totalInView,
      matchedCount: matched.length,
      rows,
      counts: { oob: cntOob, skewOut: cntSkewOut, slewViol: cntSlewViol, macro: cntMacro, ff: cntFf },
      minLat: Number.isFinite(minLat) ? minLat : null,
      maxLat: Number.isFinite(maxLat) ? maxLat : null,
      maxSlew: maxSlew > 0 ? maxSlew : null,
      worstLatIdx,
      worstSkewIdx,
      firstOobIdx,
    }
  }, [
    store,
    activeClockIds,
    view.selectedDepth,
    view.selectedBoundId,
    view.latencyRangePs,
    view.skewRangePs,
    subtreeSet,
    sinkFilter,
    skewGroupFilter,
    sinkQuery,
    sortKey,
    sortDir,
    rowLimit,
    fallbackNameVer,
  ])

  const selectedSink = useMemo(
    () => (view.selectedSinkIdx !== null ? store.getSinkRecord(view.selectedSinkIdx) : null),
    [store, view.selectedSinkIdx, fallbackNameVer],
  )
  const selectedSinkPath = useMemo(
    () => (view.selectedSinkIdx !== null ? store.getSinkPathToRoot(view.selectedSinkIdx) : []),
    [store, view.selectedSinkIdx, fallbackNameVer],
  )

  useEffect(() => {
    if (store.hasSinkNames || !cellNamePackStore) return
    if (dockTab !== 'sinks' && view.selectedSinkIdx === null) return
    const idxs: number[] = []
    if (view.selectedSinkIdx !== null) idxs.push(view.selectedSinkIdx)
    if (dockTab === 'sinks') {
      const cap = Math.min(sinkTableModel.rows.length, 32)
      for (let i = 0; i < cap; i++) idxs.push(sinkTableModel.rows[i].sinkIdx)
    }
    if (!idxs.length) return
    const ctrl = new AbortController()
    void resolveLegacyCtsSinkNames(store, cellNamePackStore, cellPackStore, idxs, {
      maxBatch: 32,
      signal: ctrl.signal,
    })
    return () => ctrl.abort()
  }, [store, cellNamePackStore, cellPackStore, dockTab, view.selectedSinkIdx, sinkTableModel.rows])
  const selectedSinkClockChain = useMemo(
    () => (selectedSink ? store.getClockAncestorChain(selectedSink.clockId) : []),
    [store, selectedSink],
  )

  function toggleSort(key: SinkSortKey) {
    if (sortKey === key) setSortDir(d => (d === 'desc' ? 'asc' : 'desc'))
    else {
      setSortKey(key)
      setSortDir(key === 'label' || key === 'clock' ? 'asc' : 'desc')
    }
  }

  function selectSink(sinkIdx: number, focus = true) {
    const rec = store.getSinkRecord(sinkIdx)
    if (!rec) return
    onViewChange({ ...view, enabled: true, showSinks: true, selectedSinkIdx: sinkIdx })
    if (focus) onFocusNodeInLayout?.(rec.xUm, rec.yUm)
  }

  function selectClockId(nextId: number | null) {
    setSkewGroupFilter('all')
    onViewChange({
      ...view,
      clockId: nextId,
      selectedNodeId: null,
      selectedSinkIdx: null,
      latencyRangePs: null,
      skewRangePs: null,
    })
  }

  function expandAllClocks() {
    const next: Record<number, boolean> = {}
    for (const ck of store.index.clocks) {
      if ((store.primaryChildClockIdsById.get(ck.id)?.length ?? 0) > 0) next[ck.id] = true
    }
    setExpandedClocks(next)
  }

  function collapseAllClocks() {
    setExpandedClocks({})
  }

  // ── Fusion Compiler-Style Horizontal Clock Tree Latency / Level Graph (Left → Right) ──
  const treeGraph = useMemo(
    () =>
      buildHorizontalCtsTreeLayout({
        store,
        effectiveClockId,
        graphClockIds,
        activeClock,
        activeClockFamily,
        includeDerived,
        graphMode: graphMode === 'levels' ? 'levels' : 'latency',
        showSinkBands,
        skewGroupFilter,
        selectedNodeId: view.selectedNodeId,
        selectedSinkIdx: view.selectedSinkIdx,
        maxNodes: isPaneMode ? 640 : MAX_CTS_TREE_NODES,
        maxLeaves: isPaneMode ? 108 : DEFAULT_CTS_TREE_LEAF_BUDGET,
      }),
    [
      store,
      effectiveClockId,
      graphClockIds,
      activeClock,
      activeClockFamily,
      includeDerived,
      graphMode,
      showSinkBands,
      skewGroupFilter,
      view.selectedNodeId,
      view.selectedSinkIdx,
      isPaneMode,
    ],
  )

  const maxGraphZoom = graphMode === 'hierarchy' ? DOMAIN_MAX_ZOOM : TREE_MAX_ZOOM

  const resetGraphView = useCallback(() => {
    setGraphCam({ zoom: 1, panX: 0, panY: 0 })
  }, [])

  // Reset zoom/pan cleanly to Fit when switching pack, clock scope, or graph mode
  useEffect(() => {
    setGraphCam({ zoom: 1, panX: 0, panY: 0 })
  }, [store, effectiveClockId, includeDerived, skewGroupFilter, graphMode])

  // Observe graph viewport size cleanly across sidebar resizes, split-pane drags, expand toggles, and ultra-wide displays
  useEffect(() => {
    if (dockTab !== 'tree' || graphMode === 'hist') return
    const el = graphBoxRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.max(240, Math.round(rect.width))
      const h = Math.max(160, Math.round(rect.height))
      setGraphViewport(prev => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measure())
    ro.observe(el)
    return () => ro.disconnect()
  }, [dockTab, graphMode, isGraphExpanded, isPaneMode, showPaneClockTable])

  // Non-passive wheel zoom centered on cursor inside the graph viewport
  useEffect(() => {
    if (dockTab !== 'tree' || graphMode === 'hist') return
    const el = graphBoxRef.current
    if (!el) return
    const rulerOffset = graphMode === 'hierarchy' ? 0 : TREE_RULER_H
    const maxZ = graphMode === 'hierarchy' ? DOMAIN_MAX_ZOOM : TREE_MAX_ZOOM
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = Math.max(0, e.clientY - rect.top - rulerOffset)
      const factor = Math.max(0.74, Math.min(1.36, Math.exp(-e.deltaY * 0.0018)))
      setGraphCam(prev => {
        const nextZoom = Math.max(TREE_MIN_ZOOM, Math.min(maxZ, Number((prev.zoom * factor).toFixed(4))))
        if (Math.abs(nextZoom - prev.zoom) < 1e-4) return prev
        const wx = (mx - prev.panX) / prev.zoom
        const wy = (my - prev.panY) / prev.zoom
        return {
          zoom: nextZoom,
          panX: mx - wx * nextZoom,
          panY: my - wy * nextZoom,
        }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [dockTab, graphMode, isGraphExpanded])

  const zoomGraphByCenter = useCallback(
    (factor: number) => {
      const rulerOffset = graphMode === 'hierarchy' ? 0 : TREE_RULER_H
      const maxZ = graphMode === 'hierarchy' ? DOMAIN_MAX_ZOOM : TREE_MAX_ZOOM
      const cx = graphViewport.w * 0.5
      const cy = Math.max(40, (graphViewport.h - rulerOffset) * 0.5)
      setGraphCam(prev => {
        const nextZoom = Math.max(TREE_MIN_ZOOM, Math.min(maxZ, Number((prev.zoom * factor).toFixed(4))))
        if (Math.abs(nextZoom - prev.zoom) < 1e-4) return prev
        const wx = (cx - prev.panX) / prev.zoom
        const wy = (cy - prev.panY) / prev.zoom
        return {
          zoom: nextZoom,
          panX: cx - wx * nextZoom,
          panY: cy - wy * nextZoom,
        }
      })
    },
    [graphMode, graphViewport],
  )

  const handleGraphPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    didPanRef.current = false
    panDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startPanX: graphCam.panX,
      startPanY: graphCam.panY,
      moved: false,
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Ignore synthetic events without active pointer capture
    }
  }

  const handleGraphPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const dx = e.clientX - drag.startX
    const dy = e.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) >= 4) {
      drag.moved = true
      didPanRef.current = true
      setIsPanningGraph(true)
    }
    if (drag.moved) {
      setGraphCam(prev => ({
        ...prev,
        panX: drag.startPanX + dx,
        panY: drag.startPanY + dy,
      }))
    }
  }

  const handleGraphPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = panDragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    panDragRef.current = null
    setIsPanningGraph(false)
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      // Ignore release errors on detached elements
    }
  }

  // Horizontal Left → Right projection geometry for `Latency` / `Level` SVG viewport
  const treeProjection = useMemo(() => {
    const vpW = Math.max(240, graphViewport.w)
    const vpH = Math.max(160, graphViewport.h)
    const plotH = Math.max(120, vpH - TREE_RULER_H)
    const padL = isPaneMode ? 22 : 16
    const padR = isPaneMode ? 28 : 22
    const padT = 14
    const padB = 14
    const baseUsableW = Math.max(120, vpW - padL - padR)
    const baseUsableH = Math.max(80, plotH - padT - padB)
    const axisSpan = Math.max(1e-6, treeGraph.axisMax - treeGraph.axisMin)
    const lc = treeGraph.leafCount
    const naturalPitch = isPaneMode
      ? (lc <= 16 ? 18 : lc <= 36 ? 14 : 11)
      : (lc <= 12 ? 15 : lc <= 24 ? 12 : 10)
    // Preserve readable branch separation even on wide high-fanout trees so nodes & edges never crush into a solid block.
    const minReadablePitch = isPaneMode ? 4.4 : 4.2
    const fitStep = lc <= 1 ? 0 : baseUsableH / (lc - 1)
    const baseYStep = lc <= 1 ? 0 : Math.max(minReadablePitch, Math.min(naturalPitch, fitStep))
    const totalBaseH = lc <= 1 ? 0 : (lc - 1) * baseYStep
    const yOrigin = totalBaseH <= baseUsableH
      ? padT + (baseUsableH - totalBaseH) * 0.5
      : padT
    const effPitch = baseYStep > 0 ? baseYStep * graphCam.zoom : 14
    const rScale = Math.max(0.62, Math.min(1.22, effPitch / 9.2))
    const barH = Math.max(3.0, Math.min(7.6, effPitch * 0.54))

    const valToX = (val: number) =>
      graphCam.panX + (padL + ((val - treeGraph.axisMin) / axisSpan) * baseUsableW) * graphCam.zoom
    const slotToY = (slot: number) =>
      TREE_RULER_H + graphCam.panY + (yOrigin + slot * baseYStep) * graphCam.zoom
    const xToVal = (sx: number) =>
      treeGraph.axisMin + (((sx - graphCam.panX) / graphCam.zoom - padL) / baseUsableW) * axisSpan

    const ticks: { val: number; x: number; label: string }[] = []
    if (treeGraph.useLatencyX) {
      const visMin = xToVal(-16)
      const visMax = xToVal(vpW + 16)
      const desired = Math.max(3, Math.min(9, Math.floor(vpW / 68)))
      for (const tv of computeNiceLatencyTicks(visMin, visMax, desired)) {
        const tx = valToX(tv)
        if (tx >= -24 && tx <= vpW + 24) {
          ticks.push({ val: tv, x: tx, label: formatLatencyTick(tv) })
        }
      }
    } else {
      for (let d = treeGraph.minDepth; d <= treeGraph.maxDepth; d++) {
        const tx = valToX(d)
        if (tx >= -24 && tx <= vpW + 24) {
          ticks.push({
            val: d,
            x: tx,
            label: showSinkBands && d === treeGraph.maxDepth ? 'Sinks' : `L${d}`,
          })
        }
      }
    }

    return {
      vpW,
      vpH,
      plotH,
      effPitch,
      rScale,
      barH,
      valToX,
      slotToY,
      ticks,
    }
  }, [graphViewport, graphCam, treeGraph, showSinkBands, isPaneMode])

  // Domain Tree base Fit projection inside the interactive zoom/pan viewport
  const domainFitTransform = useMemo(() => {
    const vpW = Math.max(240, graphViewport.w)
    const vpH = Math.max(180, graphViewport.h)
    const fitScale = Math.min(1.15, (vpW - 12) / Math.max(1, domainTreeGraph.viewW), (vpH - 12) / Math.max(1, domainTreeGraph.viewH))
    const offX = Math.max(6, (vpW - domainTreeGraph.viewW * fitScale) * 0.5)
    const offY = Math.max(6, (vpH - domainTreeGraph.viewH * fitScale) * 0.5)
    return { vpW, vpH, fitScale, offX, offY }
  }, [graphViewport, domainTreeGraph.viewW, domainTreeGraph.viewH])

  const hoveredInfo = useMemo(() => {
    const id = hoveredNodeId ?? view.selectedNodeId
    if (id === null) return null
    return treeGraph.nodes.find(n => n.nodeId === id) || null
  }, [hoveredNodeId, view.selectedNodeId, treeGraph.nodes])

  const hasFilters = Boolean(
    view.selectedNodeId !== null ||
    view.selectedSinkIdx !== null ||
    view.selectedDepth !== null ||
    view.selectedBoundId !== null ||
    view.latencyRangePs !== null ||
    view.skewRangePs !== null ||
    skewGroupFilter !== 'all',
  )

  const depthScale = useMemo(
    () => store.resolveDepthScale(view),
    [store, view.clockId, view.includeDerivedClocks],
  )
  const sinkDepthRange = useMemo(
    () => ({ min: depthScale.scaleMin, max: depthScale.scaleMax }),
    [depthScale.scaleMin, depthScale.scaleMax],
  )
  const treeDepthRange = useMemo(
    () => ({ min: 0, max: Math.max(1, depthScale.maxNodeDepth) }),
    [depthScale.maxNodeDepth],
  )
  const groupColoring = useMemo(() => {
    if (view.colorBy === 'subtree') return store.resolveSubtreeColoring(view)
    if (view.colorBy === 'icg') return store.resolveIcgColoring(view)
    return null
  }, [store, view.colorBy, view.clockId, view.includeDerivedClocks, view.subtreeBuckets])

  const nodeColor = (n: HorizontalTreeNode): string => {
    if (groupColoring) {
      const idx = store.nodeIdxById.get(n.nodeId)
      const g = idx !== undefined ? groupColoring.nodeIdxToGroup[idx] : -1
      return branchColorHex(g, isDarkTheme)
    }
    if (view.colorBy === 'latency' && Number.isFinite(n.plotArrivalPs)) {
      const span = Math.max(1, treeGraph.axisMax - treeGraph.axisMin)
      const t = treeGraph.useLatencyX
        ? (n.plotArrivalPs - treeGraph.axisMin) / span
        : n.plotArrivalPs / Math.max(1, treeGraph.sinkMaxLat || n.plotArrivalPs || 1)
      return rgbCss(spectrumRgb(t, isDarkTheme))
    }
    if (view.colorBy === 'clock') return clockColorHex(store.getPrimaryClockId(n.clockId), isDarkTheme)
    return depthColorHex(n.depth, isDarkTheme, treeDepthRange)
  }

  // ── Family-aware Histogram (dynamically aggregates unique physical sinks across M → G → G) ──
  const histData = useMemo(() => {
    if (!activeClock) return [] as { label: string; count: number; color: string; lo: number; hi: number; active: boolean }[]
    const s = store.sinks
    if (graphClockIds.size <= 1 && (store.duplicateSinkCount === 0 || s.count === 0)) {
      if (histMetric === 'depth') {
        return activeClock.depth_hist.map((cnt, dep) => ({
          label: `L${dep}`,
          count: cnt,
          color: depthColorHex(dep, isDarkTheme, sinkDepthRange),
          lo: dep,
          hi: dep,
          active: view.selectedDepth === dep,
        }))
      }
      const h = histMetric === 'skew' ? activeClock.skew_hist : activeClock.latency_hist
      if (!h || !h.counts.length) return []
      const totalBins = h.counts.length
      const maxAbsSkew = Math.max(15, (activeClock.global_skew_ps || 30) * 0.6)
      return h.counts.map((cnt, i) => {
        const lo = h.min_val + i * h.bin_width
        const hi = lo + h.bin_width
        const mid = (lo + hi) * 0.5
        const color = histMetric === 'skew'
          ? rgbCss(divergingSkewRgb(mid / maxAbsSkew, isDarkTheme))
          : rgbCss(spectrumRgb(i / Math.max(1, totalBins - 1), isDarkTheme))
        const rng = histMetric === 'skew' ? view.skewRangePs : view.latencyRangePs
        const active = Boolean(rng && Math.abs(rng[0] - lo) < 0.25 && Math.abs(rng[1] - hi) < 0.25)
        return { label: `${Math.round(lo)}~${Math.round(hi)} ps`, count: cnt, color, lo, hi, active }
      })
    }

    // Deduplicated dynamic histogram directly over SoA sinks
    const bestByPhys = new Map<number, number>()
    for (let i = 0; i < s.count; i++) {
      if (!graphClockIds.has(s.clockId[i])) continue
      const pid = store.sinkPhysicalId[i]
      const prev = bestByPhys.get(pid)
      if (prev === undefined || store.isBetterSinkRepresentative(i, prev)) {
        bestByPhys.set(pid, i)
      }
    }

    if (histMetric === 'depth') {
      const counts: number[] = []
      for (const i of bestByPhys.values()) {
        const dep = s.depth[i]
        while (counts.length <= dep) counts.push(0)
        counts[dep]++
      }
      return counts.map((cnt, dep) => ({
        label: `L${dep}`,
        count: cnt,
        color: depthColorHex(dep, isDarkTheme, sinkDepthRange),
        lo: dep,
        hi: dep,
        active: view.selectedDepth === dep,
      }))
    }

    const vals: number[] = []
    let loV = Infinity
    let hiV = -Infinity
    for (const i of bestByPhys.values()) {
      const v = histMetric === 'skew' ? s.skewPs[i] : s.arrivalPs[i]
      if (!Number.isFinite(v)) continue
      vals.push(v)
      if (v < loV) loV = v
      if (v > hiV) hiV = v
    }
    if (!vals.length) return []
    const bins = 24
    const span = Math.max(1, hiV - loV)
    const bw = span / bins
    const counts = new Array<number>(bins).fill(0)
    for (const v of vals) {
      const bi = Math.max(0, Math.min(bins - 1, Math.floor((v - loV) / bw)))
      counts[bi]++
    }
    const maxAbsSkew = Math.max(15, Math.abs(loV), Math.abs(hiV))
    return counts.map((cnt, i) => {
      const lo = loV + i * bw
      const hi = lo + bw
      const mid = (lo + hi) * 0.5
      const color = histMetric === 'skew'
        ? rgbCss(divergingSkewRgb(mid / maxAbsSkew, isDarkTheme))
        : rgbCss(spectrumRgb(i / Math.max(1, bins - 1), isDarkTheme))
      const rng = histMetric === 'skew' ? view.skewRangePs : view.latencyRangePs
      const active = Boolean(rng && Math.abs(rng[0] - lo) < 0.35 && Math.abs(rng[1] - hi) < 0.35)
      return { label: `${Math.round(lo)}~${Math.round(hi)} ps`, count: cnt, color, lo, hi, active }
    })
  }, [store, activeClock, graphClockIds, histMetric, view.selectedDepth, view.latencyRangePs, view.skewRangePs, isDarkTheme, sinkDepthRange])

  const maxHistCount = Math.max(1, ...histData.map(b => b.count))

  const sortArrow = (k: SinkSortKey) => (
    sortKey === k
      ? (sortDir === 'desc' ? <ArrowDown size={10} aria-hidden="true" /> : <ArrowUp size={10} aria-hidden="true" />)
      : null
  )

  // Header KPI source: rolled-up family if selected clock includes derived clocks, else direct
  const headerStat = useMemo(() => {
    if (view.clockId === null) {
      return {
        label: `전체 ${store.index.clocks.length} clocks`,
        sub: hasHierarchy ? `M ${masterCount} · G ${generatedCount}` : '',
        minDepth: 0,
        maxDepth: store.index.totals.max_depth,
        minLat: null as number | null,
        maxLat: null as number | null,
        skew: store.index.totals.global_worst_skew_ps,
        oob: store.uniqueOobSinkCount,
      }
    }
    if (!activeClock) return null
    const useFam = includeDerived && activeClockFamily && activeClockFamily.descendantCount > 0
    return {
      label: activeClock.name,
      sub: useFam ? `+하위 ${activeClockFamily!.descendantCount} gen` : (activeClock.gen_rule || ''),
      minDepth: useFam ? activeClockFamily!.minDepth : activeClock.min_depth,
      maxDepth: useFam ? activeClockFamily!.maxDepth : activeClock.max_depth,
      minLat: useFam ? activeClockFamily!.minLat : activeClock.min_latency_ps,
      maxLat: useFam ? activeClockFamily!.maxLat : activeClock.max_latency_ps,
      skew: useFam ? activeClockFamily!.globalSkew : activeClock.global_skew_ps,
      oob: useFam ? activeClockFamily!.familyOob : (activeClockFamily ? activeClockFamily.directOob : activeClock.out_of_bound_sinks),
    }
  }, [store, view.clockId, activeClock, activeClockFamily, includeDerived, hasHierarchy, masterCount, generatedCount])

  return (
    <section
      className={`fp-cts-panel is-${dockTab}${isPaneMode ? ' is-pane' : ''}`}
      aria-label={dockTab === 'sinks' ? 'Sink Pins 탐색 패널' : 'Clock Tree 분석 패널'}
    >
      <div className={`fp-cts-panel-head${isPaneMode ? ' is-pane' : ''}`}>
        <div className="fp-cts-panel-clk-row">
          <select
            className="fp-cts-clk-select"
            aria-label="클럭 계층 필터"
            value={view.clockId === null ? 'all' : String(view.clockId)}
            onChange={e => selectClockId(e.target.value === 'all' ? null : Number(e.target.value))}
          >
            <option value="all">
              전체 Clock ({store.index.clocks.length}개 · {store.uniqueSinkCount.toLocaleString()} sinks)
            </option>
            {orderedClocks.map(item => {
              const isInf = store.isClockInferred(item.clock.id)
              const tag = isInf
                ? `[I${item.clock.gen_rule ? ` ${item.clock.gen_rule}` : ''}]`
                : item.isGenerated
                  ? `[G${item.clock.gen_rule ? ` ${item.clock.gen_rule}` : ''}]`
                  : '[M]'
              const countText = item.family.descendantCount > 0
                ? `${item.family.familySinks.toLocaleString()} · 하위 ${item.family.descendantCount}`
                : `${item.family.directSinks.toLocaleString()}`
              return (
                <option key={item.clock.id} value={String(item.clock.id)}>
                  {`${item.selectPrefix}${tag} ${item.clock.name} (${countText})`}
                </option>
              )
            })}
          </select>
          {hasHierarchy && (dockTab === 'tree' || (view.clockId !== null && (activeClockFamily?.descendantCount ?? 0) > 0)) && (
            <label className="fp-cts-inline-chk" title="선택한 클럭에서 파생된 하위 Generated Clock까지 함께 포함">
              <input
                type="checkbox"
                checked={includeDerived}
                onChange={e => onViewChange({ ...view, includeDerivedClocks: e.target.checked })}
              />
              <span>하위 포함</span>
            </label>
          )}
          {isPaneMode && linkedLayoutLabel && (
            <span className="fp-cts-status-pill is-info" title="같은 버전 도면 창과 노드·Sink 선택/포커스가 실시간 연동됩니다">
              <Link2 size={10} aria-hidden="true" style={{ marginRight: 3 }} />
              {linkedLayoutLabel}
            </span>
          )}
          {hasFilters && (
            <button
              type="button"
              className="fp-cts-reset-btn"
              onClick={() => {
                setSkewGroupFilter('all')
                setSinkFilter('all')
                setSinkQuery('')
                onViewChange({
                  ...view,
                  selectedNodeId: null,
                  selectedSinkIdx: null,
                  selectedDepth: null,
                  selectedBoundId: null,
                  latencyRangePs: null,
                  skewRangePs: null,
                })
              }}
            >
              <RotateCcw size={11} aria-hidden="true" />해제
            </button>
          )}
        </div>

        {(store.index.corner || headerStat) && (
          <div className="fp-cts-panel-kpis">
            {store.index.corner && (
              <span className="fp-cts-corner-pill" title="활성 PVT Corner">
                <b>{store.index.corner}</b>
              </span>
            )}
            {headerStat && (
              <>
                <span>Lvl <b>L{headerStat.minDepth}~L{headerStat.maxDepth}</b></span>
                {headerStat.minLat !== null && headerStat.maxLat !== null && (
                  <span>Lat <b>{Math.round(headerStat.minLat)}~{Math.round(headerStat.maxLat)}ps</b></span>
                )}
                {headerStat.skew !== null && (
                  <span>Skew <b>{headerStat.skew}ps</b></span>
                )}
                {headerStat.oob > 0 && (
                  <span className="is-danger">이탈 <b>{headerStat.oob}</b></span>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {dockTab === 'sinks' ? (
        <div className={`fp-cts-panel-sinks${selectedSink ? ' has-detail' : ''}`}>
          <div className="fp-cts-sinks-toolbar is-sidebar">
            <div className="fp-cts-sinks-search-row is-sidebar">
              <label className="fp-cts-search-box is-grow">
                <Search size={12} aria-hidden="true" />
                <input
                  type="text"
                  placeholder="Instance / Macro / Clock / L6 검색…"
                  value={sinkQuery}
                  onChange={e => setSinkQuery(e.target.value)}
                />
              </label>
              {store.index.skew_groups.length > 1 && (
                <select
                  className="fp-cts-sg-select"
                  aria-label="Skew Group 필터"
                  value={skewGroupFilter}
                  onChange={e => setSkewGroupFilter(e.target.value)}
                >
                  <option value="all">SG: 전체</option>
                  {store.index.skew_groups.map(sg => (
                    <option key={sg} value={sg}>{sg}</option>
                  ))}
                </select>
              )}
            </div>
            <div className="fp-cts-filter-chips" role="group" aria-label="Sink 상태 필터">
              {([
                ['all', `전체 ${sinkTableModel.totalInView.toLocaleString()}`],
                ['oob', `Bound 이탈 ${sinkTableModel.counts.oob}`],
                ['skew_outlier', `Skew 이상 ${sinkTableModel.counts.skewOut}`],
                ['slew_viol', `Slew 위반 ${sinkTableModel.counts.slewViol}`],
                ['macro', `Macro ${sinkTableModel.counts.macro}`],
                ['ff', `FF/Latch ${sinkTableModel.counts.ff.toLocaleString()}`],
              ] as [SinkFilterKind, string][]).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  className={`fp-cts-fchip${sinkFilter === k ? ' is-active' : ''}${k === 'oob' && sinkTableModel.counts.oob > 0 ? ' is-danger' : ''}`}
                  onClick={() => { setSinkFilter(k); setRowLimit(150) }}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="fp-cts-sinks-scroll is-sidebar">
            <table className="fp-cts-sinks-tbl is-sidebar">
              <thead>
                <tr>
                  <th><button type="button" onClick={() => toggleSort('label')}>Sink Pin · Clock {sortArrow('label')}</button></th>
                  <th className="is-num"><button type="button" onClick={() => toggleSort('depth')}>Lvl {sortArrow('depth')}</button></th>
                  <th className="is-num" title="Arrival Latency (ps)"><button type="button" onClick={() => toggleSort('arrival')}>Arr(ps) {sortArrow('arrival')}</button></th>
                  <th className="is-num" title="Skew (ps)"><button type="button" onClick={() => toggleSort('skew_abs')}>Skew {sortArrow('skew_abs')}</button></th>
                  <th className="is-num" title="Slew (ps)"><button type="button" onClick={() => toggleSort('slew')}>Slew {sortArrow('slew')}</button></th>
                </tr>
              </thead>
              <tbody>
                {sinkTableModel.rows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="fp-cts-empty-row">조건에 맞는 Sink Pin이 없습니다.</td>
                  </tr>
                ) : sinkTableModel.rows.map(row => {
                  const isSel = view.selectedSinkIdx === row.sinkIdx
                  const isHov = hoveredSinkIdx === row.sinkIdx
                  return (
                    <tr
                      key={row.sinkIdx}
                      className={`${isSel ? 'is-selected' : ''}${isHov ? ' is-hovered' : ''}${row.outOfBound ? ' is-oob' : ''}`}
                      onMouseEnter={() => onHoverSink(row.sinkIdx)}
                      onMouseLeave={() => onHoverSink(null)}
                      onClick={() => selectSink(row.sinkIdx, true)}
                      title={`${row.label} · ${row.clockName} · ${row.skewGroupName} · Bound: ${row.boundName} · (${row.xUm.toFixed(2)}, ${row.yUm.toFixed(2)}) µm`}
                    >
                      <td className="is-pin-cell">
                        <div className="fp-cts-pin-main">
                          <span className="is-mono is-pin">{row.label}</span>
                          <span className={`fp-cts-kind-tag is-${row.kind === 'Macro CLK' ? 'macro' : 'ff'}`}>{row.kind === 'Macro CLK' ? 'Macro' : row.kind}</span>
                          {row.outOfBound && <span className="fp-cts-oob-tag">이탈</span>}
                        </div>
                        <div className="fp-cts-pin-sub">
                          <i className="fp-cts-dot" style={{ background: clockColorHex(row.clockId, isDarkTheme) }} aria-hidden="true" />
                          <span>{row.clockName}</span>
                          {row.skewGroupName && row.skewGroupName !== 'default' && <span className="is-sep">· {row.skewGroupName}</span>}
                          {row.boundName && row.boundName !== '—' && <span className="is-sep">· {row.boundName}</span>}
                        </div>
                      </td>
                      <td className="is-num is-mono">
                        <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(row.depth, isDarkTheme, sinkDepthRange), color: depthColorHex(row.depth, isDarkTheme, sinkDepthRange) }}>
                          L{row.depth}
                        </span>
                      </td>
                      <td className="is-num is-mono"><b>{row.arrivalPs !== null ? row.arrivalPs.toFixed(1) : '—'}</b></td>
                      <td className={`is-num is-mono ${row.skewPs !== null ? (row.skewPs > 10 ? 'is-late' : row.skewPs < -10 ? 'is-early' : '') : ''}`}>
                        {row.skewPs !== null ? `${row.skewPs >= 0 ? '+' : ''}${row.skewPs.toFixed(1)}` : '—'}
                      </td>
                      <td className={`is-num is-mono ${row.slewViol ? 'is-danger' : ''}`}>
                        {row.slewPs !== null ? row.slewPs.toFixed(1) : '—'}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {sinkTableModel.matchedCount > sinkTableModel.rows.length && (
              <div className="fp-cts-load-more">
                <span>{sinkTableModel.rows.length.toLocaleString()} / {sinkTableModel.matchedCount.toLocaleString()}개</span>
                <button type="button" onClick={() => setRowLimit(n => n + 200)}>+ 200개 더 보기</button>
              </div>
            )}
          </div>

          {/* Docked Selected Sink Pin Properties & Root → Sink Clock Path Breakdown */}
          {selectedSink ? (
            <div className="fp-cts-sink-detail-pane is-sidebar">
              <div className="fp-cts-detail-head">
                <div className="fp-cts-detail-title">
                  <strong title={selectedSink.label}>{selectedSink.label}</strong>
                  <div className="fp-cts-detail-tags">
                    <span className="fp-cts-kind-tag">{selectedSink.kind} · {selectedSink.sinkRole}</span>
                    {selectedSink.outOfBound && <span className="fp-cts-oob-tag">Bound 이탈</span>}
                    {selectedSink.skewOutlier && <span className="fp-cts-warn-tag">Skew 이상</span>}
                    {selectedSink.slewViol && <span className="fp-cts-warn-tag">Slew 위반</span>}
                  </div>
                </div>
                <div className="fp-row-btns">
                  <button
                    type="button"
                    className="fp-cts-mini-btn"
                    title="도면에서 이 Sink 위치로 포커스"
                    onClick={() => onFocusNodeInLayout?.(selectedSink.xUm, selectedSink.yUm)}
                  >
                    <Crosshair size={12} aria-hidden="true" />포커스
                  </button>
                  <button
                    type="button"
                    className="fp-icon-btn"
                    aria-label="Sink 선택 해제"
                    onClick={() => onViewChange({ ...view, selectedSinkIdx: null })}
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              {selectedSinkClockChain.length > 1 && (
                <div className="fp-cts-clk-chain" aria-label="클럭 파생 계층 경로">
                  {selectedSinkClockChain.map((ck, i) => (
                    <Fragment key={ck.id}>
                      {i > 0 && <span className="fp-cts-chain-sep" aria-hidden="true">→</span>}
                      <button
                        type="button"
                        className="fp-cts-chain-pill"
                        onClick={() => selectClockId(ck.id)}
                        title={`${ck.name} 클럭 패밀리로 필터`}
                      >
                        <em className={`fp-cts-mg-badge ${store.isClockInferred(ck.id) ? 'is-g' : (store.isClockGenerated(ck.id) ? 'is-g' : 'is-m')}`}>
                          {store.isClockInferred(ck.id) ? 'I' : (store.isClockGenerated(ck.id) ? 'G' : 'M')}
                        </em>
                        {ck.name}
                        {ck.gen_rule ? <small>{ck.gen_rule}</small> : null}
                      </button>
                    </Fragment>
                  ))}
                </div>
              )}

              <div className="fp-cts-detail-grid">
                <div title={selectedSink.clockName}><span>Clock</span><strong><i className="fp-cts-dot" style={{ background: clockColorHex(selectedSink.clockId, isDarkTheme) }} />{selectedSink.clockName}</strong></div>
                <div title={selectedSink.skewGroupName}><span>Skew Group</span><strong>{selectedSink.skewGroupName}</strong></div>
                <div><span>Level</span><strong>L{selectedSink.depth}</strong></div>
                <div><span>Arrival</span><strong>{selectedSink.arrivalPs !== null ? `${selectedSink.arrivalPs} ps` : '—'}</strong></div>
                <div><span>Skew</span><strong>{selectedSink.skewPs !== null ? `${selectedSink.skewPs >= 0 ? '+' : ''}${selectedSink.skewPs} ps` : '—'}</strong></div>
                <div><span>Slew</span><strong>{selectedSink.slewPs !== null ? `${selectedSink.slewPs} ps` : '—'}</strong></div>
                <div title={selectedSink.boundName}><span>Bound</span><strong className={selectedSink.outOfBound ? 'is-danger' : ''}>{selectedSink.boundName}{selectedSink.outOfBound ? ' (이탈)' : ''}</strong></div>
                <div className="fp-cts-coord-cell" title={`(${selectedSink.xUm.toFixed(2)}, ${selectedSink.yUm.toFixed(2)}) µm`}><span>좌표</span><strong>({selectedSink.xUm.toFixed(2)}, {selectedSink.yUm.toFixed(2)})</strong></div>
              </div>

              <div className="fp-cts-path-head">
                Root → Sink 경로 ({selectedSinkPath.length}단계 · 클릭 시 포커스)
              </div>
              <div className="fp-cts-path-scroll">
                <table className="fp-cts-path-tbl">
                  <thead>
                    <tr>
                      <th>Stage</th>
                      <th>Role</th>
                      <th className="is-num">Arrival</th>
                      <th className="is-num">+Δ</th>
                      <th className="is-num">Slew</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedSinkPath.map((st, idx) => {
                      const nodeIdx = st.nodeId !== null ? store.nodeIdxById.get(st.nodeId) : undefined
                      const stageClkId = nodeIdx !== undefined ? store.nodes.clockId[nodeIdx] : selectedSink.clockId
                      const prevSt = idx > 0 ? selectedSinkPath[idx - 1] : null
                      const prevNodeIdx = prevSt && prevSt.nodeId !== null ? store.nodeIdxById.get(prevSt.nodeId) : undefined
                      const prevClkId = prevNodeIdx !== undefined ? store.nodes.clockId[prevNodeIdx] : stageClkId
                      const clkChanged = idx > 0 && stageClkId !== prevClkId
                      const isJoinTransition = Boolean(
                        clkChanged && (store.clockSetById.has(stageClkId) || (st.nodeId !== null && store.isSharedJoinNode(st.nodeId))),
                      )
                      return (
                        <tr
                          key={`${st.kind}-${st.idLabel}-${idx}`}
                          className={st.kind === 'sink' ? 'is-sink-stage' : undefined}
                          onClick={() => onFocusNodeInLayout?.(st.xUm, st.yUm)}
                          title={`클릭 시 (${st.xUm.toFixed(1)}, ${st.yUm.toFixed(1)}) µm 로 이동`}
                        >
                          <td className="is-mono">
                            <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(st.depth, isDarkTheme, treeDepthRange), color: depthColorHex(st.depth, isDarkTheme, treeDepthRange) }}>L{st.depth}</span>{' '}
                            {st.idLabel}
                            {clkChanged && (
                              <span
                                className="fp-cts-gen-tag"
                                title={isJoinTransition ? '물리 배선 공유/합류 (clock_set · SDC 파생 계층 아님)' : undefined}
                                style={{
                                  borderColor: clockColorHex(store.getPrimaryClockId(stageClkId), isDarkTheme),
                                  color: clockColorHex(store.getPrimaryClockId(stageClkId), isDarkTheme),
                                }}
                              >
                                {isJoinTransition ? `JOIN · ${store.clockNameById.get(stageClkId)}` : store.clockNameById.get(stageClkId)}
                              </span>
                            )}
                          </td>
                          <td>{st.roleLabel}</td>
                          <td className="is-num is-mono">{st.arrivalPs !== null ? `${st.arrivalPs}` : '—'}</td>
                          <td className="is-num is-mono is-muted">{st.stageDelayPs !== null ? `+${st.stageDelayPs}` : '—'}</td>
                          <td className="is-num is-mono">{st.slewPs !== null ? `${st.slewPs}` : '—'}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="fp-cts-quick-bar">
              <div className="fp-cts-quick-jumps">
                {sinkTableModel.worstLatIdx !== null && (
                  <button type="button" onClick={() => selectSink(sinkTableModel.worstLatIdx!, true)}>
                    최대 Latency ({sinkTableModel.maxLat?.toFixed(1)}ps)
                  </button>
                )}
                {sinkTableModel.worstSkewIdx !== null && (
                  <button type="button" onClick={() => selectSink(sinkTableModel.worstSkewIdx!, true)}>
                    최대 |Skew|
                  </button>
                )}
                {sinkTableModel.firstOobIdx !== null && (
                  <button type="button" className="is-danger" onClick={() => selectSink(sinkTableModel.firstOobIdx!, true)}>
                    Bound 이탈 ({sinkTableModel.counts.oob})
                  </button>
                )}
              </div>
              <small className="fp-cts-quick-hint">행 또는 도면 Sink 클릭 시 Root → Sink 클럭 경로 표시</small>
            </div>
          )}
        </div>
      ) : (
        /* Sub-tab: Clock Tree Visual Graph + Recursive Collapsible Clock Tree Analysis Table */
        <div className={`fp-cts-panel-tree${isPaneMode ? ' is-pane' : ''}`}>
          {/* Top Card: Domain Tree (M -> G -> G) / Latency Graph / Level Graph / Histogram */}
          <div className={`fp-cts-graph-card${isPaneMode ? ' is-pane' : ''}`}>
            <div className="fp-cts-graph-head">
              <div className="fp-seg is-small" role="group" aria-label="Clock Tree 그래프 모드">
                <button type="button" aria-pressed={graphMode === 'hierarchy'} onClick={() => setGraphMode('hierarchy')}>
                  <Network size={11} aria-hidden="true" /> 계층도
                </button>
                <button type="button" aria-pressed={graphMode === 'latency'} onClick={() => setGraphMode('latency')}>Latency</button>
                <button type="button" aria-pressed={graphMode === 'levels'} onClick={() => setGraphMode('levels')}>Level</button>
                <button type="button" aria-pressed={graphMode === 'hist'} onClick={() => setGraphMode('hist')}>
                  <BarChart3 size={11} aria-hidden="true" /> 히스토그램
                </button>
              </div>
              <div className="fp-cts-graph-tools">
                {(graphMode === 'latency' || graphMode === 'levels') && (
                  <label className="fp-cts-inline-chk">
                    <input type="checkbox" checked={showSinkBands} onChange={e => setShowSinkBands(e.target.checked)} />
                    <span>Sink 분포</span>
                  </label>
                )}
                {graphMode !== 'hist' && (
                  <div className="fp-cts-zoom-mini" role="group" aria-label="그래프 줌 컨트롤">
                    <button
                      type="button"
                      aria-label="그래프 축소"
                      title="축소 (휠 아래)"
                      disabled={graphCam.zoom <= TREE_MIN_ZOOM + 1e-3}
                      onClick={() => zoomGraphByCenter(0.78)}
                    >
                      <Minus size={11} />
                    </button>
                    <button
                      type="button"
                      className="fp-cts-zoom-pct"
                      title="클릭: 전체 맞춤 (100%)"
                      onClick={resetGraphView}
                    >
                      {Math.round(graphCam.zoom * 100)}%
                    </button>
                    <button
                      type="button"
                      aria-label="그래프 확대"
                      title="확대 (휠 위)"
                      disabled={graphCam.zoom >= maxGraphZoom - 1e-3}
                      onClick={() => zoomGraphByCenter(1.28)}
                    >
                      <Plus size={11} />
                    </button>
                    <button
                      type="button"
                      aria-label="전체 맞춤"
                      title="전체 맞춤 (Fit)"
                      onClick={resetGraphView}
                    >
                      <Scan size={11} />
                    </button>
                    {!isPaneMode && (
                      <button
                        type="button"
                        aria-label={isGraphExpanded ? '그래프 높이 축소' : '그래프 높이 확대'}
                        title={isGraphExpanded ? '기본 높이로 복원' : '그래프 영역 세로 확장'}
                        onClick={() => setIsGraphExpanded(v => !v)}
                      >
                        {isGraphExpanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
                      </button>
                    )}
                  </div>
                )}
                {!isPaneMode && onOpenInSplit && (
                  <div className="fp-cts-zoom-mini" role="group" aria-label="분할 창에서 CTS Tree 크게 보기">
                    <button
                      type="button"
                      aria-label="좌우 분할로 CTS Tree 크게 보기"
                      title="좌우 분할로 CTS Tree 크게 보기"
                      onClick={() => onOpenInSplit('row', graphMode)}
                    >
                      <Columns2 size={11} />
                    </button>
                    <button
                      type="button"
                      aria-label="상하 분할로 CTS Tree 크게 보기"
                      title="상하 분할로 CTS Tree 크게 보기"
                      onClick={() => onOpenInSplit('col', graphMode)}
                    >
                      <Rows2 size={11} />
                    </button>
                  </div>
                )}
                {isPaneMode && (
                  <button
                    type="button"
                    className={`fp-cts-tiny-btn is-pane-tbl-btn${showPaneClockTable ? ' is-active' : ''}`}
                    aria-pressed={showPaneClockTable}
                    title={showPaneClockTable ? '하단 Clock 계층 표 숨기기' : '하단 Clock 계층 표 펼치기'}
                    onClick={() => setShowPaneClockTable(v => !v)}
                  >
                    <ListTree size={11} aria-hidden="true" />
                    <span>계층 표</span>
                  </button>
                )}
                {graphMode === 'hist' && (
                  <div className="fp-seg is-small" role="group" aria-label="히스토그램 기준">
                    <button type="button" aria-pressed={histMetric === 'latency'} onClick={() => setHistMetric('latency')}>Latency</button>
                    <button type="button" aria-pressed={histMetric === 'skew'} onClick={() => setHistMetric('skew')}>Skew</button>
                    <button type="button" aria-pressed={histMetric === 'depth'} onClick={() => setHistMetric('depth')}>Depth</button>
                  </div>
                )}
              </div>
            </div>

            <div className="fp-cts-graph-readout is-sidebar">
              {graphMode === 'hierarchy' ? (
                view.clockId !== null && activeClock ? (
                  <>
                    <button
                      type="button"
                      className="fp-cts-mini-btn"
                      onClick={() => setGraphMode('latency')}
                      title="선택한 클럭 패밀리의 셀 단위 Latency Graph 보기"
                    >
                      {activeClock.name} Latency Graph →
                    </button>
                    <button
                      type="button"
                      className="fp-cts-tiny-btn"
                      onClick={() => selectClockId(null)}
                    >
                      전체 보기
                    </button>
                  </>
                ) : (
                  <span className="fp-cts-graph-hint">휠 줌 · 드래그 이동 · 클릭 필터 · 더블클릭 Latency</span>
                )
              ) : hoveredInfo ? (
                <>
                  <span className="fp-cts-node-readout">
                    <b>N#{hoveredInfo.nodeId} · {CTS_ROLE_LABELS[hoveredInfo.role] || 'Cell'}</b> · {store.clockNameById.get(hoveredInfo.clockId)} · L{hoveredInfo.depth}
                    {Number.isFinite(hoveredInfo.arrivalPs)
                      ? ` · ${hoveredInfo.arrivalPs.toFixed(1)}ps`
                      : Number.isFinite(hoveredInfo.plotArrivalPs)
                        ? ` · ~${hoveredInfo.plotArrivalPs.toFixed(1)}ps(보간)`
                        : ''}
                    {hoveredInfo.stageDelayPs !== null ? ` (+${hoveredInfo.stageDelayPs})` : ''}
                    {` · Sink ${hoveredInfo.sinkCount.toLocaleString()}`}
                    {hoveredInfo.prunedChildCount > 0
                      ? ` · +${hoveredInfo.prunedChildCount}분기 생략${hoveredInfo.prunedSinkCount > 0 ? `(${hoveredInfo.prunedSinkCount.toLocaleString()}s)` : ''}`
                      : ''}
                  </span>
                  {view.selectedNodeId !== null && (
                    <button
                      type="button"
                      className="fp-cts-mini-btn"
                      onClick={() => onDockTabChange('sinks')}
                      title="선택한 클럭 셀의 하위 Sink Pins 목록으로 이동"
                    >
                      하위 Sink →
                    </button>
                  )}
                </>
              ) : graphMode === 'hist' ? (
                <span className="fp-cts-graph-hint">막대 클릭 → 해당 구간 Sink 도면 필터</span>
              ) : (
                <>
                  <span className="fp-cts-graph-hint">
                    {activeClock && (
                      <strong className="fp-cts-graph-clk-tag">
                        {activeClock.name}
                        {includeDerived && (activeClockFamily?.descendantCount ?? 0) > 0 ? ` +${activeClockFamily!.descendantCount}` : ''}
                      </strong>
                    )}
                    {' '}휠 줌 · 드래그 이동 · 노드/Sink 클릭 추적
                  </span>
                  <div className="fp-cts-graph-badges">
                    {graphMode === 'latency' && treeGraph.timingStatus === 'none' && (
                      <span
                        className="fp-cts-status-pill is-warn"
                        title="현재 CTS 팩에 Arrival(ps) 타이밍 데이터가 없어 Level 기준으로 표시 중입니다. EDA CTS 덤프(arrival_ps) 연동 시 실제 Latency(ps) 위치로 표시됩니다."
                      >
                        Timing(ps) 없음 · Level 기준
                      </span>
                    )}
                    {graphMode === 'latency' && treeGraph.timingStatus === 'sink_only' && (
                      <span
                        className="fp-cts-status-pill is-info"
                        title="클럭 셀의 개별 Arrival(ps)이 없어 하위 Sink의 실제 Latency(ps) 기준으로 셀 위치를 보간해 표시합니다."
                      >
                        셀 Arrival 미포함 · Sink 기준 보간
                      </span>
                    )}
                    {graphMode === 'latency' && treeGraph.timingStatus === 'partial' && (
                      <span
                        className="fp-cts-status-pill is-info"
                        title={`전체 표시 셀 ${treeGraph.nodes.length}개 중 ${treeGraph.timedNodeCount}개는 실제 Arrival(ps), 나머지는 인접 셀·Sink 기준 보간 위치입니다.`}
                      >
                        일부 셀 보간 ({treeGraph.timedNodeCount}/{treeGraph.nodes.length})
                      </span>
                    )}
                    {treeGraph.isPruned && (
                      <span
                        className="fp-cts-status-pill is-muted"
                        title="대규모 클럭 트리의 최악·최소 Latency, Bound 이탈, 선택 경로를 우선 보존하고 나머지 하위 Sink 분포를 상위 분기 노드에 집계했습니다."
                      >
                        대표 {treeGraph.nodes.length}/{treeGraph.totalNodesInScope.toLocaleString()}셀
                      </span>
                    )}
                  </div>
                </>
              )}
            </div>

            {graphMode === 'hierarchy' ? (
              <div
                ref={graphBoxRef}
                className={`fp-cts-tree-viewport fp-cts-domain-scroll ${isPaneMode ? 'is-pane' : 'is-sidebar'}${!isPaneMode && isGraphExpanded ? ' is-expanded' : ''}${isPanningGraph ? ' is-panning' : ''}`}
                onPointerDown={handleGraphPointerDown}
                onPointerMove={handleGraphPointerMove}
                onPointerUp={handleGraphPointerEnd}
                onPointerCancel={handleGraphPointerEnd}
                onDoubleClick={e => {
                  if (e.target === e.currentTarget || (e.target as Element).tagName === 'svg') {
                    resetGraphView()
                  }
                }}
              >
                <svg
                  width={domainFitTransform.vpW}
                  height={domainFitTransform.vpH}
                  viewBox={`0 0 ${domainFitTransform.vpW} ${domainFitTransform.vpH}`}
                  className="fp-cts-domain-svg"
                >
                  <defs>
                    <marker id="fp-cts-dom-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto">
                      <path d="M 0 1 L 7 4 L 0 7 z" fill="#94a3b8" />
                    </marker>
                  </defs>

                  <g
                    transform={`translate(${graphCam.panX + domainFitTransform.offX * graphCam.zoom}, ${graphCam.panY + domainFitTransform.offY * graphCam.zoom}) scale(${domainFitTransform.fitScale * graphCam.zoom})`}
                  >
                    {/* Left-to-right M -> G -> G Bézier connectors */}
                    {domainTreeGraph.edges.map(([p, c]) => {
                      const x1 = p.x + p.w
                      const y1 = p.y + p.h * 0.5
                      const x2 = c.x
                      const y2 = c.y + c.h * 0.5
                      const mx = (x1 + x2) * 0.5
                      const inFocus = activeClockIds === null || (activeClockIds.has(c.clock.id) && (activeClockIds.has(p.clock.id) || view.clockId === c.clock.id))
                      const col = clockColorHex(c.clock.id, isDarkTheme)
                      return (
                        <g key={`de-${p.clock.id}-${c.clock.id}`} opacity={inFocus ? 0.9 : 0.2}>
                          <path
                            d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2 - 2} ${y2}`}
                            fill="none"
                            stroke={inFocus ? col : '#94a3b8'}
                            strokeWidth={inFocus ? 1.8 : 1.2}
                            markerEnd="url(#fp-cts-dom-arrow)"
                          />
                          {c.clock.gen_rule && (
                            <g transform={`translate(${mx}, ${(y1 + y2) * 0.5})`}>
                              <rect x={-15} y={-7} width={30} height={14} rx={4} className="fp-cts-dom-edge-bg" />
                              <text x={0} y={3} textAnchor="middle" className="fp-cts-dom-edge-lbl">
                                {c.clock.gen_rule}
                              </text>
                            </g>
                          )}
                        </g>
                      )
                    })}

                    {/* Clock Domain Cards */}
                    {domainTreeGraph.cards.map(card => {
                      const ck = card.clock
                      const col = clockColorHex(ck.id, isDarkTheme)
                      const isSel = view.clockId === ck.id
                      const inFam = activeClockIds === null || activeClockIds.has(ck.id)
                      const hasKids = card.family.descendantCount > 0
                      const sinksNum = hasKids ? card.family.familySinks : card.family.directSinks
                      const skewVal = hasKids ? card.family.globalSkew : ck.global_skew_ps
                      const oobVal = hasKids ? card.family.familyOob : card.family.directOob
                      return (
                        <g
                          key={`dc-${ck.id}`}
                          transform={`translate(${card.x}, ${card.y})`}
                          className={`fp-cts-dom-card${isSel ? ' is-selected' : ''}`}
                          opacity={inFam ? 1 : 0.34}
                          onClick={() => {
                            if (didPanRef.current) return
                            selectClockId(isSel ? null : ck.id)
                          }}
                          onDoubleClick={e => {
                            e.stopPropagation()
                            selectClockId(ck.id)
                            setGraphMode('latency')
                          }}
                        >
                          <title>
                            {`${ck.name}${ck.gen_rule ? ` (${ck.gen_rule})` : ''}${ck.period_ns ? ` · T=${ck.period_ns}ns` : ''} · Sinks ${sinksNum.toLocaleString()}${skewVal !== null ? ` · Skew ${skewVal}ps` : ''}${oobVal > 0 ? ` · Bound 이탈 ${oobVal}` : ''} — 클릭: 필터 / 더블클릭: Latency Graph`}
                          </title>
                          <rect
                            x={0}
                            y={0}
                            width={card.w}
                            height={card.h}
                            rx={5}
                            className="fp-cts-dom-rect"
                            stroke={isSel ? col : undefined}
                            strokeWidth={isSel ? 2 : 1}
                          />
                          <rect x={0} y={0} width={3.5} height={card.h} rx={1.5} fill={col} />
                          <rect
                            x={8}
                            y={5}
                            width={14}
                            height={11.5}
                            rx={3}
                            className={`fp-cts-dom-badge-bg ${card.isGenerated ? 'is-g' : 'is-m'}`}
                          />
                          <text
                            x={15}
                            y={13.5}
                            textAnchor="middle"
                            className={`fp-cts-dom-badge ${card.isGenerated ? 'is-g' : 'is-m'}`}
                          >
                            {card.isGenerated ? 'G' : 'M'}
                          </text>
                          <text x={26} y={14} className="fp-cts-dom-name">
                            {truncateText(ck.name, ck.period_ns ? 12 : 16)}
                          </text>
                          {ck.period_ns && (
                            <text x={card.w - 5} y={13.5} textAnchor="end" className="fp-cts-dom-period">
                              {ck.period_ns}ns
                            </text>
                          )}
                          <text x={9} y={27.5} className="fp-cts-dom-meta">
                            {`${sinksNum.toLocaleString()}s${skewVal !== null ? ` · ${Math.round(skewVal)}ps` : ''}`}
                          </text>
                          {oobVal > 0 && (
                            <g transform={`translate(${card.w - 39}, 18.5)`}>
                              <rect x={0} y={0} width={34} height={12} rx={3} className="fp-cts-dom-oob-bg" />
                              <text x={17} y={9} textAnchor="middle" className="fp-cts-dom-oob">
                                이탈 {oobVal}
                              </text>
                            </g>
                          )}
                        </g>
                      )
                    })}
                  </g>
                </svg>
              </div>
            ) : graphMode === 'hist' ? (
              histData.length === 0 ? (
                <div className="fp-cts-empty-hist">
                  {histMetric === 'depth' ? 'Depth 데이터가 없습니다.' : 'Timing(ps) 데이터 없음 — EDA CTS 덤프 연동 시 표시됩니다.'}
                </div>
              ) : (
                <div className={`fp-cts-hist-wrap ${isPaneMode ? 'is-pane' : 'is-sidebar'}`}>
                  <div className="fp-cts-hist-bars" role="group" aria-label={`${histMetric} 히스토그램`}>
                    {histData.map((b, i) => {
                      const pct = Math.max(b.count > 0 ? 6 : 0, Math.round((b.count / maxHistCount) * 100))
                      return (
                        <button
                          key={i}
                          type="button"
                          className={`fp-cts-hbar${b.active ? ' is-active' : ''}`}
                          title={`${b.label}: ${b.count.toLocaleString()} sinks — 클릭하여 도면 필터링`}
                          onClick={() => {
                            if (histMetric === 'depth') {
                              onViewChange({ ...view, clockId: effectiveClockId, selectedDepth: b.active ? null : b.lo, selectedSinkIdx: null })
                            } else if (histMetric === 'skew') {
                              onViewChange({ ...view, clockId: effectiveClockId, colorBy: 'skew', skewRangePs: b.active ? null : [b.lo, b.hi], latencyRangePs: null, selectedSinkIdx: null })
                            } else {
                              onViewChange({ ...view, clockId: effectiveClockId, colorBy: 'latency', latencyRangePs: b.active ? null : [b.lo, b.hi], skewRangePs: null, selectedSinkIdx: null })
                            }
                          }}
                        >
                          <span className="fp-cts-hbar-fill" style={{ height: `${pct}%`, background: b.color }} />
                          {histMetric === 'depth' && <span className="fp-cts-hbar-lbl">{b.label}</span>}
                        </button>
                      )
                    })}
                  </div>
                  <div className="fp-cts-hist-foot">
                    <span>{histData[0]?.label}</span>
                    <span>
                      {view.latencyRangePs
                        ? `필터: ${Math.round(view.latencyRangePs[0])}~${Math.round(view.latencyRangePs[1])} ps`
                        : view.skewRangePs
                          ? `필터: ${Math.round(view.skewRangePs[0])}~${Math.round(view.skewRangePs[1])} ps`
                          : view.selectedDepth !== null
                            ? `필터: Depth L${view.selectedDepth}`
                            : `총 ${(graphClockIds.size > 1 ? (activeClockFamily?.familySinks || 0) : (activeClockFamily?.directSinks ?? activeClock?.sink_count ?? 0)).toLocaleString()} sinks (${graphClockIds.size} clocks)`}
                    </span>
                    <span>{histData[histData.length - 1]?.label}</span>
                  </div>
                </div>
              )
            ) : (
              <div
                ref={graphBoxRef}
                className={`fp-cts-tree-viewport ${isPaneMode ? 'is-pane' : 'is-sidebar'}${!isPaneMode && isGraphExpanded ? ' is-expanded' : ''}${isPanningGraph ? ' is-panning' : ''}`}
                onPointerDown={handleGraphPointerDown}
                onPointerMove={handleGraphPointerMove}
                onPointerUp={handleGraphPointerEnd}
                onPointerCancel={handleGraphPointerEnd}
                onDoubleClick={e => {
                  if (e.target === e.currentTarget || (e.target as Element).tagName === 'svg') {
                    resetGraphView()
                  }
                }}
              >
                {treeGraph.nodes.length === 0 ? (
                  <div className="fp-cts-empty-hist">선택한 클럭의 Clock Tree 셀 데이터가 없습니다.</div>
                ) : (() => {
                  const { vpW, vpH, plotH, effPitch, rScale, barH, valToX, slotToY, ticks } = treeProjection
                  const skewXMin = treeGraph.useLatencyX && treeGraph.sinkMinLat !== null ? valToX(treeGraph.sinkMinLat) : null
                  const skewXMed = treeGraph.useLatencyX && treeGraph.sinkMedLat !== null ? valToX(treeGraph.sinkMedLat) : null
                  const skewXMax = treeGraph.useLatencyX && treeGraph.sinkMaxLat !== null ? valToX(treeGraph.sinkMaxLat) : null
                  const placedGenLabels: { x: number; y: number }[] = []
                  const baseStrokeW = effPitch < 5.5 ? 1.0 : 1.3

                  return (
                    <svg
                      width={vpW}
                      height={vpH}
                      viewBox={`0 0 ${vpW} ${vpH}`}
                      className="fp-cts-tree-svg"
                      data-orientation="horizontal"
                      data-axis-mode={treeGraph.useLatencyX ? 'latency' : 'level'}
                      data-timing-status={treeGraph.timingStatus}
                    >
                      <defs>
                        <clipPath id={svgClipId}>
                          <rect x={0} y={TREE_RULER_H} width={vpW} height={plotH} />
                        </clipPath>
                      </defs>

                      {/* Clipped Horizontal Fusion Compiler-style Plot Body (Left → Right) */}
                      <g clipPath={`url(#${svgClipId})`}>
                        {/* Vertical X-axis Gridlines */}
                        {ticks.map(t => (
                          <line
                            key={`vg-${t.val}`}
                            x1={t.x}
                            y1={TREE_RULER_H}
                            x2={t.x}
                            y2={vpH}
                            className="fp-cts-axis-line"
                          />
                        ))}

                        {/* Vertical Global Skew Window Band (Min ~ Med ~ Max Sink Arrival) */}
                        {skewXMin !== null && skewXMax !== null && (
                          <g pointerEvents="none">
                            <rect
                              x={Math.min(skewXMin, skewXMax)}
                              y={TREE_RULER_H}
                              width={Math.max(2, Math.abs(skewXMax - skewXMin))}
                              height={plotH}
                              fill={isDarkTheme ? '#60a5fa' : '#2563eb'}
                              fillOpacity={isDarkTheme ? 0.12 : 0.08}
                            />
                            <line
                              x1={skewXMin}
                              y1={TREE_RULER_H}
                              x2={skewXMin}
                              y2={vpH}
                              stroke={isDarkTheme ? '#60a5fa' : '#2563eb'}
                              strokeWidth={1}
                              strokeDasharray="3 3"
                              opacity={0.78}
                            />
                            {skewXMed !== null && (
                              <line
                                x1={skewXMed}
                                y1={TREE_RULER_H}
                                x2={skewXMed}
                                y2={vpH}
                                stroke={isDarkTheme ? '#4ade80' : '#16a34a'}
                                strokeWidth={1.1}
                                strokeDasharray="2 2"
                                opacity={0.82}
                              />
                            )}
                            <line
                              x1={skewXMax}
                              y1={TREE_RULER_H}
                              x2={skewXMax}
                              y2={vpH}
                              stroke={isDarkTheme ? '#f87171' : '#dc2626'}
                              strokeWidth={1}
                              strokeDasharray="3 3"
                              opacity={0.82}
                            />
                            {Math.abs(skewXMax - skewXMin) >= 56 ? (
                              <>
                                {skewXMin >= -2 && skewXMin <= vpW + 2 && (
                                  <text
                                    x={skewXMin >= 48 ? skewXMin - 3 : skewXMin + 3}
                                    y={TREE_RULER_H + 11}
                                    textAnchor={skewXMin >= 48 ? 'end' : 'start'}
                                    className="fp-cts-skew-lbl is-early"
                                  >
                                    Min {Math.round(treeGraph.sinkMinLat!)}
                                  </text>
                                )}
                                {skewXMax >= -2 && skewXMax <= vpW + 2 && (
                                  <text
                                    x={skewXMax <= vpW - 52 ? skewXMax + 3 : skewXMax - 3}
                                    y={TREE_RULER_H + 11}
                                    textAnchor={skewXMax <= vpW - 52 ? 'start' : 'end'}
                                    className="fp-cts-skew-lbl is-late"
                                  >
                                    Max {Math.round(treeGraph.sinkMaxLat!)}
                                  </text>
                                )}
                              </>
                            ) : (
                              skewXMax >= 0 && skewXMin <= vpW && (
                                <text
                                  x={Math.max(40, Math.min(vpW - 40, (skewXMin + skewXMax) * 0.5))}
                                  y={TREE_RULER_H + 11}
                                  textAnchor="middle"
                                  className="fp-cts-skew-lbl is-late"
                                >
                                  {`${Math.round(treeGraph.sinkMinLat!)}~${Math.round(treeGraph.sinkMaxLat!)}ps`}
                                </text>
                              )
                            )}
                          </g>
                        )}

                        {/* Orthogonal Fusion Compiler Edges: vertical drop from parent X, then horizontal delay segment to child X */}
                        {treeGraph.edges.map(([p, c]) => {
                          const px = valToX(p.xVal)
                          const py = slotToY(p.ySlot)
                          const cx = valToX(c.xVal)
                          const cy = slotToY(c.ySlot)
                          if (
                            (py < TREE_RULER_H - 12 && cy < TREE_RULER_H - 12) ||
                            (py > vpH + 12 && cy > vpH + 12) ||
                            (px < -24 && cx < -24) ||
                            (px > vpW + 24 && cx > vpW + 24)
                          ) {
                            return null
                          }
                          const inSel = subtreeSet
                            ? (subtreeSet.has(c.nodeId) || (ancestorSet?.has(p.nodeId) && ancestorSet?.has(c.nodeId)))
                            : true
                          const crossClk = p.clockId !== c.clockId
                          return (
                            <path
                              key={`${p.nodeId}-${c.nodeId}`}
                              d={`M ${px} ${py} V ${cy} H ${cx}`}
                              fill="none"
                              stroke={crossClk ? clockColorHex(store.getPrimaryClockId(c.clockId), isDarkTheme) : nodeColor(c)}
                              strokeWidth={inSel ? (crossClk ? baseStrokeW + 0.5 : baseStrokeW) : 0.85}
                              strokeDasharray={crossClk ? '4 2' : (c.isTimingEstimated ? '2 2' : undefined)}
                              opacity={inSel ? 0.86 : 0.15}
                            />
                          )
                        })}

                        {/* Per-leaf Horizontal Sink Endpoint Latency Whiskers & Spread Bars */}
                        {showSinkBands && treeGraph.nodes.map(n => {
                          const sb = n.sinkBand
                          if (!sb) return null
                          const ny = slotToY(n.ySlot)
                          if (ny < TREE_RULER_H - 12 || ny > vpH + 12) return null
                          const nx = valToX(n.xVal)
                          const inFocus = !subtreeSet || subtreeSet.has(n.nodeId)
                          const barCol = sb.oobCount > 0 ? (isDarkTheme ? '#f87171' : '#dc2626') : nodeColor(n)
                          const hasBandLat = treeGraph.useLatencyX && Number.isFinite(sb.minLat) && Number.isFinite(sb.maxLat)
                          const xMin = hasBandLat ? valToX(sb.minLat) : valToX(treeGraph.maxDepth) - 5
                          const xMed = hasBandLat && Number.isFinite(sb.medLat) ? valToX(sb.medLat) : valToX(treeGraph.maxDepth)
                          const xMax = hasBandLat ? valToX(sb.maxLat) : valToX(treeGraph.maxDepth) + 5
                          const boxX = Math.min(xMin, xMax)
                          const boxW = Math.max(3, Math.abs(xMax - xMin))
                          const whiskerEnd = nx <= boxX ? boxX : (nx >= boxX + boxW ? boxX + boxW : nx)
                          return (
                            <g
                              key={`sb-${n.nodeId}`}
                              className="fp-cts-node"
                              opacity={inFocus ? 0.92 : 0.14}
                              onClick={() => {
                                if (didPanRef.current) return
                                selectSink(sb.worstSinkIdx, true)
                                onDockTabChange('sinks')
                              }}
                            >
                              <title>
                                {`${sb.isRolledUp ? 'Subtree' : 'Leaf'} N#${n.nodeId} (${store.clockNameById.get(n.clockId)}) 하위 ${sb.count.toLocaleString()} sinks${hasBandLat ? ` · ${sb.minLat.toFixed(1)}~${sb.maxLat.toFixed(1)} ps (중앙 ${sb.medLat.toFixed(1)} ps)` : ''}${sb.oobCount > 0 ? ` · 이탈 ${sb.oobCount}` : ''} — 클릭하여 최악 Sink 경로 추적`}
                              </title>
                              <line x1={nx} y1={ny} x2={whiskerEnd} y2={ny} stroke={barCol} strokeWidth={0.95} strokeDasharray="2 2" opacity={0.58} />
                              <rect
                                x={boxX}
                                y={ny - barH * 0.5}
                                width={boxW}
                                height={barH}
                                rx={1.2}
                                fill={barCol}
                                fillOpacity={0.24}
                                stroke={barCol}
                                strokeWidth={1.1}
                              />
                              <line
                                x1={xMed}
                                y1={ny - barH * 0.68}
                                x2={xMed}
                                y2={ny + barH * 0.68}
                                stroke={barCol}
                                strokeWidth={1.5}
                              />
                            </g>
                          )
                        })}

                        {/* Clock Tree Cell Nodes + Anti-Collision Generated Clock Tags */}
                        {treeGraph.nodes.map(n => {
                          const nx = valToX(n.xVal)
                          const ny = slotToY(n.ySlot)
                          if (ny < TREE_RULER_H - 12 || ny > vpH + 12 || nx < -24 || nx > vpW + 24) return null
                          const col = nodeColor(n)
                          const isSelected = view.selectedNodeId === n.nodeId
                          const isHovered = hoveredNodeId === n.nodeId
                          const inFocus = !subtreeSet || subtreeSet.has(n.nodeId) || ancestorSet?.has(n.nodeId)
                          const baseR = n.role === CTS_ROLE_ROOT ? 4.8 : n.role === CTS_ROLE_ICG ? 4.1 : (n.role === CTS_ROLE_MUX || n.role === CTS_ROLE_DIV || n.role === CTS_ROLE_BUF || n.role === CTS_ROLE_INV) ? 3.7 : 3.2
                          const r = baseR * rScale
                          const genName = n.isClockEntry ? (store.clockNameById.get(n.clockId) || '') : ''
                          let showGenLabel = false
                          if (genName) {
                            const lx = nx + r + 3
                            const ly = ny - r - 2
                            const collides = placedGenLabels.some(p => Math.abs(p.y - ly) < 11 && Math.abs(p.x - lx) < 76)
                            if (!collides) {
                              placedGenLabels.push({ x: lx, y: ly })
                              showGenLabel = true
                            }
                          }
                          return (
                            <g
                              key={n.nodeId}
                              transform={`translate(${nx}, ${ny})`}
                              className="fp-cts-node"
                              data-node-id={n.nodeId}
                              data-x-val={Number.isFinite(n.xVal) ? n.xVal.toFixed(2) : ''}
                              opacity={inFocus ? 1 : 0.2}
                              onMouseEnter={() => onHoverNode(n.nodeId)}
                              onMouseLeave={() => onHoverNode(null)}
                              onClick={() => {
                                if (didPanRef.current) return
                                const nextSel = isSelected ? null : n.nodeId
                                onViewChange({ ...view, selectedNodeId: nextSel, selectedSinkIdx: null })
                                if (nextSel !== null) onFocusNodeInLayout?.(n.xUm, n.yUm)
                              }}
                            >
                              <title>
                                {`N#${n.nodeId} · ${CTS_ROLE_LABELS[n.role] || 'Cell'} · ${store.clockNameById.get(n.clockId)} · L${n.depth}${Number.isFinite(n.arrivalPs) ? ` · ${n.arrivalPs.toFixed(1)}ps` : Number.isFinite(n.plotArrivalPs) ? ` · ~${n.plotArrivalPs.toFixed(1)}ps (보간)` : ''}${n.stageDelayPs !== null ? ` (+${n.stageDelayPs}ps)` : ''} · Sink ${n.sinkCount.toLocaleString()}${n.prunedChildCount > 0 ? ` · 하위 +${n.prunedChildCount}분기 생략${n.prunedSinkCount > 0 ? ` (${n.prunedSinkCount.toLocaleString()} sinks)` : ''}` : ''}`}
                              </title>
                              <circle r={Math.max(8, r + 4)} fill="transparent" pointerEvents="all" className="fp-cts-node-hit" />
                              {(isSelected || isHovered) && (
                                <circle r={r + 3.5} fill="none" stroke="currentColor" strokeWidth={1.6} className="fp-cts-node-ring" />
                              )}
                              {n.prunedChildCount > 0 && (
                                <circle r={r + 2} fill="none" stroke={col} strokeWidth={0.9} strokeDasharray="2 1.5" opacity={0.85} />
                              )}
                              {n.role === CTS_ROLE_ROOT ? (
                                <polygon
                                  points={`0,${-r} ${r},0 0,${r} ${-r},0`}
                                  fill={col}
                                  fillOpacity={n.isTimingEstimated ? 0.65 : 1}
                                  stroke="var(--fp-cts-node-stroke)"
                                  strokeWidth={1}
                                  strokeDasharray={n.isTimingEstimated ? '2 1.5' : undefined}
                                />
                              ) : n.role === CTS_ROLE_ICG ? (
                                <polygon
                                  points={`${-r},0 ${-r * 0.5},${-r * 0.86} ${r * 0.5},${-r * 0.86} ${r},0 ${r * 0.5},${r * 0.86} ${-r * 0.5},${r * 0.86}`}
                                  fill={col}
                                  fillOpacity={n.isTimingEstimated ? 0.65 : 1}
                                  stroke="var(--fp-cts-node-stroke)"
                                  strokeWidth={0.85}
                                  strokeDasharray={n.isTimingEstimated ? '2 1.5' : undefined}
                                />
                              ) : (n.role === CTS_ROLE_MUX || n.role === CTS_ROLE_DIV) ? (
                                <rect
                                  x={-r * 0.85}
                                  y={-r * 0.85}
                                  width={r * 1.7}
                                  height={r * 1.7}
                                  rx={1.2}
                                  fill={col}
                                  fillOpacity={n.isTimingEstimated ? 0.65 : 1}
                                  stroke="var(--fp-cts-node-stroke)"
                                  strokeWidth={0.85}
                                  strokeDasharray={n.isTimingEstimated ? '2 1.5' : undefined}
                                />
                              ) : (n.role === CTS_ROLE_BUF || n.role === CTS_ROLE_INV) ? (
                                <polygon
                                  points={`${-r * 0.85},${-r * 0.85} ${r},0 ${-r * 0.85},${r * 0.85}`}
                                  fill={col}
                                  fillOpacity={n.isTimingEstimated ? 0.65 : 1}
                                  stroke="var(--fp-cts-node-stroke)"
                                  strokeWidth={0.75}
                                  strokeDasharray={n.isTimingEstimated ? '2 1.5' : undefined}
                                />
                              ) : (
                                <circle
                                  r={r}
                                  fill={col}
                                  fillOpacity={n.isTimingEstimated ? 0.65 : 1}
                                  stroke="var(--fp-cts-node-stroke)"
                                  strokeWidth={0.75}
                                  strokeDasharray={n.isTimingEstimated ? '2 1.5' : undefined}
                                />
                              )}
                              {showGenLabel && (
                                <text
                                  x={r + 3}
                                  y={-r - 2}
                                  className="fp-cts-gen-node-lbl"
                                  fill={clockColorHex(store.getPrimaryClockId(n.clockId), isDarkTheme)}
                                >
                                  {truncateText(genName, 14)}
                                </text>
                              )}
                            </g>
                          )
                        })}
                      </g>

                      {/* Pinned Top Horizontal Axis Ruler (Arrival Latency ps OR Logic Levels) */}
                      <g className="fp-cts-ruler" pointerEvents="none">
                        <rect x={0} y={0} width={vpW} height={TREE_RULER_H} className="fp-cts-ruler-bg" />
                        <line x1={0} y1={TREE_RULER_H} x2={vpW} y2={TREE_RULER_H} className="fp-cts-ruler-border" />
                        {skewXMin !== null && skewXMax !== null && (
                          <rect
                            x={Math.max(0, Math.min(skewXMin, skewXMax))}
                            y={TREE_RULER_H - 3}
                            width={Math.max(2, Math.abs(skewXMax - skewXMin))}
                            height={3}
                            fill={isDarkTheme ? '#60a5fa' : '#2563eb'}
                            opacity={0.75}
                          />
                        )}
                        {ticks.map(t => {
                          const clampedX = Math.max(18, Math.min(vpW - 18, t.x))
                          const anchor = t.x < 22 ? 'start' : t.x > vpW - 22 ? 'end' : 'middle'
                          return (
                            <g key={`rt-${t.val}`}>
                              <line x1={t.x} y1={TREE_RULER_H - 4} x2={t.x} y2={TREE_RULER_H} className="fp-cts-ruler-tick" />
                              <text x={anchor === 'middle' ? clampedX : (anchor === 'start' ? Math.max(4, t.x) : Math.min(vpW - 4, t.x))} y={14.5} textAnchor={anchor} className="fp-cts-axis-lbl">
                                {t.label}
                              </text>
                            </g>
                          )
                        })}
                      </g>
                    </svg>
                  )
                })()}
              </div>
            )}
          </div>

          {/* Bottom Card: Recursive Collapsible Clock Tree Analysis Table (M → G → G → SG) */}
          {(!isPaneMode || showPaneClockTable) && (
          <div className={`fp-cts-cta-card${isPaneMode ? ' is-pane' : ''}`}>
            <div className="fp-cts-pane-meta is-cta-bar">
              <div className="fp-cts-cta-bar-left">
                <strong>Clock 계층 ({hasHierarchy ? `M${masterCount} · G${generatedCount}` : `${store.index.clocks.length}`})</strong>
              </div>
              <div className="fp-cts-cta-bar-right">
                <label className="fp-cts-search-box is-mini">
                  <Search size={11} aria-hidden="true" />
                  <input
                    type="text"
                    placeholder="클럭 검색…"
                    value={clockQuery}
                    onChange={e => setClockQuery(e.target.value)}
                  />
                </label>
                <button type="button" className="fp-cts-tiny-btn" onClick={expandAllClocks} title="모든 클럭 계층 펼치기">펼침</button>
                <button type="button" className="fp-cts-tiny-btn" onClick={collapseAllClocks} title="Root Master만 보이도록 접기">접기</button>
              </div>
            </div>
            <div className="fp-cts-sinks-scroll is-cta-scroll">
              <table className="fp-cts-sinks-tbl fp-cts-cta-tbl">
                <thead>
                  <tr>
                    <th>Clock 계층 (M → G → SG)</th>
                    <th className="is-num">Sinks</th>
                    <th className="is-num">Lvl</th>
                    <th className="is-num">Latency</th>
                    <th className="is-num">Skew</th>
                    <th className="is-num">이탈</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    className={`is-all-clk-row${view.clockId === null ? ' is-selected' : ''}`}
                    onClick={() => selectClockId(null)}
                    title={store.duplicateSinkCount > 0 ? `전체 고유 Sink Pin (중복 ${store.duplicateSinkCount.toLocaleString()}건 제외)` : '전체 고유 Sink Pin'}
                  >
                    <td className="is-mono"><b>전체 Clock ({store.index.clocks.length})</b></td>
                    <td className="is-num is-mono"><b>{store.uniqueSinkCount.toLocaleString()}</b></td>
                    <td className="is-num is-mono is-muted">L0~{store.index.totals.max_depth}</td>
                    <td className="is-num is-mono is-muted">—</td>
                    <td className="is-num is-mono">{store.index.totals.global_worst_skew_ps !== null ? store.index.totals.global_worst_skew_ps.toFixed(1) : '—'}</td>
                    <td className={`is-num is-mono ${store.uniqueOobSinkCount > 0 ? 'is-danger' : 'is-muted'}`}>
                      {store.uniqueOobSinkCount}
                    </td>
                  </tr>
                  {visibleClockTreeRows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="fp-cts-empty-row">일치하는 클럭이 없습니다.</td>
                    </tr>
                  ) : visibleClockTreeRows.map(item => {
                    const { clock: ck, depth, isGenerated, childIds, family } = item
                    const skewGroups = skewGroupsByClockId.get(ck.id) || []
                    const hasKids = childIds.length > 0
                    const hasDagKids = family.descendantCount > 0
                    const canExpand = hasKids || skewGroups.length > 1
                    const isExp = Boolean(expandedClocks[ck.id])
                    const isClkActive = view.clockId === ck.id && skewGroupFilter === 'all'
                    const inActiveFam = activeClockIds !== null && activeClockIds.has(ck.id) && view.clockId !== ck.id
                    const displaySinks = hasDagKids ? family.familySinks : family.directSinks
                    const displayMinD = hasDagKids ? family.minDepth : ck.min_depth
                    const displayMaxD = hasDagKids ? family.maxDepth : ck.max_depth
                    const displayMinL = hasDagKids ? family.minLat : ck.min_latency_ps
                    const displayMaxL = hasDagKids ? family.maxLat : ck.max_latency_ps
                    const displaySkew = hasDagKids ? family.globalSkew : ck.global_skew_ps
                    const displayOob = hasDagKids ? family.familyOob : family.directOob
                    const parentIds = store.parentClockIdsById.get(ck.id) || []
                    const sharedPeerIds = store.getSharedPeerClockIds(ck.id)
                    const isInf = store.isClockInferred(ck.id)
                    const multiParentLabel = parentIds.length > 1
                      ? ` · SDC 다중 부모(${parentIds.map(pid => store.clockNameById.get(pid) || `clk_${pid}`).join(', ')})`
                      : ''
                    const sharedPeerLabel = sharedPeerIds.length > 0
                      ? ` · 물리 공유/합류(${sharedPeerIds.map(pid => store.clockNameById.get(pid) || `clk_${pid}`).join(', ')})`
                      : ''

                    return (
                      <Fragment key={`clk-node-${ck.id}`}>
                        <tr
                          className={`${isClkActive ? 'is-selected' : inActiveFam ? 'is-in-family' : ''}`}
                          onClick={() => selectClockId(ck.id)}
                          title={hasDagKids
                            ? `${ck.name}${multiParentLabel}${sharedPeerLabel} · 직접 ${family.directSinks.toLocaleString()} / 하위 ${family.descendantCount}개 포함 고유 ${family.familySinks.toLocaleString()} sinks`
                            : `${ck.name}${multiParentLabel}${sharedPeerLabel} · 고유 ${family.directSinks.toLocaleString()} sinks`}
                        >
                          <td className="is-mono is-cta-name" style={{ paddingLeft: `${5 + depth * 12}px` }}>
                            {canExpand ? (
                              <button
                                type="button"
                                className="fp-cts-exp-btn"
                                aria-label={isExp ? '하위 접기' : '하위 펼치기'}
                                onClick={e => {
                                  e.stopPropagation()
                                  setExpandedClocks(prev => ({ ...prev, [ck.id]: !prev[ck.id] }))
                                }}
                              >
                                {isExp ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                              </button>
                            ) : (
                              <span className="fp-cts-exp-spacer" aria-hidden="true" />
                            )}
                            <em className={`fp-cts-mg-badge ${isInf ? 'is-g' : (isGenerated ? 'is-g' : 'is-m')}`}>{isInf ? 'I' : (isGenerated ? 'G' : 'M')}</em>
                            <i className="fp-cts-dot" style={{ background: clockColorHex(ck.id, isDarkTheme) }} aria-hidden="true" />
                            <b className="fp-cts-clk-lbl">{ck.name}</b>
                            {ck.gen_rule && <span className="fp-cts-rule-tag">{ck.gen_rule}</span>}
                            {parentIds.length > 1 && <span className="fp-cts-rule-tag" title={multiParentLabel.slice(3)}>MUX×{parentIds.length}</span>}
                            {sharedPeerIds.length > 0 && (
                              <span className="fp-cts-rule-tag" title={`물리 배선 공유/합류 (clock_set · 계층 부모 아님): ${sharedPeerIds.map(pid => store.clockNameById.get(pid) || `clk_${pid}`).join(', ')}`}>
                                JOIN×{sharedPeerIds.length}
                              </span>
                            )}
                            {hasKids && !isExp && <span className="fp-cts-sub-cnt">+{family.descendantCount}</span>}
                          </td>
                          <td className="is-num is-mono">{displaySinks.toLocaleString()}</td>
                          <td className="is-num is-mono is-muted">{displayMinD}~{displayMaxD}</td>
                          <td className="is-num is-mono">
                            {displayMinL !== null && displayMaxL !== null
                              ? `${Math.round(displayMinL)}~${Math.round(displayMaxL)}`
                              : '—'}
                          </td>
                          <td className="is-num is-mono"><b>{displaySkew !== null ? displaySkew.toFixed(1) : '—'}</b></td>
                          <td className={`is-num is-mono ${displayOob > 0 ? 'is-danger' : 'is-muted'}`}>
                            {displayOob}
                          </td>
                        </tr>
                        {!hasKids && isExp && skewGroups.length > 1 && skewGroups.map(sg => {
                          const isSgAct = view.clockId === ck.id && skewGroupFilter === sg.name
                          return (
                            <tr
                              key={`sg-${ck.id}-${sg.sgId}`}
                              className={`is-sg-row${isSgAct ? ' is-selected' : ''}`}
                              onClick={() => {
                                setSkewGroupFilter(isSgAct ? 'all' : sg.name)
                                onViewChange({ ...view, clockId: ck.id, selectedNodeId: null, selectedSinkIdx: null })
                              }}
                              title="클릭 시 해당 Skew Group 기준으로 Latency Graph 및 Sink Pins 필터링"
                            >
                              <td className="is-mono is-cta-sg" style={{ paddingLeft: `${20 + depth * 12}px` }}>
                                <em className="fp-cts-mg-badge is-sg">SG</em>
                                {sg.name}
                              </td>
                              <td className="is-num is-mono">{sg.sinkCount.toLocaleString()}</td>
                              <td className="is-num is-mono is-muted">L{sg.minDepth}~{sg.maxDepth}</td>
                              <td className="is-num is-mono is-muted">
                                {sg.minLat !== null && sg.maxLat !== null ? `${Math.round(sg.minLat)}~${Math.round(sg.maxLat)}` : '—'}
                              </td>
                              <td className="is-num is-mono">{sg.skewPs !== null ? sg.skewPs.toFixed(1) : '—'}</td>
                              <td className={`is-num is-mono ${sg.oobCount > 0 ? 'is-danger' : 'is-muted'}`}>{sg.oobCount}</td>
                            </tr>
                          )
                        })}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
          )}
        </div>
      )}
    </section>
  )
}
