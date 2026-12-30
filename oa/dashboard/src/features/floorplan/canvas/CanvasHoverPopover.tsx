import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore, type RefObject } from 'react'
import { Lock } from 'lucide-react'
import {
  DEF_TO_ICC2,
  orientedSize,
  polygonArea,
  type EffectiveMacroBox,
} from '../floorplanApi'
import { depthColorHex, metalColorHex, type CtsPackStore, type CtsViewState } from '../ctsPack'
import type { HoveredNetRouteInfo, NetRouteHoverDiffStatus } from './useFloorplanNetRouteHover'
import { PT_RESOLUTION_LABEL, formatPtTime, type ResolvedPtTimingPath } from '../ptTiming'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import type { PinPackStore, ResolvedInstancePins } from '../pinPack'
import { DRIVE_CROSS_QUADRANTS, type DriveHoverDetail } from '../densityMap'
import {
  KIND_LABEL,
  PIN_DIRECTION_KR,
  PIN_SIDE_LABEL,
  type HoveredCellInfo,
  type VisiblePinEntry,
} from './types'
import type { HoveredCellStore } from './useFloorplanCellHover'
import type { PaintedCellItem, SelectedCellItem } from './cellPaintOverlay'
import { formatArea, formatCellArea, formatCellUm, formatUm } from './helpers'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

const NOOP_SUBSCRIBE = () => () => {}
const NULL_HOVER_CELL = (): HoveredCellInfo | null => null

export type HoveredSinkRecord = NonNullable<ReturnType<CtsPackStore['getSinkRecord']>>

export interface CanvasHoverPopoverProps {
  popoverRef: RefObject<HTMLDivElement | null>
  stageSize: { w: number; h: number }
  isDarkTheme: boolean
  ctsActive: boolean
  ctsLongestSinksActive?: boolean
  ctsPackStore?: CtsPackStore | null
  ctsView?: CtsViewState | null
  hoveredSinkRec: HoveredSinkRecord | null
  sinkTipPos: { x: number; y: number } | null
  hovered: EffectiveMacroBox | undefined
  hoveredIsAhb: boolean
  bistControllerMacroMap: Map<string, { bistGroup: string; color: string; controller: string }>
  hoveredPin: VisiblePinEntry | undefined
  hoveredPtPath: ResolvedPtTimingPath | undefined
  hoveredCell?: HoveredCellInfo | null
  hoveredCellStore?: HoveredCellStore | null
  hoveredCellPins?: ResolvedInstancePins | null
  pinPackStore?: PinPackStore | null
  pinPackRev?: number
  schedulePinPackRev?: () => void
  selectedCells?: ReadonlyMap<string, SelectedCellItem>
  paintedCells?: ReadonlyMap<string, PaintedCellItem>
  placePopover?: () => void
  hoveredMacroPins?: ResolvedInstancePins | null
  highlightedCell?: ResolvedCellNameEntry | null
  isSelectedCell?: boolean
  paintedCellColor?: string | null
  cellSelectMode?: boolean
  canSelectCell?: boolean
  hoveredDrive?: DriveHoverDetail | null
  hoveredNetRoute?: HoveredNetRouteInfo | null
}

const NET_ROUTE_DIFF_LABEL: Record<NetRouteHoverDiffStatus, string> = {
  get added() { return i18n.t('ECO 추가') },
  get removed() { return i18n.t('ECO 삭제') },
  get modified_new() { return i18n.t('ECO 변경 (신규)') },
  get modified_old() { return i18n.t('ECO 변경 (이전)') },
  get context() { return i18n.t('유지 배선') },
}

const NET_ROUTE_ORIENT_LABEL: Record<'H' | 'V' | 'D', string> = {
  get H() { return i18n.t('수평 (H)') },
  get V() { return i18n.t('수직 (V)') },
  get D() { return i18n.t('사선 (D)') },
}

const CELL_VT_CODE_BADGE: Record<number, { label: string; color: string }> = {
  1: { label: 'LVT', color: '#ea580c' },
  4: { label: 'LVT', color: '#ea580c' },
  5: { label: 'LVT_LLP', color: '#eab308' },
  8: { label: 'LVT_LLP', color: '#eab308' },
  2: { label: 'RVT', color: '#2563eb' },
  6: { label: 'RVT_LLP', color: '#06b6d4' },
  3: { label: 'HVT', color: '#15803d' },
  7: { label: 'HVT_LLP', color: '#84cc16' },
}

const CELL_DRIVE_CODE_BADGE: Record<number, string> = {
  1: '<1x',
  2: '1x–3x',
  3: '4x–7x',
  4: '≥8x',
}

const CELL_KIND_POPOVER_LABEL: Record<'std' | 'ff' | 'lat', string> = {
  get ff() { return i18n.t('FF · 플립플롭') },
  get lat() { return i18n.t('LAT · 래치') },
  get std() { return i18n.t('STD · 표준 셀') },
}

export function CanvasHoverPopover({
  popoverRef,
  stageSize,
  isDarkTheme,
  ctsActive,
  ctsLongestSinksActive = false,
  ctsPackStore,
  ctsView,
  hoveredSinkRec,
  sinkTipPos,
  hovered,
  hoveredIsAhb,
  bistControllerMacroMap,
  hoveredPin,
  hoveredPtPath,
  hoveredCell: hoveredCellProp,
  hoveredCellStore = null,
  hoveredCellPins: hoveredCellPinsProp = null,
  pinPackStore = null,
  pinPackRev = 0,
  schedulePinPackRev,
  selectedCells,
  paintedCells,
  placePopover,
  hoveredMacroPins = null,
  highlightedCell,
  isSelectedCell: isSelectedCellProp = false,
  paintedCellColor: paintedCellColorProp = null,
  cellSelectMode = false,
  canSelectCell = false,
  hoveredDrive = null,
  hoveredNetRoute = null,
}: CanvasHoverPopoverProps) {
  const { t } = useTranslation()
  const storeHoveredCell = useSyncExternalStore(
    hoveredCellStore ? hoveredCellStore.subscribe : NOOP_SUBSCRIBE,
    hoveredCellStore ? hoveredCellStore.getSnapshot : NULL_HOVER_CELL,
  )
  const hoveredCell = hoveredCellStore ? storeHoveredCell : (hoveredCellProp ?? null)

  const hoveredCellPins = useMemo<ResolvedInstancePins | null>(() => {
    if (hoveredCellPinsProp) return hoveredCellPinsProp
    if (!hoveredCell || !pinPackStore) return null
    return pinPackStore.getCellPinInfo(hoveredCell.hit)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinPackRev refreshes when hovered cell pin chunk finishes decoding
  }, [hoveredCellPinsProp, hoveredCell, pinPackStore, pinPackRev])

  // Debounce on-demand pin-chunk prefetch on hover (80ms) so fast mouse sweeps across dense cells
  // never spam pin chunk decodes or `pinPackRev` re-renders.
  useEffect(() => {
    if (!hoveredCell || !pinPackStore || !schedulePinPackRev) return
    const cIdx = hoveredCell.hit.chunkIndex
    if (cIdx < 0 || pinPackStore.getChunk(cIdx)) return
    const timer = window.setTimeout(() => {
      if (!pinPackStore.getChunk(cIdx)) {
        pinPackStore.ensureChunks([cIdx], schedulePinPackRev)
      }
    }, 80)
    return () => window.clearTimeout(timer)
  }, [hoveredCell?.hit.chunkIndex, pinPackStore, schedulePinPackRev])

  useLayoutEffect(() => {
    if (hoveredCell && placePopover) placePopover()
  }, [hoveredCell?.hit.key, hoveredCell?.resolvedName?.fullPath, hoveredCell?.nameLoading, hoveredCellPins, placePopover])

  const isSelectedCell = selectedCells
    ? Boolean(hoveredCell && selectedCells.has(hoveredCell.hit.key))
    : isSelectedCellProp
  const paintedCellColor = paintedCells
    ? (hoveredCell ? (paintedCells.get(hoveredCell.hit.key)?.color ?? null) : null)
    : paintedCellColorProp

  const showSinkPopover = Boolean(!hoveredPin && (ctsActive || ctsLongestSinksActive) && hoveredSinkRec && sinkTipPos)
  return (
    <>
        {showSinkPopover && hoveredSinkRec && sinkTipPos && (
          <div
            className="fp-macro-popover fp-sink-popover"
            role="tooltip"
            style={{
              transform: `translate(${Math.min(Math.max(10, sinkTipPos.x + 14), Math.max(10, stageSize.w - 270))}px, ${Math.min(Math.max(10, sinkTipPos.y + 14), Math.max(10, stageSize.h - 145))}px)`,
            }}
          >
            <div className="fp-pop-head">
              <span className="fp-cts-kind-tag">{hoveredSinkRec.kind}</span>
              {(() => {
                const ds = ctsPackStore && ctsView ? ctsPackStore.resolveDepthScale(ctsView) : null
                const col = depthColorHex(hoveredSinkRec.depth, isDarkTheme, ds ? { min: ds.scaleMin, max: ds.scaleMax } : null)
                return (
                  <span className="fp-cts-lvl-tag" style={{ borderColor: col, color: col }}>
                    L{hoveredSinkRec.depth}
                  </span>
                )
              })()}
              {hoveredSinkRec.outOfBound && <span className="fp-cts-oob-tag">{t('Bound 이탈')}</span>}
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
            <small className="fp-sink-pop-hint">{t('클릭하여 Root → Sink 경로 추적')}</small>
          </div>
        )}

        {hovered && !showSinkPopover && (
          <div ref={popoverRef} className="fp-macro-popover" role="tooltip">
            <div className="fp-pop-head">
              <span className={`fp-kind-tag kind-${hovered.kind}`}>{KIND_LABEL[hovered.kind] || hovered.kind}</span>
              {hoveredIsAhb && <span className="fp-pop-flag is-ahb">AHB Access</span>}
              {hovered.locked && <span className="fp-pop-flag is-locked"><Lock size={11} aria-hidden="true" />{t('잠금')}</span>}
              {hovered.changed && <span className="fp-pop-flag is-changed">{t('Δ 변경')}</span>}
            </div>
            <div className="fp-pop-name">{hovered.inst_name}</div>
            <dl className="fp-pop-grid">
              <dt>Master</dt><dd>{hovered.master}</dd>
              <dt>{t('원점')}</dt><dd>{formatUm(hovered.llx)}, {formatUm(hovered.lly)} µm</dd>
              <dt>{t('크기')}</dt><dd>{orientedSize(hovered.width, hovered.height, hovered.orient).map(formatUm).join(' × ')} µm</dd>
              {hovered.polygon && hovered.polygon.length >= 3 && (
                <><dt>{t('형태')}</dt><dd>{t('다각형 ({{polygonCount}}꼭짓점 · 실면적 {{polygon}})', { polygonCount: hovered.polygon.length, polygon: formatArea(polygonArea(hovered.polygon)) })}</dd></>
              )}
              <dt>{t('방향')}</dt><dd>{hovered.orient} <span className="fp-pop-dim">/ {DEF_TO_ICC2[hovered.orient]}</span></dd>
              <dt>{t('상태')}</dt><dd>{hovered.status}</dd>
              {hovered.bist_group ? (
                <><dt>BIST</dt><dd>{hovered.bist_group}{hovered.bist_controller ? <span className="fp-pop-dim"> · {hovered.bist_controller}</span> : null}</dd></>
              ) : bistControllerMacroMap.get(hovered.inst_name) ? (
                <><dt>BIST Ctrl</dt><dd>{bistControllerMacroMap.get(hovered.inst_name)!.bistGroup}</dd></>
              ) : null}
            </dl>
            {hoveredMacroPins && hoveredMacroPins.pins.length > 0 && (
              <div className="fp-pop-pins" aria-label={t('매크로 물리 핀 요약')}>
                <div className="fp-pop-pins-head">
                  <span><Trans t={t} i18nKey="물리 핀 <b>{{pinCount}}</b>개" values={{ pinCount: hoveredMacroPins.pins.length }} components={{ b: <b /> }} /></span>
                  <span className="fp-pop-dim">
                    IN {hoveredMacroPins.inputCount} · OUT {hoveredMacroPins.outputCount}
                    {hoveredMacroPins.clockCount > 0 ? ` · CLK ${hoveredMacroPins.clockCount}` : ''}
                  </span>
                </div>
                <div className="fp-pop-pin-chips">
                  {hoveredMacroPins.pins.slice(0, 12).map(p => (
                    <span
                      key={p.name}
                      className={`fp-pop-pin-chip ${p.use === 'CLOCK' ? 'is-clk' : p.direction === 'OUTPUT' ? 'is-out' : p.direction === 'INPUT' ? 'is-in' : 'is-io'}`}
                    >
                      <b>{p.name}</b>
                      {p.layers[0] && <em>{p.layers[0]}</em>}
                    </span>
                  ))}
                  {hoveredMacroPins.pins.length > 12 && (
                    <span className="fp-pop-pin-chip is-more">+{hoveredMacroPins.pins.length - 12}</span>
                  )}
                </div>
              </div>
            )}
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
                <span className="fp-pop-flag is-pin-cluster">{t('{{count}}개 포트', { count: hoveredPin.clusterCount })}</span>
              )}
            </div>
            <div className="fp-pop-name">
              {hoveredPin.pin.name}
              {hoveredPin.clusterCount > 1 && (
                <span className="fp-pop-dim"> {t('외 {{count}}개', { count: hoveredPin.clusterCount - 1 })}</span>
              )}
            </div>
            <dl className="fp-pop-grid">
              <dt>{t('방향')}</dt>
              <dd>{PIN_DIRECTION_KR[hoveredPin.pin.direction] || hoveredPin.pin.direction} <span className="fp-pop-dim">/ {hoveredPin.pin.direction}</span></dd>
              <dt>{t('좌표')}</dt>
              <dd>{formatUm(hoveredPin.pin.x)}, {formatUm(hoveredPin.pin.y)} µm</dd>
              <dt>{t('위치')}</dt>
              <dd>{PIN_SIDE_LABEL[hoveredPin.pin.side] || hoveredPin.pin.side}</dd>
              {hoveredPin.clusterCount === 1 && hoveredPin.pin.layer && (
                <><dt>{t('레이어')}</dt><dd>{hoveredPin.pin.layer}</dd></>
              )}
              {hoveredPin.clusterCount > 1 && hoveredPin.clusterLayers.length > 0 && (
                <><dt>{t('레이어')}</dt><dd>{hoveredPin.clusterLayers.join(', ')}</dd></>
              )}
            </dl>
            {hoveredPin.clusterCount > 1 && (
              <>
                <div className="fp-pin-pop-list">
                  {hoveredPin.sampleNames.map(name => (
                    <span key={name}>{name}</span>
                  ))}
                  {hoveredPin.clusterCount > hoveredPin.sampleNames.length && (
                    <span className="is-more">{t('+{{count}}개 더', { count: hoveredPin.clusterCount - hoveredPin.sampleNames.length })}</span>
                  )}
                </div>
                <small className="fp-sink-pop-hint">{t('확대하면 개별 IO 포트를 확인할 수 있습니다')}</small>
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
                  <dt>{t('거리')}</dt>
                  <dd>
                    Manhattan {formatUm(hoveredPtPath.manhattanUm)} µm
                    {hoveredPtPath.euclideanUm !== null && (
                      <span className="fp-pop-dim"> {t('· 직선 {{euclideanUm}} µm', { euclideanUm: formatUm(hoveredPtPath.euclideanUm) })}</span>
                    )}
                  </dd>
                </>
              )}
              {(hoveredPtPath.path.arrivalTime !== null || hoveredPtPath.path.requiredTime !== null) && (
                <>
                  <dt>{t('타이밍')}</dt>
                  <dd>
                    Arr {formatPtTime(hoveredPtPath.path.arrivalTime, hoveredPtPath.path.timeUnit)}
                    {' · '}Req {formatPtTime(hoveredPtPath.path.requiredTime, hoveredPtPath.path.timeUnit)}
                  </dd>
                </>
              )}
              {hoveredPtPath.path.stages.length > 0 && (
                <>
                  <dt>{t('경로 단계')}</dt>
                  <dd>{t('{{stageCount}} stages (매칭 {{resolvedStageCount}})', { stageCount: hoveredPtPath.path.stages.length, resolvedStageCount: hoveredPtPath.resolvedStageCount })}</dd>
                </>
              )}
            </dl>
          </div>
        )}

        {!hovered && !hoveredPin && !hoveredPtPath && !showSinkPopover && hoveredNetRoute && (() => {
          const { hit, status, net, diffStatus, fromCompareVersion, error } = hoveredNetRoute
          const layerColor = metalColorHex(hit.layer, hit.layerIdx)
          return (
            <div ref={popoverRef} className="fp-macro-popover fp-net-route-popover" role="tooltip">
              <div className="fp-pop-head">
                <span className="fp-pop-flag is-net-layer">
                  <i style={{ background: layerColor }} aria-hidden="true" />
                  {hit.layer}
                </span>
                <span className="fp-pop-flag is-net-orient">{NET_ROUTE_ORIENT_LABEL[hit.orientation]}</span>
                {diffStatus && (
                  <span className={`fp-pop-flag is-net-diff is-${diffStatus}`}>
                    {NET_ROUTE_DIFF_LABEL[diffStatus]}
                    {fromCompareVersion ? ` ${t('· 기준')}` : ''}
                  </span>
                )}
                {net?.ndr_name && (
                  <span className="fp-pop-flag is-net-ndr">NDR {net.ndr_name}</span>
                )}
              </div>
              <div className="fp-pop-name">
                {net ? (
                  net.name
                ) : status === 'loading' ? (
                  <span className="fp-pop-dim">{t('넷 정보 조회 중…')}</span>
                ) : status === 'error' ? (
                  <span className="fp-pop-dim">{t('조회 오류{{error}}', { error: error ? ` (${error})` : '' })}</span>
                ) : (
                  <span className="fp-pop-dim">{t('넷 정보 미매칭')}</span>
                )}
              </div>
              <dl className="fp-pop-grid">
                <dt>{t('세그먼트')}</dt>
                <dd>
                  {t('폭 {{widthUm}} µm · 길이 {{lengthUm}} µm', { widthUm: formatCellUm(hit.widthUm), lengthUm: formatCellUm(hit.lengthUm) })}
                </dd>
                <dt>{t('구간')}</dt>
                <dd>
                  ({formatUm(hit.x0)}, {formatUm(hit.y0)}) → ({formatUm(hit.x1)}, {formatUm(hit.y1)}) µm
                </dd>
                {net && (
                  <>
                    <dt>{t('전체 넷')}</dt>
                    <dd>
                      {t('총 {{totalLengthUm}} µm · {{segmentCount}} seg · {{viaCount}} via', { totalLengthUm: formatUm(net.total_length_um), segmentCount: net.segment_count.toLocaleString(), viaCount: net.via_count.toLocaleString() })}
                    </dd>
                  </>
                )}
              </dl>
              {net && net.layers.length > 0 && (
                <div className="fp-pop-pins" aria-label={t('레이어별 배선 분포')}>
                  <div className="fp-pop-pins-head">
                    <span><Trans t={t} i18nKey="레이어별 배선 <b>{{layerCount}}</b>개" values={{ layerCount: net.layers.length }} components={{ b: <b /> }} /></span>
                  </div>
                  <div className="fp-pop-pin-chips">
                    {net.layers.slice(0, 8).map(ls => (
                      <span key={ls.layer} className="fp-pop-pin-chip is-net-layer-chip">
                        <i style={{ background: metalColorHex(ls.layer, ls.layer_idx) }} aria-hidden="true" />
                        <b>{ls.layer}</b>
                        <em>{formatUm(ls.length_um)}µm ({ls.segment_count})</em>
                      </span>
                    ))}
                    {net.layers.length > 8 && (
                      <span className="fp-pop-pin-chip is-more">+{net.layers.length - 8}</span>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })()}

        {!hovered && !hoveredPin && !hoveredPtPath && !showSinkPopover && !hoveredNetRoute && hoveredCell && (() => {
          const { hit, layerColor, layerLabel, groupName, bistGroup, isHighlightedLayer, resolvedName, nameLoading, hasNamePack } = hoveredCell
          const displayKind = resolvedName?.kind ?? hit.kind
          const isSelected = isSelectedCell || Boolean(resolvedName && highlightedCell && highlightedCell.fullPath === resolvedName.fullPath)
          const hierDisplay = resolvedName?.parentPath || hit.nodePath
          const vtBadge = hit.vtCode ? CELL_VT_CODE_BADGE[hit.vtCode] ?? null : null
          const driveLabel = hit.driveCode ? CELL_DRIVE_CODE_BADGE[hit.driveCode] ?? null : null
          return (
            <div
              ref={popoverRef}
              className="fp-macro-popover fp-cell-popover"
              data-cell-kind={displayKind}
              data-cell-key={hit.key}
              role="tooltip"
            >
              <div className="fp-pop-head">
                <span className={`fp-cell-kind-tag is-${displayKind}`}>
                  {CELL_KIND_POPOVER_LABEL[displayKind]}
                </span>
                {vtBadge && (
                  <span className="fp-pop-flag is-cell-vt" title={t('Vth 클래스: {{label}}', { label: vtBadge.label })}>
                    <i style={{ background: vtBadge.color }} aria-hidden="true" />
                    {vtBadge.label}
                  </span>
                )}
                {driveLabel && (
                  <span className="fp-pop-flag is-cell-drive" title={t('Drive Strength 구간: {{driveLabel}}', { driveLabel })}>
                    {driveLabel}
                  </span>
                )}
                {isHighlightedLayer && layerColor && layerLabel && (
                  <span className="fp-pop-flag is-cell-layer">
                    <i style={{ background: layerColor }} aria-hidden="true" />
                    {groupName || layerLabel}
                  </span>
                )}
                {bistGroup && (
                  <span className="fp-pop-flag is-cell-bist">BIST Ctrl</span>
                )}
                {paintedCellColor && (
                  <span className="fp-pop-flag is-cell-layer">
                    <i style={{ background: paintedCellColor }} aria-hidden="true" />
                    {t('색칠됨')}
                  </span>
                )}
                {isSelected && (
                  <span className="fp-pop-flag is-changed">{t('선택됨')}</span>
                )}
              </div>
              <div className="fp-pop-name">
                {resolvedName ? (
                  resolvedName.fullPath
                ) : nameLoading ? (
                  <>
                    {hit.nodePath}
                    <span className="fp-pop-dim"> {t('/ 인스턴스명 조회 중…')}</span>
                  </>
                ) : (
                  <>
                    {hit.nodePath}
                    <span className="fp-pop-dim">{hasNamePack ? ` ${t('(인스턴스명 미매칭)')}` : ` ${t('(익명 셀)')}`}</span>
                  </>
                )}
              </div>
              <dl className="fp-pop-grid">
                <dt>{t('소속 계층')}</dt>
                <dd>{hierDisplay}</dd>
                {groupName && (
                  <>
                    <dt>{t('그룹')}</dt>
                    <dd>{groupName}</dd>
                  </>
                )}
                <dt>{t('원점')}</dt>
                <dd>{formatCellUm(hit.llx)}, {formatCellUm(hit.lly)} µm</dd>
                <dt>{t('크기')}</dt>
                <dd>
                  {formatCellUm(hit.width)} × {formatCellUm(hit.height)} µm
                  <span className="fp-pop-dim"> ({formatCellArea(hit.areaUm2)})</span>
                </dd>
                {hoveredCellPins && (
                  <>
                    <dt>{t('방향')}</dt>
                    <dd>
                      {hoveredCellPins.orient}
                      <span className="fp-pop-dim"> / {DEF_TO_ICC2[hoveredCellPins.orient]}</span>
                    </dd>
                  </>
                )}
                {bistGroup && (
                  <>
                    <dt>BIST</dt>
                    <dd>{bistGroup}</dd>
                  </>
                )}
                {hit.moduleCellCount > 0 && (
                  <>
                    <dt>{t('모듈 규모')}</dt>
                    <dd>
                      {hit.moduleCellCount.toLocaleString()} cells
                      {hit.moduleAreaUm2 > 0 ? <span className="fp-pop-dim"> · {formatArea(hit.moduleAreaUm2)}</span> : null}
                    </dd>
                  </>
                )}
              </dl>
              {hoveredCellPins && hoveredCellPins.pins.length > 0 && (
                <div className="fp-pop-pins" aria-label={t('셀 물리 핀 목록')}>
                  <div className="fp-pop-pins-head">
                    <span><Trans t={t} i18nKey="핀 <b>{{pinCount}}</b>개" values={{ pinCount: hoveredCellPins.pins.length }} components={{ b: <b /> }} /></span>
                    <span className="fp-pop-dim">
                      IN {hoveredCellPins.inputCount} · OUT {hoveredCellPins.outputCount}
                      {hoveredCellPins.clockCount > 0 ? ` · CLK ${hoveredCellPins.clockCount}` : ''}
                    </span>
                  </div>
                  <div className="fp-pop-pin-chips">
                    {hoveredCellPins.pins.slice(0, 12).map(p => (
                      <span
                        key={p.name}
                        className={`fp-pop-pin-chip ${p.use === 'CLOCK' ? 'is-clk' : p.direction === 'OUTPUT' ? 'is-out' : p.direction === 'INPUT' ? 'is-in' : 'is-io'}`}
                        title={`${p.name} · ${p.direction}${p.use === 'CLOCK' ? ' (CLOCK)' : ''} · ${p.layers.join(', ')}`}
                      >
                        <i>{p.use === 'CLOCK' ? 'CLK' : p.direction === 'OUTPUT' ? 'O' : p.direction === 'INPUT' ? 'I' : 'IO'}</i>
                        <b>{p.name}</b>
                        {p.layers[0] && <em>{p.layers[0]}</em>}
                      </span>
                    ))}
                    {hoveredCellPins.pins.length > 12 && (
                      <span className="fp-pop-pin-chip is-more">+{hoveredCellPins.pins.length - 12}</span>
                    )}
                  </div>
                </div>
              )}
              {canSelectCell && (
                <small className="fp-sink-pop-hint">
                  {cellSelectMode
                    ? (isSelected ? t('클릭: 선택 해제 · 드래그: 영역 다중 선택') : t('클릭: 다중 선택에 추가 · 드래그: 영역 다중 선택'))
                    : (isSelected ? t('클릭: 선택 해제 · Shift/Ctrl+클릭: 다중 선택 토글') : t('클릭: 셀 선택 · Shift/Ctrl+클릭: 다중 선택 · Shift+드래그: 영역 선택'))}
                </small>
              )}
            </div>
          )
        })()}

        {!hovered && !hoveredPin && !hoveredPtPath && !hoveredCell && !hoveredNetRoute && !showSinkPopover && hoveredDrive && (() => {
          const total = Math.max(1, hoveredDrive.sub1x + hoveredDrive.d1d3 + hoveredDrive.d4Plus)
          const scale = 100 / total
          const d8 = hoveredDrive.d8Plus ?? 0
          const d4To7 = hoveredDrive.d4ToD7
          const crossMeta = hoveredDrive.crossQuadrant > 0
            ? DRIVE_CROSS_QUADRANTS.find(q => q.id === hoveredDrive.crossQuadrant)
            : null
          const loadCls = hoveredDrive.d4AreaDensityPct >= 20 || hoveredDrive.crossQuadrant === 4
            ? 'is-hot'
            : hoveredDrive.d4AreaDensityPct >= 12 || hoveredDrive.crossQuadrant === 3
              ? 'is-warn'
              : ''
          return (
            <div ref={popoverRef} className="fp-macro-popover fp-drive-popover" role="tooltip">
              <div className="fp-drive-pop-head">
                <strong className="fp-drive-pop-mod" title={hoveredDrive.modulePath || t('Std-cell 영역')}>
                  {hoveredDrive.modulePath ? hoveredDrive.modulePath.split('/').slice(-2).join('/') : t('Std-cell 구역')}
                </strong>
                <span className={`fp-drive-pop-ratio ${loadCls}`} title={t('단위 면적당 고구동(D4+) 점유 밀도 = 셀밀도 × D4+비율')}>
                  {t('D4+밀도 {{d4AreaDensityPct}}%', { d4AreaDensityPct: hoveredDrive.d4AreaDensityPct })}
                </span>
                <span className="fp-drive-pop-x" title={t('이 구역의 면적 가중 평균 Drive Strength')}>
                  <b>{hoveredDrive.meanX.toFixed(1)}x</b>
                </span>
              </div>
              <div className="fp-drive-pop-bar" aria-hidden="true">
                {hoveredDrive.sub1x > 0 && (
                  <span style={{ width: `${hoveredDrive.sub1x * scale}%`, background: '#94a3b8' }} />
                )}
                {hoveredDrive.d1d3 > 0 && (
                  <span style={{ width: `${hoveredDrive.d1d3 * scale}%`, background: '#64748b' }} />
                )}
                {d4To7 > 0 && (
                  <span style={{ width: `${d4To7 * scale}%`, background: '#f97316' }} />
                )}
                {d8 > 0 && (
                  <span style={{ width: `${d8 * scale}%`, background: '#be123c' }} />
                )}
              </div>
              <div className="fp-drive-pop-nums">
                <span>{t('셀밀도')} <b>{hoveredDrive.cellUtilPct}%</b></span>
                <span>
                  <i style={{ background: '#f97316' }} />D4+ <b>{hoveredDrive.d4Plus}%</b>
                  {hoveredDrive.d8Plus !== null && hoveredDrive.d8Plus > 0 && (
                    <em className="fp-drive-pop-d8"> (D8+ {hoveredDrive.d8Plus}%)</em>
                  )}
                </span>
                {hoveredDrive.modulePowerMw !== null ? (
                  <span title={t('소속 모듈의 실제 Power (CSV)')}>
                    <b>{hoveredDrive.modulePowerMw}mW</b>
                    {hoveredDrive.modulePowerSharePct !== null ? ` (${hoveredDrive.modulePowerSharePct}%)` : ''}
                  </span>
                ) : (
                  <span>D3↓ <b>{hoveredDrive.sub1x + hoveredDrive.d1d3}%</b></span>
                )}
              </div>
              <div className="fp-drive-pop-meta">
                <span className={`fp-drive-pop-reason${hoveredDrive.crossQuadrant === 4 || hoveredDrive.d4AreaDensityPct >= 18 ? ' is-hot' : hoveredDrive.crossQuadrant === 3 || hoveredDrive.d4AreaDensityPct >= 12 ? ' is-warn' : ''}`}>
                  {crossMeta && <i style={{ background: crossMeta.color }} aria-hidden="true" />}
                  {hoveredDrive.reasonLabel}
                </span>
                <span className="fp-drive-pop-hint">{hoveredDrive.actionHint}</span>
                <span className="fp-drive-pop-sub">
                  {t('평균 대비 {{deltaFromMeanPct}}%p{{lvtPct}}{{deltaD4Pct}}', { deltaFromMeanPct: hoveredDrive.deltaFromMeanPct >= 0 ? `+${hoveredDrive.deltaFromMeanPct}` : hoveredDrive.deltaFromMeanPct, lvtPct: hoveredDrive.lvtPct !== null ? ` · LVT ${hoveredDrive.lvtPct}%` : '', deltaD4Pct: hoveredDrive.deltaD4Pct !== null ? ` · Δ ${hoveredDrive.deltaD4Pct >= 0 ? '+' : ''}${hoveredDrive.deltaD4Pct}%p` : '' })}
                </span>
              </div>
              {hoveredDrive.moduleTopBins.length > 0 && (
                <div className="fp-drive-pop-bins">
                  {hoveredDrive.moduleTopBins.map(([k, v]) => (
                    <span key={k} className={k.startsWith('D8') || k.startsWith('D1') && k.length > 2 ? 'is-d8' : undefined}>
                      <b>{k}</b> {v}%
                    </span>
                  ))}
                </div>
              )}
            </div>
          )
        })()}
    </>
  )
}
