/**
 * Derived data model, SoA sink scan/sort, domain & horizontal latency tree projection,
 * family-aware histogram, and zoom/pan viewport state for `CtsAnalyzerDock`.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { clamp } from '@/lib/math'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import {
  CTS_NO_BOUND,
  CTS_NO_SKEW_GROUP,
  CTS_SINK_FLAG_MACRO_CLK,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  CTS_SINK_FLAG_SKEW_OUTLIER,
  CTS_SINK_FLAG_SLEW_VIOL,
  branchColorHex,
  clockColorHex,
  depthColorHex,
  divergingSkewRgb,
  spectrumRgb,
  type CtsClockFamilyTotals,
  type CtsClockSummary,
  type CtsPackStore,
  type CtsSinkRecord,
  type CtsViewState,
} from '../ctsPack'
import {
  DEFAULT_CTS_TREE_LEAF_BUDGET,
  MAX_CTS_TREE_NODES,
  buildHorizontalCtsTreeLayout,
  computeNiceLatencyTicks,
  computeTreeMidpointYSlots,
  formatLatencyTick,
  type HorizontalTreeNode,
} from '../ctsTreeLayout'
import type { CellPackStore } from '../cellPack'
import type { CellNamePackStore } from '../cellNamePack'
import { resolveLegacyCtsSinkNames, useCtsFallbackSinkNameVersion } from '../ctsLegacySinkNames'
import { useTranslation } from 'react-i18next'

export type CtsDockTab = 'sinks' | 'tree'
export type CtsPanelTab = 'overview' | 'sinks' | 'tree'
export type CtsTreeGraphMode = 'hierarchy' | 'latency' | 'levels' | 'hist'
export type SinkFilterKind = 'all' | 'oob' | 'skew_outlier' | 'slew_viol' | 'macro' | 'ff'
export type SinkSortKey = 'arrival' | 'skew_abs' | 'skew' | 'slew' | 'depth' | 'label' | 'bound' | 'clock'

export interface GraphCamera {
  zoom: number
  panX: number
  panY: number
}

export const TREE_RULER_H = 24
export const TREE_MIN_ZOOM = 0.5
export const TREE_MAX_ZOOM = 100
export const DOMAIN_MAX_ZOOM = 40

export interface SkewGroupRowStat {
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

export interface OrderedClockItem {
  clock: CtsClockSummary
  depth: number
  isGenerated: boolean
  childIds: number[]
  family: CtsClockFamilyTotals
  selectPrefix: string
}

export interface DomainCardLayout {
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

export interface DomainTreeGraphData {
  cards: DomainCardLayout[]
  edges: [DomainCardLayout, DomainCardLayout][]
  viewW: number
  viewH: number
}

export interface DomainFitTransform {
  vpW: number
  vpH: number
  fitScale: number
  offX: number
  offY: number
}

export interface TreeProjectionData {
  vpW: number
  vpH: number
  plotH: number
  effPitch: number
  rScale: number
  barH: number
  valToX: (val: number) => number
  slotToY: (slot: number) => number
  ticks: { val: number; x: number; label: string }[]
}

export interface SinkTableModelData {
  totalInView: number
  matchedCount: number
  rows: CtsSinkRecord[]
  counts: { oob: number; skewOut: number; slewViol: number; macro: number; ff: number }
  minLat: number | null
  maxLat: number | null
  maxSlew: number | null
  worstLatIdx: number | null
  worstSkewIdx: number | null
  firstOobIdx: number | null
}

export interface CtsHistBin {
  label: string
  count: number
  color: string
  lo: number
  hi: number
  active: boolean
}

export interface CtsHeaderStat {
  label: string
  sub: string
  minDepth: number
  maxDepth: number
  minLat: number | null
  maxLat: number | null
  skew: number | null
  oob: number
}

function rgbCss(rgb: [number, number, number]): string {
  return `rgb(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)})`
}

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`
}

function buildInitialClockExpansion(store: CtsPackStore): Record<number, boolean> {
  const init: Record<number, boolean> = {}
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

export interface UseCtsAnalyzerModelParams {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  dockTab: CtsDockTab
  hoveredNodeId: number | null
  onFocusNodeInLayout?: (xUm: number, yUm: number) => void
  isPaneMode: boolean
  initialGraphMode?: CtsTreeGraphMode
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
}

export function useCtsAnalyzerModel({
  store,
  view,
  onViewChange,
  dockTab,
  hoveredNodeId,
  onFocusNodeInLayout,
  isPaneMode,
  initialGraphMode,
  cellPackStore,
  cellNamePackStore,
}: UseCtsAnalyzerModelParams) {
  const { t } = useTranslation()
  const fallbackNameVer = useCtsFallbackSinkNameVersion(store)
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDarkTheme = colorTheme === 'dark'
  const hasHierarchy = useMemo(
    () => store.index.clocks.some(c => (store.parentClockIdById.get(c.id) ?? null) !== null),
    [store],
  )
  const [graphMode, setGraphMode] = useState<CtsTreeGraphMode>(() => {
    if (initialGraphMode) return initialGraphMode
    return isPaneMode ? 'latency' : (hasHierarchy ? 'hierarchy' : 'latency')
  })
  const [showPaneClockTable, setShowPaneClockTable] = useState(false)
  const [histMetric, setHistMetric] = useState<'latency' | 'skew' | 'depth'>('latency')
  const [graphCam, setGraphCam] = useState<GraphCamera>({ zoom: 1, panX: 0, panY: 0 })
  const [isGraphExpanded, setIsGraphExpanded] = useState(false)
  const [isPanningGraph, setIsPanningGraph] = useState(false)
  const [graphViewport, setGraphViewport] = useState<{ w: number; h: number }>({
    w: isPaneMode ? 760 : 420,
    h: isPaneMode ? 480 : 312,
  })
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
  const domainTreeGraph = useMemo<DomainTreeGraphData>(() => {
    const cardW = 152
    const cardH = 34
    const colGap = 24
    const rowGap = 6
    const padX = 10
    const padY = 10

    const { ySlotById, leafCursor } = computeTreeMidpointYSlots({
      roots: store.rootClockIds,
      allNodeIds: store.index.clocks.map(ck => ck.id),
      getChildren: cid => store.primaryChildClockIdsById.get(cid),
      rootGap: 0.3,
    })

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
    return { cards, edges, viewW, viewH }
  }, [store, orderedClocks])

  // ── Sink Pins Window: fast SoA scan + sort + KPI summary (Family-Aware) ──
  const sinkTableModel = useMemo<SinkTableModelData>(() => {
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

  const toggleSort = useCallback((key: SinkSortKey) => {
    setSortKey(prevKey => {
      if (prevKey === key) {
        setSortDir(d => (d === 'desc' ? 'asc' : 'desc'))
        return prevKey
      }
      setSortDir(key === 'label' || key === 'clock' ? 'asc' : 'desc')
      return key
    })
  }, [])

  const selectSink = useCallback((sinkIdx: number, focus = true) => {
    const rec = store.getSinkRecord(sinkIdx)
    if (!rec) return
    onViewChange({ ...view, enabled: true, showSinks: true, selectedSinkIdx: sinkIdx })
    if (focus) onFocusNodeInLayout?.(rec.xUm, rec.yUm)
  }, [store, onViewChange, view, onFocusNodeInLayout])

  const selectClockId = useCallback((nextId: number | null) => {
    setSkewGroupFilter('all')
    onViewChange({
      ...view,
      clockId: nextId,
      selectedNodeId: null,
      selectedSinkIdx: null,
      latencyRangePs: null,
      skewRangePs: null,
    })
  }, [onViewChange, view])

  const resetAllFilters = useCallback(() => {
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
  }, [onViewChange, view])

  const expandAllClocks = useCallback(() => {
    const next: Record<number, boolean> = {}
    for (const ck of store.index.clocks) {
      if ((store.primaryChildClockIdsById.get(ck.id)?.length ?? 0) > 0) next[ck.id] = true
    }
    setExpandedClocks(next)
  }, [store])

  const collapseAllClocks = useCallback(() => {
    setExpandedClocks({})
  }, [])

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

  useEffect(() => {
    setGraphCam({ zoom: 1, panX: 0, panY: 0 })
  }, [store, effectiveClockId, includeDerived, skewGroupFilter, graphMode])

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
      const factor = clamp(Math.exp(-e.deltaY * 0.0018), 0.74, 1.36)
      setGraphCam(prev => {
        const nextZoom = clamp(Number((prev.zoom * factor).toFixed(4)), TREE_MIN_ZOOM, maxZ)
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
        const nextZoom = clamp(Number((prev.zoom * factor).toFixed(4)), TREE_MIN_ZOOM, maxZ)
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

  const handleGraphPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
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
  }, [graphCam.panX, graphCam.panY])

  const handleGraphPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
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
  }, [])

  const handleGraphPointerEnd = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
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
  }, [])

  const treeProjection = useMemo<TreeProjectionData>(() => {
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
    const minReadablePitch = isPaneMode ? 4.4 : 4.2
    const fitStep = lc <= 1 ? 0 : baseUsableH / (lc - 1)
    const baseYStep = lc <= 1 ? 0 : Math.max(minReadablePitch, Math.min(naturalPitch, fitStep))
    const totalBaseH = lc <= 1 ? 0 : (lc - 1) * baseYStep
    const yOrigin = totalBaseH <= baseUsableH
      ? padT + (baseUsableH - totalBaseH) * 0.5
      : padT
    const effPitch = baseYStep > 0 ? baseYStep * graphCam.zoom : 14
    const rScale = clamp(effPitch / 9.2, 0.62, 1.22)
    const barH = clamp(effPitch * 0.54, 3.0, 7.6)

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
      const desired = clamp(Math.floor(vpW / 68), 3, 9)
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

    return { vpW, vpH, plotH, effPitch, rScale, barH, valToX, slotToY, ticks }
  }, [graphViewport, graphCam, treeGraph, showSinkBands, isPaneMode])

  const domainFitTransform = useMemo<DomainFitTransform>(() => {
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

  const nodeColor = useCallback((n: HorizontalTreeNode): string => {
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
  }, [groupColoring, store, isDarkTheme, view.colorBy, treeGraph.axisMax, treeGraph.axisMin, treeGraph.useLatencyX, treeGraph.sinkMaxLat, treeDepthRange])

  const histData = useMemo<CtsHistBin[]>(() => {
    if (!activeClock) return []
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
      const bi = clamp(Math.floor((v - loV) / bw), 0, bins - 1)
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

  const headerStat = useMemo<CtsHeaderStat | null>(() => {
    if (view.clockId === null) {
      return {
        label: t('전체 {{clockCount}} clocks', { clockCount: store.index.clocks.length }),
        sub: hasHierarchy ? `M ${masterCount} · G ${generatedCount}` : '',
        minDepth: 0,
        maxDepth: store.index.totals.max_depth,
        minLat: null,
        maxLat: null,
        skew: store.index.totals.global_worst_skew_ps,
        oob: store.uniqueOobSinkCount,
      }
    }
    if (!activeClock) return null
    const useFam = includeDerived && activeClockFamily && activeClockFamily.descendantCount > 0
    return {
      label: activeClock.name,
      sub: useFam ? t('+하위 {{descendantCount}} gen', { descendantCount: activeClockFamily!.descendantCount }) : (activeClock.gen_rule || ''),
      minDepth: useFam ? activeClockFamily!.minDepth : activeClock.min_depth,
      maxDepth: useFam ? activeClockFamily!.maxDepth : activeClock.max_depth,
      minLat: useFam ? activeClockFamily!.minLat : activeClock.min_latency_ps,
      maxLat: useFam ? activeClockFamily!.maxLat : activeClock.max_latency_ps,
      skew: useFam ? activeClockFamily!.globalSkew : activeClock.global_skew_ps,
      oob: useFam ? activeClockFamily!.familyOob : (activeClockFamily ? activeClockFamily.directOob : activeClock.out_of_bound_sinks),
    }
  }, [store, view.clockId, activeClock, activeClockFamily, includeDerived, hasHierarchy, masterCount, generatedCount, t])

  return {
    isDarkTheme,
    hasHierarchy,
    graphMode,
    setGraphMode,
    showPaneClockTable,
    setShowPaneClockTable,
    histMetric,
    setHistMetric,
    graphCam,
    isGraphExpanded,
    setIsGraphExpanded,
    isPanningGraph,
    graphBoxRef,
    didPanRef,
    svgClipId,
    showSinkBands,
    setShowSinkBands,
    clockQuery,
    setClockQuery,
    expandedClocks,
    setExpandedClocks,
    sinkFilter,
    setSinkFilter,
    skewGroupFilter,
    setSkewGroupFilter,
    sinkQuery,
    setSinkQuery,
    sortKey,
    sortDir,
    setRowLimit,
    includeDerived,
    activeClockIds,
    activeClock,
    activeClockFamily,
    effectiveClockId,
    graphClockIds,
    ancestorSet,
    subtreeSet,
    orderedClocks,
    masterCount,
    generatedCount,
    skewGroupsByClockId,
    visibleClockTreeRows,
    domainTreeGraph,
    domainFitTransform,
    sinkTableModel,
    selectedSink,
    selectedSinkPath,
    selectedSinkClockChain,
    toggleSort,
    selectSink,
    selectClockId,
    resetAllFilters,
    expandAllClocks,
    collapseAllClocks,
    treeGraph,
    treeProjection,
    maxGraphZoom,
    resetGraphView,
    zoomGraphByCenter,
    handleGraphPointerDown,
    handleGraphPointerMove,
    handleGraphPointerEnd,
    hoveredInfo,
    hasFilters,
    sinkDepthRange,
    treeDepthRange,
    nodeColor,
    histData,
    maxHistCount,
    headerStat,
  }
}
