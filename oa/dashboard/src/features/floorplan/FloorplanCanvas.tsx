import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from 'react'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import { shortcutLabel } from '@/lib/shortcuts'
import { Toast } from '@/components/ui/toast'
import { createEditHistory } from './canvas/editHistory'
import { evaluateSandboxState, macroWorldPolygon, type BlockageKind, type ColorBy, type ConnectivityPackSummary, type DatapathFlow, type EditableBlockage, type FloorplanMetricsData, type FloorplanPpaContext, type FloorplanScene, type MacroOverride, type NetRoutePackSummary, type ReviewPin } from './floorplanApi'
import { getLodTier, type ModuleLayer } from './moduleContours'
import { FlowchartDock, flowchartFit } from './canvas/FlowchartDock'
import { flowchartHighlight, type FlowchartDrawing } from './canvas/flowchartDrawing'
import { DEFAULT_FLOW_STEP_MODE, type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from './mermaidDataPath'
import type { CellPackStore } from './cellPack'
import { CellPlacementRenderer, type CellRenderMode } from './cellGl'
import { type CtsPackStore, type CtsViewState } from './ctsPack'
import { CtsOverlayRenderer } from './ctsGl'
import { NetRouteOverlayRenderer } from './netRouteGl'
import { type NetRouteOverlayMode, type NetRouteRenderBuffer } from './netRoutePack'
import { PinOverlayRenderer, type PinColorMode } from './pinGl'
import type { MatchedNetPin, MatchedNetPinsSummary, PinPackStore } from './pinPack'
import type { PmkPackStore, PmkPackSummary, PmkViewState } from './pmkPack'
import { useFloorplanPmkOverlay } from './canvas/pmkOverlay'
import { type RoutingPackStore, type RoutingPackSummary } from './routingPack'
import type { OccClusterEntry, ScanElementEntry, ScanLongHopEntry, ScanPackStore, ScanViewState } from './scanPack'
import { type DensityMapMode, type DriveHoverDetail } from './densityMap'
import { type buildRulerObstacles, type RulerItem } from './rulerGeometry'
import type { CellKindFilter, CellNamePackStore, ResolvedCellNameEntry } from './cellNamePack'
import { type BoundContainmentSummary, type UserFloorplanBound } from './boundCommands'
import type { InstanceStdUtilResult, RegionStdUtilResult, StdUtilRasterContext, UtilProbeRegion } from './stdUtilization'

import { DEFAULT_CANVAS_LAYERS, EMPTY_OFFSET_MAP, LAYER_ITEMS, MAX_ZOOM, MAX_ZOOM_ABS, type ActiveChecklistBanner, type CanvasCameraSnapshot, type CanvasHandle, type CanvasTool, type CanvasViewState, type CellLabelMode, type DragState, type Guide, type HoveredCellInfo, type LayerKey, type StageContextMenuTarget, type ViewerTabItem } from './canvas/types'
import { niceStep } from './canvas/helpers'
import { type CtsClockLongestPath } from './canvas/ctsLongestPath'
import { type BlockageTransformDraft, type HaloResizeDraft } from './canvas/BlockageAndHaloOverlay'
import { resolveEffectiveBlockages } from './canvas/blockageModel'
import { CellPaintOverlayRenderer, type PaintedCellItem, type SelectedCellItem } from './canvas/cellPaintOverlay'
import { selectedPairDistance } from './canvas/cellPairDistance'
import { useFloorplanImperativeHandle } from './canvas/useFloorplanImperativeHandle'
import { useFloorplanGlLifecycle } from './canvas/useFloorplanGlLifecycle'
import { useFloorplanNetRoutesGl } from './canvas/useFloorplanNetRoutesGl'
import { useFloorplanNetRouteHover } from './canvas/useFloorplanNetRouteHover'
import { type FlylineOverlayHandle } from './canvas/FlylineOverlay'
import { useFloorplanFlylines } from './canvas/useFloorplanFlylines'
import { useFloorplanPackGlRenderers } from './canvas/useFloorplanPackGlRenderers'
import { useFloorplanPointerDrag } from './canvas/useFloorplanPointerDrag'
import { useFloorplanSandboxTransforms } from './canvas/useFloorplanSandboxTransforms'
import { createHoveredCellStore, useFloorplanCellHover } from './canvas/useFloorplanCellHover'
import { useFloorplanViewerTabStrip } from './canvas/useFloorplanViewerTabStrip'
import { useFloorplanUtilProbeState } from './canvas/useFloorplanUtilProbeState'
import { useFloorplanPtTimingPaths } from './canvas/useFloorplanPtTimingPaths'
import type { FloorplanStaScope } from './canvas/useFloorplanStaDb'
import { useFloorplanCtsLongestPath } from './canvas/useFloorplanCtsLongestPath'
import { useFloorplanDataChainAndLayers } from './canvas/useFloorplanDataChainAndLayers'
import { useFloorplanGpuCameraAndHeatmaps } from './canvas/useFloorplanGpuCameraAndHeatmaps'
import { useFloorplanViewSyncAndHistory } from './canvas/useFloorplanViewSyncAndHistory'
import { useFloorplanSnapshotCapture } from './canvas/useFloorplanSnapshotCapture'
import { useFloorplanUnifiedSelection } from './canvas/useFloorplanUnifiedSelection'
import { FloorplanCanvasHeader } from './canvas/FloorplanCanvasHeader'
import { FloorplanSvgWorld } from './canvas/FloorplanSvgWorld'
import { FloorplanStageOverlays } from './canvas/FloorplanStageOverlays'
import { FloorplanCanvasFooter } from './canvas/FloorplanCanvasFooter'
import { useTranslation } from 'react-i18next'

export type {
  ActiveChecklistBanner, CanvasAuxStateSnapshot, CanvasCameraSnapshot, CanvasCaptureFn,
  CanvasHandle, CanvasLayerKey, CanvasTool, CanvasViewState, StageContextMenuTarget, ViewerTabItem,
} from './canvas/types'

interface FloorplanCanvasProps {
  scene: FloorplanScene
  compareScene: FloorplanScene | null
  metrics?: FloorplanMetricsData | null
  ppaContext?: FloorplanPpaContext | null
  cellPackStore?: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  pinPackStore?: PinPackStore | null
  pmkPackStore?: PmkPackStore | null
  pmkPackSummary?: PmkPackSummary | null
  pmkPackLoading?: boolean
  pmkView?: PmkViewState
  onPmkViewChange?: (next: PmkViewState) => void
  cellKindFilter?: CellKindFilter
  highlightedCell?: ResolvedCellNameEntry | null
  onSelectCell?: (cell: ResolvedCellNameEntry | null) => void
  compareCellPackStore?: CellPackStore | null
  densityDeltaOn?: boolean
  onDensityDeltaChange?: (on: boolean) => void
  onDensityMapChange?: (mode: DensityMapMode) => void
  targetLvtPct?: number | null
  canEditTargetLvt?: boolean
  onSaveTargetLvtPct?: (next: number | null) => Promise<void> | void
  vtTargetDraft?: number | null
  onVtTargetDraftChange?: (next: number | null) => void
  vtSplitLlp?: boolean
  onVtSplitLlpChange?: (split: boolean) => void
  ctsPackStore?: CtsPackStore | null
  scanPackStore?: ScanPackStore | null
  scanView?: ScanViewState | null
  hasScanPack?: boolean
  scanDockOpen?: boolean
  onToggleScanDock?: () => void
  onSelectScanCluster?: (cl: OccClusterEntry) => void
  onSelectScanElement?: (el: ScanElementEntry) => void
  onSelectScanHop?: (hop: ScanLongHopEntry) => void
  routingPackStore?: RoutingPackStore | null
  routingPackSummary?: RoutingPackSummary | null
  onRequestRoutingPack?: () => void
  fpVersionId?: string | null
  compareFpVersionId?: string | null
  netRoutePackSummary?: NetRoutePackSummary | null
  connectivityPackSummary?: ConnectivityPackSummary | null
  schematicTraceOverlay?: import('./schematicTraceApi').SchematicPhysicalOverlayState | null
  onOpenSchematicSplit?: (target?: string) => void
  staScope?: FloorplanStaScope | null
  onOpenTimingPage?: () => void
  compareHasNetRoutePack?: boolean
  authRequest?: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  ctsView?: CtsViewState
  onCtsViewChange?: (next: CtsViewState) => void
  ctsDockOpen?: boolean
  ctsDockTab?: 'sinks' | 'tree'
  onToggleCtsDock?: (tab?: 'sinks' | 'tree') => void
  onOpenCtsDockTab?: (tab: 'sinks' | 'tree') => void
  ctsHoveredNodeId?: number | null
  ctsHoveredSinkIdx?: number | null
  onCtsHoverSink?: (sinkIdx: number | null) => void
  bottomDock?: ReactNode
  renderViewerPresetPanel?: (onClose: () => void) => ReactNode
  viewerPresetCount?: number
  stageLoading?: boolean
  stageLoadingMode?: 'blocking' | 'background'
  stageLoadingLabel?: string
  canvasHandleRef?: MutableRefObject<CanvasHandle | null>
  captureStageSize?: { w: number; h: number } | null
  captureViewState?: CanvasViewState | null
  initialRulers?: RulerItem[]
  onViewStateChange?: (state: CanvasViewState) => void
  /** Layers to start with instead of the defaults. */
  initialLayers?: Partial<Record<LayerKey, boolean>>
  activeChecklistBanner?: ActiveChecklistBanner | null
  onAddActiveChecklistView?: () => void
  onClearChecklistView?: () => void
  onAddCustomView?: () => void
  customViewCount?: number
  viewerTabs?: ViewerTabItem[]
  activeViewerTabId?: string
  pendingViewerTabId?: string | null
  onSelectViewerTab?: (tabId: string) => void
  onCloseViewerTab?: (tabId: string) => void
  onAddWindowTab?: () => void
  onRenameViewerTab?: (tabId: string, nextTitle: string) => void
  onReorderViewerTabs?: (fromTabId: string, toIndex: number) => void
  tool: CanvasTool
  onToolChange: (tool: CanvasTool) => void
  selectedInst: string
  onSelectInst: (inst: string) => void
  selectedModule: string
  selectedModules?: string[]
  onSelectedModulesChange?: (next: string[]) => void
  moduleLayers: ModuleLayer[]
  onModuleLayersChange?: (next: ModuleLayer[]) => void
  onToggleModuleLayer: (path: string) => void
  onFocusModule: (path: string) => void
  selectedBistGroup: string
  onSelectBistGroup?: (group: string) => void
  selectedSet: Set<string>
  onSelectedSetChange: (next: Set<string>) => void
  colorBy: ColorBy
  onColorByChange: (next: ColorBy) => void
  ahbHighlightInsts?: Set<string>
  overrides: Map<string, MacroOverride>
  onOverridesChange: (next: Map<string, MacroOverride>) => void
  datapaths: DatapathFlow[]
  mermaidSource?: string
  flowEdges?: DataFlowEdge[]
  flowView?: FlowView | null
  flowStepMode?: FlowStepMode
  flowStepUnit?: FlowStepUnit
  flowStep?: number
  onFlowStepModeChange?: (mode: FlowStepMode) => void
  onFlowViewChange?: (view: FlowView | null) => void
  onFlowStepChange?: (step: number) => void
  reviewPins: ReviewPin[]
  onAddPinAt: (xUm: number, yUm: number) => void
  allowReviewTools?: boolean
  canWrite: boolean
  onlyChangedTcl: boolean
  onOnlyChangedTclChange: (val: boolean) => void
  cleanSlateTcl?: boolean
  onCleanSlateTclChange?: (val: boolean) => void
  miniDrcViolations?: readonly import('./drc/miniDrcEngine').MiniDrcViolation[] | null
  showMiniDrcOverlay?: boolean
  miniDrcBadge?: { errors: number; warnings: number } | null
  onOpenAutoPlacementDock?: (tab?: 'candidates' | 'golden' | 'drc' | 'corpus') => void
  onSaveProposal: (title: string, note: string) => Promise<void>
  isFullscreen?: boolean
  onToggleFullscreen?: () => void
  fullscreenContextLabel?: string
  fillContainer?: boolean
  isPaneActive?: boolean
  onCameraChange?: (camera: CanvasCameraSnapshot) => void
  onStageContextMenu?: (pos: StageContextMenuTarget) => void
  onViewerTabContextMenu?: (tabId: string, pos: { clientX: number; clientY: number }) => void
  tabbarExtraActions?: ReactNode
  floatingNavRightSpan?: number
  floatingPanelZIndex?: { mod: number; cts: number; pt: number }
  onFocusFloatingPanel?: (panel: 'mod' | 'cts' | 'pt') => void
  userBounds?: UserFloorplanBound[]
  onUserBoundsChange?: (next: UserFloorplanBound[]) => void
  /** The version on screen: undo steps never carry over to another one. */
  versionKey?: string
  boundAnalyses?: Map<string, BoundContainmentSummary>
  boundStdUtils?: Map<string, RegionStdUtilResult>
  stdUtilContext?: StdUtilRasterContext | null
  utilProbes?: UtilProbeRegion[]
  utilProbeResults?: Map<string, RegionStdUtilResult>
  onUtilProbesChange?: (next: UtilProbeRegion[]) => void
  selectedUtilProbeId?: string | null
  onSelectUtilProbe?: (id: string | null) => void
  onInspectInstanceFromProbe?: (path: string) => void
  instanceUtilResult?: InstanceStdUtilResult | null
  instanceUtilColor?: string
  selectedInstanceClusterId?: number | null
  onSelectInstanceCluster?: (clusterId: number | null) => void
  showInstanceTerritory?: boolean
  showInstanceOutliers?: boolean
  selectedUserBoundId?: string | null
  onSelectUserBound?: (id: string | null) => void
  showUserBoundViolations?: boolean
  boundDrawMode?: boolean
  boundDrawFfOnly?: boolean
  onCancelBoundDrawMode?: () => void
  onFinishDrawBound?: (bbox: [number, number, number, number]) => void
  onUpdateUserBoundGeometry?: (id: string, nextPoints: [number, number][], nextExtraPolygons?: [number, number][][]) => void
  userBlockages?: EditableBlockage[]
  onUserBlockagesChange?: (next: EditableBlockage[]) => void
  selectedBlockageId?: string | null
  onSelectBlockage?: (id: string | null) => void
  blockageDrawKind?: BlockageKind | null
  onBlockageDrawKindChange?: (kind: BlockageKind | null) => void
}

export function FloorplanCanvas({
  scene, compareScene, metrics = null, ppaContext = null,
  cellPackStore = null, cellNamePackStore = null, pinPackStore = null,
  pmkPackStore = null, pmkPackSummary = null, pmkPackLoading = false, pmkView, onPmkViewChange,
  cellKindFilter = 'all', highlightedCell = null, onSelectCell, compareCellPackStore = null,
  densityDeltaOn = false, onDensityDeltaChange, onDensityMapChange,
  targetLvtPct = null, canEditTargetLvt, onSaveTargetLvtPct,
  vtTargetDraft: vtTargetDraftProp, onVtTargetDraftChange, vtSplitLlp: vtSplitLlpProp, onVtSplitLlpChange,
  ctsPackStore = null, scanPackStore = null, scanView = null, hasScanPack = false, scanDockOpen = false,
  onToggleScanDock, onSelectScanCluster, onSelectScanElement, onSelectScanHop,
  routingPackStore = null, routingPackSummary = null, onRequestRoutingPack,
  fpVersionId = null, compareFpVersionId = null, netRoutePackSummary = null, connectivityPackSummary = null,
  schematicTraceOverlay = null, onOpenSchematicSplit, staScope = null, onOpenTimingPage, compareHasNetRoutePack = false, authRequest,
  ctsView, onCtsViewChange, ctsDockOpen = false, ctsDockTab = 'sinks', onToggleCtsDock, onOpenCtsDockTab,
  ctsHoveredNodeId = null, ctsHoveredSinkIdx = null, onCtsHoverSink,
  bottomDock = null, renderViewerPresetPanel, viewerPresetCount = 0,
  stageLoading = false, stageLoadingMode = 'background', stageLoadingLabel = '',
  canvasHandleRef, captureStageSize = null, captureViewState = null, initialRulers, onViewStateChange, initialLayers,
  activeChecklistBanner = null, onAddActiveChecklistView, onClearChecklistView, onAddCustomView, customViewCount = 0,
  viewerTabs, activeViewerTabId = '', pendingViewerTabId = null,
  onSelectViewerTab, onCloseViewerTab, onAddWindowTab, onRenameViewerTab, onReorderViewerTabs,
  tool, onToolChange, selectedInst, onSelectInst, selectedModule, selectedModules = [], onSelectedModulesChange,
  moduleLayers, onModuleLayersChange, onToggleModuleLayer, onFocusModule,
  selectedBistGroup, onSelectBistGroup, selectedSet, onSelectedSetChange, colorBy, onColorByChange,
  ahbHighlightInsts, overrides, onOverridesChange, datapaths, mermaidSource, flowEdges, flowView = null,
  flowStepMode: flowStepModeProp, flowStepUnit: flowStepUnitProp, flowStep: flowStepProp,
  onFlowStepModeChange, onFlowViewChange, onFlowStepChange,
  reviewPins, onAddPinAt, allowReviewTools = true, canWrite,
  onlyChangedTcl, onOnlyChangedTclChange, cleanSlateTcl = false, onCleanSlateTclChange,
  miniDrcViolations = null, showMiniDrcOverlay = false, miniDrcBadge = null, onOpenAutoPlacementDock,
  onSaveProposal, isFullscreen = false, onToggleFullscreen, fullscreenContextLabel,
  fillContainer = false, isPaneActive = true, onCameraChange, onStageContextMenu, onViewerTabContextMenu,
  tabbarExtraActions, floatingNavRightSpan = 0, floatingPanelZIndex, onFocusFloatingPanel,
  userBounds, onUserBoundsChange, versionKey = '', boundAnalyses, boundStdUtils, stdUtilContext: controlledStdUtilContext,
  utilProbes: controlledUtilProbes, utilProbeResults: controlledUtilProbeResults, onUtilProbesChange,
  selectedUtilProbeId: controlledSelectedUtilProbeId, onSelectUtilProbe: onSelectUtilProbeProp,
  onInspectInstanceFromProbe, instanceUtilResult = null, instanceUtilColor,
  selectedInstanceClusterId = null, onSelectInstanceCluster, showInstanceTerritory = false, showInstanceOutliers = false,
  selectedUserBoundId = null, onSelectUserBound, showUserBoundViolations = false,
  boundDrawMode = false, boundDrawFfOnly = false, onCancelBoundDrawMode, onFinishDrawBound, onUpdateUserBoundGeometry,
  userBlockages, onUserBlockagesChange,
  selectedBlockageId: controlledSelectedBlockageId, onSelectBlockage: onSelectBlockageProp,
  blockageDrawKind: controlledBlockageDrawKind, onBlockageDrawKindChange: onBlockageDrawKindChangeProp,
}: FloorplanCanvasProps) {
  const { t } = useTranslation()
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDarkTheme = colorTheme === 'dark'

  const panelRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const subbarRef = useRef<HTMLDivElement>(null)
  const marqueeRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const readoutRef = useRef<HTMLSpanElement>(null)
  const densityReadoutRef = useRef<HTMLSpanElement>(null)
  const zoomPctRef = useRef<HTMLElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const detailCanvasRef = useRef<HTMLCanvasElement>(null)
  const routingCanvasRef = useRef<HTMLCanvasElement>(null)
  const cellGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const cellPaintCanvasRef = useRef<HTMLCanvasElement>(null)
  const cellPaintRendererRef = useRef<CellPaintOverlayRenderer | null>(null)
  const pmkCanvasRef = useRef<HTMLCanvasElement>(null)
  const pinGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const pinRendererRef = useRef<PinOverlayRenderer | null>(null)
  const cellRendererRef = useRef<CellPlacementRenderer | null>(null)
  const ctsGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const ctsRendererRef = useRef<CtsOverlayRenderer | null>(null)
  const netRouteGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const netRouteRendererRef = useRef<NetRouteOverlayRenderer | null>(null)
  const flylineOverlayRef = useRef<FlylineOverlayHandle | null>(null)
  const liveGuidesRef = useRef<SVGGElement | null>(null)

  const disposeAllGlRenderers = useCallback(() => {
    cellRendererRef.current?.dispose(); cellRendererRef.current = null
    cellPaintRendererRef.current?.dispose(); cellPaintRendererRef.current = null
    pinRendererRef.current?.dispose(); pinRendererRef.current = null
    ctsRendererRef.current?.dispose(); ctsRendererRef.current = null
    netRouteRendererRef.current?.dispose(); netRouteRendererRef.current = null
  }, [])

  const isOffscreenCapture = Boolean(captureStageSize)
  const { glHibernated, glCanvasEpoch, wakeGlIfHibernated } = useFloorplanGlLifecycle({
    isOffscreenCapture, hasCellPack: Boolean(cellPackStore), disposeAllGlRenderers,
    cellGlCanvasRef, cellPaintCanvasRef, pinGlCanvasRef, ctsGlCanvasRef, netRouteGlCanvasRef,
  })

  // Net-route & pin overlay local states
  const netRouteAbortRef = useRef<AbortController | null>(null)
  const netRouteFetchedBoxRef = useRef<[number, number, number, number] | null>(null)
  const netRouteFetchedViasRef = useRef(false)
  const netRouteClientCacheRef = useRef<Array<{
    box: [number, number, number, number]; viewBox: [number, number, number, number]; includeVias: boolean; buf: NetRouteRenderBuffer
  }>>([])
  const netRouteTelemetryTsRef = useRef(0)
  const [netRouteEnabled, setNetRouteEnabled] = useState(false)
  const [netRouteMode, setNetRouteMode] = useState<NetRouteOverlayMode>('viewport')
  const [netRouteBuffer, setNetRouteBuffer] = useState<NetRouteRenderBuffer | null>(null)
  const [netRouteLoading, setNetRouteLoading] = useState(false)
  const [netRouteError, setNetRouteError] = useState<string | null>(null)
  const [netRouteForceViewport, setNetRouteForceViewport] = useState(false)
  const [netRouteSearchQuery, setNetRouteSearchQuery] = useState('')
  const [netRouteSearchKind, setNetRouteSearchKind] = useState<'prefix' | 'exact'>('prefix')
  const [netRouteLayerMask, setNetRouteLayerMask] = useState(0xffffff)
  const [netRouteShowVias, setNetRouteShowVias] = useState(true)
  const [netRouteOpacity, setNetRouteOpacity] = useState(0.85)
  const [netRouteShowDiffContext, setNetRouteShowDiffContext] = useState(true)
  const [netRouteGpuDrawMs, setNetRouteGpuDrawMs] = useState(0)
  const [netRouteDiffTick, setNetRouteDiffTick] = useState(0)
  const [showPhysicalPins, setShowPhysicalPins] = useState(false)
  const [pinColorMode, setPinColorMode] = useState<PinColorMode>('layer')
  const [focusedMatchedPinId, setFocusedMatchedPinId] = useState<string | null>(null)

  const [pinPackRev, setPinPackRev] = useState(0)
  const pinPackRevRafRef = useRef<number | null>(null)
  const schedulePinPackRev = useCallback(() => {
    if (isOffscreenCapture || typeof window === 'undefined') { setPinPackRev(v => v + 1); return }
    if (pinPackRevRafRef.current !== null) return
    pinPackRevRafRef.current = window.requestAnimationFrame(() => { pinPackRevRafRef.current = null; setPinPackRev(v => v + 1) })
  }, [isOffscreenCapture])

  const [cellPackRev, setCellPackRev] = useState(0)
  const cellPackRevRafRef = useRef<number | null>(null)
  const scheduleCellPackRev = useCallback(() => {
    if (isOffscreenCapture || typeof window === 'undefined') { setCellPackRev(v => v + 1); return }
    if (cellPackRevRafRef.current !== null) return
    cellPackRevRafRef.current = window.requestAnimationFrame(() => { cellPackRevRafRef.current = null; setCellPackRev(v => v + 1) })
  }, [isOffscreenCapture])

  const [cellCovRev, setCellCovRev] = useState(0)
  const cellCovRevRafRef = useRef<number | null>(null)
  const scheduleCellCovRev = useCallback(() => {
    if (isOffscreenCapture || typeof window === 'undefined') { setCellCovRev(v => v + 1); setCellPackRev(v => v + 1); return }
    if (cellCovRevRafRef.current !== null) return
    cellCovRevRafRef.current = window.requestAnimationFrame(() => {
      cellCovRevRafRef.current = null; setCellCovRev(v => v + 1); setCellPackRev(v => v + 1)
    })
  }, [isOffscreenCapture])
  useEffect(() => () => {
    if (cellCovRevRafRef.current !== null) { window.cancelAnimationFrame(cellCovRevRafRef.current); cellCovRevRafRef.current = null }
  }, [])

  // Layer, blockage, bound & floating panel UI states
  const [cellRenderMode, setCellRenderMode] = useState<CellRenderMode>('idle')
  const [cellLabelModeState, setCellLabelMode] = useState<CellLabelMode>('auto')
  const [hoveredModule, setHoveredModule] = useState('')
  const [hoveredBistGroup, setHoveredBistGroup] = useState('')
  const [groupPillOffsetsState, setGroupPillOffsets] = useState<Record<string, [number, number]>>({})
  const [groupFlowArcOffsetsState, setGroupFlowArcOffsets] = useState<Record<string, [number, number]>>({})
  const [boundDrawDraft, setBoundDrawDraft] = useState<[number, number, number, number] | null>(null)
  const [boundTransformDraft, setBoundTransformDraft] = useState<{
    boundId: string; points: [number, number][]; extra_polygons?: [number, number][][]
  } | null>(null)
  const boundTransformDraftRef = useRef(boundTransformDraft)
  boundTransformDraftRef.current = boundTransformDraft

  const [localSelectedBlockageId, setLocalSelectedBlockageId] = useState<string | null>(null)
  const selectedBlockageId = controlledSelectedBlockageId !== undefined ? controlledSelectedBlockageId : localSelectedBlockageId
  const setSelectedBlockageId = useCallback((id: string | null) => {
    if (onSelectBlockageProp) onSelectBlockageProp(id); else setLocalSelectedBlockageId(id)
  }, [onSelectBlockageProp])

  const [localBlockageDrawKind, setLocalBlockageDrawKind] = useState<BlockageKind | null>(null)
  const blockageDrawKind = controlledBlockageDrawKind !== undefined ? controlledBlockageDrawKind : localBlockageDrawKind
  const setBlockageDrawKind = useCallback((kind: BlockageKind | null) => {
    if (onBlockageDrawKindChangeProp) onBlockageDrawKindChangeProp(kind); else setLocalBlockageDrawKind(kind)
  }, [onBlockageDrawKindChangeProp])

  const [blockageDrawDraft, setBlockageDrawDraft] = useState<[number, number, number, number] | null>(null)
  const [blockageTransformDraft, setBlockageTransformDraft] = useState<BlockageTransformDraft | null>(null)
  const blockageTransformDraftRef = useRef(blockageTransformDraft); blockageTransformDraftRef.current = blockageTransformDraft
  const [haloResizeDraft, setHaloResizeDraft] = useState<HaloResizeDraft | null>(null)
  const haloResizeDraftRef = useRef(haloResizeDraft); haloResizeDraftRef.current = haloResizeDraft
  const [sandboxHaloInput, setSandboxHaloInput] = useState('10')

  const [layersState, setLayers] = useState<Record<LayerKey, boolean>>(() => ({
    cellOutline: true, density: false, halo: true, bounds: true, notches: true,
    labels: false, pins: true, pinLabels: false, datapaths: false, reviewPins: false, diffOverlay: true,
    ...initialLayers,
  }))
  const layers = useMemo(
    () => (captureViewState ? { ...DEFAULT_CANVAS_LAYERS, ...captureViewState.layers } : layersState),
    [captureViewState, layersState],
  )
  const effectiveBlockagesRes = useMemo(() => resolveEffectiveBlockages(scene.regions, userBlockages), [scene.regions, userBlockages])
  const selectedBlockage = useMemo(
    () => (selectedBlockageId ? effectiveBlockagesRes.active.find(b => b.id === selectedBlockageId) ?? null : null),
    [effectiveBlockagesRes.active, selectedBlockageId],
  )
  const startBlockageDraw = useCallback((kind: BlockageKind) => {
    setLayers(prev => (prev.halo ? prev : { ...prev, halo: true }))
    setSelectedBlockageId(null); setBlockageDrawKind(kind)
  }, [setBlockageDrawKind, setSelectedBlockageId])

  const cellOpacity = 1.0 as const
  const cellBlurStrength = 1.0 as const
  const cellLabelMode = captureViewState ? captureViewState.cellLabelMode : cellLabelModeState
  const groupPillOffsets = captureViewState ? (captureViewState.groupPillOffsets ?? EMPTY_OFFSET_MAP) : groupPillOffsetsState
  const groupFlowArcOffsets = captureViewState ? (captureViewState.groupFlowArcOffsets ?? EMPTY_OFFSET_MAP) : groupFlowArcOffsetsState

  const [modLegendOpen, setModLegendOpen] = useState(true)
  const [ctsLegendOpen, setCtsLegendOpen] = useState(true)
  const [frontLegend, setFrontLegend] = useState<'mod' | 'cts' | 'pt'>('mod')
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false)
  const [displayMenuTab, setDisplayMenuTab] = useState<'layers' | 'presets'>('layers')
  const [modLegendRightSpan, setModLegendRightSpan] = useState(0)
  const [legendInteracting, setLegendInteracting] = useState(false)
  const legendInteractingRef = useRef(false)

  // Camera, stage geometry & sandbox state
  const spaceRef = useRef(false)
  const pointerInsideRef = useRef(false)
  const narrowRef = useRef<{ name: string; x: number; y: number } | null>(null)
  const pointerRef = useRef({ x: 0, y: 0 })
  const [viewState, setView] = useState({ zoom: 1, panX: 0, panY: 0 })
  const [stageSizeState, setStageSize] = useState({ w: 1000, h: 640 })
  const view = useMemo(
    () => (captureViewState ? { zoom: captureViewState.zoom, panX: captureViewState.panX, panY: captureViewState.panY } : viewState),
    [captureViewState, viewState],
  )
  const stageSize = useMemo(
    () => (captureStageSize ? { w: Math.max(1, Math.round(captureStageSize.w)), h: Math.max(1, Math.round(captureStageSize.h)) } : stageSizeState),
    [captureStageSize, stageSizeState],
  )
  const stageSizeRef = useRef(stageSize); stageSizeRef.current = stageSize

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(x1 - x0, 10)
  const dh = Math.max(y1 - y0, 10)
  const pad = Math.max(dw, dh) * 0.07
  const fitW = dw + pad * 2
  const fitH = dh + pad * 2
  const aspect = stageSize.w / Math.max(stageSize.h, 1)
  const baseW = fitW / fitH > aspect ? fitW : fitH * aspect
  const baseH = baseW / aspect
  const effectiveMaxZoom = Math.min(MAX_ZOOM_ABS, Math.max(MAX_ZOOM, Math.ceil(Math.max(baseW, baseH) / 0.01)))
  const centerX = (x0 + x1) / 2
  const centerY = -(y0 + y1) / 2
  const vbW = baseW / view.zoom
  const vbH = baseH / view.zoom
  const vbX = centerX - vbW / 2 + view.panX
  const vbY = centerY - vbH / 2 + view.panY
  const k = vbW / Math.max(stageSize.w, 1)
  const lod = getLodTier(view.zoom)
  const px = (n: number) => n * k
  const screen = (x: number, y: number) => `translate(${x} ${y}) scale(${k})`
  const sandbox = useMemo(() => evaluateSandboxState(scene, overrides), [scene, overrides])

  // Sandbox & cell selection / hover core state
  const [snapUm, setSnapUm] = useState(5)
  const [channelGapUm, setChannelGapUm] = useState('15')
  const [sandboxNotice, setSandboxNotice] = useState<string | null>(null)
  useEffect(() => { setSandboxNotice(null) }, [overrides, tool])
  const setSelectedSet = onSelectedSetChange
  const [proposalTitle, setProposalTitle] = useState('')
  const [savingProp, setSavingProp] = useState(false)
  const [snapEnabled, setSnapEnabled] = useState(true)
  const [guides, setGuides] = useState<Guide[]>([])
  const [, setHistTick] = useState(0)
  const histRef = useRef(createEditHistory({ overrides, blockages: userBlockages, bounds: userBounds }, versionKey))
  const [historyNotice, setHistoryNotice] = useState('')
  const dragRef = useRef<DragState | null>(null)

  const [hoveredName, setHoveredName] = useState('')
  const [hoveredPinId, setHoveredPinId] = useState<number | null>(null)
  const hoveredCellStore = useMemo(() => createHoveredCellStore(), [])
  const hoveredCellRef = useRef<HoveredCellInfo | null>(null)
  const marqueeSelectReqRef = useRef(0)
  const [hoveredDrive, setHoveredDrive] = useState<DriveHoverDetail | null>(null)
  const hoveredDriveBinRef = useRef<number>(-1)
  const cellHoverReqRef = useRef(0)
  const cellHoverTimerRef = useRef<number | null>(null)
  const cellHoverAbortRef = useRef<AbortController | null>(null)
  const cellHoverMoveRafRef = useRef<number | null>(null)
  const cellHoverSettleRafRef = useRef<number | null>(null)
  const cellHoverSettleTimerRef = useRef<number | null>(null)
  const pendingHoverUmRef = useRef<[number, number] | null>(null)
  const cameraMovingUntilRef = useRef(0)
  const prevCameraRef = useRef<{ zoom: number; panX: number; panY: number } | null>(null)
  const probeHoveredCellAtRef = useRef<(ux: number, uy: number) => void>(() => {})
  const reprobeHoveredCellAtPointerRef = useRef<() => void>(() => {})
  const mouseDownCellRef = useRef<HoveredCellInfo | null>(null)
  const [cellSelectMode, setCellSelectMode] = useState(false)
  const [selectedCells, setSelectedCells] = useState<Map<string, SelectedCellItem>>(() => new Map())
  const selectedCellsRef = useRef<Map<string, SelectedCellItem>>(selectedCells); selectedCellsRef.current = selectedCells
  /** Exactly two Ctrl+click selected items (cell + cell, macro + cell, macro + macro) → temporary shortest distance overlay. */
  const cellPairDistance = useMemo(() => {
    if (selectedCells.size + selectedSet.size !== 2) return null
    const macroPolys: [number, number][][] = []
    for (const name of selectedSet) {
      const m = sandbox.effectiveMacros.find(x => x.inst_name === name)
      if (!m) return null
      macroPolys.push(macroWorldPolygon(m))
    }
    return selectedPairDistance(selectedCells, macroPolys)
  }, [selectedCells, selectedSet, sandbox.effectiveMacros])
  const cellPairDistanceRef = useRef<number | null>(null)
  cellPairDistanceRef.current = cellPairDistance?.distUm ?? null
  const [selectionTruncated, setSelectionTruncated] = useState(false)
  const [paintedCells, setPaintedCells] = useState<Map<string, PaintedCellItem>>(() => new Map())
  const paintedCellsRef = useRef<Map<string, PaintedCellItem>>(paintedCells); paintedCellsRef.current = paintedCells
  const lastCanvasEmittedCellRef = useRef<string | null>(null)
  const prevHighlightedPathRef = useRef<string | null>(null)
  const [sinkTipPos, setSinkTipPos] = useState<{ x: number; y: number } | null>(null)

  const clearHoveredCellFnRef = useRef<() => void>(() => {})
  const emitViewStateFnRef = useRef<(state: CanvasViewState) => void>(() => {})
  const stopArrowPanFnRef = useRef<() => void>(() => {})
  const currentViewStateRef = useRef<CanvasViewState>({
    layers, densityMap: 'off', zoom: view.zoom, panX: view.panX, panY: view.panY,
    cellOpacity, cellBlurStrength, cellLabelMode, groupPillOffsets, groupFlowArcOffsets,
  })

  // 1. Flylines
  const {
    flylineEnabled, setFlylineEnabled, flylineMode, setFlylineMode, flylineDirection, setFlylineDirection,
    flylineMaxFanout, setFlylineMaxFanout, flylineMaxDepth, setFlylineMaxDepth,
    flylineBundleByModule, setFlylineBundleByModule, flylineMinDistanceUm, setFlylineMinDistanceUm,
    flylinePinnedTargets, setFlylinePinnedTargets, togglePinTargets: toggleFlylinePinTargets, clearFlylines,
    activeTargets: flylineActiveTargets, flylineData, flylineLoading, flylineError, flylineHoverIndex, setFlylineHoverIndex,
  } = useFloorplanFlylines({
    fpVersionId, authRequest, connectivityPackSummary, selectedInst, selectedSet, selectedCells, highlightedCell,
  })

  // 2. Viewer Tab Strip
  const {
    activeTabElRef, tabTrackRef, tabElsRef, suppressTabClickRef, renamingTabId, renameDraft, setRenameDraft,
    renameInputRef, tabDragState, startRenamingTab, commitRenamingTab, cancelRenamingTab, handleTabPointerDown,
  } = useFloorplanViewerTabStrip({
    isOffscreenCapture, activeViewerTabId, viewerTabs, onRenameViewerTab, onReorderViewerTabs,
  })

  // 3. Ruler & STD Util Probe State
  const {
    setRulerState, rulers, rulersRef, rulerUndoCount, rulerSubMode, setRulerSubMode,
    rulerAutoChop, setRulerAutoChop, rulerChannelsOnly, setRulerChannelsOnly,
    rulerSnapOn, setRulerSnapOn, rulerManhattan, setRulerManhattan,
    rulerDraft, setRulerDraft, rulerGuideRef, rulerLastPtrRef, rulerSnapPreview, setRulerSnapPreview,
    chopHover, setChopHover, chopBox, setChopBox, makeRulerId, commitRulers, undoRulers, resetRulerToolTransient,
    utilProbes, selectedUtilProbeId, setSelectedUtilProbeId, utilDraftStore,
    handleAddUtilProbe, handleUpdateUtilProbePoints, handleDeleteUtilProbe, handleClearUtilProbes,
    effectiveStdUtilContext, effectiveUtilProbeResults,
  } = useFloorplanUtilProbeState({
    isOffscreenCapture, initialRulers, tool, scene, cellPackStore,
    effectiveMacros: sandbox.effectiveMacros, activeBlockages: effectiveBlockagesRes.active,
    cellCovRev, scheduleCellCovRev, controlledStdUtilContext, controlledUtilProbes,
    controlledUtilProbeResults, onUtilProbesChange, controlledSelectedUtilProbeId, onSelectUtilProbeProp,
  })

  // 4. PrimeTime Timing Paths + DB STA (DATIM2) Integration
  const {
    ptPaths, hiddenPtPathIds, selectedPtPathId, setSelectedPtPathId, hoveredPtPathId, setHoveredPtPathId,
    hoveredPtOnCanvas, setHoveredPtOnCanvas, ptShowWaypoints, setPtShowWaypoints,
    ptPanelOpen, setPtPanelOpen, ptImportOpen, setPtImportOpen, expandedPtStagesId, setExpandedPtStagesId,
    resolvedPtPaths, visiblePtPaths, ptResolvedCount, ptViolatedCount, staCtrl,
    handleApplyPtPaths, clearAllPtPaths, removePtPath, togglePtPathVisibility, fitPtPaths, focusPtCoord,
  } = useFloorplanPtTimingPaths({
    isOffscreenCapture, scene, effectiveMacros: sandbox.effectiveMacros,
    cellPackStore, cellNamePackStore, ctsPackStore, staScope, authRequest, onOpenTimingPage,
    dw, dh, baseW, baseH, centerX, centerY, setView, setFrontLegend,
  })

  // 5. CTS Longest Path & WebGL2 CTS Overlay
  const {
    ctsActive, ctsBoundByName, preparedRegions, ctsSubtreeNodeIds,
    focusedLongestClockId, setFocusedLongestClockId, hoveredLongestInfo, setHoveredLongestInfo,
    ctsLongestPaths, ctsLongestPathSinkClockMap, ctsLongestPathSinkScale, ctsLongestSinksActive,
    ctsMacroOutlineMap, fitLongestPaths, selectedSinkPath, hoveredSinkRec,
  } = useFloorplanCtsLongestPath({
    isOffscreenCapture, glHibernated, glCanvasEpoch, ctsGlCanvasRef, ctsRendererRef,
    ctsPackStore, ctsView, ctsHoveredNodeId, ctsHoveredSinkIdx, onCtsHoverSink,
    cellPackStore, cellNamePackStore, scene, effectiveMacros: sandbox.effectiveMacros,
    isDarkTheme, stageSize, vbX, vbY, vbW, vbH, zoom: view.zoom, dw, dh, baseW, baseH, centerX, centerY, setView,
  })

  const [localFlowStepMode, setLocalFlowStepMode] = useState<FlowStepMode>(DEFAULT_FLOW_STEP_MODE)
  const [localFlowStep, setLocalFlowStep] = useState<number>(1)
  const effectiveFlowStepMode = flowStepModeProp ?? localFlowStepMode
  const effectiveFlowStepUnit = flowStepUnitProp ?? 'stage'
  const effectiveFlowStep = flowStepProp ?? localFlowStep
  const handleFlowStepModeChange = onFlowStepModeChange ?? setLocalFlowStepMode
  const handleFlowStepChange = onFlowStepChange ?? setLocalFlowStep

  // 6. Data Chain, BIST Groups, Module Highlights & Pill/Arc Flow Layout
  const {
    activeFocusBist, bistColorMap, regionByPath, bistVisualGroups, bistControllerMacroMap,
    moduleShapes, allLegacyShapes, activeFocusModule, linkedKeys, flowOverview, flowScope, openFlowUnit, macroModuleMap, cellHighlightLayers,
    cellLegendItems, pinHighlightMarkers, groupOrderByKey, dataFlowStepPlan, activeFlowStepIndex,
    flowchartLayout, currentFlowStep, cellLabelLayout, groupFlowOverlay,
    hasCustomFlowOffsets, draggingFlowId, hoveredFlowSegId, setHoveredFlowSegId, flowDragRef, flowDragMovedRef,
    resetAllFlowOffsets, resetFlowInteractionState, startPillDrag, startArcDrag,
  } = useFloorplanDataChainAndLayers({
    scene, liveBist: sandbox.liveBist, effectiveMacros: sandbox.effectiveMacros,
    cellPackStore, cellNamePackStore, cellPackRev, ctsPackStore, ctsView, colorBy, isDarkTheme, lod,
    moduleLayers, selectedModule, selectedModules, selectedBistGroup,
    hoveredModule, setHoveredModule, hoveredBistGroup, setHoveredBistGroup, hoveredName, setHoveredName,
    layers, mermaidSource, flowEdges, flowView,
    flowStepMode: effectiveFlowStepMode, flowStepUnit: effectiveFlowStepUnit, flowStep: effectiveFlowStep,
    cellLabelMode, groupPillOffsets, setGroupPillOffsets,
    groupFlowArcOffsets, setGroupFlowArcOffsets, k, vbX, vbY, stageSize, tool, stageRef,
    currentViewStateRef, emitViewStateFnRef, clearHoveredCellFnRef,
  })

  const [flowDockChoice, setFlowDockOpen] = useState<boolean | null>(null)
  const flowDock = !isOffscreenCapture && !bottomDock && flowchartLayout && dataFlowStepPlan
    ? { layout: flowchartLayout, stepPlan: dataFlowStepPlan }
    : null
  // A chart that would push the floorplan aside starts folded.
  const flowDockOpen = flowDockChoice ?? Boolean(flowDock && flowchartFit(flowDock.layout, stageSize.w, true).dockH <= 280)
  const flowDockH = flowDock ? flowchartFit(flowDock.layout, stageSize.w, flowDockOpen).dockH : 0
  const flowchart = useMemo((): FlowchartDrawing | null => flowchartLayout && {
    layout: flowchartLayout,
    colorByKey: new Map(cellLegendItems.map(it => [it.key, it.layer.color])),
    lit: flowchartHighlight(flowEdges || [], {
      hoveredEdgeId: '', focusKey: selectedModule, step: effectiveFlowStepMode === 'all' ? null : currentFlowStep, scope: flowScope,
    }),
  }, [flowchartLayout, cellLegendItems, flowEdges, selectedModule, effectiveFlowStepMode, currentFlowStep, flowScope])

  // 7. Live GPU Heatmaps, Routing Canvas & Zero-React GPU-Direct Camera
  const {
    densityMap, setDensityMap, selectDensityMap, heatmapCellScope, setHeatmapCellScope,
    vtFilterMode, setVtFilterMode, vtSplitLlp, setVtSplitLlp,
    vtFocusClass, setVtFocusClass, vtCellsActive, gpuHeatmapKind, routingRenderInfo,
    vtTargetDraftPct, setVtTargetDraftPct, effectiveTargetLvtPct, vtTargetSaving,
    vtTargetSavedFlash, setVtTargetSavedFlash, canPersistTargetLvt, vtTargetDirty, commitVtTarget,
    driveFocusBucket, setDriveFocusBucket, driveMinPct, setDriveMinPct,
    driveRelativeScale, setDriveRelativeScale, driveExcludeClock, setDriveExcludeClock,
    driveShowHotspots, setDriveShowHotspots, routingLayerId, setRoutingLayerId, routingMinPct, setRoutingMinPct,
    hasKindRatioData, hasVtData, hasDriveData, hasPowerData, hasPpaAreaDelta, hasPpaPowerDelta,
    allCellNodeIds, densityDeltaResult, densityMapResult, vtLegendSpec, routingHeatmapResult,
    cellHoverZoomReady, cellHoverLayers, vtColorOverlay, heatmapGpuOverlay,
    getEffectiveCamera, commitLiveCameraNow, driveLiveCamera, clientToUm, snap, zoomAt,
    focusDriveHotspot, focusDriveModule,
  } = useFloorplanGpuCameraAndHeatmaps({
    isOffscreenCapture, captureViewState, scene, compareScene, metrics, ppaContext,
    cellPackStore, compareCellPackStore, ctsPackStore, ctsView, ctsActive,
    routingPackStore, routingPackSummary, onRequestRoutingPack,
    densityDeltaOn, onDensityDeltaChange, onDensityMapChange,
    targetLvtPct, canEditTargetLvt, canWrite, onSaveTargetLvtPct,
    vtTargetDraftProp, onVtTargetDraftChange, vtSplitLlpProp, onVtSplitLlpChange,
    cellCovRev, scheduleCellCovRev, routingCanvasRef, hoveredDriveBinRef, setHoveredDrive,
    stageRef, svgRef, zoomPctRef, cellRendererRef, cellPaintRendererRef, pinRendererRef, ctsRendererRef, netRouteRendererRef,
    view, setView, stageSize, vbX, vbY, vbW, vbH, k, baseW, baseH, centerX, centerY, dw, dh,
    effectiveMaxZoom, snapUm, cellBlurStrength, layers, cellSelectMode,
    cellHighlightLayers, cellLegendItems, bistVisualGroups, onFocusModule, onCameraChange,
    cameraMovingUntilRef, clearHoveredCellFnRef, stopArrowPanFnRef, dragRef,
  })

  // 8. View Sync, Macro Override History, Stage ResizeObservers & Capture Toast
  const {
    captureContinuous, setCaptureContinuous, captureToast, setCaptureToast, captureFlashRect,
    dismissCaptureToast, scheduleCaptureToastDismiss, handleCaptureToastHoverChange, triggerCaptureFlash,
    suppressContextMenuUntilRef, setCanvasDrag, arrowPanRef, stopArrowPan, startArrowPanLoop,
    suppressViewSyncRef, applyGenRef, viewSyncTimerRef, suppressCameraBroadcastRef,
    releaseViewSyncSuppression, emitViewStateNow, stageHeight, subbarHeight, hasStageSubbar,
  } = useFloorplanViewSyncAndHistory({
    isOffscreenCapture, isFullscreen, fillContainer, bottomDock, flowDockH, tool, scene, dw, dh, k,
    stageSize, setStageSize, view, setView, layers, densityMap, setDensityMap,
    cellOpacity, cellBlurStrength, cellLabelMode, groupPillOffsets, setGroupPillOffsets,
    groupFlowArcOffsets, setGroupFlowArcOffsets, hoveredModule, setHoveredModule, moduleLayers,
    setHoveredName, setHoveredPinId, setSelectedSet, overrides, userBlockages, userBounds, versionKey, histRef, setHistTick,
    onEditsDeleted: what => setHistoryNotice(canWrite ? t('{{what}} 삭제 · {{shortcutLabel}}로 되돌리기', { what, shortcutLabel: shortcutLabel('mod+Z') }) : ''),
    setRulerState, resetRulerToolTransient, resetFlowInteractionState, utilDraftStore,
    stageRef, subbarRef, dragRef, currentViewStateRef, emitViewStateFnRef, stopArrowPanFnRef,
    cameraMovingUntilRef, clearHoveredCellFnRef, onViewStateChange, onCameraChange,
  })

  // 9. Data Routes (DAFPNET1) WebGL2 overlay lifecycle, LOD loader & GPU draw
  const {
    cellKindMask, matchedNetPinsSummary, netRouteCanRunDiff, runNetRouteSearch,
    focusMatchedPin, netRouteZoomedOutForAutoLod, netRouteLodMaxWidthUm, focusNetRouteBbox,
  } = useFloorplanNetRoutesGl({
    glHibernated, glCanvasEpoch, dw, netRouteMode, vbW, netRouteForceViewport,
    fpVersionId, compareFpVersionId, compareHasNetRoutePack, netRouteAbortRef, netRouteRendererRef,
    pinPackRevRafRef, pinRendererRef, netRouteFetchedBoxRef, netRouteFetchedViasRef, netRouteClientCacheRef,
    setNetRouteBuffer, setNetRouteError, setNetRouteForceViewport, netRoutePackSummary, setNetRouteEnabled,
    effectiveMaxZoom, baseW, baseH, setView, centerX, centerY, netRouteSearchQuery, netRouteSearchKind,
    setNetRouteLoading, pinPackStore, scene, cellPackStore, sandbox, authRequest, stageSize,
    netRouteShowVias, netRouteEnabled, vbX, vbY, vbH, netRouteBuffer, x0, y0, x1, y1, netRouteDiffTick,
    netRouteGlCanvasRef, netRouteLayerMask, netRouteOpacity, netRouteShowDiffContext, isDarkTheme,
    netRouteTelemetryTsRef, setNetRouteGpuDrawMs, cellNamePackStore, cellPackRev, pinPackRev,
    setFocusedMatchedPinId, cellKindFilter, cameraMovingUntilRef, isOffscreenCapture,
  })

  // 10. Cell / Pin / Paint Pack WebGL2 Renderers & PMK Overlay
  const {
    previewPaintColorRef, paintPreviewRafRef, cellPaintDrawArgsRef,
    visiblePins, pinMarkerScale, highlightedCellResolution,
  } = useFloorplanPackGlRenderers({
    glHibernated, glCanvasEpoch, cellPackStore, cellNamePackStore, cellRendererRef, setCellRenderMode,
    cellGlCanvasRef, stageSize, vbX, vbY, vbW, vbH, k, view, cellOpacity, cellBlurStrength,
    cellKindMask, cellHighlightLayers, vtColorOverlay, heatmapGpuOverlay, ctsActive, layers,
    allCellNodeIds, activeFocusModule, activeFocusBist, densityMap, moduleLayers,
    scheduleCellPackRev, scheduleCellCovRev, cameraMovingUntilRef, isOffscreenCapture, cellPackRev,
    cellKindFilter, pinGlCanvasRef, netRouteEnabled, matchedNetPinsSummary, pinPackStore,
    showPhysicalPins, pinRendererRef, pinColorMode, sandbox, focusedMatchedPinId, isDarkTheme,
    schedulePinPackRev, pinPackRev, scene, setSelectedCells, setPaintedCells, setSelectionTruncated,
    setCellSelectMode, lastCanvasEmittedCellRef, prevHighlightedPathRef, cellSelectMode, tool,
    boundDrawMode, highlightedCell, setCellPackRev, selectedCellsRef, paintedCellsRef,
    selectedCells, paintedCells, cellPaintCanvasRef, cellPaintRendererRef, marqueeSelectReqRef,
    detailCanvasRef, lod, allLegacyShapes, selectedModule,
  })
  useFloorplanPmkOverlay({ pmkCanvasRef, width: stageSize.w, height: stageSize.h, vbX, vbY, k, isDarkTheme, pmkPackStore, pmkView })

  // 11. High-DPI Snapshot / Clipboard / PNG Capture
  const {
    captureFnRef, copyCaptureToClipboardFnRef, handleCaptureRegionRect, handleCaptureFullViewport,
  } = useFloorplanSnapshotCapture({
    wakeGlIfHibernated, svgRef, stageRef, cellGlCanvasRef, cellPaintCanvasRef, pmkCanvasRef,
    pinGlCanvasRef, detailCanvasRef, routingCanvasRef, ctsGlCanvasRef, netRouteGlCanvasRef,
    cellRendererRef, cellPaintRendererRef, pinRendererRef, ctsRendererRef, netRouteRendererRef,
    paintedCells, selectedCells, highlightedCell, pmkView, pmkPackStore, pinPackStore,
    showPhysicalPins, netRouteEnabled, matchedNetPinsSummary, routingRenderInfo, densityMap,
    netRoutePackSummary, flylineEnabled, connectivityPackSummary, stageSize, stageSizeRef,
    ctsPackStore, ctsView, ctsLongestPaths, densityMapResult, vtLegendSpec, routingHeatmapResult,
    colorBy, bistVisualGroups, moduleLayers, cellLabelLayout, groupFlowOverlay, flowchart, groupOrderByKey,
    isDarkTheme, view, vbX, vbY, vbW, vbH, scene, effectiveMacros: sandbox.effectiveMacros,
    allLegacyShapes, cellPackStore, layers, cellHighlightLayers, userBounds, boundAnalyses,
    showUserBoundViolations, tool, onToolChange, captureContinuous, triggerCaptureFlash,
    setCaptureToast, scheduleCaptureToastDismiss,
  })

  // 12. Imperative Canvas Handle
  const canvasAuxSnapshot = {
    heatmapCellScope, hasKindRatioData,
    vtFilterMode, vtSplitLlp, vtFocusClass, effectiveTargetLvtPct, targetLvtPct: targetLvtPct ?? null,
    driveFocusBucket, driveMinPct, driveRelativeScale, driveExcludeClock, driveShowHotspots,
    hasVtData, hasDriveData, routingLayerId, routingMinPct, modLegendOpen, ctsLegendOpen,
    ptPanelOpen, ptShowWaypoints, ptPathsCount: ptPaths.length, resolvedPtPaths, visiblePtPaths, staCtrl,
    dw, dh, baseW, baseH, centerX, centerY,
    rulerSubMode, rulerAutoChop, rulerChannelsOnly, rulerSnapOn, rulerManhattan,
    utilProbeCount: utilProbes.length,
    utilInspectInstancePath: instanceUtilResult?.path ?? null,
    utilTerritoryMode: instanceUtilResult?.options.territoryMode ?? 'tight',
    showPhysicalPins, pinColorMode, netRouteEnabled, netRouteMode, netRouteShowVias,
    netRouteOpacity, netRouteShowDiffContext, netRouteLayerMask, netRouteSearchQuery, netRouteSearchKind,
    flylineEnabled, flylineMode, flylineDirection, flylineMaxFanout, flylineMaxDepth,
    flylineBundleByModule, flylineMinDistanceUm, flylinePinnedTargets,
    flylineShownLines: flylineData?.stats.shown_lines ?? 0,
    flylineFaninCount: flylineData?.stats.total_fanin ?? 0,
    flylineFanoutCount: flylineData?.stats.total_fanout ?? 0,
    cellSelectMode, snapEnabled, snapUm, moduleLayers, onToggleModuleLayer,
    setVtSplitLlp, setVtTargetDraftPct, resetAllFlowOffsets, handleApplyPtPaths, clearAllPtPaths,
    removePtPath, togglePtPathVisibility, focusPtCoord, undoRulers, onOnlyChangedTclChange,
  }
  const canvasAuxRef = useRef(canvasAuxSnapshot); canvasAuxRef.current = canvasAuxSnapshot
  const canvasOpsRef = useRef<{
    ctsLongestPaths: readonly CtsClockLongestPath[]
    fitLongestPaths: (targets: readonly CtsClockLongestPath[]) => void
    netRoutePackSummary: NetRoutePackSummary | null | undefined
    connectivityPackSummary: ConnectivityPackSummary | null | undefined
    netRouteBuffer: NetRouteRenderBuffer | null
    netRouteCanRunDiff: boolean
    runNetRouteSearch: (overrideQuery?: string, overrideKind?: 'prefix' | 'exact', fit?: { fallbackBbox: [number, number, number, number] | null }) => void
    matchedNetPinsSummary: MatchedNetPinsSummary | null
    focusMatchedPin: (mp: MatchedNetPin) => void
    clearCellSelection: (syncExternal?: boolean) => void
    paintSelectedCells: (color: string, fillStyle?: 'outline' | 'fill') => void
    unpaintSelectedCells: () => void
    focusSelectedCells: () => void
    focusCellsList: (items: Iterable<SelectedCellItem>) => void
    selectPaintedColorGroup: (color: string, focus?: boolean) => void
    clearPaintedColorGroup: (color: string) => void
    clearAllPaintedCells: () => void
    clearFlylines: () => void
    rulerObstacles: ReturnType<typeof buildRulerObstacles>
    undo: () => string
    redo: () => string
    canWrite: boolean
    downloadClientExport: (format: 'innovus' | 'icc2' | 'csv', overrideOnlyChanged?: boolean, overrideCleanSlate?: boolean) => void
    onSelectCell?: (entry: ResolvedCellNameEntry | null) => void
    onRequestRoutingPack?: () => void
    routingPackSummary?: RoutingPackSummary | null
    routingPackStore?: RoutingPackStore | null
    cellPackStore: CellPackStore | null
    scheduleCellPackRev: () => void
    avgCellHeightUm: number
  } | null>(null)

  useFloorplanImperativeHandle({
    canvasHandleRef, captureFnRef, copyCaptureToClipboardFnRef, currentViewStateRef, stageSizeRef,
    rulersRef, cellPairDistanceRef, stopArrowPan, viewSyncTimerRef, applyGenRef, suppressViewSyncRef, setLayers,
    canvasOpsRef, setDensityMap, setView, setCellLabelMode, setGroupPillOffsets, setGroupFlowArcOffsets,
    setHoveredName, setHoveredPinId, setHoveredModule, releaseViewSyncSuppression,
    suppressCameraBroadcastRef, centerX, centerY, canvasAuxRef,
    setHeatmapCellScope, setVtFocusClass, setVtFilterMode, setDriveFocusBucket, setDriveMinPct, setDriveRelativeScale,
    setDriveExcludeClock, setDriveShowHotspots, setRoutingLayerId, setRoutingMinPct,
    setModLegendOpen, setCtsLegendOpen, setPtPanelOpen, setShowPhysicalPins, setPinColorMode,
    setNetRouteEnabled, setNetRouteMode, setNetRouteDiffTick, setNetRouteShowVias,
    setNetRouteOpacity, setNetRouteShowDiffContext, setNetRouteForceViewport, setNetRouteLayerMask,
    setNetRouteSearchQuery, setNetRouteSearchKind, setFlylineEnabled, setFlylineMode,
    setFlylineDirection, setFlylineMaxFanout, setFlylineMaxDepth, setFlylineBundleByModule,
    setFlylineMinDistanceUm, setFlylinePinnedTargets, setCellSelectMode, selectedCellsRef,
    setSelectedCells, setSelectionTruncated, marqueeSelectReqRef, lastCanvasEmittedCellRef,
    setSnapEnabled, setSnapUm, histRef, makeRulerId, commitRulers, setRulerState, setRulerDraft,
    setRulerSubMode, setRulerAutoChop, setRulerChannelsOnly, setRulerSnapOn, setRulerManhattan,
    setFrontLegend, setPtImportOpen, setPtShowWaypoints, fitPtPaths, setSelectedPtPathId,
    setExpandedPtStagesId, paintedCellsRef,
  })

  // 13. Cell & Net-Route Hover
  const {
    clearHoveredCell, markCameraMoving, placePopover, scheduleCellHoverSettleProbe,
  } = useFloorplanCellHover({
    stageRef, popoverRef, pointerRef, pendingHoverUmRef, cellHoverMoveRafRef, cellHoverSettleRafRef,
    cellHoverSettleTimerRef, cellHoverReqRef, cellHoverTimerRef, cellHoverAbortRef,
    hoveredCellRef, hoveredCellStore, cameraMovingUntilRef, isOffscreenCapture,
    reprobeHoveredCellAtPointerRef, cellPackRevRafRef, cellHoverZoomReady, cellPackStore,
    cellHoverLayers, tool, boundDrawMode, boundTransformDraftRef, legendInteractingRef, ctsActive,
    cellKindMask, k, cellNamePackStore, cellKindFilter, probeHoveredCellAtRef, dragRef, flowDragRef,
    arrowPanRef, pointerInsideRef, hoveredName, hoveredPinId, hoveredPtOnCanvas, clientToUm,
    prevCameraRef, view, cellPackRev, layers, cellHighlightLayers,
  })
  clearHoveredCellFnRef.current = clearHoveredCell

  const { hoveredNetRoute, probeNetRouteHover, clearHoveredNetRoute } = useFloorplanNetRouteHover({
    netRouteBuffer, netRouteEnabled, netRouteMode, netRouteLayerMask, netRouteShowDiffContext,
    fpVersionId, compareFpVersionId, authRequest, k, isOffscreenCapture,
  })

  // 14. Unified Module / Cell / Hard Macro Selection, Painting, Halo & Tcl Export
  const {
    clearSelection, clearCellSelection, currentSelection, selectSingleOrToggleCell,
    paintSelectedCells, unpaintSelectedCells, focusSelectedCells, focusCellsList,
    selectPaintedColorGroup, clearPaintedColorGroup, clearAllPaintedCells, previewPaintSelectedCells,
    activeTargets, kindsPresent, hasSram, hasNonSram, primaryTarget, anySelectedUnlocked, allSelectedLocked,
    selectedMacrosList, handleSelectModulesUnified, handleClickModuleUnified, handleSelectModulesDistinctUnified,
    handleUnifiedPaintSelected, handleUnifiedPaintSelectedDistinct, handleUnifiedSetFillStyle,
    handleUnifiedUnpaintSelected, handleUnifiedFocusSelected, handleUnifiedClearSelection,
    handleUnifiedSelectPaintedColor, handleUnifiedClearPaintedColor, handleUnifiedClearAllPainted,
    applyUniformHaloToSelected, downloadClientExport, handleLegendInteracting,
    onMacroHover, onPinHover, onPtPathHover, hoveredPin, hoveredPtPath,
    matchedAhbCount, hovered, hoveredMacroPins, hoveredIsAhb,
  } = useFloorplanUnifiedSelection({
    scene, effectiveMacros: sandbox.effectiveMacros, regionByPath, cellPackStore, cellNamePackStore,
    pinPackStore, cellKindFilter, selectedSet, selectedInst, setSelectedSet, onSelectInst,
    selectedModule, selectedModules, onSelectedModulesChange, moduleLayers, onModuleLayersChange,
    onToggleModuleLayer, onFocusModule, selectedCells, selectedCellsRef, setSelectedCells,
    setSelectionTruncated, paintedCellsRef, setPaintedCells, highlightedCell, onSelectCell,
    lastCanvasEmittedCellRef, marqueeSelectReqRef, previewPaintColorRef, paintPreviewRafRef,
    cellPaintCanvasRef, cellPaintRendererRef, cellPaintDrawArgsRef, dw, dh, baseW, baseH,
    centerX, centerY, effectiveMaxZoom, stopArrowPan, setView, canWrite, overrides, onOverridesChange,
    layers, setLayers, onlyChangedTcl, cleanSlateTcl, proposalTitle, userBlockages, ahbHighlightInsts,
    tool, pointerRef, dragRef, flowDragRef, legendInteractingRef, setLegendInteracting,
    hoveredName, setHoveredName, hoveredPinId, setHoveredPinId, hoveredPtPathId, setHoveredPtPathId,
    hoveredPtOnCanvas, setHoveredPtOnCanvas, hoveredDrive, setHoveredDrive, hoveredDriveBinRef,
    hoveredNetRoute, visiblePins, visiblePtPaths, clearHoveredCell, clearHoveredNetRoute, placePopover,
  })

  const allCellNodeIdSet = useMemo<ReadonlySet<number>>(() => new Set(allCellNodeIds), [allCellNodeIds])

  // 15. Pointer Drag & Sandbox Keyboard / Transform Actions
  const {
    resolveLiveRulerEnd, hideMarquee, stopDrag, updateMacroDrag, updateZoomBox, updateCaptureBox,
    updateBoundDrag, updateUtilDrag, updateBlockageOrHaloDrag, rulerObstacles,
    onCanvasMouseDown, onCanvasDoubleClick, onMouseMove, onMacroMouseDown,
    computedRulers, draftComputed, hasAutoChoppedRuler,
  } = useFloorplanPointerDrag({
    marqueeRef, svgRef, clientToUm, baseW, baseH, effectiveMaxZoom, centerX, centerY, stageRef,
    stopArrowPan, markCameraMoving, setView, driveLiveCamera, flushLiveCamera: commitLiveCameraNow,
    getEffectiveCamera, emitViewStateNow, currentViewStateRef, cellPackStore, cellHoverZoomReady,
    cellHoverLayers, ctsActive, ctsLongestSinksActive, ctsLongestPathSinkClockMap, boundDrawMode,
    cellKindMask, clearSelection, selectedCellsRef, paintedCellsRef, setSelectedCells,
    setSelectionTruncated, marqueeSelectReqRef, scheduleCellPackRev, highlightedCell, onSelectCell,
    lastCanvasEmittedCellRef, sandbox, clearCellSelection, currentSelection, setSelectedSet,
    onSelectInst, selectedInst, scene, layers, effectiveBlockagesRes, rulers, rulerDraft,
    rulerAutoChop, rulerChannelsOnly, rulerManhattan, pinPackStore,
    allCellNodeIdSet, showPhysicalPins, k, rulerSnapOn, rulerGuideRef, tool,
    rulerSubMode, setRulerDraft, rulerLastPtrRef, setCanvasDrag, makeRulerId, commitRulers,
    hoveredCellRef, pendingHoverUmRef, mouseDownCellRef, hoveredPinId, setHoveredPinId,
    hoveredName, setHoveredName, clearHoveredCell, probeNetRouteHover, clearHoveredNetRoute,
    suppressContextMenuUntilRef, spaceRef, view, canWrite, setBoundDrawDraft, blockageDrawKind,
    setBlockageDrawDraft, selectedBlockageId, setSelectedBlockageId, setChopBox, setRulerSnapPreview,
    allowReviewTools, onAddPinAt, cellSelectMode, narrowRef, ctsPackStore, ctsView, onCtsViewChange,
    ctsSubtreeNodeIds, ctsMacroOutlineMap, onOpenCtsDockTab, histRef, x0, x1, y0, y1,
    setBoundTransformDraft, snapUm, setBlockageTransformDraft, setHaloResizeDraft, pointerInsideRef,
    flowDragRef, readoutRef, densityReadoutRef, densityDeltaResult, routingHeatmapResult,
    routingPackStore, densityMapResult, setHoveredDrive, hoveredDriveBinRef, dragRef, setChopHover,
    rulerSnapPreview, chopHover, ctsHoveredSinkIdx, onCtsHoverSink, setSinkTipPos, sinkTipPos,
    pointerRef, arrowPanRef, cameraMovingUntilRef, placePopover, cellHoverMoveRafRef,
    probeHoveredCellAtRef, snapEnabled, overrides, snap, onOverridesChange, guides, setGuides,
    liveGuidesRef, flylineOverlayRef, onStageContextMenu, onFinishDrawBound, boundTransformDraftRef,
    onUpdateUserBoundGeometry, onUserBlockagesChange, userBlockages, setBlockageDrawKind,
    blockageTransformDraftRef, haloResizeDraftRef, selectSingleOrToggleCell,
    scheduleCellHoverSettleProbe, utilDraftStore,
    onAddUtilProbe: handleAddUtilProbe,
    onUpdateUtilProbePoints: handleUpdateUtilProbePoints,
    onCaptureRegionRect: handleCaptureRegionRect,
  })

  const {
    undo, redo, selectByFilter, transformSelected, toggleLockSelected,
    alignEdges, stackSelected, unplaceSelected, autoPlaceMacros,
  } = useFloorplanSandboxTransforms({
    histRef, canWrite, overrides, onOverridesChange, setHistTick, activeTargets, tool, rulerSubMode,
    rulerLastPtrRef, dragRef, clientToUm, resolveLiveRulerEnd, setRulerDraft, setRulerSnapPreview,
    rulerDraft, spaceRef, svgRef, stopArrowPan, arrowPanRef, markCameraMoving, pointerInsideRef,
    scheduleCellHoverSettleProbe, panelRef, isPaneActive, hideMarquee, setCanvasDrag, rulerGuideRef,
    chopBox, setChopBox, setRulerSubMode, onToolChange, selectedInst, selectedSet, clearSelection,
    selectedCellsRef, highlightedCell, clearCellSelection, cellSelectMode, setCellSelectMode,
    selectedModule, selectedModules, onSelectedModulesChange, onFocusModule, hoveredModule,
    setHoveredModule, selectedBistGroup, onSelectBistGroup, selectedPtPathId, setSelectedPtPathId,
    boundDrawMode, setBoundDrawDraft, onCancelBoundDrawMode, selectedUserBoundId, onSelectUserBound,
    blockageDrawKind, setBlockageDrawDraft, setBlockageDrawKind, selectedBlockageId,
    setSelectedBlockageId, focusedLongestClockId, setFocusedLongestClockId, ctsView, onCtsViewChange,
    isFullscreen, onToggleFullscreen, undoRulers, rulers, commitRulers, setView, selectedBlockage,
    onUserBlockagesChange, userBlockages, snapUm, stageSize, k, startArrowPanLoop, stopDrag,
    updateMacroDrag, updateZoomBox, updateCaptureBox, onCaptureFullViewport: handleCaptureFullViewport,
    updateBoundDrag, updateUtilDrag, updateBlockageOrHaloDrag, utilDraftStore,
    onClearUtilProbes: handleClearUtilProbes, selectedUtilProbeId,
    onSelectUtilProbe: setSelectedUtilProbeId, onDeleteUtilProbe: handleDeleteUtilProbe,
    isOffscreenCapture, suppressContextMenuUntilRef, setBoundTransformDraft,
    setBlockageTransformDraft, setHaloResizeDraft, allSelectedLocked, channelGapUm,
    scene, pinPackStore, routingPackStore, baseW, baseH, centerX, centerY, sandbox,
    setSelectedSet, onSelectInst, onSandboxNotice: setSandboxNotice,
    onHistoryNotice: setHistoryNotice, onUserBoundsChange,
  })

  canvasOpsRef.current = {
    ctsLongestPaths, fitLongestPaths, netRoutePackSummary, connectivityPackSummary, netRouteBuffer,
    netRouteCanRunDiff, runNetRouteSearch, matchedNetPinsSummary, focusMatchedPin,
    clearCellSelection, paintSelectedCells, unpaintSelectedCells, focusSelectedCells, focusCellsList,
    selectPaintedColorGroup, clearPaintedColorGroup, clearAllPaintedCells, clearFlylines,
    rulerObstacles, undo, redo, canWrite, downloadClientExport, onSelectCell, onRequestRoutingPack,
    routingPackSummary, routingPackStore, cellPackStore, scheduleCellPackRev, avgCellHeightUm: cellPackStore?.avgCellHeightUm ?? 1.2,
  }

  // Derived UI layout flags & z-indices
  const baseLayerItems = allowReviewTools ? LAYER_ITEMS : LAYER_ITEMS.filter(item => item.key !== 'reviewPins' && item.key !== 'datapaths')
  const layerItems = compareScene ? [...baseLayerItems, { key: 'diffOverlay' as const, label: t('이전 버전 윤곽 ({{fpVer}})', { fpVer: compareScene.fp_ver }) }] : baseLayerItems
  const layersOn = layerItems.filter(item => layers[item.key]).length
  const hasWarnings = sandbox.outOfBounds.size > 0 || sandbox.overlapping.size > 0
  const hasModLegend = Boolean(cellPackStore && cellLegendItems.length > 0) || Boolean(!cellPackStore && moduleShapes.length > 0) || Boolean(!ctsActive && colorBy === 'bist' && bistVisualGroups.length > 0)
  const hasCtsLegend = Boolean(ctsPackStore && ctsView?.enabled)
  const focusLegend = (panel: 'mod' | 'cts' | 'pt') => { setFrontLegend(panel); onFocusFloatingPanel?.(panel) }
  const toggleModLegend = () => setModLegendOpen(v => { const next = !v; if (next) focusLegend('mod'); return next })
  const toggleCtsLegend = () => setCtsLegendOpen(v => { const next = !v; if (next) focusLegend('cts'); return next })
  const togglePtPanel = () => setPtPanelOpen(v => { const next = !v; if (next) focusLegend('pt'); return next })

  const hasRoutingPack = Boolean(routingPackStore || routingPackSummary)
  const routingGridCols = routingPackStore?.index.grid_cols ?? routingPackSummary?.grid_cols ?? 512
  const routingGridRows = routingPackStore?.index.grid_rows ?? routingPackSummary?.grid_rows ?? 512
  const routingMetalCount = routingPackStore?.index.totals.metal_layer_count ?? routingPackSummary?.metal_layer_count ?? 0
  const routingDensityOn = densityMap === 'routing_density' && !ctsActive
  const toggleRoutingDensity = () => {
    if (!routingDensityOn) {
      if (ctsView?.enabled && onCtsViewChange) onCtsViewChange({ ...ctsView, enabled: false })
      if (densityDeltaOn && onDensityDeltaChange) onDensityDeltaChange(false)
      if (!routingPackStore && routingPackSummary) onRequestRoutingPack?.()
      setDensityMap('routing_density')
    } else setDensityMap('off')
  }
  const ptTimingOn = ptPanelOpen || visiblePtPaths.length > 0 || staCtrl.active
  const openPtTiming = () => {
    if (ptPaths.length === 0 && !staCtrl.active) {
      if (staCtrl.matched) {
        void staCtrl.loadFromDb({ openPanel: true })
      } else {
        setPtImportOpen(true)
      }
    } else {
      togglePtPanel()
    }
  }
  const canToggleCts = Boolean(ctsPackStore && ctsView && onCtsViewChange)
  const densityDeltaAvailable = Boolean(compareScene && !ctsActive && onDensityDeltaChange)
  const modLegendZIndex = floatingPanelZIndex?.mod ?? (frontLegend === 'mod' ? 14 : 13)
  const ctsLegendZIndex = floatingPanelZIndex?.cts ?? (frontLegend === 'cts' ? 14 : 13)
  const ptLegendZIndex = floatingPanelZIndex?.pt ?? (frontLegend === 'pt' ? 15 : 13)
  const baseRightEdge = isFullscreen && floatingNavRightSpan > 0 && stageSize.w >= floatingNavRightSpan + 300 ? floatingNavRightSpan + 10 : 12
  const ctsDefaultRight = hasModLegend && modLegendRightSpan > 0 && stageSize.w >= modLegendRightSpan + 220 ? modLegendRightSpan + 10 : baseRightEdge
  const ptDefaultRight = hasModLegend && modLegendRightSpan > 0 && stageSize.w >= modLegendRightSpan + 360 ? modLegendRightSpan + 10 : baseRightEdge
  const hasViewerTabbar = Boolean(viewerTabs && viewerTabs.length > 0)

  const gridMinor = niceStep(k * 22)
  const gridMajor = gridMinor * 5
  const scaleUm = niceStep(k * 110)
  const diePoints = useMemo(() => scene.die_polygon.map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' '), [scene.die_polygon])

  return (
    <div ref={panelRef} className={isOffscreenCapture ? 'fp-offscreen-panel' : 'fp-canvas-panel'}>
      <FloorplanCanvasHeader
        isOffscreenCapture={isOffscreenCapture} viewerTabs={viewerTabs} tabDragState={tabDragState}
        onViewerTabContextMenu={onViewerTabContextMenu} activeViewerTabId={activeViewerTabId}
        tabTrackRef={tabTrackRef} pendingViewerTabId={pendingViewerTabId} onRenameViewerTab={onRenameViewerTab}
        renamingTabId={renamingTabId} tabElsRef={tabElsRef} activeTabElRef={activeTabElRef}
        handleTabPointerDown={handleTabPointerDown} renameInputRef={renameInputRef}
        renameDraft={renameDraft} setRenameDraft={setRenameDraft} commitRenamingTab={commitRenamingTab}
        cancelRenamingTab={cancelRenamingTab} suppressTabClickRef={suppressTabClickRef}
        onSelectViewerTab={onSelectViewerTab} startRenamingTab={startRenamingTab}
        onCloseViewerTab={onCloseViewerTab} onAddWindowTab={onAddWindowTab} tabbarExtraActions={tabbarExtraActions}
        onToggleFullscreen={onToggleFullscreen} isFullscreen={isFullscreen}
        fullscreenContextLabel={fullscreenContextLabel} tool={tool} onToolChange={onToolChange}
        rulers={rulers} utilProbeCount={utilProbes.length} canWrite={canWrite} allowReviewTools={allowReviewTools}
        onUserBlockagesChange={onUserBlockagesChange} blockageDrawKind={blockageDrawKind}
        startBlockageDraw={startBlockageDraw} setBlockageDrawKind={setBlockageDrawKind}
        displayMenuOpen={displayMenuOpen} setDisplayMenuOpen={setDisplayMenuOpen}
        setDisplayMenuTab={setDisplayMenuTab} layersOn={layersOn} layerItems={layerItems}
        renderViewerPresetPanel={renderViewerPresetPanel} displayMenuTab={displayMenuTab}
        viewerPresetCount={viewerPresetCount} scene={scene} colorBy={colorBy} onColorByChange={onColorByChange}
        hasKindRatioData={hasKindRatioData} heatmapCellScope={heatmapCellScope}
        hasVtData={hasVtData} hasDriveData={hasDriveData} hasPowerData={hasPowerData}
        hasPpaAreaDelta={hasPpaAreaDelta} hasPpaPowerDelta={hasPpaPowerDelta}
        hasRoutingPack={hasRoutingPack} routingGridCols={routingGridCols} routingGridRows={routingGridRows}
        densityMap={densityMap} selectDensityMap={selectDensityMap} layers={layers} setLayers={setLayers}
        ctsActive={ctsActive} densityMapResult={densityMapResult} driveFocusBucket={driveFocusBucket}
        densityDeltaOn={densityDeltaOn} routingDensityOn={routingDensityOn}
        toggleRoutingDensity={toggleRoutingDensity} routingMetalCount={routingMetalCount}
        netRoutePackSummary={netRoutePackSummary} netRouteEnabled={netRouteEnabled}
        setNetRouteEnabled={setNetRouteEnabled} connectivityPackSummary={connectivityPackSummary}
        flylineEnabled={flylineEnabled} setFlylineEnabled={setFlylineEnabled}
        onOpenSchematicSplit={onOpenSchematicSplit} pinPackStore={pinPackStore}
        showPhysicalPins={showPhysicalPins} setShowPhysicalPins={setShowPhysicalPins}
        canToggleCts={canToggleCts} ctsPackStore={ctsPackStore} ctsView={ctsView} onCtsViewChange={onCtsViewChange}
        ptTimingOn={ptTimingOn} openPtTiming={openPtTiming} ptPaths={ptPaths} visiblePtPaths={visiblePtPaths}
        densityDeltaAvailable={densityDeltaAvailable} onDensityDeltaChange={onDensityDeltaChange}
        routingPackStore={routingPackStore} pinColorMode={pinColorMode} setPinColorMode={setPinColorMode}
        isDarkTheme={isDarkTheme} ctsLongestPaths={ctsLongestPaths}
        focusedLongestClockId={focusedLongestClockId} setFocusedLongestClockId={setFocusedLongestClockId}
        fitLongestPaths={fitLongestPaths} onToggleCtsDock={onToggleCtsDock}
        ctsDockOpen={ctsDockOpen} ctsDockTab={ctsDockTab}
        hasScanPack={hasScanPack || Boolean(scanPackStore)} scanOverlayOn={Boolean(scanView?.enabled)}
        scanOccClusterCount={scanPackStore ? scanPackStore.getOccAnalysis(scanView?.occClusterThresholdUm).summary.cluster_count : 0}
        scanDockOpen={scanDockOpen} onToggleScanDock={onToggleScanDock}
        ptPanelOpen={ptPanelOpen} togglePtPanel={togglePtPanel}
        activeChecklistBanner={activeChecklistBanner} onAddActiveChecklistView={onAddActiveChecklistView}
        onClearChecklistView={onClearChecklistView} onAddCustomView={onAddCustomView}
        customViewCount={customViewCount} compareScene={compareScene} hasViewerTabbar={hasViewerTabbar}
      />

      <div
        ref={stageRef}
        className={isOffscreenCapture ? 'fp-offscreen-stage' : `fp-svg-stage${tool === 'capture' ? ' is-capture-mode' : ''}${draggingFlowId ? ' is-flow-dragging' : ''}${legendInteracting ? ' is-legend-interacting' : ''}`}
        tabIndex={isOffscreenCapture ? undefined : -1}
        style={isOffscreenCapture ? { width: stageSize.w, height: stageSize.h } : (isFullscreen || fillContainer) ? undefined : { height: stageHeight, ...(flowDockH ? { minHeight: 0 } : {}) }}
        onMouseEnter={isOffscreenCapture ? undefined : e => { pointerInsideRef.current = true; pointerRef.current = { x: e.clientX, y: e.clientY } }}
        onMouseLeave={isOffscreenCapture ? undefined : () => { pointerInsideRef.current = false; clearHoveredCell(); clearHoveredNetRoute(); hoveredDriveBinRef.current = -1; setHoveredDrive(null) }}
      >
        <FloorplanSvgWorld
          svgRef={svgRef} vbX={vbX} vbY={vbY} vbW={vbW} vbH={vbH}
          tool={tool} rulerSubMode={rulerSubMode} boundDrawMode={boundDrawMode}
          blockageDrawKind={blockageDrawKind} cellSelectMode={cellSelectMode}
          onCanvasMouseDown={onCanvasMouseDown} onCanvasDoubleClick={onCanvasDoubleClick}
          onMouseMove={onMouseMove} stopDrag={stopDrag} dragRef={dragRef}
          setHoveredName={setHoveredName} setHoveredPinId={setHoveredPinId}
          setHoveredPtPathId={setHoveredPtPathId} setHoveredPtOnCanvas={setHoveredPtOnCanvas}
          clearHoveredCell={clearHoveredCell} clearHoveredNetRoute={clearHoveredNetRoute}
          hoveredNetRoute={hoveredNetRoute} setRulerSnapPreview={setRulerSnapPreview}
          setChopHover={setChopHover} setSinkTipPos={setSinkTipPos} onCtsHoverSink={onCtsHoverSink}
          readoutRef={readoutRef} uid={uid} gridMinor={gridMinor} px={px} gridMajor={gridMajor}
          diePoints={diePoints} allLegacyShapes={allLegacyShapes} sandbox={sandbox}
          densityMapResult={densityMapResult}
          hideDensityRasterImage={(vtCellsActive && densityMap === 'vt_ratio') || (gpuHeatmapKind !== 'none' && (densityMap === 'cell_fc' || densityMap === 'vt_ratio' || densityMap === 'drive_strength'))}
          driveShowHotspots={driveShowHotspots} onFocusDriveHotspot={focusDriveHotspot}
          x0={x0} y0={y0} dh={dh} dw={dw} routingHeatmapResult={routingHeatmapResult}
          hideRoutingRasterImage={Boolean(routingRenderInfo?.active && densityMap === 'routing_density')}
          view={view} densityDeltaResult={densityDeltaResult} screen={screen}
          y1={y1} scene={scene} matchedAhbCount={matchedAhbCount} x1={x1}
          ctsActive={ctsActive} ctsLongestSinksActive={ctsLongestSinksActive} layers={layers}
          effectiveBlockagesRes={effectiveBlockagesRes} blockageTransformDraft={blockageTransformDraft}
          selectedModule={selectedModule} activeFocusBist={activeFocusBist} lod={lod}
          preparedRegions={preparedRegions} ctsView={ctsView} ctsBoundByName={ctsBoundByName}
          activeFocusModule={activeFocusModule} moduleLayers={moduleLayers} isDarkTheme={isDarkTheme}
          k={k} isCameraMoving={cameraMovingUntilRef.current > performance.now()}
          compareScene={compareScene} selectedInst={selectedInst} selectedSet={selectedSet}
          hoveredName={hoveredName} colorBy={colorBy} bistControllerMacroMap={bistControllerMacroMap}
          macroModuleMap={macroModuleMap} linkedKeys={linkedKeys} bistColorMap={bistColorMap} ahbHighlightInsts={ahbHighlightInsts}
          ctsMacroOutlineMap={ctsMacroOutlineMap} cellOpacity={cellOpacity}
          onMacroMouseDown={onMacroMouseDown} onMacroHover={onMacroHover}
          moduleShapes={moduleShapes} guides={guides} liveGuidesRef={liveGuidesRef}
          visiblePins={visiblePins} pinMarkerScale={pinMarkerScale} isOffscreenCapture={isOffscreenCapture}
          hoveredPin={hoveredPin} onPinHover={onPinHover} allowReviewTools={allowReviewTools}
          datapaths={datapaths} groupFlowOverlay={groupFlowOverlay} pinHighlightMarkers={pinHighlightMarkers}
          reviewPins={reviewPins} visiblePtPaths={visiblePtPaths} hoveredPtPathId={hoveredPtPathId}
          selectedPtPathId={selectedPtPathId} ptShowWaypoints={ptShowWaypoints} ptPanelOpen={ptPanelOpen} staCtrl={staCtrl}
          onPtPathHover={onPtPathHover} setSelectedPtPathId={setSelectedPtPathId}
          setPtPanelOpen={setPtPanelOpen} setFrontLegend={setFrontLegend}
          highlightedCell={highlightedCell} highlightedCellResolution={highlightedCellResolution}
          cellPackStore={cellPackStore} selectedSinkPath={selectedSinkPath} ctsPackStore={ctsPackStore}
          hoveredSinkRec={hoveredSinkRec} computedRulers={computedRulers} draftComputed={draftComputed}
          rulerSnapPreview={rulerSnapPreview} cellPairDistance={cellPairDistance} chopHover={chopHover} chopBox={chopBox}
          commitRulers={commitRulers} scanPackStore={scanPackStore} scanView={scanView}
          onSelectScanCluster={onSelectScanCluster} onSelectScanElement={onSelectScanElement}
          onSelectScanHop={onSelectScanHop} miniDrcViolations={miniDrcViolations}
          showMiniDrcOverlay={showMiniDrcOverlay}
        />

        <FloorplanStageOverlays
          glHibernated={glHibernated} glCanvasEpoch={glCanvasEpoch}
          cellPackStore={cellPackStore} cellNamePackStore={cellNamePackStore}
          cellGlCanvasRef={cellGlCanvasRef} cellPaintCanvasRef={cellPaintCanvasRef}
          detailCanvasRef={detailCanvasRef} routingCanvasRef={routingCanvasRef}
          pmkCanvasRef={pmkCanvasRef} pmkPackSummary={pmkPackSummary}
          pmkPackLoading={pmkPackLoading} pmkView={pmkView} onPmkViewChange={onPmkViewChange}
          pinGlCanvasRef={pinGlCanvasRef} pinPackStore={pinPackStore}
          showPhysicalPins={showPhysicalPins} netRouteEnabled={netRouteEnabled}
          matchedNetPinsSummary={matchedNetPinsSummary} ctsGlCanvasRef={ctsGlCanvasRef}
          ctsPackStore={ctsPackStore} ctsView={ctsView} netRouteGlCanvasRef={netRouteGlCanvasRef}
          netRoutePackSummary={netRoutePackSummary} connectivityPackSummary={connectivityPackSummary}
          flylineEnabled={flylineEnabled} setFlylineEnabled={setFlylineEnabled}
          flylineMode={flylineMode} setFlylineMode={setFlylineMode}
          flylineDirection={flylineDirection} setFlylineDirection={setFlylineDirection}
          flylineMaxFanout={flylineMaxFanout} setFlylineMaxFanout={setFlylineMaxFanout}
          flylineBundleByModule={flylineBundleByModule} setFlylineBundleByModule={setFlylineBundleByModule}
          flylinePinnedTargets={flylinePinnedTargets} toggleFlylinePinTargets={toggleFlylinePinTargets}
          flylineActiveTargets={flylineActiveTargets} flylineData={flylineData}
          flylineLoading={flylineLoading} flylineError={flylineError}
          flylineHoverIndex={flylineHoverIndex} setFlylineHoverIndex={setFlylineHoverIndex}
          flylineOverlayRef={flylineOverlayRef} schematicTraceOverlay={schematicTraceOverlay}
          onOpenSchematicSplit={onOpenSchematicSplit} stageWidth={stageSize.w} stageHeight={stageSize.h}
          ctsLongestPaths={ctsLongestPaths} focusedLongestClockId={focusedLongestClockId}
          setFocusedLongestClockId={setFocusedLongestClockId} setHoveredLongestInfo={setHoveredLongestInfo}
          tool={tool} isOffscreenCapture={isOffscreenCapture} isDarkTheme={isDarkTheme}
          vbX={vbX} vbY={vbY} vbW={vbW} vbH={vbH} k={k} px={px} screen={screen} layers={layers}
          userBounds={userBounds} boundDrawDraft={boundDrawDraft} boundTransformDraft={boundTransformDraft}
          showUserBoundViolations={showUserBoundViolations} sandbox={sandbox} canWrite={canWrite}
          boundDrawMode={boundDrawMode} boundDrawFfOnly={boundDrawFfOnly}
          selectedUserBoundId={selectedUserBoundId} boundAnalyses={boundAnalyses}
          boundStdUtils={boundStdUtils} stdUtilContext={effectiveStdUtilContext}
          utilProbes={utilProbes} utilProbeResults={effectiveUtilProbeResults}
          selectedUtilProbeId={selectedUtilProbeId} onSelectUtilProbe={setSelectedUtilProbeId}
          onUpdateUtilProbePoints={handleUpdateUtilProbePoints} onDeleteUtilProbe={handleDeleteUtilProbe}
          onClearUtilProbes={handleClearUtilProbes}
          onFocusBbox={bbox => canvasHandleRef?.current?.focusBbox(bbox, 0.16)}
          onInspectInstanceFromProbe={onInspectInstanceFromProbe} utilDraftStore={utilDraftStore}
          instanceUtilResult={instanceUtilResult} instanceUtilColor={instanceUtilColor}
          selectedInstanceClusterId={selectedInstanceClusterId}
          onSelectInstanceCluster={onSelectInstanceCluster}
          showInstanceTerritory={showInstanceTerritory} showInstanceOutliers={showInstanceOutliers}
          spaceRef={spaceRef} onSelectUserBound={onSelectUserBound} clientToUm={clientToUm}
          stopArrowPan={stopArrowPan} setCanvasDrag={setCanvasDrag}
          ctsActive={ctsActive} ctsLongestSinksActive={ctsLongestSinksActive}
          ctsLongestPathSinkScale={ctsLongestPathSinkScale} effectiveBlockagesRes={effectiveBlockagesRes}
          selectedBlockageId={selectedBlockageId} blockageDrawKind={blockageDrawKind}
          blockageDrawDraft={blockageDrawDraft} blockageTransformDraft={blockageTransformDraft}
          selectedBlockage={selectedBlockage} activeTargets={activeTargets}
          primaryTarget={primaryTarget} haloResizeDraft={haloResizeDraft}
          cellSelectMode={cellSelectMode} setSelectedBlockageId={setSelectedBlockageId}
          clearSelection={clearSelection} setBlockageDrawKind={setBlockageDrawKind}
          onUserBlockagesChange={onUserBlockagesChange} userBlockages={userBlockages}
          subbarHeight={subbarHeight} onCancelBoundDrawMode={onCancelBoundDrawMode}
          hasStageSubbar={hasStageSubbar} subbarRef={subbarRef} selectByFilter={selectByFilter}
          scene={scene} hasSram={hasSram} hasNonSram={hasNonSram}
          anySelectedUnlocked={anySelectedUnlocked} transformSelected={transformSelected}
          allSelectedLocked={allSelectedLocked} toggleLockSelected={toggleLockSelected}
          alignEdges={alignEdges} stackSelected={stackSelected} unplaceSelected={unplaceSelected}
          autoPlaceMacros={autoPlaceMacros} channelGapUm={channelGapUm} setChannelGapUm={setChannelGapUm}
          sandboxNotice={sandboxNotice} onDismissSandboxNotice={() => setSandboxNotice(null)}
          sandboxHaloInput={sandboxHaloInput} setSandboxHaloInput={setSandboxHaloInput}
          applyUniformHaloToSelected={applyUniformHaloToSelected} histRef={histRef}
          undo={undo} redo={redo} overrides={overrides} onOverridesChange={onOverridesChange}
          snapEnabled={snapEnabled} setSnapEnabled={setSnapEnabled} snapUm={snapUm} setSnapUm={setSnapUm}
          hasWarnings={hasWarnings} proposalTitle={proposalTitle} setProposalTitle={setProposalTitle}
          savingProp={savingProp} setSavingProp={setSavingProp} onSaveProposal={onSaveProposal}
          downloadClientExport={downloadClientExport} onlyChangedTcl={onlyChangedTcl}
          onOnlyChangedTclChange={onOnlyChangedTclChange} cleanSlateTcl={cleanSlateTcl}
          onCleanSlateTclChange={onCleanSlateTclChange} onOpenAutoPlacementDock={onOpenAutoPlacementDock}
          miniDrcBadge={miniDrcBadge} rulerSubMode={rulerSubMode} setRulerSubMode={setRulerSubMode}
          setChopBox={setChopBox} setChopHover={setChopHover} setRulerDraft={setRulerDraft}
          rulerAutoChop={rulerAutoChop} setRulerAutoChop={setRulerAutoChop}
          rulerChannelsOnly={rulerChannelsOnly} setRulerChannelsOnly={setRulerChannelsOnly}
          rulers={rulers} commitRulers={commitRulers} rulerSnapOn={rulerSnapOn} setRulerSnapOn={setRulerSnapOn}
          rulerManhattan={rulerManhattan} setRulerManhattan={setRulerManhattan}
          hasAutoChoppedRuler={hasAutoChoppedRuler} rulerObstacles={rulerObstacles}
          makeRulerId={makeRulerId} rulerUndoCount={rulerUndoCount} undoRulers={undoRulers}
          rulerDraft={rulerDraft} selectedModules={selectedModules}
          onSelectModules={handleSelectModulesUnified} onClickModule={handleClickModuleUnified}
          onSelectModulesDistinct={handleSelectModulesDistinctUnified} selectedMacros={selectedMacrosList}
          setCellSelectMode={setCellSelectMode} selectedCells={selectedCells}
          selectionTruncated={selectionTruncated} paintedCells={paintedCells}
          paintSelectedCells={handleUnifiedPaintSelected}
          onPaintSelectedDistinct={handleUnifiedPaintSelectedDistinct}
          onSetSelectedFillStyle={handleUnifiedSetFillStyle}
          previewPaintSelectedCells={previewPaintSelectedCells}
          unpaintSelectedCells={handleUnifiedUnpaintSelected}
          focusSelectedCells={handleUnifiedFocusSelected}
          clearCellSelection={handleUnifiedClearSelection}
          selectPaintedColorGroup={handleUnifiedSelectPaintedColor}
          clearPaintedColorGroup={handleUnifiedClearPaintedColor}
          clearAllPaintedCells={handleUnifiedClearAllPainted}
          clearHoveredCell={clearHoveredCell} cellLabelLayout={cellLabelLayout}
          groupFlowOverlay={groupFlowOverlay} groupOrderByKey={groupOrderByKey}
          flowStepMode={effectiveFlowStepMode}
          onFlowStepChange={handleFlowStepChange} onFlowStepModeChange={handleFlowStepModeChange}
          cellLegendItems={cellLegendItems} draggingFlowId={draggingFlowId}
          selectedModule={selectedModule} selectedBistGroup={selectedBistGroup}
          stageSize={stageSize} hoveredCellStore={hoveredCellStore} hoveredNetRoute={hoveredNetRoute}
          flowDragRef={flowDragRef} flowDragMovedRef={flowDragMovedRef}
          currentViewStateRef={currentViewStateRef} startPillDrag={startPillDrag}
          startArcDrag={startArcDrag} setGroupPillOffsets={setGroupPillOffsets}
          setGroupFlowArcOffsets={setGroupFlowArcOffsets} emitViewStateNow={emitViewStateNow}
          setHoveredBistGroup={setHoveredBistGroup} setHoveredModule={setHoveredModule}
          openFlowUnit={openFlowUnit} hoveredFlowSegId={hoveredFlowSegId} setHoveredFlowSegId={setHoveredFlowSegId} onSelectBistGroup={onSelectBistGroup}
          onFocusModule={onFocusModule} stageRef={stageRef} marqueeRef={marqueeRef}
          hasCtsLegend={hasCtsLegend} onCtsViewChange={onCtsViewChange}
          ctsDefaultRight={ctsDefaultRight} ctsLegendZIndex={ctsLegendZIndex}
          ctsLegendOpen={ctsLegendOpen} toggleCtsLegend={toggleCtsLegend}
          resolvedPtPaths={resolvedPtPaths} visiblePtPaths={visiblePtPaths}
          ptResolvedCount={ptResolvedCount} ptViolatedCount={ptViolatedCount} staCtrl={staCtrl}
          ptDefaultRight={ptDefaultRight} ptLegendZIndex={ptLegendZIndex}
          ptPanelOpen={ptPanelOpen} togglePtPanel={togglePtPanel} setPtImportOpen={setPtImportOpen}
          ptShowWaypoints={ptShowWaypoints} setPtShowWaypoints={setPtShowWaypoints}
          fitPtPaths={fitPtPaths} clearAllPtPaths={clearAllPtPaths}
          selectedPtPathId={selectedPtPathId} setSelectedPtPathId={setSelectedPtPathId}
          hiddenPtPathIds={hiddenPtPathIds} expandedPtStagesId={expandedPtStagesId}
          setExpandedPtStagesId={setExpandedPtStagesId} setHoveredPtOnCanvas={setHoveredPtOnCanvas}
          setHoveredPtPathId={setHoveredPtPathId} togglePtPathVisibility={togglePtPathVisibility}
          removePtPath={removePtPath} focusPtCoord={focusPtCoord}
          moduleLayers={moduleLayers} onToggleModuleLayer={onToggleModuleLayer}
          moduleShapes={moduleShapes} colorBy={colorBy} bistVisualGroups={bistVisualGroups}
          baseRightEdge={baseRightEdge} modLegendZIndex={modLegendZIndex}
          modLegendOpen={modLegendOpen} toggleModLegend={toggleModLegend}
          setModLegendRightSpan={setModLegendRightSpan} cellLabelMode={cellLabelMode}
          setCellLabelMode={setCellLabelMode} hasCustomFlowOffsets={hasCustomFlowOffsets}
          resetAllFlowOffsets={resetAllFlowOffsets} hoveredModule={hoveredModule}
          hoveredBistGroup={hoveredBistGroup} focusLegend={focusLegend}
          handleLegendInteracting={handleLegendInteracting}
          routingHeatmapResult={routingHeatmapResult} routingPackStore={routingPackStore}
          setDensityMap={setDensityMap} setRoutingLayerId={setRoutingLayerId}
          routingMinPct={routingMinPct} setRoutingMinPct={setRoutingMinPct}
          densityMapResult={densityMapResult} densityMap={densityMap}
          vtCellsActive={vtCellsActive && densityMap === 'vt_ratio'} gpuHeatmapKind={gpuHeatmapKind}
          routingRenderInfo={routingRenderInfo} selectDensityMap={selectDensityMap}
          hasKindRatioData={hasKindRatioData} heatmapCellScope={heatmapCellScope}
          setHeatmapCellScope={setHeatmapCellScope}
          hasVtData={hasVtData} hasDriveData={hasDriveData} canPersistTargetLvt={canPersistTargetLvt}
          vtTargetDraftPct={vtTargetDraftPct} setVtTargetDraftPct={setVtTargetDraftPct}
          effectiveTargetLvtPct={effectiveTargetLvtPct} vtTargetSaving={vtTargetSaving}
          setVtTargetSavedFlash={setVtTargetSavedFlash} vtTargetSavedFlash={vtTargetSavedFlash}
          vtTargetDirty={vtTargetDirty} targetLvtPct={targetLvtPct} commitVtTarget={commitVtTarget}
          vtFilterMode={vtFilterMode} setVtFilterMode={setVtFilterMode}
          vtSplitLlp={vtSplitLlp} setVtSplitLlp={setVtSplitLlp}
          vtFocusClass={vtFocusClass} setVtFocusClass={setVtFocusClass}
          setDriveFocusBucket={setDriveFocusBucket} driveMinPct={driveMinPct}
          setDriveMinPct={setDriveMinPct} driveRelativeScale={driveRelativeScale}
          setDriveRelativeScale={setDriveRelativeScale} driveExcludeClock={driveExcludeClock}
          setDriveExcludeClock={setDriveExcludeClock} driveShowHotspots={driveShowHotspots}
          setDriveShowHotspots={setDriveShowHotspots} onFocusDriveHotspot={focusDriveHotspot}
          onFocusDriveModule={focusDriveModule} hoveredDrive={hoveredDrive}
          vtLegendSpec={vtLegendSpec} densityDeltaResult={densityDeltaResult}
          onDensityDeltaChange={onDensityDeltaChange}
          netRouteMode={netRouteMode} setNetRouteMode={setNetRouteMode}
          setNetRouteError={setNetRouteError} setNetRouteForceViewport={setNetRouteForceViewport}
          netRouteFetchedBoxRef={netRouteFetchedBoxRef} netRouteFetchedViasRef={netRouteFetchedViasRef}
          setNetRouteEnabled={setNetRouteEnabled} netRouteBuffer={netRouteBuffer}
          netRouteLoading={netRouteLoading} netRouteError={netRouteError}
          netRouteZoomedOutForAutoLod={netRouteZoomedOutForAutoLod}
          netRouteLodMaxWidthUm={netRouteLodMaxWidthUm} hasRoutingPack={hasRoutingPack}
          routingPackSummary={routingPackSummary} onRequestRoutingPack={onRequestRoutingPack}
          netRouteSearchQuery={netRouteSearchQuery} setNetRouteSearchQuery={setNetRouteSearchQuery}
          netRouteSearchKind={netRouteSearchKind} setNetRouteSearchKind={setNetRouteSearchKind}
          runNetRouteSearch={runNetRouteSearch} netRouteCanRunDiff={netRouteCanRunDiff}
          setNetRouteDiffTick={setNetRouteDiffTick} netRouteShowDiffContext={netRouteShowDiffContext}
          setNetRouteShowDiffContext={setNetRouteShowDiffContext} netRouteLayerMask={netRouteLayerMask}
          setNetRouteLayerMask={setNetRouteLayerMask} netRouteShowVias={netRouteShowVias}
          setNetRouteShowVias={setNetRouteShowVias} netRouteOpacity={netRouteOpacity}
          setNetRouteOpacity={setNetRouteOpacity} focusNetRouteBbox={focusNetRouteBbox}
          netRouteGpuDrawMs={netRouteGpuDrawMs} netRouteRendererRef={netRouteRendererRef}
          focusedMatchedPinId={focusedMatchedPinId} focusMatchedPin={focusMatchedPin}
          scaleUm={scaleUm} zoomAt={zoomAt} setView={setView} fitLongestPaths={fitLongestPaths}
          hoveredLongestInfo={hoveredLongestInfo} popoverRef={popoverRef}
          hoveredSinkRec={hoveredSinkRec} sinkTipPos={sinkTipPos} hovered={hovered}
          hoveredIsAhb={hoveredIsAhb} bistControllerMacroMap={bistControllerMacroMap}
          hoveredPin={hoveredPin} hoveredPtPath={hoveredPtPath} pinPackRev={pinPackRev}
          schedulePinPackRev={schedulePinPackRev} placePopover={placePopover}
          hoveredMacroPins={hoveredMacroPins} highlightedCell={highlightedCell}
          stageLoading={stageLoading} stageLoadingMode={stageLoadingMode}
          stageLoadingLabel={stageLoadingLabel} captureContinuous={captureContinuous}
          setCaptureContinuous={setCaptureContinuous} onCaptureFullViewport={handleCaptureFullViewport}
          onCancelCaptureTool={() => onToolChange('inspect')} captureToast={captureToast}
          onDismissCaptureToast={dismissCaptureToast}
          onCaptureToastHoverChange={handleCaptureToastHoverChange}
          captureFlashRect={captureFlashRect}
        />
      </div>

      <Toast message={historyNotice} onDismiss={() => setHistoryNotice('')} />

      {flowDock && (
        <FlowchartDock
          layout={flowDock.layout} flowEdges={flowEdges || []} legendItems={cellLegendItems}
          stepPlan={flowDock.stepPlan} activeStepIndex={activeFlowStepIndex} stepMode={effectiveFlowStepMode} flowView={flowView} omitted={flowOverview?.omitted ?? 0} scope={flowScope}
          focusKey={activeFocusModule} selectedKey={selectedModule} hoveredEdgeId={draggingFlowId || hoveredFlowSegId}
          stageW={stageSize.w} open={flowDockOpen} isPaneActive={isPaneActive} onOpenChange={setFlowDockOpen}
          onHoverNode={setHoveredModule} onHoverEdge={setHoveredFlowSegId} onSelectNode={onFocusModule}
          onStepChange={handleFlowStepChange} onStepModeChange={handleFlowStepModeChange} onFlowViewChange={onFlowViewChange}
        />
      )}

      <FloorplanCanvasFooter
        isOffscreenCapture={isOffscreenCapture} bottomDock={bottomDock} kindsPresent={kindsPresent}
        tool={tool} readoutRef={readoutRef} densityDeltaResult={densityDeltaResult}
        densityReadoutRef={densityReadoutRef} routingHeatmapResult={routingHeatmapResult}
        densityMapResult={densityMapResult} dw={dw} dh={dh} cellPackStore={cellPackStore}
        cellRenderMode={cellRenderMode} vtCellsActive={vtCellsActive && densityMap === 'vt_ratio'}
        gpuHeatmapKind={gpuHeatmapKind} lod={lod} view={view} zoomPctRef={zoomPctRef}
        ptImportOpen={ptImportOpen} setPtImportOpen={setPtImportOpen}
        scene={scene} sandbox={sandbox} cellNamePackStore={cellNamePackStore}
        ctsPackStore={ctsPackStore} ptPaths={ptPaths} handleApplyPtPaths={handleApplyPtPaths}
      />
    </div>
  )
}
