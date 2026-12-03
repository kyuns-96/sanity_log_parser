import type { Dispatch, MouseEvent, MutableRefObject, SetStateAction } from 'react'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import type { CanvasTool, CanvasViewState, CellLegendItem, HoveredCellInfo } from './types'
import type { CellLabelLayoutResult, GroupFlowOverlayResult } from './flowLabelLayout'
import type { BoundTransformDraft } from './UserBoundsOverlay'
import { formatArea } from './helpers'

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
  highlightedCell?: ResolvedCellNameEntry | null
  hoveredCell?: HoveredCellInfo | null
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
  highlightedCell,
  hoveredCell,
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
              const grpOrder = !isBist && (groupFlowOverlay.segments.length > 0 || isNumOnly) ? groupOrderByKey.get(key) : undefined
              const isDraggingThis = draggingFlowId === key
              const pillTitle = isBist
                ? `${bistGroup} · ${bistMemberCount}개 SRAM${bistController ? ` · Controller: ${bistController}${cellCount > 0 ? ` (${cellCount.toLocaleString()} cells)` : (bistCtrlMacroCount > 0 ? ` (${bistCtrlMacroCount} macro)` : '')}` : ''} · 최대 이격 ${bistMaxSpanUm} µm (클릭: 단독 강조 · 드래그: 위치 조정${hasManualOffset ? ' · 더블클릭: 원위치' : ''})`
                : groupName
                  ? `${grpOrder ? `${grpOrder}. ` : ''}${groupName} (${memberPaths.length}개: ${memberPaths.slice(0, 4).join(', ')}) · ${cellCount.toLocaleString()} cells${macroCount > 0 ? ` · ${macroCount} macro` : ''} (클릭: 단독 강조 · 드래그: 위치 조정${hasManualOffset ? ' · 더블클릭: 원위치' : ''})`
                  : `${layer.path} — ${cellCount.toLocaleString()} cells · ${formatArea(areaUm2)} (클릭: 단독 강조 · 드래그: 위치 조정)`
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
                    className={`fp-cell-pill fp-mod-marker${isNumOnly ? ' is-num-only' : ''}${focused ? ' is-focused' : ''}${dimmed ? ' is-dimmed' : ''}${isDraggingThis ? ' is-dragging' : ''}`}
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
              const isDrag = draggingFlowId === seg.id
              return (
                <g
                  key={seg.id}
                  className={`fp-gf-seg${seg.highlighted ? ' is-highlighted' : ''}${isDrag ? ' is-dragging' : ''}`}
                  opacity={seg.dimmed ? 0.22 : 1}
                >
                  <path d={d} className="fp-gf-halo" />
                  <path d={d} className="fp-gf-line" />
                  <g
                    data-flow-seg-id={seg.id}
                    className={`fp-gf-handle${tool === 'inspect' ? ' is-interactive' : ''}${seg.isManual ? ' is-manual' : ''}`}
                    transform={`translate(${seg.mx}, ${seg.my})`}
                    onMouseDown={e => startArcDrag(e, seg)}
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
                    <title>드래그하여 화살표 곡선 위치 조정{seg.isManual ? ' · 더블클릭으로 자동 경로 복원' : ''}</title>
                    <circle r={12} className="fp-gf-hit" />
                    <circle r={8.5} className="fp-gf-ring" />
                    <g transform={`rotate(${seg.angleDeg})`}>
                      <path d="M-8 -5.5 L5 0 L-8 5.5 L-5 0 Z" className="fp-gf-arrow" />
                    </g>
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

        {!isOffscreenCapture && hoveredCell && k > 0 && (() => {
          const { llx, lly, width, height, kind } = hoveredCell.hit
          const sx = (llx - vbX) / k
          const sy = (-(lly + height) - vbY) / k
          const sw = Math.max(2, width / k)
          const sh = Math.max(2, height / k)
          if (sx + sw < -20 || sx > stageSize.w + 20 || sy + sh < -20 || sy > stageSize.h + 20) return null
          const displayKind = hoveredCell.resolvedName?.kind ?? kind
          return (
            <svg
              className="fp-cell-hover-overlay"
              width={stageSize.w}
              height={stageSize.h}
              viewBox={`0 0 ${Math.max(1, stageSize.w)} ${Math.max(1, stageSize.h)}`}
              aria-hidden="true"
            >
              <g className={`fp-cell-hover-box is-${displayKind}`}>
                <rect x={sx} y={sy} width={sw} height={sh} rx={1} className="fp-cell-hover-halo" />
                <rect x={sx} y={sy} width={sw} height={sh} rx={1} className="fp-cell-hover-stroke" />
              </g>
            </svg>
          )
        })()}

        {!isOffscreenCapture && highlightedCell && k > 0 && (() => {
          const sx = (highlightedCell.x - vbX) / k
          const sy = (-highlightedCell.y - vbY) / k
          if (sx < -60 || sx > stageSize.w + 60 || sy < -60 || sy > stageSize.h + 60) return null
          const cKindTag = highlightedCell.kind === 'ff' ? 'FF' : highlightedCell.kind === 'lat' ? 'LAT' : 'CELL'
          const shortLeaf = highlightedCell.leafName.length > 26
            ? `${highlightedCell.leafName.slice(0, 25)}…`
            : highlightedCell.leafName
          const tagText = `${cKindTag} · ${shortLeaf}`
          const tagW = Math.max(76, Math.round(tagText.length * 6.8 + 18))
          const flipLeft = sx + 16 + tagW > stageSize.w - 12
          const rectX = flipLeft ? -(14 + tagW) : 14
          return (
            <svg
              className="fp-cell-pin-overlay"
              width={stageSize.w}
              height={stageSize.h}
              viewBox={`0 0 ${Math.max(1, stageSize.w)} ${Math.max(1, stageSize.h)}`}
              aria-hidden="true"
            >
              <g transform={`translate(${sx}, ${sy})`} className={`fp-cell-pin-marker is-${highlightedCell.kind}`}>
                <circle r={12} className="fp-cell-pin-halo" />
                <circle r={12} className="fp-cell-pin-ring" />
                <line x1={-18} y1={0} x2={-6} y2={0} className="fp-cell-pin-cross" />
                <line x1={6} y1={0} x2={18} y2={0} className="fp-cell-pin-cross" />
                <line x1={0} y1={-18} x2={0} y2={-6} className="fp-cell-pin-cross" />
                <line x1={0} y1={6} x2={0} y2={18} className="fp-cell-pin-cross" />
                <circle r={3} className="fp-cell-pin-dot" />
                <rect x={rectX} y={-23} width={tagW} height={22} rx={6} className="fp-cell-pin-pill" />
                <text x={rectX + 9} y={-8.5} className="fp-cell-pin-lbl">{tagText}</text>
              </g>
            </svg>
          )
        })()}
    </>
  )
}
