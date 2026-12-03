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

import { Fragment, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Minus,
  Network,
  Plus,
  RotateCcw,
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
  CTS_SINK_FLAG_LATCH,
  CTS_SINK_FLAG_MACRO_CLK,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  CTS_SINK_FLAG_SKEW_OUTLIER,
  CTS_SINK_FLAG_SLEW_VIOL,
  type CtsClockFamilyTotals,
  type CtsClockSummary,
  type CtsPackStore,
  type CtsSinkRecord,
  type CtsViewState,
  clockColorHex,
  depthColorHex,
  divergingSkewRgb,
  spectrumRgb,
} from './ctsPack'

export type CtsDockTab = 'sinks' | 'tree'
export type CtsPanelTab = 'overview' | 'sinks' | 'tree'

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
}

type SinkFilterKind = 'all' | 'oob' | 'skew_outlier' | 'slew_viol' | 'macro' | 'ff'
type SinkSortKey = 'arrival' | 'skew_abs' | 'skew' | 'slew' | 'depth' | 'label' | 'bound' | 'clock'
type TreeGraphMode = 'hierarchy' | 'latency' | 'levels' | 'hist'

interface LeafSinkBand {
  count: number
  minLat: number
  medLat: number
  maxLat: number
  oobCount: number
  worstSinkIdx: number
}

interface TreeNodeLayout {
  nodeId: number
  parentId: number
  clockId: number
  isClockEntry: boolean
  depth: number
  role: number
  arrivalPs: number
  stageDelayPs: number | null
  slewPs: number
  fanout: number
  sinkCount: number
  xUm: number
  yUm: number
  sx: number
  sy: number
  sinkBand: LeafSinkBand | null
}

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
}: CtsAnalyzerDockProps) {
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDarkTheme = colorTheme === 'dark'
  const hasHierarchy = useMemo(
    () => store.index.clocks.some(c => (store.parentClockIdById.get(c.id) ?? null) !== null),
    [store],
  )
  const [graphMode, setGraphMode] = useState<TreeGraphMode>(() => (hasHierarchy ? 'hierarchy' : 'latency'))
  const [histMetric, setHistMetric] = useState<'latency' | 'skew' | 'depth'>('latency')
  const [graphZoomX, setGraphZoomX] = useState(1)
  const [showSinkBands, setShowSinkBands] = useState(true)
  const [clockQuery, setClockQuery] = useState('')
  const [expandedClocks, setExpandedClocks] = useState<Record<number, boolean>>(() => buildInitialClockExpansion(store))

  // Reset expansion state cleanly when switching to a different pack
  useEffect(() => {
    setExpandedClocks(buildInitialClockExpansion(store))
    setGraphMode(store.index.clocks.some(c => (store.parentClockIdById.get(c.id) ?? null) !== null) ? 'hierarchy' : 'latency')
  }, [store])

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
    const cardW = 164
    const cardH = 38
    const colGap = 30
    const rowGap = 7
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
      leafCursor += 0.35 // subtle visual gap between separate Root Master families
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

    const rawW = padX * 2 + (maxDepth + 1) * cardW + maxDepth * colGap
    const rawH = Math.max(198, padY * 2 + Math.max(1, leafCursor) * (cardH + rowGap))
    const viewW = Math.max(480, rawW)
    return {
      cards,
      edges,
      width: Math.round(viewW * graphZoomX),
      height: Math.round(rawH * graphZoomX),
      viewW,
      viewH: rawH,
    }
  }, [store, orderedClocks, graphZoomX])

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
        const ms = isMacro ? store.macroSinkBySinkIdx.get(i) : undefined
        const lbl = ms ? `${ms.macro_inst}/${ms.pin_name}` : `${(flg & CTS_SINK_FLAG_LATCH) ? 'latch' : 'ff'} #${String(i + 1).padStart(4, '0')}`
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
    matched.sort((a, b) => {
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
      } else {
        va = a
        vb = b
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
  ])

  const selectedSink = useMemo(
    () => (view.selectedSinkIdx !== null ? store.getSinkRecord(view.selectedSinkIdx) : null),
    [store, view.selectedSinkIdx],
  )
  const selectedSinkPath = useMemo(
    () => (view.selectedSinkIdx !== null ? store.getSinkPathToRoot(view.selectedSinkIdx) : []),
    [store, view.selectedSinkIdx],
  )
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

  // ── Clock Tree Latency / Level Graph (Family-Aware across M → G → G) ──
  const treeGraph = useMemo(() => {
    const roots = store.rootsByClockId.get(effectiveClockId) || []
    const nd = store.nodes
    const s = store.sinks
    const empty = {
      nodes: [] as TreeNodeLayout[],
      edges: [] as [TreeNodeLayout, TreeNodeLayout][],
      maxDepth: 1,
      maxLat: 100,
      sinkMinLat: null as number | null,
      sinkMedLat: null as number | null,
      sinkMaxLat: null as number | null,
      width: 520,
      height: 256,
      useLatencyY: false,
      padT: 16,
      usableH: 218,
    }
    if (!roots.length || nd.count === 0) return empty

    const kept = new Set<number>()
    const bfsOrder: number[] = []
    const q = [...roots]
    while (q.length > 0 && bfsOrder.length < 240) {
      const nid = q.shift()!
      if (kept.has(nid)) continue
      const idx = store.nodeIdxById.get(nid)
      if (idx === undefined) continue
      if (!graphClockIds.has(nd.clockId[idx])) continue
      kept.add(nid)
      bfsOrder.push(nid)
      for (const ch of store.childrenByNodeId.get(nid) || []) {
        const chIdx = store.nodeIdxById.get(ch)
        if (chIdx !== undefined && graphClockIds.has(nd.clockId[chIdx])) {
          q.push(ch)
        }
      }
    }

    const sgTarget = skewGroupFilter === 'all' ? -1 : store.index.skew_groups.indexOf(skewGroupFilter)
    const bestSinkByPhys = new Map<number, number>()
    for (let i = 0; i < s.count; i++) {
      if (!graphClockIds.has(s.clockId[i])) continue
      if (sgTarget >= 0 && s.skewGroupId[i] !== sgTarget) continue
      const pid = store.sinkPhysicalId[i]
      const prev = bestSinkByPhys.get(pid)
      if (prev === undefined || store.isBetterSinkRepresentative(i, prev)) {
        bestSinkByPhys.set(pid, i)
      }
    }

    const sinkArrsByParent = new Map<number, { vals: number[]; oob: number; worstIdx: number; worstLat: number }>()
    let gMinSink = Infinity
    let gMaxSink = -Infinity
    const allSinkLats: number[] = []

    for (const i of bestSinkByPhys.values()) {
      const pNid = s.parentNodeId[i]
      const arr = s.arrivalPs[i]
      if (!Number.isFinite(arr)) continue
      if (arr < gMinSink) gMinSink = arr
      if (arr > gMaxSink) gMaxSink = arr
      allSinkLats.push(arr)
      if (!kept.has(pNid)) continue
      let ent = sinkArrsByParent.get(pNid)
      if (!ent) {
        ent = { vals: [], oob: 0, worstIdx: i, worstLat: arr }
        sinkArrsByParent.set(pNid, ent)
      }
      ent.vals.push(arr)
      if ((s.flags[i] & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0) ent.oob++
      if (arr > ent.worstLat) { ent.worstLat = arr; ent.worstIdx = i }
    }

    const sinkBandByNode = new Map<number, LeafSinkBand>()
    for (const [nid, ent] of sinkArrsByParent.entries()) {
      ent.vals.sort((a, b) => a - b)
      sinkBandByNode.set(nid, {
        count: ent.vals.length,
        minLat: ent.vals[0],
        medLat: ent.vals[Math.floor(ent.vals.length / 2)],
        maxLat: ent.vals[ent.vals.length - 1],
        oobCount: ent.oob,
        worstSinkIdx: ent.worstIdx,
      })
    }

    allSinkLats.sort((a, b) => a - b)
    const sinkMinLat = Number.isFinite(gMinSink) ? gMinSink : (activeClockFamily?.minLat ?? activeClock?.min_latency_ps ?? null)
    const sinkMaxLat = Number.isFinite(gMaxSink) ? gMaxSink : (activeClockFamily?.maxLat ?? activeClock?.max_latency_ps ?? null)
    const sinkMedLat = allSinkLats.length
      ? allSinkLats[Math.floor(allSinkLats.length / 2)]
      : (activeClock?.median_latency_ps ?? null)

    const xSlot = new Map<number, number>()
    let leafCursor = 0
    const placeX = (nid: number): number => {
      const kids = (store.childrenByNodeId.get(nid) || []).filter(k => kept.has(k))
      if (!kids.length) {
        const pos = leafCursor++
        xSlot.set(nid, pos)
        return pos
      }
      let sum = 0
      for (const k of kids) sum += placeX(k)
      const mid = sum / kids.length
      xSlot.set(nid, mid)
      return mid
    }
    for (const r of roots) {
      if (kept.has(r)) placeX(r)
    }

    let maxDepth = 1
    let maxLat = sinkMaxLat !== null ? sinkMaxLat * 1.04 : 1
    let hasTiming = sinkMaxLat !== null
    for (const nid of bfsOrder) {
      const idx = store.nodeIdxById.get(nid)
      if (idx === undefined) continue
      if (nd.depth[idx] > maxDepth) maxDepth = nd.depth[idx]
      const arr = nd.arrivalPs[idx]
      if (Number.isFinite(arr) && arr > maxLat) {
        maxLat = arr * 1.05
        hasTiming = true
      }
    }
    const displayMaxDepth = Math.max(maxDepth + (showSinkBands ? 1 : 0), 1)
    const useLatencyY = graphMode === 'latency' && hasTiming
    const padL = 54
    const padR = 64
    const padT = 16
    const padB = 22
    const baseWidth = Math.max(480, leafCursor * 22 + padL + padR)
    const width = Math.round(baseWidth * graphZoomX)
    const height = 256
    const usableW = Math.max(120, width - padL - padR)
    const usableH = height - padT - padB

    const byId = new Map<number, TreeNodeLayout>()
    const laidOut: TreeNodeLayout[] = []
    const denomX = Math.max(1, leafCursor - 1)

    for (const nid of bfsOrder) {
      const idx = store.nodeIdxById.get(nid)
      if (idx === undefined) continue
      const dep = nd.depth[idx]
      const arr = nd.arrivalPs[idx]
      const pid = nd.parentId[idx]
      const cid = nd.clockId[idx]
      const pIdx = pid >= 0 ? store.nodeIdxById.get(pid) : undefined
      const pArr = pIdx !== undefined ? nd.arrivalPs[pIdx] : NaN
      const isClockEntry = pIdx !== undefined && nd.clockId[pIdx] !== cid
      const stageDelayPs = Number.isFinite(arr) && Number.isFinite(pArr) ? Number((arr - pArr).toFixed(1)) : null
      const sx = padL + (leafCursor <= 1 ? usableW * 0.5 : ((xSlot.get(nid) || 0) / denomX) * usableW)
      const sy = useLatencyY
        ? padT + (Math.max(0, Number.isFinite(arr) ? arr : 0) / Math.max(1, maxLat)) * usableH
        : padT + (dep / displayMaxDepth) * usableH
      const item: TreeNodeLayout = {
        nodeId: nid,
        parentId: pid,
        clockId: cid,
        isClockEntry,
        depth: dep,
        role: nd.role[idx],
        arrivalPs: arr,
        stageDelayPs,
        slewPs: nd.slewPs[idx],
        fanout: nd.fanout[idx],
        sinkCount: nd.sinkCount[idx],
        xUm: nd.xUm[idx],
        yUm: nd.yUm[idx],
        sx,
        sy,
        sinkBand: sinkBandByNode.get(nid) || null,
      }
      byId.set(nid, item)
      laidOut.push(item)
    }

    const edges: [TreeNodeLayout, TreeNodeLayout][] = []
    for (const item of laidOut) {
      const p = byId.get(item.parentId)
      if (p) edges.push([p, item])
    }
    return {
      nodes: laidOut,
      edges,
      maxDepth: displayMaxDepth,
      maxLat,
      sinkMinLat,
      sinkMedLat,
      sinkMaxLat,
      width,
      height,
      useLatencyY,
      padT,
      usableH,
    }
  }, [store, effectiveClockId, graphClockIds, activeClock, activeClockFamily, graphMode, graphZoomX, showSinkBands, skewGroupFilter])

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

  const nodeColor = (n: TreeNodeLayout): string => {
    if (view.colorBy === 'latency' && Number.isFinite(n.arrivalPs)) {
      return rgbCss(spectrumRgb(n.arrivalPs / Math.max(1, treeGraph.maxLat), isDarkTheme))
    }
    if (view.colorBy === 'clock') return clockColorHex(store.getPrimaryClockId(n.clockId), isDarkTheme)
    return depthColorHex(n.depth, isDarkTheme)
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
          color: depthColorHex(dep, isDarkTheme),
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
        color: depthColorHex(dep, isDarkTheme),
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
  }, [store, activeClock, graphClockIds, histMetric, view.selectedDepth, view.latencyRangePs, view.skewRangePs, isDarkTheme])

  const maxHistCount = Math.max(1, ...histData.map(b => b.count))

  const sortArrow = (k: SinkSortKey) => (
    sortKey === k
      ? (sortDir === 'desc' ? <ArrowDown size={10} aria-hidden="true" /> : <ArrowUp size={10} aria-hidden="true" />)
      : null
  )

  const latToY = (ps: number) => treeGraph.padT + (Math.max(0, ps) / Math.max(1, treeGraph.maxLat)) * treeGraph.usableH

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
      className={`fp-cts-panel is-${dockTab}`}
      aria-label={dockTab === 'sinks' ? 'Sink Pins 탐색 패널' : 'Clock Tree 분석 패널'}
    >
      <div className="fp-cts-panel-head">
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
              const tag = item.isGenerated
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
                  placeholder="Sink / Macro / Clock / L6 검색…"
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
                      title={`${row.label} · ${row.clockName} · ${row.skewGroupName} · Bound: ${row.boundName} · (${row.xUm}, ${row.yUm}) µm`}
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
                        <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(row.depth, isDarkTheme), color: depthColorHex(row.depth, isDarkTheme) }}>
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
                        <em className={`fp-cts-mg-badge ${store.isClockGenerated(ck.id) ? 'is-g' : 'is-m'}`}>
                          {store.isClockGenerated(ck.id) ? 'G' : 'M'}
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
                <div className="fp-cts-coord-cell" title={`(${selectedSink.xUm}, ${selectedSink.yUm}) µm`}><span>좌표</span><strong>({selectedSink.xUm}, {selectedSink.yUm})</strong></div>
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
                      return (
                        <tr
                          key={`${st.kind}-${st.idLabel}-${idx}`}
                          className={st.kind === 'sink' ? 'is-sink-stage' : undefined}
                          onClick={() => onFocusNodeInLayout?.(st.xUm, st.yUm)}
                          title={`클릭 시 (${st.xUm.toFixed(1)}, ${st.yUm.toFixed(1)}) µm 로 이동`}
                        >
                          <td className="is-mono">
                            <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(st.depth, isDarkTheme), color: depthColorHex(st.depth, isDarkTheme) }}>L{st.depth}</span>{' '}
                            {st.idLabel}
                            {clkChanged && (
                              <span
                                className="fp-cts-gen-tag"
                                style={{
                                  borderColor: clockColorHex(store.getPrimaryClockId(stageClkId), isDarkTheme),
                                  color: clockColorHex(store.getPrimaryClockId(stageClkId), isDarkTheme),
                                }}
                              >
                                {store.clockNameById.get(stageClkId)}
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
        <div className="fp-cts-panel-tree">
          {/* Top Card: Domain Tree (M -> G -> G) / Latency Graph / Level Graph / Histogram */}
          <div className="fp-cts-graph-card">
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
                  <div className="fp-cts-zoom-mini" role="group" aria-label="그래프 가로 확대">
                    <button type="button" aria-label="그래프 축소" onClick={() => setGraphZoomX(z => Math.max(0.75, Number((z - 0.25).toFixed(2))))}><Minus size={11} /></button>
                    <span>{Math.round(graphZoomX * 100)}%</span>
                    <button type="button" aria-label="그래프 확대" onClick={() => setGraphZoomX(z => Math.min(2.5, Number((z + 0.25).toFixed(2))))}><Plus size={11} /></button>
                  </div>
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
                  <span className="fp-cts-graph-hint">클릭 → 클럭 도면 필터 · 더블클릭 → Latency Graph</span>
                )
              ) : hoveredInfo ? (
                <>
                  <span className="fp-cts-node-readout">
                    <b>N#{hoveredInfo.nodeId} · {CTS_ROLE_LABELS[hoveredInfo.role] || 'Cell'}</b> · {store.clockNameById.get(hoveredInfo.clockId)} · L{hoveredInfo.depth}
                    {Number.isFinite(hoveredInfo.arrivalPs) ? ` · ${hoveredInfo.arrivalPs.toFixed(1)}ps` : ''}
                    {hoveredInfo.stageDelayPs !== null ? ` (+${hoveredInfo.stageDelayPs})` : ''}
                    {` · Sink ${hoveredInfo.sinkCount.toLocaleString()}`}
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
              ) : (
                <span className="fp-cts-graph-hint">
                  {graphMode === 'hist'
                    ? '막대 클릭 → 해당 구간 Sink 도면 필터'
                    : '노드 클릭 → 서브트리 강조 · Sink 막대 클릭 → 최악 Sink 추적'}
                </span>
              )}
            </div>

            {graphMode === 'hierarchy' ? (
              <div className="fp-cts-tree-scroll fp-cts-domain-scroll is-sidebar">
                <svg
                  width={domainTreeGraph.width}
                  height={domainTreeGraph.height}
                  viewBox={`0 0 ${domainTreeGraph.viewW} ${domainTreeGraph.viewH}`}
                  className="fp-cts-domain-svg"
                >
                  <defs>
                    <marker id="fp-cts-dom-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto">
                      <path d="M 0 1 L 7 4 L 0 7 z" fill="#94a3b8" />
                    </marker>
                  </defs>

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
                            <rect x={-16} y={-7.5} width={32} height={15} rx={4} className="fp-cts-dom-edge-bg" />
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
                        onClick={() => selectClockId(isSel ? null : ck.id)}
                        onDoubleClick={() => {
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
                          rx={6}
                          className="fp-cts-dom-rect"
                          stroke={isSel ? col : undefined}
                          strokeWidth={isSel ? 2 : 1}
                        />
                        <rect x={0} y={0} width={4} height={card.h} rx={2} fill={col} />
                        <rect
                          x={9}
                          y={6}
                          width={15}
                          height={12}
                          rx={3}
                          className={`fp-cts-dom-badge-bg ${card.isGenerated ? 'is-g' : 'is-m'}`}
                        />
                        <text
                          x={16.5}
                          y={15}
                          textAnchor="middle"
                          className={`fp-cts-dom-badge ${card.isGenerated ? 'is-g' : 'is-m'}`}
                        >
                          {card.isGenerated ? 'G' : 'M'}
                        </text>
                        <text x={28} y={15.5} className="fp-cts-dom-name">
                          {truncateText(ck.name, ck.period_ns ? 13 : 17)}
                        </text>
                        {ck.period_ns && (
                          <text x={card.w - 6} y={15} textAnchor="end" className="fp-cts-dom-period">
                            {ck.period_ns}ns
                          </text>
                        )}
                        <text x={10} y={31} className="fp-cts-dom-meta">
                          {`${sinksNum.toLocaleString()}s${skewVal !== null ? ` · ${Math.round(skewVal)}ps` : ''}`}
                        </text>
                        {oobVal > 0 && (
                          <g transform={`translate(${card.w - 42}, 21)`}>
                            <rect x={0} y={0} width={36} height={13} rx={3} className="fp-cts-dom-oob-bg" />
                            <text x={18} y={9.5} textAnchor="middle" className="fp-cts-dom-oob">
                              이탈 {oobVal}
                            </text>
                          </g>
                        )}
                      </g>
                    )
                  })}
                </svg>
              </div>
            ) : graphMode === 'hist' ? (
              histData.length === 0 ? (
                <div className="fp-cts-empty-hist">
                  {histMetric === 'depth' ? 'Depth 데이터가 없습니다.' : 'Timing(ps) 데이터 없음 — EDA CTS 덤프 연동 시 표시됩니다.'}
                </div>
              ) : (
                <div className="fp-cts-hist-wrap is-sidebar">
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
              <div className="fp-cts-tree-scroll is-sidebar">
                <svg width={treeGraph.width} height={treeGraph.height} viewBox={`0 0 ${treeGraph.width} ${treeGraph.height}`} className="fp-cts-tree-svg">
                  {/* Horizontal Y-axis guides (Arrival Latency ps OR Logic Levels) */}
                  {Array.from({ length: treeGraph.useLatencyY ? 5 : treeGraph.maxDepth + 1 }, (_, i) => {
                    const denom = treeGraph.useLatencyY ? 4 : Math.max(1, treeGraph.maxDepth)
                    const y = treeGraph.padT + (i / denom) * treeGraph.usableH
                    const label = treeGraph.useLatencyY
                      ? `${Math.round((i / denom) * treeGraph.maxLat)}ps`
                      : (showSinkBands && i === treeGraph.maxDepth ? 'Sinks' : `L${i}`)
                    return (
                      <g key={i}>
                        <line x1={48} y1={y} x2={treeGraph.width - 58} y2={y} className="fp-cts-axis-line" />
                        <text x={44} y={y + 3.5} textAnchor="end" className="fp-cts-axis-lbl">{label}</text>
                      </g>
                    )
                  })}

                  {/* Global Skew Window Band (Min ~ Median ~ Max Sink Arrival) */}
                  {treeGraph.useLatencyY && treeGraph.sinkMinLat !== null && treeGraph.sinkMaxLat !== null && (
                    <g pointerEvents="none">
                      <rect
                        x={48}
                        y={latToY(treeGraph.sinkMinLat)}
                        width={Math.max(20, treeGraph.width - 106)}
                        height={Math.max(2, latToY(treeGraph.sinkMaxLat) - latToY(treeGraph.sinkMinLat))}
                        fill={isDarkTheme ? '#60a5fa' : '#2563eb'}
                        fillOpacity={isDarkTheme ? 0.11 : 0.07}
                      />
                      <line
                        x1={48}
                        y1={latToY(treeGraph.sinkMinLat)}
                        x2={treeGraph.width - 58}
                        y2={latToY(treeGraph.sinkMinLat)}
                        stroke={isDarkTheme ? '#60a5fa' : '#2563eb'}
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        opacity={0.75}
                      />
                      {treeGraph.sinkMedLat !== null && (
                        <line
                          x1={48}
                          y1={latToY(treeGraph.sinkMedLat)}
                          x2={treeGraph.width - 58}
                          y2={latToY(treeGraph.sinkMedLat)}
                          stroke={isDarkTheme ? '#4ade80' : '#16a34a'}
                          strokeWidth={1.1}
                          strokeDasharray="2 2"
                          opacity={0.8}
                        />
                      )}
                      <line
                        x1={48}
                        y1={latToY(treeGraph.sinkMaxLat)}
                        x2={treeGraph.width - 58}
                        y2={latToY(treeGraph.sinkMaxLat)}
                        stroke={isDarkTheme ? '#f87171' : '#dc2626'}
                        strokeWidth={1}
                        strokeDasharray="3 3"
                        opacity={0.78}
                      />
                      <text x={treeGraph.width - 54} y={latToY(treeGraph.sinkMinLat) + 3} className="fp-cts-skew-lbl is-early">
                        Min {Math.round(treeGraph.sinkMinLat)}
                      </text>
                      <text x={treeGraph.width - 54} y={latToY(treeGraph.sinkMaxLat) + 3} className="fp-cts-skew-lbl is-late">
                        Max {Math.round(treeGraph.sinkMaxLat)}
                      </text>
                    </g>
                  )}

                  {/* Edges */}
                  {treeGraph.edges.map(([p, c]) => {
                    const inSel = subtreeSet ? (subtreeSet.has(c.nodeId) || (ancestorSet?.has(p.nodeId) && ancestorSet?.has(c.nodeId))) : true
                    const midY = (p.sy + c.sy) * 0.5
                    const crossClk = p.clockId !== c.clockId
                    return (
                      <path
                        key={`${p.nodeId}-${c.nodeId}`}
                        d={`M ${p.sx} ${p.sy} C ${p.sx} ${midY}, ${c.sx} ${midY}, ${c.sx} ${c.sy}`}
                        fill="none"
                        stroke={crossClk ? clockColorHex(store.getPrimaryClockId(c.clockId), isDarkTheme) : nodeColor(c)}
                        strokeWidth={inSel ? (crossClk ? 2 : 1.5) : 1}
                        strokeDasharray={crossClk ? '4 2' : undefined}
                        opacity={inSel ? 0.88 : 0.16}
                      />
                    )
                  })}

                  {/* Per-leaf Sink Endpoint Latency Whiskers & Spread Bars */}
                  {showSinkBands && treeGraph.nodes.map(n => {
                    const sb = n.sinkBand
                    if (!sb) return null
                    const inFocus = !subtreeSet || subtreeSet.has(n.nodeId)
                    const yMin = treeGraph.useLatencyY ? latToY(sb.minLat) : treeGraph.padT + treeGraph.usableH - 8
                    const yMed = treeGraph.useLatencyY ? latToY(sb.medLat) : treeGraph.padT + treeGraph.usableH - 4
                    const yMax = treeGraph.useLatencyY ? latToY(sb.maxLat) : treeGraph.padT + treeGraph.usableH
                    const barCol = sb.oobCount > 0 ? (isDarkTheme ? '#f87171' : '#dc2626') : nodeColor(n)
                    return (
                      <g
                        key={`sb-${n.nodeId}`}
                        className="fp-cts-node"
                        opacity={inFocus ? 0.92 : 0.15}
                        onClick={() => {
                          selectSink(sb.worstSinkIdx, true)
                          onDockTabChange('sinks')
                        }}
                      >
                        <title>
                          {`Leaf N#${n.nodeId} (${store.clockNameById.get(n.clockId)}) 하위 ${sb.count} sinks · ${sb.minLat.toFixed(1)}~${sb.maxLat.toFixed(1)} ps (중앙 ${sb.medLat.toFixed(1)} ps)${sb.oobCount > 0 ? ` · 이탈 ${sb.oobCount}` : ''} — 클릭하여 최악 Sink 경로 추적`}
                        </title>
                        <line x1={n.sx} y1={n.sy} x2={n.sx} y2={yMin} stroke={barCol} strokeWidth={1} strokeDasharray="2 2" opacity={0.55} />
                        <rect
                          x={n.sx - 4}
                          y={Math.min(yMin, yMax)}
                          width={8}
                          height={Math.max(4, Math.abs(yMax - yMin))}
                          rx={1.5}
                          fill={barCol}
                          fillOpacity={0.22}
                          stroke={barCol}
                          strokeWidth={1.25}
                        />
                        <line x1={n.sx - 4.5} y1={yMed} x2={n.sx + 4.5} y2={yMed} stroke={barCol} strokeWidth={1.6} />
                      </g>
                    )
                  })}

                  {/* Clock Tree Cell Nodes + Generated Clock Boundary Tags */}
                  {treeGraph.nodes.map(n => {
                    const col = nodeColor(n)
                    const isSelected = view.selectedNodeId === n.nodeId
                    const isHovered = hoveredNodeId === n.nodeId
                    const inFocus = !subtreeSet || subtreeSet.has(n.nodeId) || ancestorSet?.has(n.nodeId)
                    const r = n.role === CTS_ROLE_ROOT ? 6 : n.role === CTS_ROLE_ICG ? 5 : 4
                    const genName = n.isClockEntry ? (store.clockNameById.get(n.clockId) || '') : ''
                    return (
                      <g
                        key={n.nodeId}
                        transform={`translate(${n.sx}, ${n.sy})`}
                        className="fp-cts-node"
                        opacity={inFocus ? 1 : 0.22}
                        onMouseEnter={() => onHoverNode(n.nodeId)}
                        onMouseLeave={() => onHoverNode(null)}
                        onClick={() => {
                          const nextSel = isSelected ? null : n.nodeId
                          onViewChange({ ...view, selectedNodeId: nextSel, selectedSinkIdx: null })
                          if (nextSel !== null) onFocusNodeInLayout?.(n.xUm, n.yUm)
                        }}
                      >
                        {(isSelected || isHovered) && <circle r={r + 4} fill="none" stroke="currentColor" strokeWidth={1.8} className="fp-cts-node-ring" />}
                        {n.role === CTS_ROLE_ROOT ? (
                          <polygon points={`0,${-r} ${r},0 0,${r} ${-r},0`} fill={col} stroke="var(--fp-cts-node-stroke)" strokeWidth={1.1} />
                        ) : n.role === CTS_ROLE_ICG ? (
                          <polygon points={`${-r},0 ${-r * 0.5},${-r * 0.86} ${r * 0.5},${-r * 0.86} ${r},0 ${r * 0.5},${r * 0.86} ${-r * 0.5},${r * 0.86}`} fill={col} stroke="var(--fp-cts-node-stroke)" strokeWidth={0.9} />
                        ) : (n.role === CTS_ROLE_MUX || n.role === CTS_ROLE_DIV) ? (
                          <rect x={-r * 0.85} y={-r * 0.85} width={r * 1.7} height={r * 1.7} rx={1.5} fill={col} stroke="var(--fp-cts-node-stroke)" strokeWidth={0.9} />
                        ) : (n.role === CTS_ROLE_BUF || n.role === CTS_ROLE_INV) ? (
                          <polygon points={`${-r * 0.85},${-r * 0.85} ${r},0 ${-r * 0.85},${r * 0.85}`} fill={col} stroke="var(--fp-cts-node-stroke)" strokeWidth={0.8} />
                        ) : (
                          <circle r={r} fill={col} stroke="var(--fp-cts-node-stroke)" strokeWidth={0.8} />
                        )}
                        {genName && (
                          <text
                            x={r + 4}
                            y={3}
                            className="fp-cts-gen-node-lbl"
                            fill={clockColorHex(store.getPrimaryClockId(n.clockId), isDarkTheme)}
                          >
                            {truncateText(genName, 14)}
                          </text>
                        )}
                      </g>
                    )
                  })}
                </svg>
              </div>
            )}
          </div>

          {/* Bottom Card: Recursive Collapsible Clock Tree Analysis Table (M → G → G → SG) */}
          <div className="fp-cts-cta-card">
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
                    const multiParentLabel = parentIds.length > 1
                      ? ` · MUX 공유 부모(${parentIds.map(pid => store.clockNameById.get(pid) || `clk_${pid}`).join(', ')})`
                      : ''

                    return (
                      <Fragment key={`clk-node-${ck.id}`}>
                        <tr
                          className={`${isClkActive ? 'is-selected' : inActiveFam ? 'is-in-family' : ''}`}
                          onClick={() => selectClockId(ck.id)}
                          title={hasDagKids
                            ? `${ck.name}${multiParentLabel} · 직접 ${family.directSinks.toLocaleString()} / 하위 ${family.descendantCount}개 포함 고유 ${family.familySinks.toLocaleString()} sinks`
                            : `${ck.name}${multiParentLabel} · 고유 ${family.directSinks.toLocaleString()} sinks`}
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
                            <em className={`fp-cts-mg-badge ${isGenerated ? 'is-g' : 'is-m'}`}>{isGenerated ? 'G' : 'M'}</em>
                            <i className="fp-cts-dot" style={{ background: clockColorHex(ck.id, isDarkTheme) }} aria-hidden="true" />
                            <b className="fp-cts-clk-lbl">{ck.name}</b>
                            {ck.gen_rule && <span className="fp-cts-rule-tag">{ck.gen_rule}</span>}
                            {parentIds.length > 1 && <span className="fp-cts-rule-tag" title={multiParentLabel.slice(3)}>MUX×{parentIds.length}</span>}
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
        </div>
      )}
    </section>
  )
}
