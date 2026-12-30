import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Cable, CircuitBoard, Columns2, GitBranch, LayoutGrid, LoaderCircle, Rows2, Terminal, X } from 'lucide-react'
import { clamp } from '@/lib/math'
import { formatProjectOptionLabel, isProjectTopBlock, useAtlas, type AtlasProject } from '@/features/atlas/atlasContext'
import {
  FloorplanCanvas,
  type CanvasCameraSnapshot,
  type CanvasHandle,
  type StageContextMenuTarget,
} from './FloorplanCanvas'
import type { InspectorTab } from './FloorplanInspector'
import { CtsAnalyzerDock, type CtsPanelTab, type CtsTreeGraphMode } from './CtsAnalyzerDock'
import { FloorplanSchematicPaneView } from './FloorplanSchematicPaneView'
import { TopBusPaneView } from './TopBusPaneView'
import type { PrimarySchematicLink, SchematicTraceHandle } from './schematicTraceApi'
import {
  DESIGN_STEPS,
  groupVersionsByCatalog,
  pickLatestStageVersion,
} from './designSteps'
import { MODULE_PALETTE, type ModuleLayer } from './moduleContours'
import type { DensityMapMode } from './densityMap'
import type { CellPackStore } from './cellPack'
import {
  computeCellFocusMinZoom,
  type CellKindFilter,
  type CellNamePackStore,
  type ResolvedCellNameEntry,
} from './cellNamePack'
import type { PmkPackStore, PmkPackSummary, PmkViewState } from './pmkPack'
import type {
  CtsColorMode,
  CtsPackStore,
  CtsViewState,
} from './ctsPack'
import type { ScanPackStore, ScanPanelTab, ScanViewState } from './scanPack'
import type {
  ColorBy,
  FloorplanMetricsData,
  FloorplanScene,
  FloorplanWorkspaceData,
} from './floorplanApi'
import {
  MAX_SPLIT_PANES,
  MIN_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  dividerRectToStyle,
  type SplitAxis,
  type SplitDividerRect,
} from './splitLayout'
import type { PaneCommandAccessor } from './floorplanCommandEngine'
import {
  EMPTY_DATAPATHS,
  EMPTY_OVERRIDES_MAP,
  EMPTY_REVIEW_PINS,
  NOOP,
  NOOP_ASYNC,
  applyPaneInitialViewToCanvas,
} from './page/pageHelpers'
import {
  pickPreferredFpId,
  useFloorplanVersionSession,
} from './page/useFloorplanVersionSession'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export { pickPreferredFpId }

export interface PaneInitialViewConfig {
  densityMap?: DensityMapMode
  vtMinLvtPct?: number
  routingLayer?: string | number
  routingMinPct?: number
  ctsEnabled?: boolean
  ctsColorBy?: CtsColorMode
  colorBy?: ColorBy
}

export type SplitPaneViewMode = 'layout' | 'cts_tree' | 'schematic' | 'top_bus'

export interface PaneDbSource {
  projectId: string
  blockId: string
  fpId: string
  preferredStep?: string
  initialView?: PaneInitialViewConfig
  initialViewMode?: SplitPaneViewMode
  initialCtsGraphMode?: CtsTreeGraphMode
  initialSchematicTarget?: string
  initialSchematicDirection?: 'fanin' | 'fanout' | 'both'
  initialSchematicDepth?: number
  targetBlockName?: string
  targetDesignName?: string
  applyNonce?: number
}

export interface PrimaryCtsLink {
  fpId: string
  paneNumber: number
  paneMode: SplitPaneViewMode
  ctsPackStore: CtsPackStore | null
  ctsView: CtsViewState
  onCtsViewChange: (next: CtsViewState) => void
  hoveredNodeId: number | null
  onHoverNode: (nodeId: number | null) => void
  hoveredSinkIdx: number | null
  onHoverSink: (sinkIdx: number | null) => void
  onFocusPoint: (xUm: number, yUm: number) => void
  onOpenSinksPanel: () => void
}

export interface SecondaryPaneSummary {
  paneNumber: number
  label: string
  contextText: string
  dieW: number
  dieH: number
}

export interface SecondaryPaneController {
  getSource: () => PaneDbSource
  getSummary: () => SecondaryPaneSummary
  getCanvasHandle: () => CanvasHandle | null
  getSchematicHandle: () => SchematicTraceHandle | null
  getCommandAccessor: () => PaneCommandAccessor
  getViewMode: () => SplitPaneViewMode
  setViewMode: (mode: SplitPaneViewMode) => void
}

export interface SplitPaneInspectorBinding {
  paneId: string
  paneNumber: number
  contextText: string
  scene: FloorplanScene | null
  metrics: FloorplanMetricsData | null
  cellComposition?: import('./floorplanApi').FloorplanCellCompositionData | null
  cellPackStore: CellPackStore | null
  cellPackLoading: boolean
  cellNamePackStore: CellNamePackStore | null
  cellKindFilter: CellKindFilter
  onCellKindFilterChange: (next: CellKindFilter) => void
  highlightedCell: ResolvedCellNameEntry | null
  onFocusCell: (cell: ResolvedCellNameEntry | null) => void
  ctsPackStore: CtsPackStore | null
  ctsPackLoading: boolean
  ctsView: CtsViewState
  onCtsViewChange: (next: CtsViewState) => void
  scanPackStore: ScanPackStore | null
  scanPackLoading: boolean
  scanView: ScanViewState
  onScanViewChange: (patch: Partial<ScanViewState> | ((prev: ScanViewState) => ScanViewState)) => void
  scanPanelTab: ScanPanelTab
  onScanPanelTabChange: (next: ScanPanelTab) => void
  onFocusScanBbox: (bbox: [number, number, number, number], pad?: number) => void
  onFocusScanPoint: (xUm: number, yUm: number, minZoom?: number) => void
  pmkPackStore: PmkPackStore | null
  pmkPackSummary: PmkPackSummary | null
  pmkPackLoading: boolean
  pmkView: PmkViewState
  onPmkViewChange: (next: PmkViewState) => void
  inspectorTab: Exclude<InspectorTab, 'review'>
  onInspectorTabChange: (next: InspectorTab) => void
  onEnterHardMacroTab: () => void
  onEnterCtsTab: () => void
  ctsPanelTab: CtsPanelTab
  onCtsPanelTabChange: (next: CtsPanelTab) => void
  ctsHoveredNodeId: number | null
  onCtsHoverNode: (nodeId: number | null) => void
  ctsHoveredSinkIdx: number | null
  onCtsHoverSink: (sinkIdx: number | null) => void
  onFocusCtsPoint: (xUm: number, yUm: number) => void
  onToggleAllInstances: () => void
  isTop: boolean
  selectedInst: string
  onSelectInst: (inst: string) => void
  selectedModule: string
  selectedModules: string[]
  onSelectedModulesChange: (next: string[]) => void
  onSelectModule: (mod: string) => void
  onFocusModule: (mod: string) => void
  moduleLayers: ModuleLayer[]
  onModuleLayersChange: (next: ModuleLayer[]) => void
  onToggleModuleLayer: (path: string) => void
  onClearModuleLayers: () => void
  selectedSet: Set<string>
  onSelectedSetChange: (next: Set<string>) => void
  activeDensityMap: DensityMapMode
  onToggleDensityMap: (mode: DensityMapMode) => void
  targetLvtPct: number | null
  canEditTargetLvt: boolean
  onSaveTargetLvtPct: (next: number | null) => Promise<void>
  vtTargetDraft: number | null
  onVtTargetDraftChange: (next: number | null) => void
  vtSplitLlp: boolean
  onVtSplitLlpChange: (split: boolean) => void
  availableUploads: { id: string; original_filename: string; process_label: string; design_stage?: string | null; step?: string | null }[]
  selectedUploadId: string
  onSelectUploadId: (id: string) => void
  detailLoadSeq: number
}

interface SplitPaneHeaderProps {
  paneNumber: number
  isPrimary?: boolean
  isFocused: boolean
  paneCount: number
  projects: AtlasProject[]
  projectId: string
  selectedBlockId: string
  workspace: FloorplanWorkspaceData | null
  selectedFpId: string
  loading?: boolean
  viewMode?: SplitPaneViewMode
  hasCtsPack?: boolean
  hasConnectivityPack?: boolean
  topBusTargetLabel?: string
  onChangeViewMode?: (mode: SplitPaneViewMode) => void
  onFocus: () => void
  onChangeProject: (projectId: string) => void
  onChangeBlock: (blockId: string) => void
  onChangeFpId: (fpId: string) => void
  onSplit: (axis: SplitAxis) => void
  onClose: () => void
  onContextMenu: (pos: { clientX: number; clientY: number }) => void
}

export function SplitPaneHeader({
  paneNumber,
  isPrimary = false,
  isFocused,
  paneCount,
  projects,
  projectId,
  selectedBlockId,
  workspace,
  selectedFpId,
  loading = false,
  viewMode = 'layout',
  hasCtsPack = false,
  hasConnectivityPack = false,
  topBusTargetLabel = '',
  onChangeViewMode,
  onFocus,
  onChangeProject,
  onChangeBlock,
  onChangeFpId,
  onSplit,
  onClose,
  onContextMenu,
}: SplitPaneHeaderProps) {
  const { t } = useTranslation()
  const atlas = useAtlas()
  const project = projects.find(p => p.id === projectId)
  const blocks = project?.blocks || []
  const versionGroups = useMemo(
    () => groupVersionsByCatalog(workspace?.versions || []),
    [workspace?.versions, t],
  )
  const activeVersionGroup = useMemo(() => {
    if (!versionGroups.length) return null
    return versionGroups.find(g => g.items.some(v => v.id === selectedFpId)) || versionGroups[0]
  }, [versionGroups, selectedFpId])

  const availableStages = useMemo(() => {
    if (!activeVersionGroup || activeVersionGroup.isLegacy) return []
    return activeVersionGroup.barStages
      .map(spec => ({ spec, row: activeVersionGroup.stepsByKey[spec.key] }))
      .filter((entry): entry is { spec: (typeof activeVersionGroup.barStages)[number]; row: NonNullable<(typeof activeVersionGroup.stepsByKey)[string]> } => Boolean(entry.row))
  }, [activeVersionGroup])

  const atMaxPanes = paneCount >= MAX_SPLIT_PANES

  return (
    <div
      className={`fp-pane-header${isFocused ? ' is-focused' : ''}${isPrimary ? ' is-primary' : ''}`}
      onPointerDown={onFocus}
      onContextMenu={e => {
        e.preventDefault()
        e.stopPropagation()
        onFocus()
        onContextMenu({ clientX: e.clientX, clientY: e.clientY })
      }}
    >
      <span
        className={`fp-pane-badge${isFocused ? ' is-focused' : ''}`}
        title={isPrimary ? t('기준 창 {{paneNumber}} (상단 바·체크리스트 연동)', { paneNumber }) : t('분할 창 {{paneNumber}} (클릭 시 우측 패널 연동)', { paneNumber })}
      >
        <i className="fp-pane-badge-dot" aria-hidden="true" />
        {t('창 {{focusedPaneNumber}}', { focusedPaneNumber: paneNumber })}
      </span>

      <div className="fp-pane-selectors">
        <select
          className="fp-pane-select is-proj"
          aria-label={t('창 {{paneNumber}} 프로젝트 선택', { paneNumber })}
          title={t('프로젝트')}
          value={projectId}
          onChange={e => onChangeProject(e.target.value)}
        >
          <option value="">{t('프로젝트')}</option>
          {projects.map(p => (
            <option key={p.id} value={p.id}>{formatProjectOptionLabel(p, atlas?.projectPreferences)}</option>
          ))}
        </select>

        <span className="fp-pane-sep" aria-hidden="true">/</span>

        {viewMode === 'top_bus' ? (
          <span className="fp-pane-top-bus-label" title={t('TOP Bus 뷰 (선택 블록 연결 버스 강조)')}>
            <Cable size={12} aria-hidden="true" />
            TOP Bus{topBusTargetLabel ? ` · ${topBusTargetLabel}` : ''}
          </span>
        ) : (
          <>
            <select
              className="fp-pane-select is-block"
              aria-label={t('창 {{paneNumber}} 블록 선택', { paneNumber })}
              title={t('대상 블록 (TOP / Sub-block)')}
              value={selectedBlockId}
              disabled={!blocks.length}
              onChange={e => onChangeBlock(e.target.value)}
            >
              {!blocks.length && <option value="">{t('블록 없음')}</option>}
              {blocks.map(b => {
                const val = b.area_id || b.id
                const isTop = isProjectTopBlock(project, b)
                return <option key={b.id} value={val}>{b.name}{isTop ? ' (TOP)' : ''}</option>
              })}
            </select>

            <span className="fp-pane-sep" aria-hidden="true">/</span>

            <select
              className="fp-pane-select is-ver"
              aria-label={t('창 {{paneNumber}} 버전 선택', { paneNumber })}
              title={t('버전 (NET_VER · REV · LAYOUT)')}
              value={activeVersionGroup?.key || ''}
              disabled={!versionGroups.length}
              onChange={e => {
                const grp = versionGroups.find(g => g.key === e.target.value)
                if (!grp) return
                const nextRow = pickLatestStageVersion(grp.items)
                if (nextRow) onChangeFpId(nextRow.id)
              }}
            >
              {!versionGroups.length && <option value="">{t('버전 없음')}</option>}
              {versionGroups.map(g => {
                const pnrCount = DESIGN_STEPS.filter(s => Boolean(g.stepsByKey[s.key])).length
                const ecoCount = g.extraStages.length
                const suffix = g.isLegacy
                  ? ''
                  : ecoCount > 0
                    ? ` (${pnrCount}/7·+${ecoCount}E)`
                    : ` (${pnrCount}/7)`
                return <option key={g.key} value={g.key}>{g.label}{suffix}</option>
              })}
            </select>

            {availableStages.length > 0 && (
              <select
                className="fp-pane-select is-eco"
                aria-label={t('창 {{paneNumber}} ECO / PnR 단계 선택', { paneNumber })}
                title={t('ECO / PnR 단계')}
                value={selectedFpId}
                onChange={e => onChangeFpId(e.target.value)}
              >
                {availableStages.map(({ spec, row }) => (
                  <option key={row.id} value={row.id}>
                    {spec.label}{row.has_cts_pack && spec.key !== 'cts' ? ' · CTS' : ''}
                  </option>
                ))}
              </select>
            )}

            {loading && (
              <LoaderCircle size={13} className="spin fp-pane-loading-spin" aria-label={t('DB 불러오는 중')} />
            )}
          </>
        )}
      </div>

      <div className="fp-pane-actions">
        {onChangeViewMode && (
          <div className="fp-pane-mode-seg" role="group" aria-label={t('창 {{paneNumber}} 뷰 전환', { paneNumber })}>
            <button
              type="button"
              aria-pressed={viewMode === 'layout'}
              title={t('도면 뷰로 전환')}
              onClick={e => {
                e.stopPropagation()
                onFocus()
                onChangeViewMode('layout')
              }}
            >
              <LayoutGrid size={11} aria-hidden="true" />
              <span>{t('도면')}</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'cts_tree'}
              disabled={!hasCtsPack && viewMode !== 'cts_tree'}
              title={hasCtsPack ? t('CTS Tree(Latency · Level · 계층도) 뷰로 전환') : t('이 버전에 CTS 데이터가 없습니다')}
              onClick={e => {
                e.stopPropagation()
                onFocus()
                onChangeViewMode('cts_tree')
              }}
            >
              <GitBranch size={11} aria-hidden="true" />
              <span>CTS Tree</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'schematic'}
              disabled={!hasConnectivityPack && viewMode !== 'schematic'}
              title={hasConnectivityPack ? t('Verdi 스타일 Structural Schematic Trace 뷰로 전환 (도면 양방향 연동)') : t('이 버전에 통합 Netlist (DAFPNETL) 데이터가 없습니다')}
              onClick={e => {
                e.stopPropagation()
                onFocus()
                onChangeViewMode('schematic')
              }}
            >
              <CircuitBoard size={11} aria-hidden="true" />
              <span>Schematic</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'top_bus'}
              title={t('TOP Bus 뷰(선택 블록 연결 버스 강조)로 전환')}
              onClick={e => {
                e.stopPropagation()
                onFocus()
                onChangeViewMode('top_bus')
              }}
            >
              <Cable size={11} aria-hidden="true" />
              <span>TOP Bus</span>
            </button>
          </div>
        )}
        <button
          type="button"
          className="fp-pane-icon-btn"
          title={atMaxPanes ? t('최대 {{count}}분할까지 가능합니다', { count: MAX_SPLIT_PANES }) : t('이 창 좌우 분할')}
          aria-label={t('창 {{paneNumber}} 좌우 분할', { paneNumber })}
          disabled={atMaxPanes}
          onClick={e => {
            e.stopPropagation()
            onSplit('row')
          }}
        >
          <Columns2 size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="fp-pane-icon-btn"
          title={atMaxPanes ? t('최대 {{count}}분할까지 가능합니다', { count: MAX_SPLIT_PANES }) : t('이 창 상하 분할')}
          aria-label={t('창 {{paneNumber}} 상하 분할', { paneNumber })}
          disabled={atMaxPanes}
          onClick={e => {
            e.stopPropagation()
            onSplit('col')
          }}
        >
          <Rows2 size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="fp-pane-icon-btn is-close"
          title={t('이 분할 창 닫기')}
          aria-label={t('창 {{paneNumber}} 닫기', { paneNumber })}
          onClick={e => {
            e.stopPropagation()
            onClose()
          }}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

interface SplitDividerHandleProps {
  divider: SplitDividerRect
  hostRef: React.RefObject<HTMLDivElement | null>
  onRatioChange: (branchId: string, nextRatio: number) => void
  onDraggingChange?: (dragging: boolean) => void
}

export function SplitDividerHandle({
  divider,
  hostRef,
  onRatioChange,
  onDraggingChange,
}: SplitDividerHandleProps) {
  const { t } = useTranslation()
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{ pointerId: number } | null>(null)

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    dragRef.current = { pointerId: e.pointerId }
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(true)
    onDraggingChange?.(true)
  }

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || dragRef.current.pointerId !== e.pointerId) return
    const host = hostRef.current
    if (!host) return
    const rect = host.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const { parentRect } = divider
    if (divider.axis === 'row') {
      const parentLeft = rect.left + parentRect.x0 * rect.width
      const parentWidth = Math.max(1, (parentRect.x1 - parentRect.x0) * rect.width)
      const nextRatio = (e.clientX - parentLeft) / parentWidth
      onRatioChange(divider.branchId, clamp(nextRatio, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO))
    } else {
      const parentTop = rect.top + parentRect.y0 * rect.height
      const parentHeight = Math.max(1, (parentRect.y1 - parentRect.y0) * rect.height)
      const nextRatio = (e.clientY - parentTop) / parentHeight
      onRatioChange(divider.branchId, clamp(nextRatio, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO))
    }
  }

  const finishDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || dragRef.current.pointerId !== e.pointerId) return
    dragRef.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    setDragging(false)
    onDraggingChange?.(false)
  }

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 0.1 : 0.04
    if (divider.axis === 'row') {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        onRatioChange(divider.branchId, divider.ratio - step)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        onRatioChange(divider.branchId, divider.ratio + step)
      }
    } else {
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        onRatioChange(divider.branchId, divider.ratio - step)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        onRatioChange(divider.branchId, divider.ratio + step)
      }
    }
    if (e.key === 'Home') {
      e.preventDefault()
      onRatioChange(divider.branchId, 0.5)
    }
  }

  return (
    <div
      className={`fp-split-divider is-${divider.axis}${dragging ? ' is-dragging' : ''}`}
      style={dividerRectToStyle(divider)}
      role="separator"
      tabIndex={0}
      aria-orientation={divider.axis === 'row' ? 'vertical' : 'horizontal'}
      aria-label={divider.axis === 'row' ? t('좌우 분할 크기 조절') : t('상하 분할 크기 조절')}
      aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
      aria-valuemax={Math.round(MAX_SPLIT_RATIO * 100)}
      aria-valuenow={Math.round(divider.ratio * 100)}
      title={t('드래그로 분할 크기 조절 · 더블클릭하면 50:50으로 복원')}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
      onKeyDown={handleKeyDown}
      onDoubleClick={e => {
        e.preventDefault()
        e.stopPropagation()
        onRatioChange(divider.branchId, 0.5)
      }}
    />
  )
}

interface SecondarySplitPaneProps {
  paneId: string
  paneNumber: number
  paneCount: number
  isFocused: boolean
  isFullscreen: boolean
  floatingNavCollapsed: boolean
  projects: AtlasProject[]
  authRequest: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  initialSource: PaneDbSource
  onFocus: () => void
  onSplit: (axis: SplitAxis) => void
  onClose: () => void
  onOpenContextMenu: (pos: StageContextMenuTarget, source: 'canvas' | 'header') => void
  onCameraChange: (cam: CanvasCameraSnapshot) => void
  onRegisterController: (paneId: string, ctrl: SecondaryPaneController | null) => void
  onInspectorBindingChange: (paneId: string, binding: SplitPaneInspectorBinding | null) => void
  onOpenFloatingNav?: () => void
  blockTargetOverrides?: Record<string, number | null>
  onSaveBlockTargetLvt?: (projectAreaId: string, blockId: string, next: number | null) => Promise<void>
  primaryCtsLink?: PrimaryCtsLink | null
  primarySchematicLink?: PrimarySchematicLink | null
  topBusTarget?: { blockId?: string; blockName?: string; designName?: string } | null
  onTopBusResolvedColors?: (colorByBusName: Record<string, string>) => void
}

export function SecondarySplitPane({
  paneId,
  paneNumber,
  paneCount,
  isFocused,
  isFullscreen,
  floatingNavCollapsed,
  projects,
  authRequest,
  initialSource,
  onFocus,
  onSplit,
  onClose,
  onOpenContextMenu,
  onCameraChange,
  onRegisterController,
  onInspectorBindingChange,
  onOpenFloatingNav,
  blockTargetOverrides,
  onSaveBlockTargetLvt,
  primaryCtsLink,
  primarySchematicLink,
  topBusTarget,
  onTopBusResolvedColors,
}: SecondarySplitPaneProps) {
  const { t } = useTranslation()
  const [paneMode, setPaneMode] = useState<SplitPaneViewMode>(initialSource.initialViewMode || 'layout')
  const paneModeRef = useRef<SplitPaneViewMode>(paneMode)
  paneModeRef.current = paneMode
  const [initialCtsGraphMode, setInitialCtsGraphMode] = useState<CtsTreeGraphMode>(initialSource.initialCtsGraphMode || 'latency')
  const [projectId, setProjectId] = useState(initialSource.projectId || projects[0]?.id || '')
  const [selectedBlockId, setSelectedBlockId] = useState(initialSource.blockId || '')
  const [inspectorTab, setInspectorTab] = useState<Exclude<InspectorTab, 'review'>>(
    initialSource.initialViewMode === 'cts_tree' ? 'cts' : 'layout',
  )
  const pendingViewRef = useRef<PaneInitialViewConfig | null>(initialSource.initialView || null)
  const lastApplyNonceRef = useRef<number>(initialSource.applyNonce ?? 0)
  const canvasHandleRef = useRef<CanvasHandle | null>(null)
  const schematicHandleRef = useRef<SchematicTraceHandle | null>(null)

  const project = projects.find(p => p.id === projectId)
  const areaProjectId = project?.area_id || ''
  const blocks = project?.blocks || []

  useEffect(() => {
    if (!blocks.length) {
      if (selectedBlockId) setSelectedBlockId('')
      return
    }
    if (!blocks.some(b => (b.area_id || b.id) === selectedBlockId)) {
      const preferred = blocks.find(b => b.area_id) || blocks[0]
      setSelectedBlockId(preferred.area_id || preferred.id)
    }
  }, [blocks, selectedBlockId])

  const selectedBlock = blocks.find(b => (b.area_id || b.id) === selectedBlockId)
  const isTopBlock = isProjectTopBlock(project, selectedBlock)

  const session = useFloorplanVersionSession({
    authRequest,
    areaProjectId,
    projectId: project?.id,
    projectName: project?.name,
    processName: project?.process,
    selectedBlockId,
    selectedBlockName: selectedBlock?.name,
    isTopBlock,
    initialFpId: initialSource.fpId || '',
    initialPreferredStep: initialSource.preferredStep || '',
    skipWorkspaceFetch: paneMode === 'top_bus',
    skipDetailFetch: paneMode === 'top_bus',
    skipDetailForFpId: paneMode === 'schematic' && primarySchematicLink?.fpId ? primarySchematicLink.fpId : null,
    skipPackLoaders: paneMode === 'schematic' || paneMode === 'top_bus',
    clearDetailOnEmptyFpId: true,
    callbacks: {
      onResetCtsUi: () => {
        session.setCtsPanelTab(prev => (paneModeRef.current === 'cts_tree' && prev === 'sinks' ? 'sinks' : 'overview'))
        session.setCtsHoveredNodeId(null)
        session.setCtsHoveredSinkIdx(null)
      },
    },
  })

  const {
    workspace,
    setWorkspace,
    selectedFpId,
    setSelectedFpId,
    activeDensityMap,
    setActiveDensityMap,
    selectedUploadId,
    setSelectedUploadId,
    detail,
    cellComposition,
    cellPackStore,
    cellPackLoading,
    cellPackStreaming,
    cellNamePackStore,
    pinPackStore,
    pmkPackStore,
    pmkPackLoading,
    setPmkPackRequested,
    pmkView,
    setPmkView,
    cellKindFilter,
    setCellKindFilter,
    highlightedCell,
    setHighlightedCell,
    ctsPackStore,
    ctsPackLoading,
    ctsView,
    setCtsView,
    ctsPanelTab,
    setCtsPanelTab,
    ctsHoveredNodeId,
    setCtsHoveredNodeId,
    ctsHoveredSinkIdx,
    setCtsHoveredSinkIdx,
    scanPackStore,
    scanPackLoading,
    scanView,
    setScanView,
    scanPanelTab,
    setScanPanelTab,
    routingPackStore,
    setRoutingPackRequested,
    workspaceLoading: wsLoading,
    detailLoading,
    error,
    detailLoadSeq,
    setDetailLoadSeq,
    tool,
    setTool,
    selectedInst,
    setSelectedInst,
    selectedModule,
    setSelectedModule,
    selectedModules,
    setSelectedModules,
    moduleLayers,
    setModuleLayers,
    selectedSet,
    setSelectedSet,
    colorBy,
    setColorBy,
    selectedBistGroup,
    setSelectedBistGroup,
    vtSplitLlp,
    setVtSplitLlp,
    pendingFpIdRef,
    pendingStepRef,
    blockUploads,
    activeIsTop,
    contextText,
  } = session

  const paneProjectKey = workspace?.project_id || areaProjectId || project?.id || 'none'
  const paneTargetOverrideKey = selectedBlockId ? `${paneProjectKey}::${selectedBlockId}` : ''
  const paneTargetLvtPct: number | null =
    paneTargetOverrideKey && blockTargetOverrides && Object.prototype.hasOwnProperty.call(blockTargetOverrides, paneTargetOverrideKey)
      ? (blockTargetOverrides[paneTargetOverrideKey] ?? null)
      : (workspace?.block_settings?.[selectedBlockId]?.target_lvt_pct ?? null)
  const paneCanEditTargetLvt = Boolean(selectedBlockId && (project?.can_write ?? true) && onSaveBlockTargetLvt)
  const [paneVtTargetDraft, setPaneVtTargetDraft] = useState<number | null>(null)
  useEffect(() => {
    setPaneVtTargetDraft(null)
  }, [paneProjectKey, selectedBlockId])

  const handleSavePaneTargetLvt = useCallback(async (next: number | null) => {
    if (!selectedBlockId || !onSaveBlockTargetLvt) return
    await onSaveBlockTargetLvt(paneProjectKey, selectedBlockId, next)
    setPaneVtTargetDraft(null)
    setWorkspace(prev => prev ? {
      ...prev,
      block_settings: {
        ...(prev.block_settings || {}),
        [selectedBlockId]: { target_lvt_pct: next },
      },
    } : prev)
  }, [onSaveBlockTargetLvt, paneProjectKey, selectedBlockId, setWorkspace])

  // Viewer callbacks
  const toggleModuleLayer = useCallback((path: string) => {
    if (path.startsWith('grp:')) {
      const gid = path.slice(4)
      setModuleLayers(prev => prev.filter(l => l.groupId !== gid))
      setSelectedModule(cur => (cur === path ? '' : cur))
      return
    }
    setModuleLayers(prev => {
      if (prev.some(l => l.path === path)) {
        setSelectedModule(cur => (cur === path ? '' : cur))
        setSelectedModules(cur => (cur.includes(path) ? cur.filter(p => p !== path) : cur))
        return prev.filter(l => l.path !== path)
      }
      const used = new Set(prev.map(l => l.color))
      const color = MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[prev.length % MODULE_PALETTE.length]
      setSelectedModule('')
      return [...prev, { path, color }]
    })
  }, [setModuleLayers, setSelectedModule, setSelectedModules])

  const handleSelectModule = useCallback((path: string) => {
    setSelectedModule(path)
    const cpHit = cellPackStore?.treeByPath.get(path)
    const ht = cellNamePackStore?.hierTree
    const htId = !cpHit && ht ? ht.findIdByPath(path) : -1
    const resolvedPath = cpHit ? cpHit.node.path : (ht && htId >= 0 ? ht.getPath(htId) : null)
    if (resolvedPath) {
      setModuleLayers(prev => {
        if (prev.some(l => l.path === resolvedPath)) return prev
        const used = new Set(prev.map(l => l.color))
        const color = MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[prev.length % MODULE_PALETTE.length]
        return [...prev, { path: resolvedPath, color }]
      })
    }
  }, [cellPackStore, cellNamePackStore, setModuleLayers, setSelectedModule])

  const handleToggleAllInstances = useCallback(() => {
    if (!cellPackStore) return
    const depth1 = cellPackStore.treeRoots.filter(r => r.node.depth === 1)
    const targets = depth1.length ? depth1 : cellPackStore.treeRoots
    if (!targets.length) return
    setModuleLayers(prev => {
      const activeSet = new Set(prev.map(l => l.path))
      const allActive = targets.every(t => activeSet.has(t.node.path))
      if (allActive) return []
      return targets.map((t, idx) => ({ path: t.node.path, color: MODULE_PALETTE[idx % MODULE_PALETTE.length] }))
    })
    setSelectedModule('')
  }, [cellPackStore, setModuleLayers, setSelectedModule])

  const handleCtsViewChange = useCallback((next: CtsViewState) => {
    setCtsView(prev => {
      if (next.enabled && !prev.enabled) {
        setInspectorTab('cts')
      }
      return next
    })
  }, [setCtsView])

  const handleToggleDensityMap = useCallback((mode: DensityMapMode) => {
    setActiveDensityMap(prev => {
      const next: DensityMapMode = prev === mode ? 'off' : mode
      if (next !== 'off') {
        setCtsView(cv => (cv.enabled ? { ...cv, enabled: false } : cv))
      }
      canvasHandleRef.current?.applyViewState({ densityMap: next })
      return next
    })
  }, [setActiveDensityMap, setCtsView])

  const handleInspectorTabChange = useCallback((nextTab: InspectorTab) => {
    if (nextTab === 'review') return
    setInspectorTab(nextTab)
  }, [])

  const handleEnterHardMacroTab = useCallback(() => {
    setInspectorTab('layout')
    setCtsView(prev => (prev.enabled ? { ...prev, enabled: false } : prev))
  }, [setCtsView])

  const handleEnterCtsTab = useCallback(() => {
    setInspectorTab('cts')
    if (ctsPackStore) {
      setCtsView(prev => {
        if (prev.enabled) return prev
        const nextColorBy = prev.colorBy === 'depth' ? ctsPackStore.getRecommendedColorMode() : prev.colorBy
        return { ...prev, enabled: true, colorBy: nextColorBy }
      })
    }
  }, [ctsPackStore, setCtsView])

  const handleOpenCtsSubTab = useCallback((target: 'sinks' | 'tree', toggleToOverview = false) => {
    onFocus()
    if (isFullscreen && floatingNavCollapsed) onOpenFloatingNav?.()
    if (toggleToOverview && inspectorTab === 'cts' && ctsPanelTab === target && !(isFullscreen && floatingNavCollapsed)) {
      setCtsPanelTab('overview')
      return
    }
    setCtsPanelTab(target)
    setInspectorTab('cts')
  }, [ctsPanelTab, floatingNavCollapsed, inspectorTab, isFullscreen, onFocus, onOpenFloatingNav, setCtsPanelTab])

  // React to programmatic `split.compare` updates targeting this pane
  useEffect(() => {
    const nonce = initialSource.applyNonce ?? 0
    if (!nonce || nonce === lastApplyNonceRef.current) return
    lastApplyNonceRef.current = nonce
    pendingFpIdRef.current = initialSource.fpId || ''
    pendingStepRef.current = initialSource.preferredStep || ''
    pendingViewRef.current = initialSource.initialView || null
    if (initialSource.initialViewMode) setPaneMode(initialSource.initialViewMode)
    if (initialSource.initialCtsGraphMode) setInitialCtsGraphMode(initialSource.initialCtsGraphMode)
    if (initialSource.projectId && initialSource.projectId !== projectId) {
      setProjectId(initialSource.projectId)
    }
    if (initialSource.blockId && initialSource.blockId !== selectedBlockId) {
      setSelectedBlockId(initialSource.blockId)
    }
    if (initialSource.fpId && initialSource.fpId !== selectedFpId) {
      setSelectedFpId(initialSource.fpId)
    } else if (initialSource.initialView && detail?.scene && canvasHandleRef.current) {
      setDetailLoadSeq(n => n + 1)
    }
  }, [
    initialSource.applyNonce,
    initialSource.projectId,
    initialSource.blockId,
    initialSource.fpId,
    initialSource.preferredStep,
    initialSource.initialView,
    initialSource.initialViewMode,
    initialSource.initialCtsGraphMode,
    projectId,
    selectedBlockId,
    selectedFpId,
    detail?.scene,
    pendingFpIdRef,
    pendingStepRef,
    setDetailLoadSeq,
    setSelectedFpId,
  ])

  // Apply queued initial view (densityMap / CTS / colorBy) right after DB detail + required pack load
  useEffect(() => {
    const pending = pendingViewRef.current
    if (!pending || !detail || pendingStepRef.current) return
    const applied = applyPaneInitialViewToCanvas({
      view: pending,
      detail,
      expectedFpId: pendingFpIdRef.current || selectedFpId,
      canvasHandle: canvasHandleRef.current,
      routingPackStore,
      ctsPackStore,
      setRoutingPackRequested,
      setColorBy,
      setActiveDensityMap,
      onEnableCts: ctsColorBy => {
        setCtsView(prev => ({
          ...prev,
          enabled: true,
          ...(ctsColorBy ? { colorBy: ctsColorBy } : {}),
        }))
        setInspectorTab('cts')
      },
      onDisableOverlaysForDensity: () => {
        setCtsView(prev => (prev.enabled ? { ...prev, enabled: false } : prev))
      },
    })
    if (applied) {
      pendingViewRef.current = null
      pendingFpIdRef.current = ''
    }
  }, [
    detail,
    routingPackStore,
    ctsPackStore,
    detailLoadSeq,
    selectedFpId,
    pendingFpIdRef,
    pendingStepRef,
    setActiveDensityMap,
    setColorBy,
    setCtsView,
    setRoutingPackRequested,
  ])

  // Register lightweight controller ref in parent
  const paneSnapshot = {
    paneMode,
    projectId,
    selectedBlockId,
    selectedFpId,
    paneNumber,
    contextText,
    scene: detail?.scene || null,
    metrics: detail?.metrics || null,
    cellComposition,
    cellPackStore,
    cellNamePackStore,
    pinPackStore,
    pmkPackStore,
    pmkPackSummary: detail?.pmk_pack ?? null,
    hasPmkPack: Boolean(detail?.pmk_pack),
    pmkView,
    hasNetRoutePack: Boolean(detail?.net_route_pack),
    hasConnectivityPack: Boolean(detail?.connectivity_pack),
    hasRoutingPack: Boolean(detail?.routing_pack),
    ctsPackStore,
    scanPackStore,
    hasScanPack: Boolean(detail?.scan_pack || scanPackStore),
    scanView,
    scanPanelTab,
    routingPackStore,
    activeDensityMap,
    colorBy,
    moduleLayers,
    selectedInst,
    selectedModule,
    selectedModules,
    cellKindFilter,
    ctsView,
    inspectorTab,
    ctsPanelTab,
    handleCtsViewChange,
    handleInspectorTabChange,
  }
  const stateRef = useRef(paneSnapshot)
  stateRef.current = paneSnapshot

  useEffect(() => {
    onRegisterController(paneId, {
      getSource: () => ({
        projectId: stateRef.current.projectId,
        blockId: stateRef.current.selectedBlockId,
        fpId: stateRef.current.selectedFpId,
      }),
      getSummary: () => {
        const sc = stateRef.current.scene
        const [x0, y0, x1, y1] = sc?.die_bbox || [0, 0, 1000, 1000]
        return {
          paneNumber: stateRef.current.paneNumber,
          label: i18n.t('창 {{focusedPaneNumber}}', { focusedPaneNumber: stateRef.current.paneNumber }),
          contextText: stateRef.current.contextText,
          dieW: Math.max(x1 - x0, 10),
          dieH: Math.max(y1 - y0, 10),
        }
      },
      getCanvasHandle: () => (stateRef.current.paneMode === 'layout' ? canvasHandleRef.current : null),
      getSchematicHandle: () => (stateRef.current.paneMode === 'schematic' ? schematicHandleRef.current : null),
      getViewMode: () => stateRef.current.paneMode,
      setViewMode: nextMode => setPaneMode(nextMode),
      getCommandAccessor: () => {
        const s = stateRef.current
        return {
          paneId,
          paneNumber: s.paneNumber,
          isPrimary: false,
          fpId: s.selectedFpId,
          contextText: s.contextText,
          scene: s.scene,
          metrics: s.metrics,
          cellComposition: s.cellComposition,
          cellPackStore: s.cellPackStore,
          cellNamePackStore: s.cellNamePackStore,
          pinPackStore: s.pinPackStore,
          pmkPackStore: s.pmkPackStore,
          pmkPackSummary: s.pmkPackSummary,
          hasPmkPack: s.hasPmkPack,
          pmkView: s.pmkView,
          requestPmkPack: () => setPmkPackRequested(true),
          setPmkView: next => setPmkView(next),
          hasNetRoutePack: s.hasNetRoutePack,
          hasConnectivityPack: s.hasConnectivityPack,
          hasRoutingPack: s.hasRoutingPack,
          requestRoutingPack: () => setRoutingPackRequested(true),
          ctsPackStore: s.ctsPackStore,
          scanPackStore: s.scanPackStore,
          hasScanPack: s.hasScanPack,
          scanView: s.scanView,
          scanPanelTab: s.scanPanelTab,
          routingPackStore: s.routingPackStore,
          canvasHandle: canvasHandleRef.current,
          activeDensityMap: s.activeDensityMap,
          colorBy: s.colorBy,
          moduleLayers: s.moduleLayers,
          selectedInst: s.selectedInst,
          selectedModule: s.selectedModule,
          selectedModules: s.selectedModules,
          cellKindFilter: s.cellKindFilter,
          paneViewMode: s.paneMode,
          ctsView: s.ctsView,
          inspectorTab: s.inspectorTab,
          ctsPanelTab: s.ctsPanelTab,
          setDensityMap: next => setActiveDensityMap(next),
          setColorBy: next => setColorBy(next),
          setModuleLayers: next => setModuleLayers(next),
          setSelectedInst: next => setSelectedInst(next),
          setSelectedModule: next => setSelectedModule(next),
          setSelectedModules: next => setSelectedModules(next),
          setCellKindFilter: next => setCellKindFilter(next),
          setPaneViewMode: next => setPaneMode(next),
          setHighlightedCell: next => setHighlightedCell(next),
          setCtsView: next => stateRef.current.handleCtsViewChange(next),
          setScanView: patch => setScanView(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch })),
          setScanPanelTab: next => setScanPanelTab(next),
          setInspectorTab: next => stateRef.current.handleInspectorTabChange(next),
          setCtsPanelTab: next => setCtsPanelTab(next),
          switchFpId: nextFpId => setSelectedFpId(nextFpId),
        }
      },
    })
    return () => onRegisterController(paneId, null)
  }, [
    paneId,
    onRegisterController,
    setActiveDensityMap,
    setCellKindFilter,
    setColorBy,
    setCtsPanelTab,
    setHighlightedCell,
    setModuleLayers,
    setPmkPackRequested,
    setPmkView,
    setRoutingPackRequested,
    setScanPanelTab,
    setScanView,
    setSelectedFpId,
    setSelectedInst,
    setSelectedModule,
    setSelectedModules,
  ])

  // Sync live inspector binding to parent ONLY while this pane is focused
  const isBusy = wsLoading || detailLoading || cellPackLoading || ctsPackLoading
  useLayoutEffect(() => {
    if (!isFocused) return
    if (paneMode === 'top_bus') {
      onInspectorBindingChange(paneId, null)
      return
    }
    onInspectorBindingChange(paneId, {
      paneId,
      paneNumber,
      contextText,
      scene: detail?.scene || null,
      metrics: detail?.metrics || null,
      cellComposition,
      cellPackStore,
      cellPackLoading,
      cellNamePackStore,
      cellKindFilter,
      onCellKindFilterChange: setCellKindFilter,
      highlightedCell,
      onFocusCell: cell => {
        setHighlightedCell(cell)
        if (cell) {
          const targetZoom = computeCellFocusMinZoom(detail?.scene?.die_bbox, cellPackStore?.avgCellHeightUm)
          canvasHandleRef.current?.focusPoint(cell.x, cell.y, targetZoom)
        }
      },
      ctsPackStore,
      ctsPackLoading,
      ctsView,
      onCtsViewChange: handleCtsViewChange,
      scanPackStore,
      scanPackLoading,
      scanView,
      onScanViewChange: patch => setScanView(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch })),
      scanPanelTab,
      onScanPanelTabChange: setScanPanelTab,
      onFocusScanBbox: (bbox, pad = 0.3) => canvasHandleRef.current?.focusBbox(bbox, pad),
      onFocusScanPoint: (xUm, yUm, minZoom = 4) => canvasHandleRef.current?.focusPoint(xUm, yUm, minZoom),
      pmkPackStore,
      pmkPackSummary: detail?.pmk_pack ?? null,
      pmkPackLoading,
      pmkView,
      onPmkViewChange: setPmkView,
      inspectorTab,
      onInspectorTabChange: handleInspectorTabChange,
      onEnterHardMacroTab: handleEnterHardMacroTab,
      onEnterCtsTab: handleEnterCtsTab,
      ctsPanelTab,
      onCtsPanelTabChange: setCtsPanelTab,
      ctsHoveredNodeId,
      onCtsHoverNode: setCtsHoveredNodeId,
      ctsHoveredSinkIdx,
      onCtsHoverSink: setCtsHoveredSinkIdx,
      onFocusCtsPoint: (xUm, yUm) => canvasHandleRef.current?.focusPoint(xUm, yUm, 1.8),
      onToggleAllInstances: handleToggleAllInstances,
      isTop: activeIsTop,
      selectedInst,
      onSelectInst: setSelectedInst,
      selectedModule,
      selectedModules,
      onSelectedModulesChange: setSelectedModules,
      onSelectModule: handleSelectModule,
      onFocusModule: setSelectedModule,
      moduleLayers,
      onModuleLayersChange: setModuleLayers,
      onToggleModuleLayer: toggleModuleLayer,
      onClearModuleLayers: () => {
        setModuleLayers([])
        setSelectedModules([])
        setSelectedModule('')
      },
      selectedSet,
      onSelectedSetChange: setSelectedSet,
      activeDensityMap,
      onToggleDensityMap: handleToggleDensityMap,
      targetLvtPct: paneTargetLvtPct,
      canEditTargetLvt: paneCanEditTargetLvt,
      onSaveTargetLvtPct: handleSavePaneTargetLvt,
      vtTargetDraft: paneVtTargetDraft,
      onVtTargetDraftChange: setPaneVtTargetDraft,
      vtSplitLlp,
      onVtSplitLlpChange: setVtSplitLlp,
      availableUploads: blockUploads,
      selectedUploadId,
      onSelectUploadId: setSelectedUploadId,
      detailLoadSeq,
    })
  }, [
    isFocused,
    paneId,
    paneMode,
    paneNumber,
    contextText,
    detail?.scene,
    detail?.metrics,
    cellComposition,
    cellPackStore,
    cellPackLoading,
    cellNamePackStore,
    cellKindFilter,
    setCellKindFilter,
    highlightedCell,
    setHighlightedCell,
    ctsPackStore,
    ctsPackLoading,
    ctsView,
    handleCtsViewChange,
    scanPackStore,
    scanPackLoading,
    scanView,
    setScanView,
    scanPanelTab,
    setScanPanelTab,
    detail?.pmk_pack,
    pmkPackStore,
    pmkPackLoading,
    pmkView,
    setPmkView,
    inspectorTab,
    handleInspectorTabChange,
    handleEnterHardMacroTab,
    handleEnterCtsTab,
    ctsPanelTab,
    setCtsPanelTab,
    ctsHoveredNodeId,
    setCtsHoveredNodeId,
    ctsHoveredSinkIdx,
    setCtsHoveredSinkIdx,
    handleToggleAllInstances,
    activeIsTop,
    selectedInst,
    setSelectedInst,
    selectedModule,
    setSelectedModule,
    selectedModules,
    setSelectedModules,
    handleSelectModule,
    moduleLayers,
    setModuleLayers,
    toggleModuleLayer,
    selectedSet,
    setSelectedSet,
    activeDensityMap,
    handleToggleDensityMap,
    paneTargetLvtPct,
    paneCanEditTargetLvt,
    handleSavePaneTargetLvt,
    paneVtTargetDraft,
    vtSplitLlp,
    setVtSplitLlp,
    blockUploads,
    selectedUploadId,
    setSelectedUploadId,
    detailLoadSeq,
    onInspectorBindingChange,
  ])

  useEffect(() => () => {
    onInspectorBindingChange(paneId, null)
  }, [paneId, onInspectorBindingChange])

  const stageLoadingLabel = detailLoading
    ? t('도면 DB 불러오는 중…')
    : wsLoading
      ? t('목록 불러오는 중…')
      : ctsPackLoading
        ? t('CTS 데이터 불러오는 중…')
        : (cellPackLoading || cellPackStreaming)
          ? t('Cell 배치 불러오는 중…')
          : ''

  const isLinkedToPrimaryCts = Boolean(
    paneMode === 'cts_tree'
    && primaryCtsLink
    && primaryCtsLink.paneMode === 'layout'
    && primaryCtsLink.fpId
    && selectedFpId === primaryCtsLink.fpId
    && (primaryCtsLink.ctsPackStore || ctsPackStore),
  )
  const effectivePaneCtsStore = isLinkedToPrimaryCts
    ? (primaryCtsLink!.ctsPackStore || ctsPackStore)
    : ctsPackStore
  const effectivePaneCtsView = isLinkedToPrimaryCts ? primaryCtsLink!.ctsView : ctsView
  const effectivePaneOnCtsViewChange = useCallback((next: CtsViewState) => {
    if (isLinkedToPrimaryCts && primaryCtsLink) {
      primaryCtsLink.onCtsViewChange({ ...next, enabled: true })
    } else {
      handleCtsViewChange(next)
    }
  }, [isLinkedToPrimaryCts, primaryCtsLink, handleCtsViewChange])
  const effectivePaneHoveredNodeId = isLinkedToPrimaryCts ? primaryCtsLink!.hoveredNodeId : ctsHoveredNodeId
  const effectivePaneOnHoverNode = isLinkedToPrimaryCts ? primaryCtsLink!.onHoverNode : setCtsHoveredNodeId
  const effectivePaneHoveredSinkIdx = isLinkedToPrimaryCts ? primaryCtsLink!.hoveredSinkIdx : ctsHoveredSinkIdx
  const effectivePaneOnHoverSink = isLinkedToPrimaryCts ? primaryCtsLink!.onHoverSink : setCtsHoveredSinkIdx
  const effectivePaneFocusPoint = isLinkedToPrimaryCts
    ? primaryCtsLink!.onFocusPoint
    : (xUm: number, yUm: number) => canvasHandleRef.current?.focusPoint(xUm, yUm, 1.8)
  const hasPaneCtsPack = Boolean(effectivePaneCtsStore || detail?.cts_pack)
  const isLinkedToPrimarySchematic = Boolean(
    paneMode === 'schematic'
    && primarySchematicLink
    && primarySchematicLink.paneMode === 'layout'
    && primarySchematicLink.fpId
    && selectedFpId === primarySchematicLink.fpId,
  )
  const hasPaneConnectivityPack = Boolean(
    detail?.connectivity_pack
    || (isLinkedToPrimarySchematic && primarySchematicLink?.hasConnectivityPack),
  )
  const hasPaneNetRoutePack = Boolean(
    detail?.net_route_pack
    || (isLinkedToPrimarySchematic && primarySchematicLink?.hasNetRoutePack),
  )

  const effectiveTopBusTargetId = topBusTarget?.blockId ?? (selectedBlockId || initialSource.blockId || '')
  const effectiveTopBusTargetName = topBusTarget?.blockName ?? (selectedBlock?.name || initialSource.targetBlockName || '')
  const effectiveTopBusTargetDesign = topBusTarget?.designName ?? (detail?.fp_version.design_name || initialSource.targetDesignName || '')

  return (
    <div className="fp-split-pane-inner" onPointerDown={onFocus}>
      <SplitPaneHeader
        paneNumber={paneNumber}
        isFocused={isFocused}
        paneCount={paneCount}
        projects={projects}
        projectId={projectId}
        selectedBlockId={selectedBlockId}
        workspace={workspace}
        selectedFpId={selectedFpId}
        loading={isBusy}
        viewMode={paneMode}
        hasCtsPack={hasPaneCtsPack}
        hasConnectivityPack={hasPaneConnectivityPack}
        topBusTargetLabel={effectiveTopBusTargetName || effectiveTopBusTargetDesign}
        onChangeViewMode={setPaneMode}
        onFocus={onFocus}
        onChangeProject={nextPid => {
          pendingFpIdRef.current = ''
          setProjectId(nextPid)
          setSelectedBlockId('')
          setSelectedFpId('')
          setSelectedUploadId('')
        }}
        onChangeBlock={nextBid => {
          pendingFpIdRef.current = ''
          setSelectedBlockId(nextBid)
          setSelectedFpId('')
          setSelectedUploadId('')
        }}
        onChangeFpId={nextFpId => {
          setSelectedUploadId('')
          setSelectedFpId(nextFpId)
        }}
        onSplit={onSplit}
        onClose={onClose}
        onContextMenu={pos => onOpenContextMenu(pos, 'header')}
      />

      {paneMode === 'top_bus' ? (
        <TopBusPaneView
          areaProjectId={areaProjectId || project?.id || ''}
          projectName={project?.name || ''}
          processName={project?.process}
          targetBlockId={effectiveTopBusTargetId}
          targetBlockName={effectiveTopBusTargetName}
          targetDesignName={effectiveTopBusTargetDesign}
          authRequest={authRequest}
          onSwitchToLayout={() => setPaneMode('layout')}
          onResolvedBusColors={onTopBusResolvedColors}
        />
      ) : paneMode === 'schematic' ? (
        <FloorplanSchematicPaneView
          ref={schematicHandleRef}
          fpVersionId={selectedFpId || detail?.fp_version.id || ''}
          authRequest={authRequest}
          hasConnectivityPack={hasPaneConnectivityPack}
          hasNetRoutePack={hasPaneNetRoutePack}
          initialTarget={initialSource.initialSchematicTarget || ''}
          initialDirection={initialSource.initialSchematicDirection || 'both'}
          initialDepth={initialSource.initialSchematicDepth ?? 0}
          linkedFloorplan={isLinkedToPrimarySchematic ? primarySchematicLink : null}
          linkedLayoutLabel={isLinkedToPrimarySchematic && primarySchematicLink ? t('창 {{paneNumber}} 도면 연동', { paneNumber: primarySchematicLink.paneNumber }) : undefined}
          onSwitchToLayout={() => setPaneMode('layout')}
          onContextMenu={pos => {
            onFocus()
            onOpenContextMenu(pos, 'canvas')
          }}
        />
      ) : paneMode === 'cts_tree' ? (
        error ? (
          <div className="fp-pane-empty" role="alert">
            <strong>{t('불러오기 오류')}</strong>
            <p>{error}</p>
          </div>
        ) : effectivePaneCtsStore ? (
          <div
            className="fp-pane-cts-host"
            onContextMenu={e => {
              e.preventDefault()
              e.stopPropagation()
              onFocus()
              onOpenContextMenu({ clientX: e.clientX, clientY: e.clientY }, 'canvas')
            }}
          >
            <CtsAnalyzerDock
              store={effectivePaneCtsStore}
              view={effectivePaneCtsView}
              onViewChange={effectivePaneOnCtsViewChange}
              dockTab="tree"
              onDockTabChange={next => {
                if (next === 'sinks') {
                  if (isLinkedToPrimaryCts && primaryCtsLink) {
                    primaryCtsLink.onOpenSinksPanel()
                  } else {
                    handleOpenCtsSubTab('sinks', false)
                  }
                }
              }}
              hoveredNodeId={effectivePaneHoveredNodeId}
              onHoverNode={effectivePaneOnHoverNode}
              hoveredSinkIdx={effectivePaneHoveredSinkIdx}
              onHoverSink={effectivePaneOnHoverSink}
              onFocusNodeInLayout={effectivePaneFocusPoint}
              layoutMode="pane"
              initialGraphMode={initialCtsGraphMode}
              linkedLayoutLabel={isLinkedToPrimaryCts && primaryCtsLink ? t('창 {{paneNumber}} 도면 연동', { paneNumber: primaryCtsLink.paneNumber }) : undefined}
              cellPackStore={cellPackStore}
              cellNamePackStore={cellNamePackStore}
            />
          </div>
        ) : (wsLoading || detailLoading || ctsPackLoading) ? (
          <div className="fp-pane-empty" role="status" aria-live="polite">
            <LoaderCircle size={22} className="spin" aria-hidden="true" />
            <strong>{t('CTS Tree 데이터를 불러오는 중…')}</strong>
            <p>{contextText || t('선택한 DB의 Clock Tree를 준비하고 있습니다.')}</p>
          </div>
        ) : (
          <div className="fp-pane-empty">
            <GitBranch size={20} aria-hidden="true" />
            <strong>{t('선택한 버전에 CTS 데이터가 없습니다')}</strong>
            <p>{t('CTS 팩이 포함된 버전을 선택하거나 도면 뷰로 전환하세요.')}</p>
            <button
              type="button"
              className="fp-cts-mini-btn"
              onClick={() => setPaneMode('layout')}
            >
              {t('도면으로 전환')}
            </button>
          </div>
        )
      ) : error ? (
        <div className="fp-pane-empty" role="alert">
          <strong>{t('불러오기 오류')}</strong>
          <p>{error}</p>
        </div>
      ) : !detail?.scene && (wsLoading || detailLoading) ? (
        <div className="fp-pane-empty" role="status" aria-live="polite">
          <LoaderCircle size={22} className="spin" aria-hidden="true" />
          <strong>{detailLoading ? t('Floorplan DB를 불러오는 중…') : t('버전 목록을 불러오는 중…')}</strong>
          <p>{contextText || t('선택한 DB를 준비하고 있습니다.')}</p>
        </div>
      ) : !detail?.scene ? (
        <div className="fp-pane-empty">
          <Terminal size={20} aria-hidden="true" />
          <strong>{t('수집된 Floorplan 데이터가 없습니다')}</strong>
          <p>{t('상단 선택바에서 다른 프로젝트 · 블록 · 버전을 선택해 비교하세요.')}</p>
        </div>
      ) : (
        <FloorplanCanvas
          scene={detail.scene}
          compareScene={null}
          metrics={detail.metrics}
          cellPackStore={cellPackStore}
          cellNamePackStore={cellNamePackStore}
          pinPackStore={pinPackStore}
          pmkPackStore={pmkPackStore}
          pmkPackSummary={detail.pmk_pack ?? null}
          pmkPackLoading={pmkPackLoading}
          pmkView={pmkView}
          onPmkViewChange={setPmkView}
          cellKindFilter={cellKindFilter}
          highlightedCell={highlightedCell}
          onSelectCell={setHighlightedCell}
          ctsPackStore={ctsPackStore}
          scanPackStore={scanPackStore}
          scanView={scanView}
          hasScanPack={Boolean(detail.scan_pack || scanPackStore)}
          scanDockOpen={isFocused && inspectorTab === 'scan' && !(isFullscreen && floatingNavCollapsed)}
          onToggleScanDock={() => {
            onFocus()
            if (isFullscreen && floatingNavCollapsed) onOpenFloatingNav?.()
            if (inspectorTab === 'scan' && scanView.enabled) {
              setInspectorTab('layout')
            } else {
              setInspectorTab('scan')
              if (scanPackStore) setScanView(prev => ({ ...prev, enabled: true }))
            }
          }}
          onSelectScanCluster={cl => {
            setScanView(prev => ({ ...prev, enabled: true, showOcc: true, showOccClusters: true, selectedClusterId: cl.cluster_id }))
            canvasHandleRef.current?.focusBbox(cl.bbox_um, 0.32)
          }}
          onSelectScanElement={el => {
            canvasHandleRef.current?.focusBbox(el.bbox_um, 0.35)
          }}
          onSelectScanHop={hop => {
            setScanView(prev => ({ ...prev, enabled: true, highlightedHop: { chainId: hop.chain_id, hopIndex: hop.hop_index } }))
            canvasHandleRef.current?.focusBbox([Math.min(hop.x0_um, hop.x1_um), Math.min(hop.y0_um, hop.y1_um), Math.max(hop.x0_um, hop.x1_um), Math.max(hop.y0_um, hop.y1_um)], 0.32)
          }}
          routingPackStore={routingPackStore}
          routingPackSummary={detail.routing_pack ?? null}
          onRequestRoutingPack={() => setRoutingPackRequested(true)}
          fpVersionId={detail.fp_version.id}
          netRoutePackSummary={detail.net_route_pack ?? null}
          connectivityPackSummary={detail.connectivity_pack ?? null}
          authRequest={authRequest}
          ctsView={ctsView}
          onCtsViewChange={handleCtsViewChange}
          ctsDockOpen={isFocused && inspectorTab === 'cts' && (ctsPanelTab === 'sinks' || ctsPanelTab === 'tree') && !(isFullscreen && floatingNavCollapsed)}
          ctsDockTab={ctsPanelTab === 'tree' ? 'tree' : 'sinks'}
          onToggleCtsDock={tab => {
            handleOpenCtsSubTab(tab || (ctsPanelTab === 'tree' ? 'tree' : 'sinks'), true)
          }}
          onOpenCtsDockTab={tab => {
            handleOpenCtsSubTab(tab, false)
          }}
          ctsHoveredNodeId={ctsHoveredNodeId}
          ctsHoveredSinkIdx={ctsHoveredSinkIdx}
          onCtsHoverSink={setCtsHoveredSinkIdx}
          onDensityMapChange={setActiveDensityMap}
          targetLvtPct={paneTargetLvtPct}
          canEditTargetLvt={paneCanEditTargetLvt}
          onSaveTargetLvtPct={handleSavePaneTargetLvt}
          vtTargetDraft={paneVtTargetDraft}
          onVtTargetDraftChange={setPaneVtTargetDraft}
          vtSplitLlp={vtSplitLlp}
          onVtSplitLlpChange={setVtSplitLlp}
          stageLoading={isBusy || cellPackStreaming}
          stageLoadingMode={detailLoading || wsLoading ? 'blocking' : 'background'}
          stageLoadingLabel={stageLoadingLabel}
          canvasHandleRef={canvasHandleRef}
          fillContainer
          isPaneActive={isFocused}
          onCameraChange={onCameraChange}
          onStageContextMenu={pos => {
            onFocus()
            onOpenContextMenu(pos, 'canvas')
          }}
          tool={tool}
          onToolChange={nextTool => {
            setTool(nextTool === 'pin' ? 'inspect' : nextTool)
          }}
          selectedInst={selectedInst}
          onSelectInst={setSelectedInst}
          selectedModule={selectedModule}
          selectedModules={selectedModules}
          onSelectedModulesChange={setSelectedModules}
          moduleLayers={moduleLayers}
          onModuleLayersChange={setModuleLayers}
          onToggleModuleLayer={toggleModuleLayer}
          onFocusModule={setSelectedModule}
          selectedBistGroup={selectedBistGroup}
          onSelectBistGroup={g => {
            setSelectedBistGroup(g)
            if (g) setColorBy('bist')
          }}
          selectedSet={selectedSet}
          onSelectedSetChange={setSelectedSet}
          colorBy={colorBy}
          onColorByChange={setColorBy}
          userBounds={detail.review?.user_bounds || []}
          overrides={EMPTY_OVERRIDES_MAP}
          onOverridesChange={NOOP}
          datapaths={EMPTY_DATAPATHS}
          reviewPins={EMPTY_REVIEW_PINS}
          onAddPinAt={NOOP}
          allowReviewTools={false}
          canWrite={false}
          onlyChangedTcl={false}
          onOnlyChangedTclChange={NOOP}
          onSaveProposal={NOOP_ASYNC}
        />
      )}
    </div>
  )
}
