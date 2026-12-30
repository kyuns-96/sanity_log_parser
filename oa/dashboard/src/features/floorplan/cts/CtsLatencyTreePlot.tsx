/**
 * Fusion Compiler-style Horizontal Clock Tree Latency / Level SVG Plot (`Left → Right`)
 * with Global Skew Window band, leaf Sink spread bars, role-shaped cell nodes, and pinned top axis ruler.
 */

import type { PointerEvent as ReactPointerEvent, RefObject } from 'react'
import { clamp } from '@/lib/math'
import {
  CTS_ROLE_BUF,
  CTS_ROLE_DIV,
  CTS_ROLE_ICG,
  CTS_ROLE_INV,
  CTS_ROLE_LABELS,
  CTS_ROLE_MUX,
  CTS_ROLE_ROOT,
  clockColorHex,
  type CtsPackStore,
  type CtsViewState,
} from '../ctsPack'
import type { HorizontalTreeLayout, HorizontalTreeNode } from '../ctsTreeLayout'
import {
  TREE_RULER_H,
  truncateText,
  type CtsDockTab,
  type TreeProjectionData,
} from './useCtsAnalyzerModel'
import { useTranslation } from 'react-i18next'

export interface CtsLatencyTreePlotProps {
  store: CtsPackStore
  view: CtsViewState
  onViewChange: (next: CtsViewState) => void
  onDockTabChange: (tab: CtsDockTab) => void
  hoveredNodeId: number | null
  onHoverNode: (nodeId: number | null) => void
  onFocusNodeInLayout?: (xUm: number, yUm: number) => void
  isDarkTheme: boolean
  isPaneMode: boolean
  isGraphExpanded: boolean
  isPanningGraph: boolean
  showSinkBands: boolean
  svgClipId: string
  graphBoxRef: RefObject<HTMLDivElement | null>
  didPanRef: RefObject<boolean>
  treeGraph: HorizontalTreeLayout
  treeProjection: TreeProjectionData
  ancestorSet: Set<number> | null
  subtreeSet: Set<number> | null
  nodeColor: (n: HorizontalTreeNode) => string
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
  onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void
  onPointerEnd: (e: ReactPointerEvent<HTMLDivElement>) => void
  onResetGraphView: () => void
  onSelectSink: (sinkIdx: number, focus?: boolean) => void
}

export function CtsLatencyTreePlot({
  store,
  view,
  onViewChange,
  onDockTabChange,
  hoveredNodeId,
  onHoverNode,
  onFocusNodeInLayout,
  isDarkTheme,
  isPaneMode,
  isGraphExpanded,
  isPanningGraph,
  showSinkBands,
  svgClipId,
  graphBoxRef,
  didPanRef,
  treeGraph,
  treeProjection,
  ancestorSet,
  subtreeSet,
  nodeColor,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
  onResetGraphView,
  onSelectSink,
}: CtsLatencyTreePlotProps) {
  const { t } = useTranslation()
  return (
    <div
      ref={graphBoxRef}
      className={`fp-cts-tree-viewport ${isPaneMode ? 'is-pane' : 'is-sidebar'}${!isPaneMode && isGraphExpanded ? ' is-expanded' : ''}${isPanningGraph ? ' is-panning' : ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onDoubleClick={e => {
        if (e.target === e.currentTarget || (e.target as Element).tagName === 'svg') {
          onResetGraphView()
        }
      }}
    >
      {treeGraph.nodes.length === 0 ? (
        <div className="fp-cts-empty-hist">{t('선택한 클럭의 Clock Tree 셀 데이터가 없습니다.')}</div>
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
                        x={clamp((skewXMin + skewXMax) * 0.5, 40, vpW - 40)}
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

              {/* Orthogonal Fusion Compiler Edges */}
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
                      onSelectSink(sb.worstSinkIdx, true)
                      onDockTabChange('sinks')
                    }}
                  >
                    <title>
                      {t('{{isRolledUp}} N#{{nodeId}} ({{get}}) 하위 {{count}} sinks{{minLat}}{{oobCount}} — 클릭하여 최악 Sink 경로 추적', { isRolledUp: sb.isRolledUp ? 'Subtree' : 'Leaf', nodeId: n.nodeId, get: store.clockNameById.get(n.clockId), count: sb.count.toLocaleString(), minLat: hasBandLat ? ` ${t('· {{minLat}}~{{maxLat}} ps (중앙 {{medLat}} ps)', { minLat: sb.minLat.toFixed(1), maxLat: sb.maxLat.toFixed(1), medLat: sb.medLat.toFixed(1) })}` : '', oobCount: sb.oobCount > 0 ? ` ${t('· 이탈 {{violationSinkCount}}', { violationSinkCount: sb.oobCount })}` : '' })}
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
                      {`N#${n.nodeId} · ${CTS_ROLE_LABELS[n.role] || 'Cell'} · ${store.clockNameById.get(n.clockId)} · L${n.depth}${Number.isFinite(n.arrivalPs) ? ` · ${n.arrivalPs.toFixed(1)}ps` : Number.isFinite(n.plotArrivalPs) ? ` ${t('· ~{{plotArrivalPs}}ps (보간)', { plotArrivalPs: n.plotArrivalPs.toFixed(1) })}` : ''}${n.stageDelayPs !== null ? ` (+${n.stageDelayPs}ps)` : ''} · Sink ${n.sinkCount.toLocaleString()}${n.prunedChildCount > 0 ? ` ${t('· 하위 +{{count}}분기 생략{{prunedSinkCount}}', { count: n.prunedChildCount, prunedSinkCount: n.prunedSinkCount > 0 ? ` (${n.prunedSinkCount.toLocaleString()} sinks)` : '' })}` : ''}`}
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
                const clampedX = clamp(t.x, 18, vpW - 18)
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
  )
}
