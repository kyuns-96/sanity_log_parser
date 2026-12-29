import { useSyncExternalStore, type Dispatch, type MouseEvent, type MutableRefObject, type SetStateAction } from 'react'
import type { CanvasTool, CanvasViewState, CellLegendItem, HoveredCellInfo } from './types'
import type { CellLabelLayoutResult, GroupFlowOverlayResult } from './flowLabelLayout'
import type { BoundTransformDraft } from './UserBoundsOverlay'
import type { HoveredCellStore } from './useFloorplanCellHover'
import { formatArea } from './helpers'

const NOOP_SUBSCRIBE = () => () => {}
const NULL_SNAPSHOT = (): HoveredCellInfo | null => null

function HoveredCellHighlightOverlay({
  hoveredCellStore,
  fallbackHoveredCell,
  k,
  vbX,
  vbY,
  stageSize,
}: {
  hoveredCellStore?: HoveredCellStore | null
  fallbackHoveredCell?: HoveredCellInfo | null
  k: number
  vbX: number
  vbY: number
  stageSize: { w: number; h: number }
}) {
  const storeCell = useSyncExternalStore(
    hoveredCellStore ? hoveredCellStore.subscribe : NOOP_SUBSCRIBE,
    hoveredCellStore ? hoveredCellStore.getSnapshot : NULL_SNAPSHOT,
  )
  const hoveredCell = hoveredCellStore ? storeCell : (fallbackHoveredCell ?? null)
  if (!hoveredCell || !(k > 0)) return null
  const { llx, lly, width, height, kind } = hoveredCell.hit
  const sx = (llx - vbX) / k
  const sy = (-(lly + height) - vbY) / k
  const sw = Math.max(2, width / k)
  const sh = Math.max(2, height / k)
  if (sx + sw < -20 || sx > stageSize.w + 20 || sy + sh < -20 || sy > stageSize.h + 20) return null
  const displayKind = hoveredCell.resolvedName?.kind ?? kind
  const pad = 6
  const boxW = Math.ceil(sw + pad * 2)
  const boxH = Math.ceil(sh + pad * 2)
  const boxLeft = sx - pad
  const boxTop = sy - pad
  return (
    <svg
      className="fp-cell-hover-overlay"
      width={boxW}
      height={boxH}
      viewBox={`0 0 ${boxW} ${boxH}`}
      style={{ transform: `translate(${boxLeft.toFixed(2)}px, ${boxTop.toFixed(2)}px)` }}
      aria-hidden="true"
    >
      <g className={`fp-cell-hover-box is-${displayKind}`}>
        <rect x={pad} y={pad} width={sw} height={sh} rx={1} className="fp-cell-hover-halo" />
        <rect x={pad} y={pad} width={sw} height={sh} rx={1} className="fp-cell-hover-stroke" />
      </g>
    </svg>
  )
}

export interface CellPillOverlayProps {
  cellLabelLayout: CellLabelLayoutResult
  groupFlowOverlay: GroupFlowOverlayResult
  groupOrderByKey: Map<string, number>
  cellLegendItems: CellLegendItem[]
  tool: CanvasTool
  boundDrawMode?: boolean
  boundTransformDraft: BoundTransformDraft | null
  draggingFlowId: string | null
  selectedModule: string
  selectedBistGroup: string
  stageSize: { w: number; h: number }
  isOffscreenCapture: boolean
  hoveredCell?: HoveredCellInfo | null
  hoveredCellStore?: HoveredCellStore | null
  k: number
  vbX: number
  vbY: number
  flowDragRef: MutableRefObject<{ kind: 'pill' | 'arc'; id: string } | null>
  flowDragMovedRef: MutableRefObject<boolean>
  currentViewStateRef: MutableRefObject<CanvasViewState>
  startPillDrag: (
    e: MouseEvent,
    item: { key: string; rawAx: number; rawAy: number; px: number; py: number; pillW: number; pillH: number },
  ) => void
  startArcDrag: (
    e: MouseEvent,
    seg: { id: string; baseMx: number; baseMy: number; mx: number; my: number },
  ) => void
  setGroupPillOffsets: Dispatch<SetStateAction<Record<string, [number, number]>>>
  setGroupFlowArcOffsets: Dispatch<SetStateAction<Record<string, [number, number]>>>
  emitViewStateNow: (state: CanvasViewState) => void
  setHoveredBistGroup: Dispatch<SetStateAction<string>>
  setHoveredModule: Dispatch<SetStateAction<string>>
  setHoveredFlowSegId: Dispatch<SetStateAction<string>>
  onSelectBistGroup?: (group: string) => void
  onFocusModule: (path: string) => void
  onSelectFlowStep?: (stepIndex: number) => void
}

export function CellPillOverlay({
  cellLabelLayout,
  groupFlowOverlay,
  groupOrderByKey,
  cellLegendItems,
  tool,
  boundDrawMode,
  boundTransformDraft,
  draggingFlowId,
  selectedModule,
  selectedBistGroup,
  stageSize,
  isOffscreenCapture,
  hoveredCell,
  hoveredCellStore,
  k,
  vbX,
  vbY,
  flowDragRef,
  flowDragMovedRef,
  currentViewStateRef,
  startPillDrag,
  startArcDrag,
  setGroupPillOffsets,
  setGroupFlowArcOffsets,
  emitViewStateNow,
  setHoveredBistGroup,
  setHoveredModule,
  setHoveredFlowSegId,
  onSelectBistGroup,
  onFocusModule,
  onSelectFlowStep,
}: CellPillOverlayProps) {
  return (
    <>
        {cellLabelLayout.items.length > 0 && (
          <div className={`fp-cell-pill-layer${tool !== 'inspect' || boundDrawMode || Boolean(boundTransformDraft) ? ' is-passthrough' : ''}`}>
            {cellLabelLayout.items.map(item => {
              const {
                kind,
                key,
                layer,
                groupName,
                bistGroup,
                bistMemberCount,
                bistMaxSpanUm,
                bistController,
                bistCtrlMacroCount,
                isNumOnly,
                stepRole,
                isStepTrail,
                hasManualOffset,
                memberPaths,
                label,
                cellCount,
                macroCount,
                areaUm2,
                focused,
                hovered: isHov,
                dimmed,
                rawAx,
                rawAy,
                px: lx,
                py: ly,
                compact,
              } = item
              const isBist = kind === 'bist' && Boolean(bistGroup)
              const grpOrder = !isBist && (groupFlowOverlay.segments.length > 0 || isNumOnly || groupOrderByKey.size >= 2) ? groupOrderByKey.get(key) : undefined
              const isDraggingThis = draggingFlowId === key
              const roleStr = stepRole === 'from' ? ' · 현재 Step 출발' : stepRole === 'to' ? ' · 현재 Step 도착' : stepRole === 'both' ? ' · 현재 Step' : isStepTrail ? ' · 이전 Step' : ''
              const pillTitle = isBist
                ? `${bistGroup} · ${bistMemberCount}개 SRAM${bistController ? ` · Controller: ${bistController}${cellCount > 0 ? ` (${cellCount.toLocaleString()} cells)` : (bistCtrlMacroCount > 0 ? ` (${bistCtrlMacroCount} macro)` : '')}` : ''} · 최대 이격 ${bistMaxSpanUm} µm (클릭: 단독 강조 · 드래그: 위치 조정${hasManualOffset ? ' · 더블클릭: 원위치' : ''})`
                : groupName
                  ? `${grpOrder ? `${grpOrder}. ` : ''}${groupName}${roleStr} (${memberPaths.length}개: ${memberPaths.slice(0, 4).join(', ')}) · ${cellCount.toLocaleString()} cells${macroCount > 0 ? ` · ${macroCount} macro` : ''} (클릭: 단독 강조 · 드래그: 위치 조정${hasManualOffset ? ' · 더블클릭: 원위치' : ''})`
                  : `${layer.path} — ${cellCount.toLocaleString()} cells · ${formatArea(areaUm2)} (클릭: 단독 강조 · 드래그: 위치 조정)`
              const roleCls = stepRole === 'from' ? ' is-step-from' : stepRole === 'to' ? ' is-step-to' : isStepTrail ? ' is-step-trail' : ''
              return (
                <div key={`cell-lbl-${key}`}>
                  {(compact || isHov || hasManualOffset) && (
                    <span
                      className={`fp-cell-anchor-dot${focused ? ' is-focused' : ''}${dimmed ? ' is-dimmed' : ''}`}
                      style={{ left: rawAx, top: rawAy, color: layer.color }}
                      aria-hidden="true"
                    />
                  )}
                  <button
                    type="button"
                    data-pill-key={key}
                    data-bist-group={isBist ? bistGroup || undefined : undefined}
                    className={`fp-cell-pill fp-mod-marker${isNumOnly ? ' is-num-only' : ''}${roleCls}${focused ? ' is-focused' : ''}${dimmed ? ' is-dimmed' : ''}${isDraggingThis ? ' is-dragging' : ''}`}
                    style={isNumOnly
                      ? { left: lx, top: ly, background: layer.color }
                      : {
                          left: lx,
                          top: ly,
                          borderLeftColor: layer.color,
                          ...(focused ? { borderTopColor: layer.color, borderRightColor: layer.color, borderBottomColor: layer.color } : {}),
                        }}
                    title={pillTitle}
                    onMouseDown={e => startPillDrag(e, item)}
                    onDoubleClick={e => {
                      e.stopPropagation()
                      if (!hasManualOffset) return
                      const nextOffsets = { ...(currentViewStateRef.current.groupPillOffsets || {}) }
                      delete nextOffsets[key]
                      const nextState: CanvasViewState = { ...currentViewStateRef.current, groupPillOffsets: nextOffsets }
                      currentViewStateRef.current = nextState
                      setGroupPillOffsets(nextOffsets)
                      emitViewStateNow(nextState)
                    }}
                    onMouseEnter={() => {
                      if (flowDragRef.current) return
                      if (isBist && bistGroup) setHoveredBistGroup(bistGroup)
                      else setHoveredModule(key)
                    }}
                    onMouseLeave={() => {
                      if (flowDragRef.current) return
                      if (isBist && bistGroup) setHoveredBistGroup(prev => (prev === bistGroup ? '' : prev))
                      else setHoveredModule(prev => (prev === key ? '' : prev))
                    }}
                    onClick={() => {
                      if (flowDragMovedRef.current) {
                        flowDragMovedRef.current = false
                        return
                      }
                      if (isBist && bistGroup) {
                        onSelectBistGroup?.(selectedBistGroup === bistGroup ? '' : bistGroup)
                      } else {
                        onFocusModule(key === selectedModule && cellLegendItems.length > 1 ? '' : key)
                      }
                    }}
                  >
                    {isNumOnly && grpOrder ? (
                      <span>{grpOrder}</span>
                    ) : (
                      <>
                        {grpOrder ? (
                          <em className="fp-cell-pill-order" style={{ background: layer.color }}>{grpOrder}</em>
                        ) : (
                          <i style={{ background: layer.color }} aria-hidden="true" />
                        )}
                        <span>{label}</span>
                      </>
                    )}
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {(groupFlowOverlay.segments.length > 0 || cellLabelLayout.items.some(it => it.hasManualOffset)) && (
          <svg
            className="fp-group-flow-overlay"
            width={stageSize.w}
            height={stageSize.h}
            viewBox={`0 0 ${Math.max(1, stageSize.w)} ${Math.max(1, stageSize.h)}`}
            aria-label="그룹 순서 Data Path 화살표"
          >
            {/* Subtle dashed tether showing physical centroid when user dragged a pill away */}
            {cellLabelLayout.items.map(it => {
              if (!it.hasManualOffset) return null
              const cx = it.px + it.pillW * 0.5
              const cy = it.py + it.pillH * 0.5
              if (Math.hypot(cx - it.rawAx, cy - it.rawAy) <= 12) return null
              return (
                <line
                  key={`tether-${it.key}`}
                  x1={it.rawAx}
                  y1={it.rawAy}
                  x2={cx}
                  y2={cy}
                  className="fp-gf-tether"
                  stroke={it.layer.color}
                  opacity={it.dimmed ? 0.15 : 0.45}
                />
              )
            })}

            {groupFlowOverlay.segments.map(seg => {
              const d = `M ${seg.x1} ${seg.y1} Q ${seg.qx} ${seg.qy} ${seg.x2} ${seg.y2}`
              if (seg.isTrail) {
                return (
                  <g key={seg.id} className="fp-gf-seg is-trail">
                    <path d={d} className="fp-gf-line" />
                    <g transform={`translate(${seg.mx}, ${seg.my}) rotate(${seg.angleDeg})`}>
                      {seg.bidirectional ? (
                        <>
                          <path d="M1 -3.4 L6.5 0 L1 3.4 L2.4 0 Z" className="fp-gf-arrow" />
                          <path d="M-1 -3.4 L-6.5 0 L-1 3.4 L-2.4 0 Z" className="fp-gf-arrow" />
                        </>
                      ) : (
                        <path d="M-6 -4 L4 0 L-6 4 L-3.6 0 Z" className="fp-gf-arrow" />
                      )}
                    </g>
                  </g>
                )
              }
              const isDrag = draggingFlowId === seg.id
              const styleCls = seg.style === 'thick' ? ' is-thick' : seg.style === 'dashed' ? ' is-dashed' : ''
              const detourCls = seg.isDetour ? ' is-detour' : ''
              const denseCls = seg.denseBg ? ' is-dense-bg' : ''
              const arrowStr = seg.bidirectional ? '↔' : '→'
              const stepTag = seg.stepIndex ? `Step ${seg.stepIndex} · ` : ''
              const distStr = seg.manhattanUm !== null ? ` · ${seg.manhattanUm.toLocaleString()} µm` : ''
              const lblStr = seg.label ? ` · ${seg.label}` : ''
              const detourStr = seg.isDetour ? ' · ⚠ 역행/우회 의심' : ''
              const clickHint = groupFlowOverlay.stepMode === 'all' && seg.stepIndex && onSelectFlowStep
                ? ' · 클릭: 해당 Step 보기'
                : ''
              const segTitle = `${stepTag}${seg.fromName} ${arrowStr} ${seg.toName}${lblStr}${distStr}${detourStr} (드래그: 곡선 조정${seg.isManual ? ' · 더블클릭: 자동 복원' : ''}${clickHint})`
              const stepPrefix = groupFlowOverlay.stepMode === 'all' && seg.highlighted && seg.stepIndex ? `S${seg.stepIndex}` : ''
              const badgeText = [
                stepPrefix,
                seg.showLabel ? seg.label : '',
                seg.highlighted && seg.manhattanUm !== null ? `${seg.manhattanUm.toLocaleString()}µm` : '',
              ].filter(Boolean).join(' · ')
              const badgeW = badgeText ? Math.min(168, Math.max(32, badgeText.length * 6.2 + 12)) : 0
              // Offset edge label perpendicular to the edge so it never overlaps the midpoint arrow
              const isSteepVertical = Math.abs(seg.uy) > 0.72
              const lblOffsetX = isSteepVertical ? badgeW * 0.5 + 11 : 0
              const lblOffsetY = isSteepVertical ? 0 : -15
              return (
                <g
                  key={seg.id}
                  className={`fp-gf-seg${styleCls}${detourCls}${denseCls}${seg.highlighted ? ' is-highlighted' : ''}${isDrag ? ' is-dragging' : ''}`}
                  opacity={seg.dimmed ? 0.18 : seg.denseBg ? 0.45 : 1}
                >
                  {!seg.denseBg && <path d={d} className="fp-gf-halo" />}
                  <path d={d} className="fp-gf-line" />
                  <g
                    data-flow-seg-id={seg.id}
                    className={`fp-gf-handle${tool === 'inspect' ? ' is-interactive' : ''}${seg.isManual ? ' is-manual' : ''}`}
                    transform={`translate(${seg.mx}, ${seg.my})`}
                    onMouseDown={e => startArcDrag(e, seg)}
                    onClick={e => {
                      if (flowDragMovedRef.current) return
                      if (groupFlowOverlay.stepMode === 'all' && seg.stepIndex && onSelectFlowStep) {
                        e.stopPropagation()
                        onSelectFlowStep(seg.stepIndex)
                      }
                    }}
                    onMouseEnter={() => {
                      if (!flowDragRef.current) setHoveredFlowSegId(seg.id)
                    }}
                    onMouseLeave={() => {
                      if (!flowDragRef.current) setHoveredFlowSegId(prev => (prev === seg.id ? '' : prev))
                    }}
                    onDoubleClick={e => {
                      e.stopPropagation()
                      if (!seg.isManual) return
                      const nextOffsets = { ...(currentViewStateRef.current.groupFlowArcOffsets || {}) }
                      delete nextOffsets[seg.id]
                      const nextState: CanvasViewState = { ...currentViewStateRef.current, groupFlowArcOffsets: nextOffsets }
                      currentViewStateRef.current = nextState
                      setGroupFlowArcOffsets(nextOffsets)
                      emitViewStateNow(nextState)
                    }}
                  >
                    <title>{segTitle}</title>
                    <circle r={12} className="fp-gf-hit" />
                    <circle r={8.5} className="fp-gf-ring" />
                    <g transform={`rotate(${seg.angleDeg})`}>
                      {seg.bidirectional ? (
                        <>
                          <path d="M1 -4.8 L9.5 0 L1 4.8 L3.2 0 Z" className="fp-gf-arrow" />
                          <path d="M-1 -4.8 L-9.5 0 L-1 4.8 L-3.2 0 Z" className="fp-gf-arrow" />
                        </>
                      ) : (
                        <path
                          d={seg.style === 'thick' ? 'M-9 -6.2 L6.5 0 L-9 6.2 L-5.5 0 Z' : 'M-8 -5.5 L5 0 L-8 5.5 L-5 0 Z'}
                          className="fp-gf-arrow"
                        />
                      )}
                    </g>
                    {badgeText && (
                      <g transform={`translate(${lblOffsetX}, ${lblOffsetY})`} className="fp-gf-edge-label-wrap">
                        <rect x={-badgeW * 0.5} y={-8} width={badgeW} height={16} rx={8} className="fp-gf-edge-label-bg" />
                        <text x={0} y={3.2} textAnchor="middle" className="fp-gf-edge-label-text">
                          {badgeText}
                        </text>
                      </g>
                    )}
                  </g>
                </g>
              )
            })}
            {groupFlowOverlay.nodes.map(nd => (
              !nd.hasPill ? (
                <circle
                  key={`gfn-${nd.key}`}
                  cx={nd.sx}
                  cy={nd.sy}
                  r={4.2}
                  fill={nd.color}
                  stroke="#ffffff"
                  strokeWidth={1.8}
                  opacity={nd.dimmed ? 0.25 : 1}
                />
              ) : null
            ))}
          </svg>
        )}

        {!isOffscreenCapture && (
          <HoveredCellHighlightOverlay
            hoveredCellStore={hoveredCellStore}
            fallbackHoveredCell={hoveredCell}
            k={k}
            vbX={vbX}
            vbY={vbY}
            stageSize={stageSize}
          />
        )}
    </>
  )
}
