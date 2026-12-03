import type { RefObject } from 'react'
import { Lock } from 'lucide-react'
import {
  DEF_TO_ICC2,
  orientedSize,
  polygonArea,
  type EffectiveMacroBox,
} from '../floorplanApi'
import { depthColorHex, type CtsPackStore } from '../ctsPack'
import { PT_RESOLUTION_LABEL, formatPtTime, type ResolvedPtTimingPath } from '../ptTiming'
import {
  KIND_LABEL,
  PIN_DIRECTION_KR,
  PIN_SIDE_LABEL,
  type VisiblePinEntry,
} from './types'
import { formatArea, formatUm } from './helpers'

export type HoveredSinkRecord = NonNullable<ReturnType<CtsPackStore['getSinkRecord']>>

export interface CanvasHoverPopoverProps {
  popoverRef: RefObject<HTMLDivElement | null>
  stageSize: { w: number; h: number }
  isDarkTheme: boolean
  ctsActive: boolean
  ctsPackStore?: CtsPackStore | null
  hoveredSinkRec: HoveredSinkRecord | null
  sinkTipPos: { x: number; y: number } | null
  hovered: EffectiveMacroBox | undefined
  hoveredIsAhb: boolean
  bistControllerMacroMap: Map<string, { bistGroup: string; color: string; controller: string }>
  hoveredPin: VisiblePinEntry | undefined
  hoveredPtPath: ResolvedPtTimingPath | undefined
}

export function CanvasHoverPopover({
  popoverRef,
  stageSize,
  isDarkTheme,
  ctsActive,
  ctsPackStore,
  hoveredSinkRec,
  sinkTipPos,
  hovered,
  hoveredIsAhb,
  bistControllerMacroMap,
  hoveredPin,
  hoveredPtPath,
}: CanvasHoverPopoverProps) {
  return (
    <>
        {!hoveredPin && ctsActive && hoveredSinkRec && sinkTipPos && (
          <div
            className="fp-macro-popover fp-sink-popover"
            role="tooltip"
            style={{
              transform: `translate(${Math.min(Math.max(10, sinkTipPos.x + 14), Math.max(10, stageSize.w - 255))}px, ${Math.min(Math.max(10, sinkTipPos.y + 14), Math.max(10, stageSize.h - 135))}px)`,
            }}
          >
            <div className="fp-pop-head">
              <span className="fp-cts-kind-tag">{hoveredSinkRec.kind}</span>
              <span className="fp-cts-lvl-tag" style={{ borderColor: depthColorHex(hoveredSinkRec.depth, isDarkTheme), color: depthColorHex(hoveredSinkRec.depth, isDarkTheme) }}>
                L{hoveredSinkRec.depth}
              </span>
              {hoveredSinkRec.outOfBound && <span className="fp-cts-oob-tag">Bound 이탈</span>}
            </div>
            <strong>{hoveredSinkRec.label}</strong>
            <div className="fp-sink-pop-grid">
              <span>Clock: <b>{hoveredSinkRec.clockName}{ctsPackStore && ctsPackStore.isClockGenerated(hoveredSinkRec.clockId) ? ' [G]' : ''}</b></span>
              <span>Skew Grp: <b>{hoveredSinkRec.skewGroupName}</b></span>
              <span>Arrival: <b>{hoveredSinkRec.arrivalPs !== null ? `${hoveredSinkRec.arrivalPs} ps` : '—'}</b></span>
              <span>Skew: <b>{hoveredSinkRec.skewPs !== null ? `${hoveredSinkRec.skewPs >= 0 ? '+' : ''}${hoveredSinkRec.skewPs} ps` : '—'}</b></span>
              <span>Slew: <b>{hoveredSinkRec.slewPs !== null ? `${hoveredSinkRec.slewPs} ps` : '—'}</b></span>
              <span>Bound: <b>{hoveredSinkRec.boundName}</b></span>
            </div>
            <small className="fp-sink-pop-hint">클릭하여 Root → Sink 경로 추적</small>
          </div>
        )}

        {hovered && !(ctsActive && hoveredSinkRec && sinkTipPos) && (
          <div ref={popoverRef} className="fp-macro-popover" role="tooltip">
            <div className="fp-pop-head">
              <span className={`fp-kind-tag kind-${hovered.kind}`}>{KIND_LABEL[hovered.kind] || hovered.kind}</span>
              {hoveredIsAhb && <span className="fp-pop-flag is-ahb">AHB Access</span>}
              {hovered.locked && <span className="fp-pop-flag is-locked"><Lock size={11} aria-hidden="true" />잠금</span>}
              {hovered.changed && <span className="fp-pop-flag is-changed">Δ 변경</span>}
            </div>
            <div className="fp-pop-name">{hovered.inst_name}</div>
            <dl className="fp-pop-grid">
              <dt>Master</dt><dd>{hovered.master}</dd>
              <dt>원점</dt><dd>{formatUm(hovered.llx)}, {formatUm(hovered.lly)} µm</dd>
              <dt>크기</dt><dd>{orientedSize(hovered.width, hovered.height, hovered.orient).map(formatUm).join(' × ')} µm</dd>
              {hovered.polygon && hovered.polygon.length >= 3 && (
                <><dt>형태</dt><dd>다각형 ({hovered.polygon.length}꼭짓점 · 실면적 {formatArea(polygonArea(hovered.polygon))})</dd></>
              )}
              <dt>방향</dt><dd>{hovered.orient} <span className="fp-pop-dim">/ {DEF_TO_ICC2[hovered.orient]}</span></dd>
              <dt>상태</dt><dd>{hovered.status}</dd>
              {hovered.bist_group ? (
                <><dt>BIST</dt><dd>{hovered.bist_group}{hovered.bist_controller ? <span className="fp-pop-dim"> · {hovered.bist_controller}</span> : null}</dd></>
              ) : bistControllerMacroMap.get(hovered.inst_name) ? (
                <><dt>BIST Ctrl</dt><dd>{bistControllerMacroMap.get(hovered.inst_name)!.bistGroup}</dd></>
              ) : null}
            </dl>
            {hovered.attributes && Object.keys(hovered.attributes).length > 0 && (
              <div className="fp-pop-attrs">
                {Object.entries(hovered.attributes).map(([key, value]) => (
                  <span key={key}>{key}=<b>{String(value)}</b></span>
                ))}
              </div>
            )}
          </div>
        )}

        {!hovered && hoveredPin && (
          <div ref={popoverRef} className="fp-macro-popover fp-pin-popover" role="tooltip">
            <div className="fp-pop-head">
              <span className={`fp-pin-dir-tag ${hoveredPin.marker.dirClass}`}>
                <i className="fp-pin-dir-glyph" aria-hidden="true"><b>{hoveredPin.marker.label}</b></i>
                {hoveredPin.pin.direction}
              </span>
              {hoveredPin.clusterCount > 1 && (
                <span className="fp-pop-flag is-pin-cluster">{hoveredPin.clusterCount}개 포트</span>
              )}
            </div>
            <div className="fp-pop-name">
              {hoveredPin.pin.name}
              {hoveredPin.clusterCount > 1 && (
                <span className="fp-pop-dim"> 외 {hoveredPin.clusterCount - 1}개</span>
              )}
            </div>
            <dl className="fp-pop-grid">
              <dt>방향</dt>
              <dd>{PIN_DIRECTION_KR[hoveredPin.pin.direction] || hoveredPin.pin.direction} <span className="fp-pop-dim">/ {hoveredPin.pin.direction}</span></dd>
              <dt>좌표</dt>
              <dd>{formatUm(hoveredPin.pin.x)}, {formatUm(hoveredPin.pin.y)} µm</dd>
              <dt>위치</dt>
              <dd>{PIN_SIDE_LABEL[hoveredPin.pin.side] || hoveredPin.pin.side}</dd>
              {hoveredPin.clusterCount === 1 && hoveredPin.pin.layer && (
                <><dt>레이어</dt><dd>{hoveredPin.pin.layer}</dd></>
              )}
              {hoveredPin.clusterCount > 1 && hoveredPin.clusterLayers.length > 0 && (
                <><dt>레이어</dt><dd>{hoveredPin.clusterLayers.join(', ')}</dd></>
              )}
            </dl>
            {hoveredPin.clusterCount > 1 && (
              <>
                <div className="fp-pin-pop-list">
                  {hoveredPin.sampleNames.map(name => (
                    <span key={name}>{name}</span>
                  ))}
                  {hoveredPin.clusterCount > hoveredPin.sampleNames.length && (
                    <span className="is-more">+{hoveredPin.clusterCount - hoveredPin.sampleNames.length}개 더</span>
                  )}
                </div>
                <small className="fp-sink-pop-hint">확대하면 개별 IO 포트를 확인할 수 있습니다</small>
              </>
            )}
          </div>
        )}

        {!hovered && !hoveredPin && hoveredPtPath && (
          <div ref={popoverRef} className="fp-macro-popover fp-pt-popover" role="tooltip">
            <div className="fp-pop-head">
              <span className="fp-pt-pop-badge" style={{ background: hoveredPtPath.color }}>
                PT #{hoveredPtPath.path.index + 1}
              </span>
              <span className={`fp-pt-slack is-${hoveredPtPath.path.status.toLowerCase()}`}>
                {hoveredPtPath.path.slack !== null
                  ? `slack ${formatPtTime(hoveredPtPath.path.slack, hoveredPtPath.path.timeUnit, true)} (${hoveredPtPath.path.status})`
                  : hoveredPtPath.path.status}
              </span>
              {hoveredPtPath.path.pathGroup && (
                <span className="fp-pop-dim">{hoveredPtPath.path.pathGroup}</span>
              )}
            </div>
            <dl className="fp-pop-grid">
              <dt>Start (S)</dt>
              <dd>
                {hoveredPtPath.start.rawName}
                <span className="fp-pop-dim"> · {PT_RESOLUTION_LABEL[hoveredPtPath.start.kind]}{hoveredPtPath.start.matchedLabel && hoveredPtPath.start.matchedLabel !== hoveredPtPath.start.rawName ? ` (${hoveredPtPath.start.matchedLabel})` : ''}</span>
              </dd>
              <dt>End (E)</dt>
              <dd>
                {hoveredPtPath.end.rawName}
                <span className="fp-pop-dim"> · {PT_RESOLUTION_LABEL[hoveredPtPath.end.kind]}{hoveredPtPath.end.matchedLabel && hoveredPtPath.end.matchedLabel !== hoveredPtPath.end.rawName ? ` (${hoveredPtPath.end.matchedLabel})` : ''}</span>
              </dd>
              {hoveredPtPath.manhattanUm !== null && (
                <>
                  <dt>거리</dt>
                  <dd>
                    Manhattan {formatUm(hoveredPtPath.manhattanUm)} µm
                    {hoveredPtPath.euclideanUm !== null && (
                      <span className="fp-pop-dim"> · 직선 {formatUm(hoveredPtPath.euclideanUm)} µm</span>
                    )}
                  </dd>
                </>
              )}
              {(hoveredPtPath.path.arrivalTime !== null || hoveredPtPath.path.requiredTime !== null) && (
                <>
                  <dt>타이밍</dt>
                  <dd>
                    Arr {formatPtTime(hoveredPtPath.path.arrivalTime, hoveredPtPath.path.timeUnit)}
                    {' · '}Req {formatPtTime(hoveredPtPath.path.requiredTime, hoveredPtPath.path.timeUnit)}
                  </dd>
                </>
              )}
              {hoveredPtPath.path.stages.length > 0 && (
                <>
                  <dt>경로 단계</dt>
                  <dd>{hoveredPtPath.path.stages.length} stages (매칭 {hoveredPtPath.resolvedStageCount})</dd>
                </>
              )}
            </dl>
          </div>
        )}
    </>
  )
}
