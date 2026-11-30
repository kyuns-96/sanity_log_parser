/**
 * Collapsible EDA Clock Tree Analyzer Dock (Innovus CTD / ICC2 CTA / OpenROAD CTV style).
 *
 * Left pane:  Interactive Clock Tree Schematic Graph (Y-axis switchable: Depth Level vs Latency ps)
 *             with authentic cell symbols (Root ◆, ICG ⬡, MUX/DIV ⏢, BUF/INV ▶), Depth/Latency coloring,
 *             and bidirectional Layout Cross-probing (click node → isolate subtree on FloorplanCanvas).
 * Right pane: Interactive Latency / Skew / Depth Histogram (click bar → filter sinks on Layout).
 */

import { useMemo, useState } from 'react'
import { BarChart3, GitBranch, RotateCcw, X } from 'lucide-react'
import {
  CTS_ROLE_BUF,
  CTS_ROLE_DIV,
  CTS_ROLE_ICG,
  CTS_ROLE_INV,
  CTS_ROLE_LABELS,
  CTS_ROLE_MUX,
  CTS_ROLE_ROOT,
  type CtsPackStore,
  type CtsViewState,
  clockColorHex,
  depthColorHex,
  divergingSkewRgb,
  spectrumRgb,
} from './ctsPack'

interface CtsAnalyzerDockProps {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  hoveredNodeId: number | null
  onHoverNode: (nodeId: number | null) => void
  onFocusNodeInLayout?: (xUm: number, yUm: number) => void
  onClose: () => void
}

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
  hoveredNodeId,
  onHoverNode,
  onFocusNodeInLayout,
  onClose,
}: CtsAnalyzerDockProps) {
  const [yAxisMode, setYAxisMode] = useState<'depth' | 'latency'>('latency')
  const [histMetric, setHistMetric] = useState<'latency' | 'skew' | 'depth'>('latency')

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

  // Compute compact Reingold-like leaf-order schematic coordinates for active clock (capped at 160 nodes for crisp readability)
  const treeGraph = useMemo(() => {
    const roots = store.rootsByClockId.get(effectiveClockId) || []
    const nd = store.nodes
    if (!roots.length || nd.count === 0) return { nodes: [] as TreeNodeLayout[], edges: [] as [TreeNodeLayout, TreeNodeLayout][], maxDepth: 1, maxLat: 100, width: 640, height: 196 }

    // Collect BFS up to 180 nodes (prioritizing shallower tree levels so full trunk/ICG/leaf structure is visible)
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

    // Assign X positions in DFS post-order (leaves evenly spaced, parents centered above children)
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

  // Histogram data for active clock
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

  return (
    <section className="fp-cts-dock" aria-label="Clock Tree Analyzer 도크">
      <div className="fp-cts-dock-head">
        <div className="fp-cts-dock-title">
          <GitBranch size={14} aria-hidden="true" />
          <strong>Clock Tree Analyzer</strong>
          <div className="fp-cts-clk-pills" role="group" aria-label="클럭 선택">
            {store.index.clocks.map(ck => (
              <button
                key={ck.id}
                type="button"
                className={effectiveClockId === ck.id ? 'is-active' : undefined}
                onClick={() => onViewChange({
                  ...view,
                  clockId: ck.id,
                  selectedNodeId: null,
                  latencyRangePs: null,
                  skewRangePs: null,
                })}
              >
                <i style={{ background: clockColorHex(ck.id) }} aria-hidden="true" />
                {ck.name}
                <span>{ck.sink_count.toLocaleString()}</span>
              </button>
            ))}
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
          <div className="fp-seg is-small" role="group" aria-label="스키매틱 Y축">
            <button type="button" aria-pressed={yAxisMode === 'latency'} onClick={() => setYAxisMode('latency')}>Y축: Latency</button>
            <button type="button" aria-pressed={yAxisMode === 'depth'} onClick={() => setYAxisMode('depth')}>Y축: Depth</button>
          </div>
          {hasFilters && (
            <button
              type="button"
              className="fp-cts-reset-btn"
              onClick={() => onViewChange({
                ...view,
                selectedNodeId: null,
                selectedDepth: null,
                selectedBoundId: null,
                latencyRangePs: null,
                skewRangePs: null,
              })}
            >
              <RotateCcw size={12} aria-hidden="true" />필터 해제
            </button>
          )}
          <button type="button" className="fp-icon-btn" aria-label="Clock Tree 도크 닫기" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </div>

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
              {/* Horizontal Y-axis guides (Depth levels or ps ticks) */}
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

              {/* Edges */}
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

              {/* Nodes with authentic EDA symbols */}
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
                      onViewChange({ ...view, clockId: n.clockId, selectedNodeId: nextSel })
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
                          onViewChange({ ...view, clockId: effectiveClockId, selectedDepth: b.active ? null : b.lo })
                        } else if (histMetric === 'skew') {
                          onViewChange({ ...view, clockId: effectiveClockId, colorBy: 'skew', skewRangePs: b.active ? null : [b.lo, b.hi], latencyRangePs: null })
                        } else {
                          onViewChange({ ...view, clockId: effectiveClockId, colorBy: 'latency', latencyRangePs: b.active ? null : [b.lo, b.hi], skewRangePs: null })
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
    </section>
  )
}
