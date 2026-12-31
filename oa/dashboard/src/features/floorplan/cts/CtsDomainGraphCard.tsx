/**
 * Interactive zoom/pan SVG Domain Tree (`Master [M] → Generated [G] → Generated [G]`)
 * schematic viewport for `CtsAnalyzerDock`.
 */

import type { PointerEvent as ReactPointerEvent, RefObject } from 'react'
import { clockColorHex, type CtsViewState } from '../ctsPack'
import {
  truncateText,
  type CtsTreeGraphMode,
  type DomainFitTransform,
  type DomainTreeGraphData,
  type GraphCamera,
} from './useCtsAnalyzerModel'
import { useTranslation } from 'react-i18next'

export interface CtsDomainGraphCardProps {
  view: CtsViewState
  activeClockIds: Set<number> | null
  isDarkTheme: boolean
  isPaneMode: boolean
  isGraphExpanded: boolean
  isPanningGraph: boolean
  graphBoxRef: RefObject<HTMLDivElement | null>
  didPanRef: RefObject<boolean>
  graphCam: GraphCamera
  domainTreeGraph: DomainTreeGraphData
  domainFitTransform: DomainFitTransform
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
  onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void
  onPointerEnd: (e: ReactPointerEvent<HTMLDivElement>) => void
  onResetGraphView: () => void
  onSelectClockId: (nextId: number | null) => void
  onSetGraphMode: (mode: CtsTreeGraphMode) => void
}

export function CtsDomainGraphCard({
  view,
  activeClockIds,
  isDarkTheme,
  isPaneMode,
  isGraphExpanded,
  isPanningGraph,
  graphBoxRef,
  didPanRef,
  graphCam,
  domainTreeGraph,
  domainFitTransform,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
  onResetGraphView,
  onSelectClockId,
  onSetGraphMode,
}: CtsDomainGraphCardProps) {
  const { t } = useTranslation()
  return (
    <div
      ref={graphBoxRef}
      className={`fp-cts-tree-viewport fp-cts-domain-scroll ${isPaneMode ? 'is-pane' : 'is-sidebar'}${!isPaneMode && isGraphExpanded ? ' is-expanded' : ''}${isPanningGraph ? ' is-panning' : ''}`}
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
                  onSelectClockId(isSel ? null : ck.id)
                }}
                onDoubleClick={e => {
                  e.stopPropagation()
                  onSelectClockId(ck.id)
                  onSetGraphMode('latency')
                }}
              >
                <title>
                  {t('{{name}}{{genRule}}{{periodNs}} · Sinks {{sinksNum}}{{skewVal}}{{oobVal}} — 클릭: 필터 / 더블클릭: Latency Graph', { name: ck.name, genRule: ck.gen_rule ? ` (${ck.gen_rule})` : '', periodNs: ck.period_ns ? ` · T=${ck.period_ns}ns` : '', sinksNum: sinksNum.toLocaleString(), skewVal: skewVal !== null ? ` · Skew ${skewVal}ps` : '', oobVal: oobVal > 0 ? ` ${t('· Bound 이탈 {{oobVal}}', { oobVal })}` : '' })}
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
                      {t('이탈 {{outlierCount}}', { outlierCount: oobVal })}
                    </text>
                  </g>
                )}
              </g>
            )
          })}
        </g>
      </svg>
    </div>
  )
}
