import { useSyncExternalStore, type Dispatch, type MouseEvent, type MutableRefObject, type SetStateAction } from 'react'
import type { CanvasTool, CanvasViewState, CellLegendItem, HoveredCellInfo } from './types'
import type { CellLabelLayoutResult, GroupFlowOverlayResult } from './flowLabelLayout'
import type { BoundTransformDraft } from './UserBoundsOverlay'
import type { HoveredCellStore } from './useFloorplanCellHover'
import { flowNode, flowStroke } from './flowStroke'
import { formatArea } from './helpers'
import { useTranslation } from 'react-i18next'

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
  hoveredFlowSegId: string
  /** Opens or narrows a subgraph of the flow; true when the selection stays as it is. */
  openFlowUnit: (key: string) => boolean
}

function FlowNodeShape({ item }: { item: CellLabelLayoutResult['items'][number] }) {
  const n = flowNode(item)
  const line = { stroke: n.stroke, strokeWidth: n.strokeWidth }
  return (
    <svg width={item.pillW} height={item.pillH} aria-hidden="true">
      {n.behind && <path d={n.behind} className="fp-fn-line" style={line} />}
      <path d={n.path} className="fp-fn-base" />
      <path d={n.path} style={{ ...line, fill: n.fill, fillOpacity: n.fillOpacity, strokeDasharray: n.dash || undefined, strokeLinejoin: 'round' }} />
      <text x={n.textX} y={n.textY} dy="0.36em" className="fp-fn-text" style={{ fill: n.ink }}>{item.label}</text>
    </svg>
  )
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
  hoveredFlowSegId,
  openFlowUnit,
}: CellPillOverlayProps) {
  const { t } = useTranslation()
  const hoveredOne = draggingFlowId || hoveredFlowSegId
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
                isTag,
                isUnit,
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
              const roleStr = stepRole === 'from' ? ` ${t('· 현재 Step 출발')}` : stepRole === 'to' ? ` ${t('· 현재 Step 도착')}` : stepRole === 'both' ? ` ${t('· 현재 Step')}` : isStepTrail ? ` ${t('· 이전 Step')}` : ''
              const pillTitle = isBist
                ? t('{{bistGroup}} · {{count}}개 SRAM{{bistController}} · 최대 이격 {{bistMaxSpanUm}} µm (클릭: 단독 강조 · 드래그: 위치 조정{{hasManualOffset}})', { bistGroup, count: bistMemberCount, bistController: bistController ? ` · Controller: ${bistController}${cellCount > 0 ? ` (${cellCount.toLocaleString()} cells)` : (bistCtrlMacroCount > 0 ? ` (${bistCtrlMacroCount} macro)` : '')}` : '', bistMaxSpanUm, hasManualOffset: hasManualOffset ? ` ${t('· 더블클릭: 원위치')}` : '' })
                : groupName
                  ? t('{{grpOrder}}{{groupName}}{{roleStr}} ({{count}}개: {{memberPaths}}) · {{cellCount}} cells{{macroCount}} (클릭: 단독 강조 · 드래그: 위치 조정{{hasManualOffset}})', { grpOrder: grpOrder ? `${grpOrder}. ` : '', groupName, roleStr, count: memberPaths.length, memberPaths: memberPaths.slice(0, 4).join(', '), cellCount: cellCount.toLocaleString(), macroCount: macroCount > 0 ? ` · ${macroCount} macro` : '', hasManualOffset: hasManualOffset ? ` ${t('· 더블클릭: 원위치')}` : '' })
                  : t('{{path}} — {{cellCount}} cells · {{areaUm2}} (클릭: 단독 강조 · 드래그: 위치 조정)', { path: layer.path, cellCount: cellCount.toLocaleString(), areaUm2: formatArea(areaUm2) })
              const roleCls = stepRole === 'from' ? ' is-step-from' : stepRole === 'to' ? ' is-step-to' : isStepTrail ? ' is-step-trail' : ''
              return (
                <div key={`cell-lbl-${key}`}>
                  {(hasManualOffset || (!isTag && (compact || isHov))) && (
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
                    className={`fp-cell-pill fp-mod-marker${isNumOnly ? ' is-num-only' : isTag ? ` is-tag${isUnit ? ' is-unit' : ''}` : ''}${isNumOnly && groupFlowOverlay.isDag ? ' is-small' : ''}${roleCls}${focused ? ' is-focused' : ''}${dimmed ? ' is-dimmed' : ''}${isDraggingThis ? ' is-dragging' : ''}`}
                    style={isNumOnly
                      ? { left: lx, top: ly, background: layer.color }
                      : isTag
                      ? { left: lx, top: ly, width: item.pillW, height: item.pillH }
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
                      } else if (!openFlowUnit(key)) {
                        onFocusModule(key === selectedModule && cellLegendItems.length > 1 ? '' : key)
                      }
                    }}
                  >
                    {isTag ? (
                      <FlowNodeShape item={item} />
                    ) : isNumOnly && grpOrder ? (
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
            aria-label={t('그룹 순서 Data Path 화살표')}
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
              const look = flowStroke(seg, 'var(--ink)')
              const isDrag = draggingFlowId === seg.id
              const arrowStr = seg.bidirectional ? '↔' : '→'
              const stepTag = seg.stepIndex ? `Step ${seg.stepIndex} · ` : ''
              const distStr = seg.manhattanUm !== null ? ` · ${seg.manhattanUm.toLocaleString()} µm` : ''
              const lblStr = seg.label ? ` · ${seg.label}` : ''
              const detourStr = seg.isDetour ? ` ${t('· ⚠ 역행/우회 의심')}` : ''
              const clickHint = groupFlowOverlay.stepMode === 'all' && seg.stepIndex && onSelectFlowStep
                ? ` ${t('· 클릭: 해당 Step 보기')}`
                : ''
              const segTitle = t('{{stepTag}}{{fromName}} {{arrowStr}} {{toName}}{{lblStr}}{{distStr}}{{detourStr}} (드래그: 곡선 조정{{isManual}}{{clickHint}})', { stepTag, fromName: seg.fromName, arrowStr, toName: seg.toName, lblStr, distStr, detourStr, isManual: seg.isManual ? ` ${t('· 더블클릭: 자동 복원')}` : '', clickHint })
              const badgeText = [
                seg.showLabel ? seg.label : '',
                hoveredOne === seg.id && seg.manhattanUm !== null ? `${seg.manhattanUm.toLocaleString()}µm` : '',
              ].filter(Boolean).join(' · ')
              const canPoint = tool === 'inspect' && !seg.isTrail
              const point = {
                onMouseEnter: () => { if (!flowDragRef.current) setHoveredFlowSegId(seg.id) },
                onMouseLeave: () => { if (!flowDragRef.current) setHoveredFlowSegId(prev => (prev === seg.id ? '' : prev)) },
              }
              return (
                <g
                  key={seg.id}
                  className={`fp-gf-seg${seg.highlighted || seg.showLabel ? ' is-live' : ''}${isDrag ? ' is-dragging' : ''}`}
                  style={{ color: look.color, opacity: look.opacity }}
                >
                  <path d={look.d} className="fp-gf-halo" strokeWidth={look.width + 2.4} />
                  <path d={look.d} className="fp-gf-line" strokeWidth={look.width} strokeDasharray={look.dash || undefined} />
                  <path d={look.heads} className="fp-gf-head" />
                  {(seg.highlighted || seg.showLabel) && !seg.bidirectional && <path d={look.d} className="fp-gf-run" strokeWidth={look.width + 2.6} />}
                  {canPoint && <path d={look.d} className="fp-gf-hit" {...point}><title>{segTitle}</title></path>}
                  <g
                    data-flow-seg-id={seg.id}
                    className={`fp-gf-handle${canPoint ? ' is-interactive' : ''}`}
                    transform={`translate(${seg.mx}, ${seg.my})`}
                    {...point}
                    onMouseDown={e => startArcDrag(e, seg)}
                    onClick={e => {
                      if (flowDragMovedRef.current) return
                      if (groupFlowOverlay.stepMode === 'all' && seg.stepIndex && onSelectFlowStep) {
                        e.stopPropagation()
                        onSelectFlowStep(seg.stepIndex)
                      }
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
                    <circle r={7} className="fp-gf-grip" />
                    <circle r={3.5} className="fp-gf-ring" />
                    {badgeText && <text y={3.5} textAnchor="middle" className={`fp-gf-text${seg.isDetour ? ' is-detour' : ''}`}>{badgeText}</text>}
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
