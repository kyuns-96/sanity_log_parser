import { memo, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { DropdownMenu, Popover } from 'radix-ui'
import { BoxSelect, Camera, Check, ChevronDown, CircuitBoard, Cpu, GitBranch, Layers, LoaderCircle, MapPin, Maximize2, Minimize2, MousePointer2, Move, Plus, Route, Ruler, ShieldBan, TriangleAlert, Waypoints, X } from 'lucide-react'
import { type BlockageKind, type ColorBy, type ConnectivityPackSummary, type EditableBlockage, type FloorplanScene, type NetRoutePackSummary } from '../floorplanApi'
import { type CtsPackStore, type CtsViewState } from '../ctsPack'
import { type CtsClockLongestPath } from './ctsLongestPath'
import { CtsTargetClockMenu } from './CtsTargetClockMenu'
import { type PinColorMode } from '../pinGl'
import type { PinPackStore } from '../pinPack'
import { type RoutingPackStore } from '../routingPack'
import { DENSITY_MAP_META, DRIVE_FOCUS_META, HEATMAP_CELL_SCOPE_LABELS, formatVtPct, isDriveDensityMapMode, isKindRatioDensityMapMode, isPowerDensityMapMode, isPpaDeltaMapMode, isVtDensityMapMode, isVtLvtFocus, VT_DETAIL_CLASS_MAP, type DensityMapMode, type DriveFocusBucket, type HeatmapCellScope } from '../densityMap'
import { type RulerItem } from '../rulerGeometry'
import { type PtTimingPath, type ResolvedPtTimingPath } from '../ptTiming'
import { DENSITY_MODE_ORDER, type ActiveChecklistBanner, type CanvasLayerKey, type CanvasTool, type LayerKey, type ViewerTabItem } from './types'
import { getWebGlAccelStatus } from '../glUtils'
import { DensitySwatch, LayerSwatch } from './helpers'
import { BLOCKAGE_KIND_META } from './blockageModel'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

/** '보기 ▾' 팝오버의 색상·Heatmap·레이어·분석 오버레이 항목 (팝오버 안 뷰 프리셋 입력과 함께 쓰기 위해 일반 버튼으로 구성). */
function DisplayMenuOption({
  kind,
  checked,
  disabled = false,
  title,
  onClick,
  swatch,
  label,
  meta,
}: {
  kind: 'radio' | 'checkbox'
  checked: boolean
  disabled?: boolean
  title?: string
  onClick: () => void
  swatch: ReactNode
  label: string
  meta?: string
}) {
  return (
    <button
      type="button"
      role={kind}
      aria-checked={checked}
      disabled={disabled}
      data-state={checked ? 'checked' : 'unchecked'}
      data-disabled={disabled ? '' : undefined}
      className="fp-layer-option fp-display-option"
      title={title}
      onClick={onClick}
    >
      {swatch}
      <span>{label}</span>
      {meta && <span className="fp-menu-count fp-display-meta">{meta}</span>}
      {checked && <span className="fp-layer-check"><Check size={14} aria-hidden="true" /></span>}
    </button>
  )
}

function compactCount(n: number): string {
  return n >= 10_000 ? `${Math.round(n / 1000)}K` : String(n)
}

export interface FloorplanCanvasHeaderProps {
  isOffscreenCapture: boolean
  viewerTabs: ViewerTabItem[] | undefined
  tabDragState: { tabId: string; fromIndex: number; insertSlot: number; indicatorX: number | null; pointerX: number; pointerY: number; startY: number; top: number; trackLeft: number; trackRight: number; offsetX: number; width: number; height: number; } | null
  onViewerTabContextMenu: ((tabId: string, pos: { clientX: number; clientY: number; }) => void) | undefined
  activeViewerTabId: string
  tabTrackRef: import("react").RefObject<HTMLDivElement | null>
  pendingViewerTabId: string | null
  onRenameViewerTab: ((tabId: string, nextTitle: string) => void) | undefined
  renamingTabId: string | null
  tabElsRef: import("react").RefObject<Map<string, HTMLDivElement>>
  activeTabElRef: import("react").RefObject<HTMLDivElement | null>
  handleTabPointerDown: (e: ReactPointerEvent<HTMLDivElement>, tab: ViewerTabItem, tabIndex: number) => void
  renameInputRef: import("react").RefObject<HTMLInputElement | null>
  renameDraft: string
  setRenameDraft: import("react").Dispatch<import("react").SetStateAction<string>>
  commitRenamingTab: (tabId: string) => void
  cancelRenamingTab: () => void
  suppressTabClickRef: import("react").RefObject<boolean>
  onSelectViewerTab: ((tabId: string) => void) | undefined
  startRenamingTab: (tab: ViewerTabItem) => void
  onCloseViewerTab: ((tabId: string) => void) | undefined
  onAddWindowTab: (() => void) | undefined
  tabbarExtraActions: ReactNode
  onToggleFullscreen: (() => void) | undefined
  isFullscreen: boolean
  fullscreenContextLabel: string | undefined
  tool: CanvasTool
  onToolChange: (tool: CanvasTool) => void
  rulers: RulerItem[]
  utilProbeCount?: number
  canWrite: boolean
  allowReviewTools: boolean
  onUserBlockagesChange: ((next: EditableBlockage[]) => void) | undefined
  blockageDrawKind: BlockageKind | null
  startBlockageDraw: (kind: BlockageKind) => void
  setBlockageDrawKind: (kind: BlockageKind | null) => void
  displayMenuOpen: boolean
  setDisplayMenuOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setDisplayMenuTab: import("react").Dispatch<import("react").SetStateAction<"layers" | "presets">>
  layersOn: number
  layerItems: { key: LayerKey; label: string; }[]
  renderViewerPresetPanel: ((onClose: () => void) => ReactNode) | undefined
  displayMenuTab: "layers" | "presets"
  viewerPresetCount: number
  scene: FloorplanScene
  colorBy: ColorBy
  onColorByChange: (next: ColorBy) => void
  hasKindRatioData?: boolean
  heatmapCellScope?: HeatmapCellScope
  hasVtData: boolean
  hasDriveData: boolean
  hasPowerData?: boolean
  hasPpaAreaDelta?: boolean
  hasPpaPowerDelta?: boolean
  hasRoutingPack: boolean
  routingGridCols: number
  routingGridRows: number
  densityMap: DensityMapMode
  selectDensityMap: (next: DensityMapMode) => void
  layers: Record<CanvasLayerKey, boolean>
  setLayers: import("react").Dispatch<import("react").SetStateAction<Record<CanvasLayerKey, boolean>>>
  ctsActive: boolean
  densityMapResult: import("../densityMap").ComputedDensityMap | null
  driveFocusBucket: DriveFocusBucket
  densityDeltaOn: boolean
  routingDensityOn: boolean
  toggleRoutingDensity: () => void
  routingMetalCount: number
  netRoutePackSummary: NetRoutePackSummary | null
  netRouteEnabled: boolean
  setNetRouteEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  connectivityPackSummary: ConnectivityPackSummary | null
  flylineEnabled: boolean
  setFlylineEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  onOpenSchematicSplit?: (target?: string) => void
  pinPackStore: PinPackStore | null
  showPhysicalPins: boolean
  setShowPhysicalPins: import("react").Dispatch<import("react").SetStateAction<boolean>>
  canToggleCts: boolean
  ctsPackStore: CtsPackStore | null
  ctsView: CtsViewState | undefined
  onCtsViewChange: ((next: CtsViewState) => void) | undefined
  ptTimingOn: boolean
  openPtTiming: () => void
  ptPaths: PtTimingPath[]
  visiblePtPaths: ResolvedPtTimingPath[]
  densityDeltaAvailable: boolean
  onDensityDeltaChange: ((on: boolean) => void) | undefined
  routingPackStore: RoutingPackStore | null
  pinColorMode: PinColorMode
  setPinColorMode: import("react").Dispatch<import("react").SetStateAction<PinColorMode>>
  isDarkTheme: boolean
  ctsLongestPaths: CtsClockLongestPath[]
  focusedLongestClockId: number | null
  setFocusedLongestClockId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  fitLongestPaths: (targets: readonly CtsClockLongestPath[]) => void
  onToggleCtsDock: ((tab?: "sinks" | "tree") => void) | undefined
  ctsDockOpen: boolean
  ctsDockTab: "sinks" | "tree"
  hasScanPack?: boolean
  scanOverlayOn?: boolean
  scanOccClusterCount?: number
  scanDockOpen?: boolean
  onToggleScanDock?: () => void
  ptPanelOpen: boolean
  togglePtPanel: () => void
  activeChecklistBanner: ActiveChecklistBanner | null
  onAddActiveChecklistView: (() => void) | undefined
  onClearChecklistView: (() => void) | undefined
  onAddCustomView: (() => void) | undefined
  customViewCount: number
  compareScene: FloorplanScene | null
  hasViewerTabbar: boolean
}

export const FloorplanCanvasHeader = memo(function FloorplanCanvasHeader({
  isOffscreenCapture,
  viewerTabs,
  tabDragState,
  onViewerTabContextMenu,
  activeViewerTabId,
  tabTrackRef,
  pendingViewerTabId,
  onRenameViewerTab,
  renamingTabId,
  tabElsRef,
  activeTabElRef,
  handleTabPointerDown,
  renameInputRef,
  renameDraft,
  setRenameDraft,
  commitRenamingTab,
  cancelRenamingTab,
  suppressTabClickRef,
  onSelectViewerTab,
  startRenamingTab,
  onCloseViewerTab,
  onAddWindowTab,
  tabbarExtraActions,
  onToggleFullscreen,
  isFullscreen,
  fullscreenContextLabel,
  tool,
  onToolChange,
  rulers,
  utilProbeCount = 0,
  canWrite,
  allowReviewTools,
  onUserBlockagesChange,
  blockageDrawKind,
  startBlockageDraw,
  setBlockageDrawKind,
  displayMenuOpen,
  setDisplayMenuOpen,
  setDisplayMenuTab,
  layersOn,
  layerItems,
  renderViewerPresetPanel,
  displayMenuTab,
  viewerPresetCount,
  scene,
  colorBy,
  onColorByChange,
  hasKindRatioData = false,
  heatmapCellScope = 'all',
  hasVtData,
  hasDriveData,
  hasPowerData = false,
  hasPpaAreaDelta = false,
  hasPpaPowerDelta = false,
  hasRoutingPack,
  routingGridCols,
  routingGridRows,
  densityMap,
  selectDensityMap,
  layers,
  setLayers,
  ctsActive,
  densityMapResult,
  driveFocusBucket,
  densityDeltaOn,
  routingDensityOn,
  toggleRoutingDensity,
  routingMetalCount,
  netRoutePackSummary,
  netRouteEnabled,
  setNetRouteEnabled,
  connectivityPackSummary,
  flylineEnabled,
  setFlylineEnabled,
  onOpenSchematicSplit,
  pinPackStore,
  showPhysicalPins,
  setShowPhysicalPins,
  canToggleCts,
  ctsPackStore,
  ctsView,
  onCtsViewChange,
  ptTimingOn,
  openPtTiming,
  ptPaths,
  visiblePtPaths,
  densityDeltaAvailable,
  onDensityDeltaChange,
  routingPackStore,
  pinColorMode,
  setPinColorMode,
  isDarkTheme,
  ctsLongestPaths,
  focusedLongestClockId,
  setFocusedLongestClockId,
  fitLongestPaths,
  onToggleCtsDock,
  ctsDockOpen,
  ctsDockTab,
  hasScanPack = false,
  scanOverlayOn = false,
  scanOccClusterCount = 0,
  scanDockOpen = false,
  onToggleScanDock,
  ptPanelOpen,
  togglePtPanel,
  activeChecklistBanner,
  onAddActiveChecklistView,
  onClearChecklistView,
  onAddCustomView,
  customViewCount,
  compareScene,
  hasViewerTabbar,
}: FloorplanCanvasHeaderProps) {
  const { t } = useTranslation()
  const [accelStatus] = useState(() => (isOffscreenCapture ? 'hardware' : getWebGlAccelStatus()))
  // Heatmap은 densityMap 모드와 밀도 증감(Δ) 중 하나만 켠다. Routing Density는 CTS와도 배타적이다.
  const pickHeatmap = (mode: DensityMapMode) => {
    if (mode === 'routing_density') {
      if (!routingDensityOn) toggleRoutingDensity()
      return
    }
    if (densityDeltaOn) onDensityDeltaChange?.(false)
    selectDensityMap(mode)
  }
  const pickDensityDelta = () => {
    if (densityDeltaOn || !onDensityDeltaChange) return
    selectDensityMap('off')
    onDensityDeltaChange(true)
  }
  const overlaysOn = [
    netRouteEnabled && Boolean(netRoutePackSummary),
    flylineEnabled && Boolean(connectivityPackSummary),
    showPhysicalPins && Boolean(pinPackStore),
    ctsActive,
    ptTimingOn,
  ].filter(Boolean).length
  return (
    <>
      {!isOffscreenCapture && (
        <>
      {viewerTabs && viewerTabs.length > 0 && (
        <div
          className={`fp-view-tabbar${tabDragState ? ' is-dragging-tabs' : ''}`}
          role="tablist"
          aria-label={t('도면 뷰 탭')}
          onContextMenu={e => {
            if (!onViewerTabContextMenu) return
            e.preventDefault()
            onViewerTabContextMenu(activeViewerTabId || viewerTabs[0]?.id || '', { clientX: e.clientX, clientY: e.clientY })
          }}
        >
          <div ref={tabTrackRef} className="fp-view-tabs-track">
            {viewerTabs.map((t, idx) => {
              const isActive = t.id === activeViewerTabId
              const isPending = pendingViewerTabId === t.id
              const canRename = Boolean(t.renameable && onRenameViewerTab)
              const isEditing = canRename && renamingTabId === t.id
              const isDragged = tabDragState?.tabId === t.id
              const hasEffectiveDrop = Boolean(
                tabDragState
                && tabDragState.insertSlot !== tabDragState.fromIndex
                && tabDragState.insertSlot !== tabDragState.fromIndex + 1,
              )
              const isDropBefore = hasEffectiveDrop && tabDragState!.insertSlot === idx
              const isDropAfter = hasEffectiveDrop && idx === viewerTabs.length - 1 && tabDragState!.insertSlot === viewerTabs.length
              const tabTooltip = canRename
                ? `${t.title || t.label}${isActive ? ` ${i18n.t('· 이름 클릭하여 변경')}` : ` ${i18n.t('· 더블클릭으로 이름 변경')}`}`
                : (t.title || t.label)
              return (
                <div
                  key={t.id}
                  data-tab-id={t.id}
                  ref={el => {
                    if (el) tabElsRef.current.set(t.id, el)
                    else tabElsRef.current.delete(t.id)
                    if (isActive) activeTabElRef.current = el
                  }}
                  className={
                    `fp-vtab is-${t.kind}`
                    + `${isActive ? ' is-active' : ''}`
                    + `${isPending ? ' is-pending' : ''}`
                    + `${isEditing ? ' is-editing' : ''}`
                    + `${isDragged ? ' is-dragging' : ''}`
                    + `${isDropBefore ? ' is-drop-before' : ''}`
                    + `${isDropAfter ? ' is-drop-after' : ''}`
                  }
                  onPointerDown={e => handleTabPointerDown(e, t, idx)}
                  onContextMenu={e => {
                    if (!onViewerTabContextMenu) return
                    e.preventDefault()
                    e.stopPropagation()
                    onViewerTabContextMenu(t.id, { clientX: e.clientX, clientY: e.clientY })
                  }}
                >
                  {isEditing ? (
                    <div className="fp-vtab-btn is-editing" role="tab" aria-selected={isActive}>
                      {isPending ? (
                        <LoaderCircle size={11} className="spin fp-vtab-spin" aria-hidden="true" />
                      ) : (
                        <span className={`fp-vtab-dot${t.ctsActive ? ' is-cts' : ''}`} aria-hidden="true" />
                      )}
                      <input
                        ref={renameInputRef}
                        type="text"
                        size={14}
                        className="fp-vtab-rename-input"
                        value={renameDraft}
                        maxLength={60}
                        aria-label={i18n.t('Window 탭 이름 변경')}
                        onChange={e => setRenameDraft(e.target.value)}
                        onBlur={() => commitRenamingTab(t.id)}
                        onKeyDown={e => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            commitRenamingTab(t.id)
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            e.stopPropagation()
                            cancelRenamingTab()
                          }
                        }}
                        onPointerDown={e => e.stopPropagation()}
                        onClick={e => e.stopPropagation()}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className="fp-vtab-btn"
                      title={tabTooltip}
                      onClick={() => {
                        if (suppressTabClickRef.current) return
                        onSelectViewerTab?.(t.id)
                      }}
                      onDoubleClick={e => {
                        if (suppressTabClickRef.current) return
                        if (canRename) {
                          e.stopPropagation()
                          startRenamingTab(t)
                        }
                      }}
                      onMouseDown={e => {
                        if (e.button === 1 && t.closable && onCloseViewerTab) {
                          e.preventDefault()
                          onCloseViewerTab(t.id)
                        }
                      }}
                    >
                      {isPending ? (
                        <LoaderCircle size={11} className="spin fp-vtab-spin" aria-hidden="true" />
                      ) : t.badge ? (
                        <span className={`fp-vtab-badge is-${t.kind}`}>{t.badge}</span>
                      ) : (
                        <span className={`fp-vtab-dot${t.ctsActive ? ' is-cts' : ''}`} aria-hidden="true" />
                      )}
                      <span
                        className={`fp-vtab-label${canRename && isActive ? ' is-renameable' : ''}`}
                        title={canRename && isActive ? i18n.t('{{title}} · 클릭하여 이름 변경', { title: dataText(t.title) || dataText(t.label) }) : undefined}
                        onClick={e => {
                          if (suppressTabClickRef.current) {
                            e.stopPropagation()
                            return
                          }
                          if (canRename && isActive) {
                            e.stopPropagation()
                            startRenamingTab(t)
                          }
                        }}
                      >
                        {dataText(t.label)}
                      </span>
                      {t.ctsActive && t.kind === 'window' && <span className="fp-vtab-cts">CTS</span>}
                      {t.subBadge && <span className="fp-vtab-sub">{t.subBadge}</span>}
                    </button>
                  )}
                  {t.closable && onCloseViewerTab && (
                    <button
                      type="button"
                      className="fp-vtab-close"
                      aria-label={i18n.t('{{badge}}{{label}} 탭 닫기', { badge: t.badge ? `${t.badge} ` : '', label: dataText(t.label) })}
                      title={i18n.t('탭 닫기')}
                      onPointerDown={e => e.stopPropagation()}
                      onClick={e => {
                        e.stopPropagation()
                        onCloseViewerTab(t.id)
                      }}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
          {tabDragState && (() => {
            const dragTab = viewerTabs.find(t => t.id === tabDragState.tabId)
            if (!dragTab) return null
            const isDragActive = dragTab.id === activeViewerTabId
            const ghostTop = Math.round(tabDragState.top + Math.max(-5, Math.min(5, tabDragState.pointerY - tabDragState.startY)))
            const rawLeft = tabDragState.pointerX - tabDragState.offsetX
            const maxLeft = Math.max(tabDragState.trackLeft, tabDragState.trackRight - tabDragState.width)
            const ghostLeft = Math.round(Math.max(tabDragState.trackLeft, Math.min(maxLeft, rawLeft)))
            const clampedIndX = tabDragState.indicatorX !== null
              ? Math.round(Math.max(tabDragState.trackLeft + 1, Math.min(tabDragState.trackRight - 2, tabDragState.indicatorX)))
              : null
            return (
              <>
                <div
                  className={`fp-vtab-drag-ghost is-${dragTab.kind}${isDragActive ? ' is-active' : ''}`}
                  style={{
                    left: `${ghostLeft}px`,
                    top: `${ghostTop}px`,
                    width: `${Math.round(tabDragState.width)}px`,
                    height: `${Math.round(tabDragState.height)}px`,
                  }}
                  aria-hidden="true"
                >
                  {dragTab.badge ? (
                    <span className={`fp-vtab-badge is-${dragTab.kind}`}>{dragTab.badge}</span>
                  ) : (
                    <span className={`fp-vtab-dot${dragTab.ctsActive ? ' is-cts' : ''}`} />
                  )}
                  <span className="fp-vtab-label">{dataText(dragTab.label)}</span>
                  {dragTab.ctsActive && dragTab.kind === 'window' && <span className="fp-vtab-cts">CTS</span>}
                  {dragTab.subBadge && <span className="fp-vtab-sub">{dragTab.subBadge}</span>}
                </div>
                {clampedIndX !== null && (
                  <div
                    className="fp-vtab-drop-line"
                    style={{
                      left: `${clampedIndX}px`,
                      top: `${Math.round(tabDragState.top + 2)}px`,
                      height: `${Math.max(18, Math.round(tabDragState.height - 4))}px`,
                    }}
                    aria-hidden="true"
                  />
                )}
              </>
            )
          })()}
          {onAddWindowTab && (
            <button
              type="button"
              className="fp-vtab-add"
              title={t('새 Window 탭 열기')}
              aria-label={t('새 Window 탭 열기')}
              onClick={() => onAddWindowTab()}
            >
              <Plus size={13} aria-hidden="true" />
            </button>
          )}
          {(tabbarExtraActions || onToggleFullscreen || (isFullscreen && fullscreenContextLabel)) && (
            <div className="fp-view-tabbar-actions">
              {isFullscreen && fullscreenContextLabel && (
                <span className="fp-fs-context-pill" title={fullscreenContextLabel}>{fullscreenContextLabel}</span>
              )}
              {tabbarExtraActions}
              {onToggleFullscreen && (
                <button
                  type="button"
                  className={`fp-vtab-action-btn fp-fs-toggle-btn${isFullscreen ? ' is-on' : ''}`}
                  aria-pressed={isFullscreen}
                  title={isFullscreen ? t('전체화면 모드 종료 (Esc)') : t('전체화면 모드 켜기 (우측 네비게이션 플로팅)')}
                  onClick={onToggleFullscreen}
                >
                  {isFullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                  <span>{isFullscreen ? t('전체화면 종료') : t('전체화면')}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className="fp-canvas-toolbar" role="toolbar" aria-label={t('도면 도구')}>
        <div className="fp-seg" role="group" aria-label={t('도구')}>
          <button type="button" aria-pressed={tool === 'inspect'} title={t('선택 · 정보 보기')} onClick={() => onToolChange('inspect')}>
            <MousePointer2 size={14} aria-hidden="true" />{t('선택')}
          </button>
          <button
            type="button"
            aria-pressed={tool === 'ruler'}
            title={t('자 · Chop 거리 측정 (단축키 K · 모두 지우기 Shift+K)')}
            onClick={() => onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')}
          >
            <Ruler size={14} aria-hidden="true" />{t('자')}
            {rulers.length > 0 && <span className="fp-menu-count">{rulers.length}</span>}
          </button>
          <button
            type="button"
            aria-pressed={tool === 'util'}
            title={t('영역 STD Utilization 측정 — 드래그로 사각형 생성 · 변 우클릭으로 꼭짓점 추가/L자 편집 (단축키 U · 모두 지우기 Shift+U)')}
            onClick={() => onToolChange(tool === 'util' ? 'inspect' : 'util')}
          >
            <BoxSelect size={14} aria-hidden="true" />{t('영역')}
            {utilProbeCount > 0 && <span className="fp-menu-count">{utilProbeCount}</span>}
          </button>
          <button
            type="button"
            aria-pressed={tool === 'capture'}
            title={t('영역 캡처 — 사각형으로 드래그해 클립보드에 이미지 복사 (단축키 S · 전체 화면 복사 Shift+S)')}
            onClick={() => onToolChange(tool === 'capture' ? 'inspect' : 'capture')}
          >
            <Camera size={14} aria-hidden="true" />{t('캡처')}
          </button>
          <button
            type="button"
            aria-pressed={tool === 'sandbox'}
            aria-label={t('Macro 배치')}
            title={t('Macro 배치 — Hard Macro 이동 · 정렬 샌드박스')}
            onClick={() => onToolChange('sandbox')}
          >
            <Move size={14} aria-hidden="true" />{t('배치')}
          </button>
          {canWrite && onUserBlockagesChange && (
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  className={blockageDrawKind ? 'is-on' : undefined}
                  aria-pressed={Boolean(blockageDrawKind)}
                  aria-label={t('금지 · Blockage 추가')}
                  title={t('Placement Blockage 추가 (Soft / Hard / Partial 그리기)')}
                >
                  <ShieldBan size={14} aria-hidden="true" />{t('금지')}
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="fp-layer-menu" align="start" sideOffset={6} collisionPadding={12}>
                  <DropdownMenu.Label className="fp-layer-menu-label">{t('Blockage 추가 (도면 드래그)')}</DropdownMenu.Label>
                  {(['soft_blockage', 'blockage', 'partial_blockage'] as const).map(bk => (
                    <DropdownMenu.Item
                      key={bk}
                      className="fp-layer-option"
                      onSelect={() => startBlockageDraw(bk)}
                    >
                      <span className={`fp-blk-menu-dot is-${bk}`} aria-hidden="true" />
                      <span>+ {BLOCKAGE_KIND_META[bk].label}</span>
                    </DropdownMenu.Item>
                  ))}
                  {blockageDrawKind && (
                    <>
                      <DropdownMenu.Separator className="fp-layer-sep" />
                      <DropdownMenu.Item className="fp-layer-option" onSelect={() => setBlockageDrawKind(null)}>
                        <X size={13} aria-hidden="true" />
                        <span>{t('그리기 취소')}</span>
                      </DropdownMenu.Item>
                    </>
                  )}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          )}
          {canWrite && allowReviewTools && (
            <button
              type="button"
              className="fp-seg-icon"
              aria-pressed={tool === 'pin'}
              aria-label={t('리뷰 핀')}
              title={t('리뷰 핀 — 도면을 클릭해 코멘트 핀 남기기')}
              onClick={() => onToolChange('pin')}
            >
              <MapPin size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        <Popover.Root
          open={displayMenuOpen}
          onOpenChange={open => {
            setDisplayMenuOpen(open)
            if (!open) setDisplayMenuTab('layers')
          }}
        >
          <Popover.Trigger asChild>
            <button
              type="button"
              className={`fp-menu-trigger fp-view-trigger${overlaysOn > 0 ? ' is-on' : ''}`}
              title={t('색상 기준 · Heatmap · 표시 레이어 · 분석 오버레이(Routing · Data Routes · Pins · CTS · PT Timing) · 뷰 프리셋')}
            >
              <Layers size={14} aria-hidden="true" />{t('보기')}<span className="fp-menu-count">{layersOn}/{layerItems.length}</span>
              {overlaysOn > 0 && <span className="fp-menu-count fp-view-overlay-count" title={t('분석 오버레이 {{count}}개 켜짐', { count: overlaysOn })}>+{overlaysOn}</span>}
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="fp-layer-menu fp-display-menu" align="start" sideOffset={6} collisionPadding={12}>
              {renderViewerPresetPanel && (
                <div className="fp-display-tabs" role="tablist" aria-label={t('보기 메뉴')}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={displayMenuTab === 'layers'}
                    onClick={() => setDisplayMenuTab('layers')}
                  >
                    {t('레이어 · 분석')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={displayMenuTab === 'presets'}
                    onClick={() => setDisplayMenuTab('presets')}
                  >
                    {t('뷰 프리셋')}
                    {viewerPresetCount > 0 && <span className="fp-menu-count">{viewerPresetCount}</span>}
                  </button>
                </div>
              )}
              {displayMenuTab === 'presets' && renderViewerPresetPanel ? (
                renderViewerPresetPanel(() => {
                  setDisplayMenuOpen(false)
                  setDisplayMenuTab('layers')
                })
              ) : (
                <div className="fp-display-layers" role={renderViewerPresetPanel ? 'tabpanel' : undefined}>
                  <div className="fp-display-col">
                    <div className="fp-layer-menu-label">{t('색상 기준')}</div>
                    {([
                      ['kind', t('매크로 종류'), true],
                      ['bist', t('BIST 그룹'), scene.bist_summary.length > 0],
                    ] as const).map(([value, label, enabled]) => (
                      <DisplayMenuOption
                        key={value}
                        kind="radio"
                        checked={colorBy === value}
                        disabled={!enabled}
                        onClick={() => onColorByChange(value as ColorBy)}
                        swatch={(
                          <svg className="fp-layer-swatch" viewBox="0 0 16 16" aria-hidden="true">
                            {value === 'kind' && <><rect x="1.5" y="1.5" width="6" height="6" className="sw-box" /><rect x="8.5" y="8.5" width="6" height="6" className="sw-macro" /></>}
                            {value === 'bist' && <><rect x="1.5" y="1.5" width="6" height="6" className="sw-b1" /><rect x="8.5" y="8.5" width="6" height="6" className="sw-b2" /></>}
                          </svg>
                        )}
                        label={label}
                      />
                    ))}
                    <div className="fp-layer-sep" />
                    <div className="fp-layer-menu-label">{t('Heatmap (하나만 선택)')}</div>
                    {DENSITY_MODE_ORDER.map(mode => {
                      const meta = DENSITY_MAP_META[mode]
                      const kindMissing = isKindRatioDensityMapMode(mode) && !hasKindRatioData
                      const vtMissing = isVtDensityMapMode(mode) && !hasVtData
                      const driveMissing = isDriveDensityMapMode(mode) && !hasDriveData
                      const powerMissing = isPowerDensityMapMode(mode) && !hasPowerData
                      const areaDeltaMissing = mode === 'ppa_area_delta' && !hasPpaAreaDelta
                      const powerDeltaMissing = mode === 'ppa_power_delta' && !hasPpaPowerDelta
                      const routingMissing = mode === 'routing_density' && !hasRoutingPack
                      const missing = kindMissing || vtMissing || driveMissing || powerMissing || areaDeltaMissing || powerDeltaMissing
                      const label = mode === 'routing_density' && hasRoutingPack
                        ? `Routing Density (${routingGridCols}×${routingGridRows})`
                        : `${meta.label}${missing ? ` ${t('(없음)')}` : ''}`
                      return (
                        <DisplayMenuOption
                          key={mode}
                          kind="radio"
                          checked={!densityDeltaOn && densityMap === mode}
                          disabled={missing || routingMissing}
                          title={
                            kindMissing
                              ? t('DAFPCELL v2/v3 셀 종류 데이터가 필요합니다')
                              : vtMissing
                                ? t('DEF VT 그리드 또는 Area CSV 연결 시 표시됩니다')
                                : driveMissing
                                  ? t('DEF Drive 그리드 또는 Area CSV 연결 시 표시됩니다')
                                  : powerMissing
                                    ? t('Power 컬럼이 포함된 CSV 연결 시 표시됩니다')
                                    : (areaDeltaMissing || powerDeltaMissing)
                                      ? t('Area · Power 비교 결과 연결 시 표시됩니다')
                                      : mode === 'routing_density' && hasRoutingPack
                                        ? t('고해상도 Routing Density ({{routingGridCols}}×{{routingGridRows}} · {{routingMetalCount}} 메탈 레이어) · 켜면 CTS가 꺼집니다', { routingGridCols, routingGridRows, routingMetalCount })
                                        : undefined
                          }
                          onClick={() => pickHeatmap(mode)}
                          swatch={<DensitySwatch mode={mode} />}
                          label={label}
                        />
                      )
                    })}
                    {compareScene && onDensityDeltaChange && (
                      <DisplayMenuOption
                        kind="radio"
                        checked={densityDeltaOn}
                        disabled={ctsActive}
                        title={ctsActive ? t('CTS Clock Tree를 끄면 사용할 수 있습니다') : t('비교 대상 대비 Std-cell 밀도 증감(현재 − 비교) 히트맵')}
                        onClick={pickDensityDelta}
                        swatch={<span className="fp-analysis-ico fp-analysis-delta" aria-hidden="true">Δ</span>}
                        label={t('밀도 증감 (비교 대상 대비)')}
                      />
                    )}
                  </div>
                  <div className="fp-display-col">
                    <div className="fp-layer-menu-label">{t('표시 레이어')}</div>
                    {layerItems.map(item => (
                      <DisplayMenuOption
                        key={item.key}
                        kind="checkbox"
                        checked={layers[item.key]}
                        onClick={() => {
                          const on = !layers[item.key]
                          setLayers(prev => {
                            if (item.key === 'pinLabels' && on && !prev.pins) {
                              return { ...prev, pins: true, pinLabels: true }
                            }
                            if (item.key === 'pins' && !on && prev.pinLabels) {
                              return { ...prev, pins: false, pinLabels: false }
                            }
                            return { ...prev, [item.key]: on }
                          })
                        }}
                        swatch={<LayerSwatch layer={item.key} />}
                        label={item.label}
                      />
                    ))}
                    <div className="fp-layer-sep" />
                    <div className="fp-layer-menu-label">{t('분석 오버레이')}</div>
                    {netRoutePackSummary && (
                      <DisplayMenuOption
                        kind="checkbox"
                        checked={netRouteEnabled}
                        onClick={() => setNetRouteEnabled(v => !v)}
                        title={t('WebGL2 데이터 배선 · ECO Diff 뷰어 ({{netCount}} nets · {{segmentCount}} segs)', { netCount: netRoutePackSummary.net_count.toLocaleString(), segmentCount: netRoutePackSummary.segment_count.toLocaleString() })}
                        swatch={<Layers size={14} aria-hidden="true" className="fp-analysis-ico" />}
                        label="Data Routes"
                        meta={compactCount(netRoutePackSummary.net_count)}
                      />
                    )}
                    {connectivityPackSummary && (
                      <DisplayMenuOption
                        kind="checkbox"
                        checked={flylineEnabled}
                        onClick={() => setFlylineEnabled(v => !v)}
                        title={t('Memory/FF/Combi 클릭 시 Data Flyline 표시 ({{netCount}} nets · {{nodeCount}} nodes)', { netCount: connectivityPackSummary.net_count.toLocaleString(), nodeCount: connectivityPackSummary.node_count.toLocaleString() })}
                        swatch={<Waypoints size={14} aria-hidden="true" className="fp-analysis-ico" />}
                        label="Data Flyline"
                        meta={compactCount(connectivityPackSummary.net_count)}
                      />
                    )}
                    {connectivityPackSummary && onOpenSchematicSplit && (
                      <DisplayMenuOption
                        kind="checkbox"
                        checked={false}
                        onClick={() => {
                          setDisplayMenuOpen(false)
                          onOpenSchematicSplit()
                        }}
                        title={t('우측 분할에 Verdi 스타일 Structural Schematic Trace를 열고 셀·넷 클릭을 도면과 양방향 연동합니다')}
                        swatch={<CircuitBoard size={14} aria-hidden="true" className="fp-analysis-ico" />}
                        label={t('Schematic Trace (분할)')}
                        meta="Split"
                      />
                    )}
                    {pinPackStore && (
                      <DisplayMenuOption
                        kind="checkbox"
                        checked={showPhysicalPins}
                        onClick={() => setShowPhysicalPins(v => !v)}
                        title={t('물리 핀 형상 오버레이 (DAFPPIN1 · {{templateCount}} templates · {{pinCount}} pins)', { templateCount: pinPackStore.index.totals.template_count.toLocaleString(), pinCount: pinPackStore.index.totals.pin_count.toLocaleString() })}
                        swatch={<Cpu size={14} aria-hidden="true" className="fp-analysis-ico" />}
                        label={t('물리 핀 (Pins)')}
                        meta={String(pinPackStore.index.totals.template_count)}
                      />
                    )}
                    {canToggleCts && ctsPackStore && ctsView && onCtsViewChange && (
                      <DisplayMenuOption
                        kind="checkbox"
                        checked={ctsView.enabled}
                        onClick={() => onCtsViewChange({ ...ctsView, enabled: !ctsView.enabled })}
                        title={t('Clock Tree 오버레이(Depth별 색칠 · Sink-Pin · Clock Routing · Bounds) · 켜면 Heatmap이 가려집니다')}
                        swatch={<GitBranch size={14} aria-hidden="true" className="fp-analysis-ico" />}
                        label="CTS · Clock Tree"
                        meta={String(ctsPackStore.index.totals.clock_count)}
                      />
                    )}
                    <DisplayMenuOption
                      kind="checkbox"
                      checked={ptTimingOn}
                      onClick={() => {
                        if (ptPaths.length === 0) setDisplayMenuOpen(false)
                        openPtTiming()
                      }}
                      title={ptPaths.length > 0
                        ? t('PrimeTime Timing 경로 패널 열기/닫기')
                        : t('PrimeTime Timing Report를 붙여넣어 도면에 Start → End 경로를 표시합니다')}
                      swatch={<Route size={14} aria-hidden="true" className="fp-analysis-ico" />}
                      label="PT Timing"
                      meta={ptPaths.length > 0 ? `${visiblePtPaths.length}/${ptPaths.length}` : t('리포트 불러오기')}
                    />
                  </div>
                </div>
              )}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>

        {(densityMap === 'cell_fc' || densityMap === 'cell_kind_ratio' || densityMap === 'vt_ratio' || densityMap === 'drive_strength' || isPowerDensityMapMode(densityMap) || isPpaDeltaMapMode(densityMap)) && !ctsActive && (
          <div className="fp-density-chip" title={t('{{label}} 활성 중 — 클릭하여 끄기', { label: DENSITY_MAP_META[densityMap].label })}>
            <DensitySwatch mode={densityMap} />
            <span>
              {densityMapResult?.vtBreakdown
                ? (() => {
                    const vb = densityMapResult.vtBreakdown
                    if (vb.splitLlp && vb.focusClass !== 'all') {
                      const cls = VT_DETAIL_CLASS_MAP[vb.focusClass].label
                      return isVtLvtFocus(vb.focusClass)
                        ? t('Vth({{cls}}) · 목표 {{targetLvtPct}}%', { cls, targetLvtPct: formatVtPct(vb.targetLvtPct) })
                        : `Vth · ${cls}`
                    }
                    return vb.splitLlp
                      ? t('Vth(LLP) · 목표 {{targetLvtPct}}%', { targetLvtPct: formatVtPct(vb.targetLvtPct) })
                      : t('Vth · 목표 {{targetLvtPct}}%', { targetLvtPct: formatVtPct(vb.targetLvtPct) })
                  })()
                : densityMap === 'drive_strength'
                  ? (densityMapResult?.driveBreakdown
                      ? t('{{shortLabel}} · 평균 {{meanDriveX}}x{{excludeClock}}', { shortLabel: DRIVE_FOCUS_META[densityMapResult.driveBreakdown.focusBucket].shortLabel, meanDriveX: densityMapResult.driveBreakdown.meanDriveX.toFixed(1), excludeClock: densityMapResult.driveBreakdown.excludeClock ? ' · Logic' : '' })
                      : DRIVE_FOCUS_META[driveFocusBucket].shortLabel)
                  : DENSITY_MAP_META[densityMap].shortLabel}
              {heatmapCellScope !== 'all' && (densityMap === 'cell_fc' || densityMap === 'vt_ratio' || densityMap === 'drive_strength')
                ? ` · ${HEATMAP_CELL_SCOPE_LABELS[heatmapCellScope]}`
                : ''}
              {(isVtDensityMapMode(densityMap) || isDriveDensityMapMode(densityMap)) && !densityMapResult && !densityDeltaOn ? ` ${t('(데이터 없음)')}` : ''}
            </span>
            <button type="button" className="fp-preset-x" aria-label={t('Heatmap 끄기')} onClick={() => selectDensityMap('off')}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {routingDensityOn && hasRoutingPack && (
          <div className="fp-density-chip fp-analysis-chip" title={t('Routing Density 표시 중')}>
            <Route size={13} aria-hidden="true" />
            <span>Routing {routingGridCols}²{!routingPackStore ? ` ${t('· 로딩…')}` : ''}</span>
            <button type="button" className="fp-preset-x" aria-label={t('Routing Density 끄기')} onClick={toggleRoutingDensity}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {netRouteEnabled && netRoutePackSummary && (
          <div className="fp-density-chip fp-analysis-chip" title={t('Data Routes 표시 중')}>
            <Layers size={13} aria-hidden="true" />
            <span>Data Routes</span>
            <button type="button" className="fp-preset-x" aria-label={t('Data Routes 끄기')} onClick={() => setNetRouteEnabled(false)}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {flylineEnabled && connectivityPackSummary && (
          <div className="fp-density-chip fp-analysis-chip" title={t('Data Flyline 표시 중 (셀/매크로 클릭)')}>
            <Waypoints size={13} aria-hidden="true" />
            <span>Data Flyline</span>
            <button type="button" className="fp-preset-x" aria-label={t('Data Flyline 끄기')} onClick={() => setFlylineEnabled(false)}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {showPhysicalPins && pinPackStore && (
          <div className="fp-density-chip fp-analysis-chip fp-pin-chip" title={t('물리 핀 형상 표시 중 ({{templateCount}} templates · {{pinCount}} pins)', { templateCount: pinPackStore.index.totals.template_count.toLocaleString(), pinCount: pinPackStore.index.totals.pin_count.toLocaleString() })}>
            <Cpu size={13} aria-hidden="true" />
            <span>Pins</span>
            <button
              type="button"
              className="fp-pin-mode-btn"
              title={pinColorMode === 'layer' ? t('현재: 메탈 레이어 색상 (클릭하여 방향별 색상 전환)') : t('현재: 핀 방향 색상 (IN/OUT/CLK · 클릭하여 레이어 색상 전환)')}
              onClick={() => setPinColorMode(m => (m === 'layer' ? 'direction' : 'layer'))}
            >
              {pinColorMode === 'layer' ? 'Layer' : 'Dir'}
            </button>
            <button type="button" className="fp-preset-x" aria-label={t('물리 핀 끄기')} onClick={() => setShowPhysicalPins(false)}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {ctsActive && ctsPackStore && ctsView && onCtsViewChange && (
          <div className="fp-cts-tb-group" role="group" aria-label={t('CTS Clock Tree 분석')}>
            <div className="fp-density-chip fp-analysis-chip" title={t('CTS Clock Tree 표시 중')}>
              <GitBranch size={13} aria-hidden="true" />
              <span>CTS</span>
              <button
                type="button"
                className="fp-preset-x"
                aria-label={t('CTS Clock Tree 끄기')}
                onClick={() => onCtsViewChange({ ...ctsView, enabled: false })}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
            <CtsTargetClockMenu
              store={ctsPackStore}
              view={ctsView}
              onViewChange={onCtsViewChange}
              isDarkTheme={isDarkTheme}
              longestPaths={ctsLongestPaths}
              focusedClockId={focusedLongestClockId}
              onFocusClockPath={cid => {
                setFocusedLongestClockId(cid)
                const target = ctsLongestPaths.find(p => p.clockId === cid)
                if (target) fitLongestPaths([target])
              }}
              onFitAllPaths={() => fitLongestPaths(ctsLongestPaths)}
            />
            {onToggleCtsDock && (
              <>
                <button
                  type="button"
                  className={`fp-menu-trigger fp-cts-dock-btn${ctsDockOpen && ctsDockTab === 'sinks' ? ' is-on' : ''}`}
                  aria-pressed={ctsDockOpen && ctsDockTab === 'sinks'}
                  title={t('오른쪽 패널에서 Sink Pins 테이블 · 클럭 경로 추적 보기')}
                  onClick={() => onToggleCtsDock('sinks')}
                >
                  Sink Pins
                  <span className="fp-menu-count">{ctsPackStore.uniqueSinkCount.toLocaleString()}</span>
                </button>
                <button
                  type="button"
                  className={`fp-menu-trigger fp-cts-dock-btn${ctsDockOpen && ctsDockTab === 'tree' ? ' is-on' : ''}`}
                  aria-pressed={ctsDockOpen && ctsDockTab === 'tree'}
                  title={t('오른쪽 패널에서 Clock Tree 계층도 · Latency Graph 보기')}
                  onClick={() => onToggleCtsDock('tree')}
                >
                  Clock Tree
                </button>
              </>
            )}
          </div>
        )}

        {hasScanPack && onToggleScanDock && (
          <button
            type="button"
            className={`fp-menu-trigger fp-cts-dock-btn${scanDockOpen || scanOverlayOn ? ' is-on' : ''}`}
            aria-pressed={scanDockOpen || scanOverlayOn}
            title={t('오른쪽 패널에서 Scan / OCC 군집 · Scan Chain 리뷰 보기')}
            onClick={onToggleScanDock}
          >
            <span>Scan · OCC</span>
            {scanOccClusterCount > 0 && (
              <span className="fp-menu-count" style={{ background: 'rgba(239,68,68,0.2)', color: '#ef4444' }}>
                {t('군집 {{scanOccClusterCount}}', { scanOccClusterCount })}
              </span>
            )}
          </button>
        )}

        {ptTimingOn && ptPaths.length > 0 && (
          <button
            type="button"
            className={`fp-menu-trigger fp-timing-tb-btn is-on`}
            aria-pressed={ptPanelOpen}
            title={t('PrimeTime Timing 경로 패널 열기/닫기')}
            onClick={togglePtPanel}
          >
            <Route size={14} aria-hidden="true" />
            <span>PT Timing</span>
            <span className="fp-menu-count">{visiblePtPaths.length}/{ptPaths.length}</span>
          </button>
        )}

        {densityDeltaAvailable && densityDeltaOn && onDensityDeltaChange && (
          <div className="fp-density-chip fp-analysis-chip" title={t('비교 대상 대비 밀도 증감 표시 중')}>
            <span className="fp-analysis-delta" aria-hidden="true">Δ</span>
            <span>{t('밀도 증감')}</span>
            <button type="button" className="fp-preset-x" aria-label={t('밀도 증감 끄기')} onClick={() => onDensityDeltaChange(false)}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {activeChecklistBanner ? (
          <div className="fp-preset-chip" title={t('{{badgeLabel}} ({{itemTitle}}) Cell 뷰어 화면 편집 중 — 도면 변경이 Confluence 스크린샷에 자동 반영됩니다', { badgeLabel: dataText(activeChecklistBanner.badgeLabel), itemTitle: dataText(activeChecklistBanner.itemTitle) })}>
            <span className="fp-preset-dot" aria-hidden="true" />
            {viewerTabs && viewerTabs.length > 0 ? (
              <span>
                <strong>{dataText(activeChecklistBanner.badgeLabel)}</strong>
                {activeChecklistBanner.viewCount > 1 ? ` (${activeChecklistBanner.viewIndex + 1}/${activeChecklistBanner.viewCount})` : ''}
                <small className="fp-preset-hint"> {t('· 자동 반영')}</small>
              </span>
            ) : (
              <span>
                <strong>{dataText(activeChecklistBanner.badgeLabel)}</strong> {dataText(activeChecklistBanner.viewCaption)}
                {activeChecklistBanner.viewCount > 1 ? ` (${activeChecklistBanner.viewIndex + 1}/${activeChecklistBanner.viewCount})` : ''}
                <small className="fp-preset-hint"> {t('· 자동 반영')}</small>
              </span>
            )}
            {onAddActiveChecklistView && (
              <button type="button" className="fp-preset-cap" onClick={onAddActiveChecklistView}>
                <Plus size={12} aria-hidden="true" />{t('뷰 추가')}
              </button>
            )}
            {!(viewerTabs && viewerTabs.length > 0) && onClearChecklistView && (
              <button type="button" className="fp-preset-x" aria-label={t('뷰 편집 종료')} onClick={onClearChecklistView}>
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        ) : (
          canWrite && allowReviewTools && onAddCustomView && (
            <button
              type="button"
              className="fp-toolbar-add-view-btn"
              title={t('현재 도면 화면(색칠·확대·레이어 포함)을 Confluence Floorplan 스크린샷 뷰로 추가합니다')}
              onClick={onAddCustomView}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('Confluence 뷰 추가')}</span>
              {customViewCount > 0 && <span className="fp-menu-count">{customViewCount}</span>}
            </button>
          )
        )}

        {compareScene && layers.diffOverlay && (
          <span className="fp-compare-note" title={t('{{fpVer}} 윤곽 비교 중', { fpVer: compareScene.fp_ver })}>
            <i aria-hidden="true" />
            <span className="fp-compare-note-text">{compareScene.fp_ver.includes('@') ? compareScene.fp_ver.split('@').pop()!.toUpperCase() : compareScene.fp_ver}</span>
            <span className="fp-compare-note-suffix">{t('윤곽 비교 중')}</span>
          </span>
        )}

        {accelStatus !== 'hardware' && (
          <span
            className="fp-gpu-warn"
            role="status"
            title={t('{{accelStatus}} 대형 도면에서 줌·이동이 매우 느릴 수 있습니다.\n브라우저 설정 > 시스템 > \'가능한 경우 하드웨어 가속 사용\'을 켜고 브라우저를 다시 시작하세요. (상태 확인: chrome://gpu)', { accelStatus: accelStatus === 'software' ? t('WebGL이 GPU 대신 CPU로 렌더링 중입니다.') : t('WebGL2를 사용할 수 없습니다.') })}
          >
            <TriangleAlert size={13} aria-hidden="true" />{t('하드웨어 가속 꺼짐 · 느릴 수 있음')}
          </span>
        )}

        {!hasViewerTabbar && onToggleFullscreen && (
          <div className="fp-toolbar-legend-toggles" role="group" aria-label={t('화면 표시')}>
            <button
              type="button"
              className={`fp-menu-trigger fp-legend-tb-btn fp-fs-toggle-btn${isFullscreen ? ' is-on' : ''}`}
              aria-pressed={isFullscreen}
              title={isFullscreen ? t('전체화면 모드 종료 (Esc)') : t('전체화면 모드 켜기 (우측 네비게이션 플로팅)')}
              onClick={onToggleFullscreen}
            >
              {isFullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
              <span>{isFullscreen ? t('전체화면 종료') : t('전체화면')}</span>
            </button>
          </div>
        )}
      </div>
        </>
      )}
    </>
  )
})
