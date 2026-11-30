/**
 * Collapsible Fusion-Compiler-style Clock Tree Analysis Dock.
 *
 * Tab 1 (Default): **Sink Pins Window** (`Clock Tree Object List` / `Sink Pins` browser)
 *   - Filterable, sortable table of ALL sink pins (FF / Latch / Hard Macro CLK) with real attributes:
 *     Sink Pin, Type, Clock, Skew Group, Level(Depth), Arrival(ps), Skew(ps), Slew(ps),
 *     Floorplan Bound (정상/이탈), Driver Node, and (X, Y) coordinates.
 *   - Right-hand Selected Sink Path Inspector: full `Root → L1 → ... → Leaf Driver → Sink`
 *     stage-by-stage delay breakdown + instant bidirectional Layout Cross-Probing!
 *
 * Tab 2: **Tree · Histogram**
 *   - Interactive Clock Tree Schematic Graph (Y-axis: Latency ps or Depth Level) +
 *     Interactive Latency / Skew / Depth Histogram with subtree & range filtering.
 */

import { useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, BarChart3, Crosshair, GitBranch, ListFilter, RotateCcw, Search, X } from 'lucide-react'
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
  type CtsPackStore,
  type CtsSinkRecord,
  type CtsViewState,
  clockColorHex,
  depthColorHex,
  divergingSkewRgb,
  spectrumRgb,
} from './ctsPack'

export type CtsDockTab = 'sinks' | 'tree'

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
  onClose: () => void
}

type SinkFilterKind = 'all' | 'oob' | 'skew_outlier' | 'slew_viol' | 'macro' | 'ff'
type SinkSortKey = 'arrival' | 'skew_abs' | 'skew' | 'slew' | 'depth' | 'label' | 'bound' | 'clock'

interface TreeNodeLayout {
  nodeId: number
  parentId: number
  clockId: number
  depth: number
  role: number
  arrivalPs: number
  slewPs: number
  fanout: number
  sinkCount: number
  xUm: number
  yUm: number
  sx: number
  sy: number
}

function rgbCss(rgb: [number, number, number]): string {
  return `rgb(${Math.round(rgb[0] * 255)}, ${Math.round(rgb[1] * 255)}, ${Math.round(rgb[2] * 255)})`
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
  onClose,
}: CtsAnalyzerDockProps) {
  const [yAxisMode, setYAxisMode] = useState<'depth' | 'latency'>('latency')
  const [histMetric, setHistMetric] = useState<'latency' | 'skew' | 'depth'>('latency')

  // Sink Pins table controls
  const [sinkFilter, setSinkFilter] = useState<SinkFilterKind>('all')
  const [skewGroupFilter, setSkewGroupFilter] = useState<string>('all')
  const [sinkQuery, setSinkQuery] = useState('')
  const [sortKey, setSortKey] = useState<SinkSortKey>('arrival')
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc')
  const [rowLimit, setRowLimit] = useState(150)

  const activeClock = useMemo(() => {
    if (view.clockId !== null) {
      return store.index.clocks.find(c => c.id === view.clockId) || store.index.clocks[0] || null
    }
    return store.index.clocks[0] || null
  }, [store.index.clocks, view.clockId])

  const effectiveClockId = view.clockId ?? (activeClock?.id ?? 0)
  const ancestorSet = useMemo(
    () => (view.selectedNodeId !== null ? new Set(store.getNodeAncestors(view.selectedNodeId)) : null),
    [store, view.selectedNodeId],
  )
  const subtreeSet = useMemo(
    () => (view.selectedNodeId !== null ? store.collectSubtreeNodeIds(view.selectedNodeId) : null),
    [store, view.selectedNodeId],
  )

  // ── Sink Pins Window: fast SoA scan + sort + KPI summary ───────────────────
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

    const matched: number[] = []
    for (let i = 0; i < s.count; i++) {
      const cid = s.clockId[i]
      if (view.clockId !== null && cid !== view.clockId) continue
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
    view.clockId,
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

  // ── Clock Tree Schematic Graph (Tab 2) ─────────────────────────────────────
  const treeGraph = useMemo(() => {
    const roots = store.rootsByClockId.get(effectiveClockId) || []
    const nd = store.nodes
    if (!roots.length || nd.count === 0) return { nodes: [] as TreeNodeLayout[], edges: [] as [TreeNodeLayout, TreeNodeLayout][], maxDepth: 1, maxLat: 100, width: 640, height: 196, useLatencyY: false }

    const kept = new Set<number>()
    const bfsOrder: number[] = []
    const q = [...roots]
    while (q.length > 0 && bfsOrder.length < 180) {
      const nid = q.shift()!
      if (kept.has(nid)) continue
      kept.add(nid)
      bfsOrder.push(nid)
      for (const ch of store.childrenByNodeId.get(nid) || []) q.push(ch)
    }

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
    for (const r of roots) placeX(r)

    let maxDepth = 1
    let maxLat = 1
    let hasTiming = false
    for (const nid of bfsOrder) {
      const idx = store.nodeIdxById.get(nid)
      if (idx === undefined) continue
      if (nd.depth[idx] > maxDepth) maxDepth = nd.depth[idx]
      const arr = nd.arrivalPs[idx]
      if (Number.isFinite(arr) && arr > maxLat) {
        maxLat = arr
        hasTiming = true
      }
    }
    const useLatencyY = yAxisMode === 'latency' && hasTiming
    const padL = 54
    const padR = 18
    const padT = 18
    const padB = 20
    const width = Math.max(560, leafCursor * 22 + padL + padR)
    const height = 196
    const usableW = Math.max(100, width - padL - padR)
    const usableH = height - padT - padB

    const byId = new Map<number, TreeNodeLayout>()
    const laidOut: TreeNodeLayout[] = []
    const denomX = Math.max(1, leafCursor - 1)

    for (const nid of bfsOrder) {
      const idx = store.nodeIdxById.get(nid)
      if (idx === undefined) continue
      const dep = nd.depth[idx]
      const arr = nd.arrivalPs[idx]
      const sx = padL + (leafCursor <= 1 ? usableW * 0.5 : ((xSlot.get(nid) || 0) / denomX) * usableW)
      const sy = useLatencyY
        ? padT + (Math.max(0, Number.isFinite(arr) ? arr : 0) / Math.max(1, maxLat)) * usableH
        : padT + (dep / Math.max(1, maxDepth)) * usableH
      const item: TreeNodeLayout = {
        nodeId: nid,
        parentId: nd.parentId[idx],
        clockId: nd.clockId[idx],
        depth: dep,
        role: nd.role[idx],
        arrivalPs: arr,
        slewPs: nd.slewPs[idx],
        fanout: nd.fanout[idx],
        sinkCount: nd.sinkCount[idx],
        xUm: nd.xUm[idx],
        yUm: nd.yUm[idx],
        sx,
        sy,
      }
      byId.set(nid, item)
      laidOut.push(item)
    }

    const edges: [TreeNodeLayout, TreeNodeLayout][] = []
    for (const item of laidOut) {
      const p = byId.get(item.parentId)
      if (p) edges.push([p, item])
    }
    return { nodes: laidOut, edges, maxDepth, maxLat, width, height, useLatencyY }
  }, [store, effectiveClockId, yAxisMode])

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
    view.skewRangePs !== null,
  )

  const nodeColor = (n: TreeNodeLayout): string => {
    if (view.colorBy === 'latency' && Number.isFinite(n.arrivalPs)) {
      return rgbCss(spectrumRgb(n.arrivalPs / Math.max(1, treeGraph.maxLat)))
    }
    if (view.colorBy === 'clock') return clockColorHex(n.clockId)
    return depthColorHex(n.depth)
  }

  const histData = useMemo(() => {
    if (!activeClock) return [] as { label: string; count: number; color: string; lo: number; hi: number; active: boolean }[]
    if (histMetric === 'depth') {
      return activeClock.depth_hist.map((cnt, dep) => ({
        label: `L${dep}`,
        count: cnt,
        color: depthColorHex(dep),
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
        ? rgbCss(divergingSkewRgb(mid / maxAbsSkew))
        : rgbCss(spectrumRgb(i / Math.max(1, totalBins - 1)))
      const rng = histMetric === 'skew' ? view.skewRangePs : view.latencyRangePs
      const active = Boolean(rng && Math.abs(rng[0] - lo) < 0.25 && Math.abs(rng[1] - hi) < 0.25)
      return {
        label: `${Math.round(lo)}~${Math.round(hi)} ps`,
        count: cnt,
        color,
        lo,
        hi,
        active,
      }
    })
  }, [activeClock, histMetric, view.selectedDepth, view.latencyRangePs, view.skewRangePs])

  const maxHistCount = Math.max(1, ...histData.map(b => b.count))

  const sortArrow = (k: SinkSortKey) => (
    sortKey === k
      ? (sortDir === 'desc' ? <ArrowDown size={10} aria-hidden="true" /> : <ArrowUp size={10} aria-hidden="true" />)
      : null
  )

  return (
    <section className="fp-cts-dock" aria-label="Clock Tree Sink Pins 및 분석 창">
      <div className="fp-cts-dock-head">
        <div className="fp-cts-dock-title">
          <div className="fp-seg is-small fp-cts-dock-tabs" role="tablist" aria-label="CTS 분석 창 탭">
            <button
              type="button"
              role="tab"
              aria-selected={dockTab === 'sinks'}
              onClick={() => onDockTabChange('sinks')}
            >
              <ListFilter size={12} aria-hidden="true" />
              Sink Pins ({sinkTableModel.matchedCount.toLocaleString()})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={dockTab === 'tree'}
              onClick={() => onDockTabChange('tree')}
            >
              <GitBranch size={12} aria-hidden="true" />
              트리 · 히스토그램
            </button>
          </div>

          <div className="fp-cts-clk-pills" role="group" aria-label="클럭 선택">
            {dockTab === 'sinks' && (
              <button
                type="button"
                className={view.clockId === null ? 'is-active' : undefined}
                onClick={() => onViewChange({ ...view, clockId: null, selectedNodeId: null, selectedSinkIdx: null, latencyRangePs: null, skewRangePs: null })}
              >
                전체 <span>{store.index.totals.sink_count.toLocaleString()}</span>
              </button>
            )}
            {store.index.clocks.map(ck => {
              const isAct = dockTab === 'sinks' ? view.clockId === ck.id : effectiveClockId === ck.id
              return (
                <button
                  key={ck.id}
                  type="button"
                  className={isAct ? 'is-active' : undefined}
                  onClick={() => onViewChange({
                    ...view,
                    clockId: ck.id,
                    selectedNodeId: null,
                    selectedSinkIdx: null,
                    latencyRangePs: null,
                    skewRangePs: null,
                  })}
                >
                  <i style={{ background: clockColorHex(ck.id) }} aria-hidden="true" />
                  {ck.name}
                  <span>{ck.sink_count.toLocaleString()}</span>
                </button>
              )
            })}
          </div>

          {activeClock && (
            <div className="fp-cts-kpis">
              <span>Depth <b>L{activeClock.min_depth}~L{activeClock.max_depth}</b></span>
              {activeClock.min_latency_ps !== null && activeClock.max_latency_ps !== null && (
                <span>Latency <b>{activeClock.min_latency_ps}~{activeClock.max_latency_ps} ps</b></span>
              )}
              {activeClock.global_skew_ps !== null && (
                <span>Skew <b>{activeClock.global_skew_ps} ps</b></span>
              )}
              {activeClock.out_of_bound_sinks > 0 && (
                <span className="is-danger">Bound 이탈 <b>{activeClock.out_of_bound_sinks}</b></span>
              )}
            </div>
          )}
        </div>

        <div className="fp-cts-dock-actions">
          {dockTab === 'tree' && (
            <div className="fp-seg is-small" role="group" aria-label="스키매틱 Y축">
              <button type="button" aria-pressed={yAxisMode === 'latency'} onClick={() => setYAxisMode('latency')}>Y축: Latency</button>
              <button type="button" aria-pressed={yAxisMode === 'depth'} onClick={() => setYAxisMode('depth')}>Y축: Depth</button>
            </div>
          )}
          {hasFilters && (
            <button
              type="button"
              className="fp-cts-reset-btn"
              onClick={() => onViewChange({
                ...view,
                selectedNodeId: null,
                selectedSinkIdx: null,
                selectedDepth: null,
                selectedBoundId: null,
                latencyRangePs: null,
                skewRangePs: null,
              })}
            >
              <RotateCcw size={12} aria-hidden="true" />필터 해제
            </button>
          )}
          <button type="button" className="fp-icon-btn" aria-label="Clock Tree 창 닫기" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </div>

      {dockTab === 'sinks' ? (
        <div className="fp-cts-sinks-body">
          {/* Left: Fusion Compiler Sink Pins Object Table */}
          <div className="fp-cts-sinks-table-pane">
            <div className="fp-cts-sinks-toolbar">
              <div className="fp-cts-filter-chips" role="group" aria-label="Sink 상태 필터">
                {([
                  ['all', `전체 ${sinkTableModel.totalInView.toLocaleString()}`],
                  ['oob', `Bound 이탈 ${sinkTableModel.counts.oob}`],
                  ['skew_outlier', `Skew 이상치 ${sinkTableModel.counts.skewOut}`],
                  ['slew_viol', `Slew 위반 ${sinkTableModel.counts.slewViol}`],
                  ['macro', `Macro CLK ${sinkTableModel.counts.macro}`],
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
              <div className="fp-cts-sinks-search-row">
                {store.index.skew_groups.length > 1 && (
                  <select
                    className="fp-cts-sg-select"
                    aria-label="Skew Group 필터"
                    value={skewGroupFilter}
                    onChange={e => setSkewGroupFilter(e.target.value)}
                  >
                    <option value="all">Skew Group: 전체</option>
                    {store.index.skew_groups.map(sg => (
                      <option key={sg} value={sg}>{sg}</option>
                    ))}
                  </select>
                )}
                <label className="fp-cts-search-box">
                  <Search size={12} aria-hidden="true" />
                  <input
                    type="text"
                    placeholder="Sink / Macro / Bound / L6 검색…"
                    value={sinkQuery}
                    onChange={e => setSinkQuery(e.target.value)}
                  />
                </label>
              </div>
            </div>

            <div className="fp-cts-sinks-scroll">
              <table className="fp-cts-sinks-tbl">
                <thead>
                  <tr>
                    <th><button type="button" onClick={() => toggleSort('label')}>Sink Pin {sortArrow('label')}</button></th>
                    <th>Type</th>
                    <th><button type="button" onClick={() => toggleSort('clock')}>Clock {sortArrow('clock')}</button></th>
                    <th>Skew Group</th>
                    <th className="is-num"><button type="button" onClick={() => toggleSort('depth')}>Level {sortArrow('depth')}</button></th>
                    <th className="is-num"><button type="button" onClick={() => toggleSort('arrival')}>Arrival (ps) {sortArrow('arrival')}</button></th>
                    <th className="is-num"><button type="button" onClick={() => toggleSort('skew_abs')}>Skew (ps) {sortArrow('skew_abs')}</button></th>
                    <th className="is-num"><button type="button" onClick={() => toggleSort('slew')}>Slew (ps) {sortArrow('slew')}</button></th>
                    <th><button type="button" onClick={() => toggleSort('bound')}>Floorplan Bound {sortArrow('bound')}</button></th>
                    <th>Driver</th>
                    <th className="is-num">좌표 (µm)</th>
                  </tr>
                </thead>
                <tbody>
                  {sinkTableModel.rows.length === 0 ? (
                    <tr>
                      <td colSpan={11} className="fp-cts-empty-row">조건에 맞는 Sink Pin이 없습니다.</td>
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
                      >
                        <td className="is-mono is-pin">{row.label}</td>
                        <td>
                          <span className={`fp-cts-kind-tag is-${row.kind === 'Macro CLK' ? 'macro' : 'ff'}`}>{row.kind}</span>
                        </td>
                        <td className="is-mono">
                          <i className="fp-cts-dot" style={{ background: clockColorHex(row.clockId) }} aria-hidden="true" />
                          {row.clockName}
                        </td>
                        <td className="is-mono is-muted">{row.skewGroupName}</td>
                        <td className="is-num is-mono">
                          <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(row.depth), color: depthColorHex(row.depth) }}>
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
                        <td className="is-mono">
                          {row.boundName}
                          {row.outOfBound && <span className="fp-cts-oob-tag">이탈</span>}
                        </td>
                        <td className="is-mono is-muted">
                          {row.parentNodeId >= 0 ? `N#${row.parentNodeId}${row.parentDepth !== null ? ` · L${row.parentDepth}` : ''}` : '—'}
                        </td>
                        <td className="is-num is-mono is-muted">({row.xUm}, {row.yUm})</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              {sinkTableModel.matchedCount > sinkTableModel.rows.length && (
                <div className="fp-cts-load-more">
                  <span>{sinkTableModel.rows.length.toLocaleString()} / {sinkTableModel.matchedCount.toLocaleString()}개 표시 중</span>
                  <button type="button" onClick={() => setRowLimit(n => n + 200)}>+ 200개 더 보기</button>
                </div>
              )}
            </div>
          </div>

          {/* Right: Selected Sink Pin Properties & Root → Sink Clock Path Breakdown */}
          <div className="fp-cts-sink-detail-pane">
            {selectedSink ? (
              <>
                <div className="fp-cts-detail-head">
                  <div>
                    <strong>{selectedSink.label}</strong>
                    <div className="fp-cts-detail-tags">
                      <span className="fp-cts-kind-tag">{selectedSink.kind} · {selectedSink.sinkRole}</span>
                      {selectedSink.outOfBound && <span className="fp-cts-oob-tag">Bound 이탈</span>}
                      {selectedSink.skewOutlier && <span className="fp-cts-warn-tag">Skew 이상치</span>}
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

                <div className="fp-cts-detail-grid">
                  <div><span>Clock</span><strong><i className="fp-cts-dot" style={{ background: clockColorHex(selectedSink.clockId) }} />{selectedSink.clockName}</strong></div>
                  <div><span>Skew Group</span><strong>{selectedSink.skewGroupName}</strong></div>
                  <div><span>Level</span><strong>L{selectedSink.depth}</strong></div>
                  <div><span>Arrival</span><strong>{selectedSink.arrivalPs !== null ? `${selectedSink.arrivalPs} ps` : '—'}</strong></div>
                  <div><span>Skew</span><strong>{selectedSink.skewPs !== null ? `${selectedSink.skewPs >= 0 ? '+' : ''}${selectedSink.skewPs} ps` : '—'}</strong></div>
                  <div><span>Slew</span><strong>{selectedSink.slewPs !== null ? `${selectedSink.slewPs} ps` : '—'}</strong></div>
                  <div><span>Bound</span><strong className={selectedSink.outOfBound ? 'is-danger' : ''}>{selectedSink.boundName}{selectedSink.outOfBound ? ' (이탈)' : ''}</strong></div>
                  <div><span>좌표</span><strong>({selectedSink.xUm}, {selectedSink.yUm}) µm</strong></div>
                </div>

                <div className="fp-cts-path-head">
                  Root → Sink 클럭 경로 ({selectedSinkPath.length}단계) — 도면에 단일 경로 표시 중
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
                      {selectedSinkPath.map((st, idx) => (
                        <tr
                          key={`${st.kind}-${st.idLabel}-${idx}`}
                          className={st.kind === 'sink' ? 'is-sink-stage' : undefined}
                          onClick={() => onFocusNodeInLayout?.(st.xUm, st.yUm)}
                          title={`클릭 시 (${st.xUm.toFixed(1)}, ${st.yUm.toFixed(1)}) µm 로 이동`}
                        >
                          <td className="is-mono">
                            <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(st.depth), color: depthColorHex(st.depth) }}>L{st.depth}</span>{' '}
                            {st.idLabel}
                          </td>
                          <td>{st.roleLabel}</td>
                          <td className="is-num is-mono">{st.arrivalPs !== null ? `${st.arrivalPs}` : '—'}</td>
                          <td className="is-num is-mono is-muted">{st.stageDelayPs !== null ? `+${st.stageDelayPs}` : '—'}</td>
                          <td className="is-num is-mono">{st.slewPs !== null ? `${st.slewPs}` : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className="fp-cts-sink-empty-detail">
                <strong>Sink Pin 상세 · 클럭 경로 추적</strong>
                <p>
                  왼쪽 테이블의 Sink 행을 클릭하거나 도면 위의 Sink 셀을 클릭하면 속성(Clock · Skew Group · Latency · Skew · Slew · Bound)과 <b>Root → Sink 클럭 경로</b>가 도면에 바로 표시됩니다.
                </p>
                <div className="fp-cts-quick-jumps">
                  {sinkTableModel.worstLatIdx !== null && (
                    <button type="button" onClick={() => selectSink(sinkTableModel.worstLatIdx!, true)}>
                      최대 Latency Sink ({sinkTableModel.maxLat?.toFixed(1)} ps)
                    </button>
                  )}
                  {sinkTableModel.worstSkewIdx !== null && (
                    <button type="button" onClick={() => selectSink(sinkTableModel.worstSkewIdx!, true)}>
                      최대 |Skew| Sink 보기
                    </button>
                  )}
                  {sinkTableModel.firstOobIdx !== null && (
                    <button type="button" className="is-danger" onClick={() => selectSink(sinkTableModel.firstOobIdx!, true)}>
                      Bound 이탈 Sink 보기 ({sinkTableModel.counts.oob}개)
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="fp-cts-dock-body">
          {/* Left: Interactive Clock Tree Schematic */}
          <div className="fp-cts-tree-pane">
            <div className="fp-cts-pane-meta">
              <span>
                트리 스키매틱 ({treeGraph.nodes.length}셀 표시) — 노드 클릭 시 물리 도면 서브트리 하이라이트
              </span>
              {hoveredInfo && (
                <span className="fp-cts-node-readout">
                  <b>{CTS_ROLE_LABELS[hoveredInfo.role] || 'Cell'}</b> · L{hoveredInfo.depth}
                  {Number.isFinite(hoveredInfo.arrivalPs) ? ` · ${hoveredInfo.arrivalPs.toFixed(1)} ps` : ''}
                  {hoveredInfo.slewPs > 0 ? ` · slew ${hoveredInfo.slewPs.toFixed(1)} ps` : ''}
                  {` · fanout ${hoveredInfo.fanout} · 하위 Sink ${hoveredInfo.sinkCount.toLocaleString()}`}
                </span>
              )}
            </div>
            <div className="fp-cts-tree-scroll">
              <svg width={treeGraph.width} height={treeGraph.height} viewBox={`0 0 ${treeGraph.width} ${treeGraph.height}`} className="fp-cts-tree-svg">
                {Array.from({ length: treeGraph.useLatencyY ? 5 : treeGraph.maxDepth + 1 }, (_, i) => {
                  const denom = treeGraph.useLatencyY ? 4 : Math.max(1, treeGraph.maxDepth)
                  const y = 18 + (i / denom) * (treeGraph.height - 38)
                  const label = treeGraph.useLatencyY ? `${Math.round((i / denom) * treeGraph.maxLat)}ps` : `L${i}`
                  return (
                    <g key={i}>
                      <line x1={48} y1={y} x2={treeGraph.width - 12} y2={y} className="fp-cts-axis-line" />
                      <text x={44} y={y + 3.5} textAnchor="end" className="fp-cts-axis-lbl">{label}</text>
                    </g>
                  )
                })}

                {treeGraph.edges.map(([p, c]) => {
                  const inSel = subtreeSet ? (subtreeSet.has(c.nodeId) || (ancestorSet?.has(p.nodeId) && ancestorSet?.has(c.nodeId))) : true
                  const midY = (p.sy + c.sy) * 0.5
                  return (
                    <path
                      key={`${p.nodeId}-${c.nodeId}`}
                      d={`M ${p.sx} ${p.sy} C ${p.sx} ${midY}, ${c.sx} ${midY}, ${c.sx} ${c.sy}`}
                      fill="none"
                      stroke={nodeColor(c)}
                      strokeWidth={inSel ? 1.5 : 1}
                      opacity={inSel ? 0.85 : 0.16}
                    />
                  )
                })}

                {treeGraph.nodes.map(n => {
                  const col = nodeColor(n)
                  const isSelected = view.selectedNodeId === n.nodeId
                  const isHovered = hoveredNodeId === n.nodeId
                  const inFocus = !subtreeSet || subtreeSet.has(n.nodeId) || ancestorSet?.has(n.nodeId)
                  const r = n.role === CTS_ROLE_ROOT ? 6.5 : n.role === CTS_ROLE_ICG ? 5.5 : 4.5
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
                        onViewChange({ ...view, clockId: n.clockId, selectedNodeId: nextSel, selectedSinkIdx: null })
                        if (nextSel !== null) onFocusNodeInLayout?.(n.xUm, n.yUm)
                      }}
                    >
                      {(isSelected || isHovered) && <circle r={r + 4} fill="none" stroke="#0f172a" strokeWidth={1.8} />}
                      {n.role === CTS_ROLE_ROOT ? (
                        <polygon points={`0,${-r} ${r},0 0,${r} ${-r},0`} fill={col} stroke="#0f172a" strokeWidth={1.1} />
                      ) : n.role === CTS_ROLE_ICG ? (
                        <polygon points={`${-r},0 ${-r * 0.5},${-r * 0.86} ${r * 0.5},${-r * 0.86} ${r},0 ${r * 0.5},${r * 0.86} ${-r * 0.5},${r * 0.86}`} fill={col} stroke="#0f172a" strokeWidth={0.9} />
                      ) : (n.role === CTS_ROLE_MUX || n.role === CTS_ROLE_DIV) ? (
                        <rect x={-r * 0.85} y={-r * 0.85} width={r * 1.7} height={r * 1.7} rx={1.5} fill={col} stroke="#0f172a" strokeWidth={0.9} />
                      ) : (n.role === CTS_ROLE_BUF || n.role === CTS_ROLE_INV) ? (
                        <polygon points={`${-r * 0.85},${-r * 0.85} ${r},0 ${-r * 0.85},${r * 0.85}`} fill={col} stroke="#0f172a" strokeWidth={0.8} />
                      ) : (
                        <circle r={r} fill={col} stroke="#0f172a" strokeWidth={0.8} />
                      )}
                    </g>
                  )
                })}
              </svg>
            </div>
          </div>

          {/* Right: Interactive Latency / Skew / Depth Histogram */}
          <div className="fp-cts-hist-pane">
            <div className="fp-cts-pane-meta">
              <span><BarChart3 size={12} aria-hidden="true" /> 분포 히스토그램 (막대 클릭 → 구간 필터)</span>
              <div className="fp-seg is-small" role="group" aria-label="히스토그램 기준">
                <button type="button" aria-pressed={histMetric === 'latency'} onClick={() => setHistMetric('latency')}>Latency</button>
                <button type="button" aria-pressed={histMetric === 'skew'} onClick={() => setHistMetric('skew')}>Skew</button>
                <button type="button" aria-pressed={histMetric === 'depth'} onClick={() => setHistMetric('depth')}>Depth</button>
              </div>
            </div>

            {histData.length === 0 ? (
              <div className="fp-cts-empty-hist">
                {histMetric === 'depth' ? 'Depth 데이터가 없습니다.' : 'Timing(ps) 데이터 없음 — EDA CTS 덤프 연동 시 표시됩니다.'}
              </div>
            ) : (
              <div className="fp-cts-hist-wrap">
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
                          : `총 ${(activeClock?.sink_count || 0).toLocaleString()} sinks`}
                  </span>
                  <span>{histData[histData.length - 1]?.label}</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
