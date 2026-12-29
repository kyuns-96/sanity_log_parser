import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import { BIST_PALETTE, evaluateSandboxState, generateClientTcl, normalizeOffsetMap, orientedSize, type BlockageKind, type ColorBy, type ConnectivityPackSummary, type DatapathFlow, type EditableBlockage, type EffectiveMacroBox, type FloorplanMetricsData, type FloorplanPpaContext, type FloorplanScene, type MacroOverride, type NetRoutePackSummary, type ReviewPin } from './floorplanApi'
import { MODULE_PALETTE, getLodTier, moduleLayerFocusKey, prepareModuleRegion, type ColorFillStyle, type ModuleLayer, type PreparedModuleRegion } from './moduleContours'
import { analyzeDataFlowPlacement, resolvePinPattern, worstDetourEdgeIds, type DataFlowEdge, type FlowView } from './mermaidDataPath'
import {
  clearModuleLayersByColor,
  clickModuleWithAutoColor,
  paintModulePaths,
  selectModulePathsByColor,
  selectModulesDistinctAutoColor,
  setModulePathsFillStyle,
  unpaintModulePaths,
  type ClickModuleOptions,
} from './paintHelpers'
import type { CellPackStore } from './cellPack'
import { areCellsDistinguishable, CellPlacementRenderer, type CellGpuHeatmapKind, type CellHeatmapGpuOverlay, type CellHighlightLayer, type CellRenderMode } from './cellGl'
import { type CtsPackStore, type CtsViewState } from './ctsPack'
import { resolveLegacyCtsSinkNames, useCtsFallbackSinkNameVersion } from './ctsLegacySinkNames'
import { CtsOverlayRenderer } from './ctsGl'
import { computeClockLongestPaths, computeLongestPathSinkScale, resolveLongestPathSinkClockMap, type CtsClockLongestPath } from './canvas/ctsLongestPath'
import { type CtsLongestPathHoverInfo } from './canvas/CtsLongestPathOverlay'
import { NetRouteOverlayRenderer } from './netRouteGl'
import { type NetRouteOverlayMode, type NetRouteRenderBuffer } from './netRoutePack'
import { PinOverlayRenderer, type PinColorMode } from './pinGl'
import type { MatchedNetPin, MatchedNetPinsSummary, PinPackStore, ResolvedInstancePins } from './pinPack'
import type { PmkPackStore, PmkPackSummary, PmkViewState } from './pmkPack'
import { useFloorplanPmkOverlay } from './canvas/pmkOverlay'
import { type RenderedRoutingHeatmap, type RoutingPackStore, type RoutingPackSummary, type RoutingViewportRenderResult } from './routingPack'
import type { OccClusterEntry, ScanElementEntry, ScanLongHopEntry, ScanPackStore, ScanViewState } from './scanPack'
import { buildVtLegendSpec, computeDensityDeltaMap, computeDensityMap, hasDriveHeatmapData, hasPowerHeatmapData, hasPpaDeltaHeatmapData, hasVtHeatmapData, normalizeDensityMapMode, type DensityMapMode, type DriveFocusBucket, type DriveHotspotCluster, type DriveHoverDetail, type DriveModuleRanking, type VtFilterMode, type VtFocusClass } from './densityMap'
import { useVtTargetEditor } from './VtTargetEditor'
import { buildRulerObstacles, type RulerDragGuide, type RulerItem, type RulerSnapResult } from './rulerGeometry'
import { extractPtLookupCandidates, resolvePtTimingPaths, type PtTimingPath, type ResolvedPtTimingPath } from './ptTiming'
import type { CellKindFilter, CellNamePackStore, ResolvedCellNameEntry } from './cellNamePack'
import { type BoundContainmentSummary, type UserFloorplanBound } from './boundCommands'
import {
  buildStdUtilContext,
  computeRegionStdUtilization,
  pickUtilProbeColor,
  type InstanceStdUtilResult,
  type RegionStdUtilResult,
  type StdUtilRasterContext,
  type UtilProbeRegion,
  type UtilProbeShape,
} from './stdUtilization'
import { createUtilDraftStore } from './canvas/UtilProbeOverlay'

import { ARROW_PAN_HOLD_DELAY_MS, BIST_PILL_PREFIX, DEFAULT_CANVAS_LAYERS, EMPTY_OFFSET_MAP, EMPTY_RULERS, KIND_ORDER, LAYER_ITEMS, MAX_ZOOM, MAX_ZOOM_ABS, MIN_ZOOM, type ActiveChecklistBanner, type ArrowKey, type CanvasCameraSnapshot, type CanvasCaptureFn, type CanvasHandle, type CanvasTool, type CanvasViewState, type CaptureStageRect, type CellLabelMode, type ClipboardCaptureResult, type DragState, type Guide, type HoveredCellInfo, type LayerKey, type StageContextMenuTarget, type ViewerTabItem, type VisiblePinEntry } from './canvas/types'
import { formatLength, niceStep, round2, scrollOffset } from './canvas/helpers'
import { computeCellLabelLayout, computeGroupFlowOverlay, linkedGroupKeys } from './canvas/flowLabelLayout'
import { captureFloorplanCanvasSnapshot, copyCanvasCaptureToClipboard } from './canvas/canvasCapture'
import { computeCtsMacroOutlineMap, computeCtsMacroSinkBindings } from './canvas/ctsCanvasHelpers'
import { computeBistVisualGroups, computeCellLegendItems, groupAnchorsOf } from './canvas/bistAndLegendHelpers'
import { type BlockageTransformDraft, type HaloResizeDraft } from './canvas/BlockageAndHaloOverlay'
import { resolveEffectiveBlockages } from './canvas/blockageModel'
import { CellPaintOverlayRenderer, type PaintedCellItem, type SelectedCellItem } from './canvas/cellPaintOverlay'
import { selectedCellsPairDistance } from './canvas/cellPairDistance'
import { useFloorplanImperativeHandle } from './canvas/useFloorplanImperativeHandle'
import { useFloorplanGlLifecycle } from './canvas/useFloorplanGlLifecycle'
import { useFloorplanNetRoutesGl } from './canvas/useFloorplanNetRoutesGl'
import { useFloorplanNetRouteHover } from './canvas/useFloorplanNetRouteHover'
import { type FlylineOverlayHandle } from './canvas/FlylineOverlay'
import { useFloorplanFlylines } from './canvas/useFloorplanFlylines'
import { useFloorplanPackGlRenderers } from './canvas/useFloorplanPackGlRenderers'
import { useFloorplanCellSelection } from './canvas/useFloorplanCellSelection'
import { useFloorplanPointerDrag } from './canvas/useFloorplanPointerDrag'
import { useFloorplanSandboxTransforms } from './canvas/useFloorplanSandboxTransforms'
import { createHoveredCellStore, useFloorplanCellHover } from './canvas/useFloorplanCellHover'
import { FloorplanCanvasHeader } from './canvas/FloorplanCanvasHeader'
import { FloorplanSvgWorld } from './canvas/FloorplanSvgWorld'
import { FloorplanStageOverlays, type CaptureFeedbackToast, type CaptureFlashRect } from './canvas/FloorplanStageOverlays'
import { FloorplanCanvasFooter } from './canvas/FloorplanCanvasFooter'
import { ensureCcwRoi, isPlainRectRoi, isRectilinearRoiPolygon } from './utilProbePolygon'

export type {
  ActiveChecklistBanner,
  CanvasAuxStateSnapshot,
  CanvasCameraSnapshot,
  CanvasCaptureFn,
  CanvasHandle,
  CanvasLayerKey,
  CanvasTool,
  CanvasViewState,
  StageContextMenuTarget,
  ViewerTabItem,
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
  /** '보기 ▾' 메뉴의 '뷰 프리셋' 탭 본문. onClose로 메뉴를 닫는다. */
  renderViewerPresetPanel?: (onClose: () => void) => ReactNode
  viewerPresetCount?: number
  stageLoading?: boolean
  stageLoadingMode?: 'blocking' | 'background'
  stageLoadingLabel?: string
  canvasHandleRef?: MutableRefObject<CanvasHandle | null>
  /** Offscreen quiet batch-capture mode: locks stage size, uses `captureViewState`, skips interactive chrome & global listeners. */
  captureStageSize?: { w: number; h: number } | null
  captureViewState?: CanvasViewState | null
  initialRulers?: RulerItem[]
  onViewStateChange?: (state: CanvasViewState) => void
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
  flowEdges?: DataFlowEdge[]
  flowView?: FlowView | null
  reviewPins: ReviewPin[]
  onAddPinAt: (xUm: number, yUm: number) => void
  /** False on pure-viewing Window tabs (hides Review Pin & Confluence add-view actions). */
  allowReviewTools?: boolean
  canWrite: boolean
  onlyChangedTcl: boolean
  onOnlyChangedTclChange: (val: boolean) => void
  cleanSlateTcl?: boolean
  onCleanSlateTclChange?: (val: boolean) => void
  miniDrcViolations?: readonly import('./drc/miniDrcEngine').MiniDrcViolation[] | null
  showMiniDrcOverlay?: boolean
  miniDrcBadge?: { errors: number; warnings: number } | null
  onOpenAutoPlacementDock?: (tab?: 'candidates' | 'drc' | 'corpus') => void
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
  onUpdateUserBoundGeometry?: (
    id: string,
    nextPoints: [number, number][],
    nextExtraPolygons?: [number, number][][],
  ) => void
  userBlockages?: EditableBlockage[]
  onUserBlockagesChange?: (next: EditableBlockage[]) => void
  selectedBlockageId?: string | null
  onSelectBlockage?: (id: string | null) => void
  blockageDrawKind?: BlockageKind | null
  onBlockageDrawKindChange?: (kind: BlockageKind | null) => void
}

export function FloorplanCanvas({
  scene,
  compareScene,
  metrics = null,
  ppaContext = null,
  cellPackStore = null,
  cellNamePackStore = null,
  pinPackStore = null,
  pmkPackStore = null,
  pmkPackSummary = null,
  pmkPackLoading = false,
  pmkView,
  onPmkViewChange,
  cellKindFilter = 'all',
  highlightedCell = null,
  onSelectCell,
  compareCellPackStore = null,
  densityDeltaOn = false,
  onDensityDeltaChange,
  onDensityMapChange,
  targetLvtPct = null,
  canEditTargetLvt,
  onSaveTargetLvtPct,
  vtTargetDraft: vtTargetDraftProp,
  onVtTargetDraftChange,
  vtSplitLlp: vtSplitLlpProp,
  onVtSplitLlpChange,
  ctsPackStore = null,
  scanPackStore = null,
  scanView = null,
  hasScanPack = false,
  scanDockOpen = false,
  onToggleScanDock,
  onSelectScanCluster,
  onSelectScanElement,
  onSelectScanHop,
  routingPackStore = null,
  routingPackSummary = null,
  onRequestRoutingPack,
  fpVersionId = null,
  compareFpVersionId = null,
  netRoutePackSummary = null,
  connectivityPackSummary = null,
  schematicTraceOverlay = null,
  onOpenSchematicSplit,
  compareHasNetRoutePack = false,
  authRequest,
  ctsView,
  onCtsViewChange,
  ctsDockOpen = false,
  ctsDockTab = 'sinks',
  onToggleCtsDock,
  onOpenCtsDockTab,
  ctsHoveredNodeId = null,
  ctsHoveredSinkIdx = null,
  onCtsHoverSink,
  bottomDock = null,
  renderViewerPresetPanel,
  viewerPresetCount = 0,
  stageLoading = false,
  stageLoadingMode = 'background',
  stageLoadingLabel = '',
  canvasHandleRef,
  captureStageSize = null,
  captureViewState = null,
  initialRulers,
  onViewStateChange,
  activeChecklistBanner = null,
  onAddActiveChecklistView,
  onClearChecklistView,
  onAddCustomView,
  customViewCount = 0,
  viewerTabs,
  activeViewerTabId = '',
  pendingViewerTabId = null,
  onSelectViewerTab,
  onCloseViewerTab,
  onAddWindowTab,
  onRenameViewerTab,
  onReorderViewerTabs,
  tool,
  onToolChange,
  selectedInst,
  onSelectInst,
  selectedModule,
  selectedModules = [],
  onSelectedModulesChange,
  moduleLayers,
  onModuleLayersChange,
  onToggleModuleLayer,
  onFocusModule,
  selectedBistGroup,
  onSelectBistGroup,
  selectedSet,
  onSelectedSetChange,
  colorBy,
  onColorByChange,
  ahbHighlightInsts,
  overrides,
  onOverridesChange,
  datapaths,
  flowEdges,
  flowView = null,
  reviewPins,
  onAddPinAt,
  allowReviewTools = true,
  canWrite,
  onlyChangedTcl,
  onOnlyChangedTclChange,
  cleanSlateTcl = false,
  onCleanSlateTclChange,
  miniDrcViolations = null,
  showMiniDrcOverlay = false,
  miniDrcBadge = null,
  onOpenAutoPlacementDock,
  onSaveProposal,
  isFullscreen = false,
  onToggleFullscreen,
  fullscreenContextLabel,
  fillContainer = false,
  isPaneActive = true,
  onCameraChange,
  onStageContextMenu,
  onViewerTabContextMenu,
  tabbarExtraActions,
  floatingNavRightSpan = 0,
  floatingPanelZIndex,
  onFocusFloatingPanel,
  userBounds,
  boundAnalyses,
  boundStdUtils,
  stdUtilContext: controlledStdUtilContext,
  utilProbes: controlledUtilProbes,
  utilProbeResults: controlledUtilProbeResults,
  onUtilProbesChange,
  selectedUtilProbeId: controlledSelectedUtilProbeId,
  onSelectUtilProbe: onSelectUtilProbeProp,
  onInspectInstanceFromProbe,
  instanceUtilResult = null,
  instanceUtilColor,
  selectedInstanceClusterId = null,
  onSelectInstanceCluster,
  showInstanceTerritory = false,
  showInstanceOutliers = false,
  selectedUserBoundId = null,
  onSelectUserBound,
  showUserBoundViolations = false,
  boundDrawMode = false,
  boundDrawFfOnly = false,
  onCancelBoundDrawMode,
  onFinishDrawBound,
  onUpdateUserBoundGeometry,
  userBlockages,
  onUserBlockagesChange,
  selectedBlockageId: controlledSelectedBlockageId,
  onSelectBlockage: onSelectBlockageProp,
  blockageDrawKind: controlledBlockageDrawKind,
  onBlockageDrawKindChange: onBlockageDrawKindChangeProp,
}: FloorplanCanvasProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDarkTheme = colorTheme === 'dark'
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
    cellRendererRef.current?.dispose()
    cellRendererRef.current = null
    cellPaintRendererRef.current?.dispose()
    cellPaintRendererRef.current = null
    pinRendererRef.current?.dispose()
    pinRendererRef.current = null
    ctsRendererRef.current?.dispose()
    ctsRendererRef.current = null
    netRouteRendererRef.current?.dispose()
    netRouteRendererRef.current = null
  }, [])
  const isOffscreenCapture = Boolean(captureStageSize)
  const { glHibernated, glCanvasEpoch, wakeGlIfHibernated } = useFloorplanGlLifecycle({
    isOffscreenCapture,
    hasCellPack: Boolean(cellPackStore),
    disposeAllGlRenderers,
    cellGlCanvasRef,
    cellPaintCanvasRef,
    pinGlCanvasRef,
    ctsGlCanvasRef,
    netRouteGlCanvasRef,
  })
  const netRouteAbortRef = useRef<AbortController | null>(null)
  const netRouteFetchedBoxRef = useRef<[number, number, number, number] | null>(null)
  const netRouteFetchedViasRef = useRef(false)
  const netRouteClientCacheRef = useRef<Array<{
    box: [number, number, number, number]
    viewBox: [number, number, number, number]
    includeVias: boolean
    buf: NetRouteRenderBuffer
  }>>([])
  const netRouteTelemetryTsRef = useRef(0)
  const [routingLayerRev, setRoutingLayerRev] = useState(0)
  const lastRoutingHeatmapRef = useRef<{ store: RoutingPackStore; result: RenderedRoutingHeatmap } | null>(null)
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
    if (isOffscreenCapture || typeof window === 'undefined') {
      setPinPackRev(v => v + 1)
      return
    }
    if (pinPackRevRafRef.current !== null) return
    pinPackRevRafRef.current = window.requestAnimationFrame(() => {
      pinPackRevRafRef.current = null
      setPinPackRev(v => v + 1)
    })
  }, [isOffscreenCapture])
  const [cellPackRev, setCellPackRev] = useState(0)
  const cellPackRevRafRef = useRef<number | null>(null)
  const scheduleCellPackRev = useCallback(() => {
    if (isOffscreenCapture || typeof window === 'undefined') {
      setCellPackRev(v => v + 1)
      return
    }
    if (cellPackRevRafRef.current !== null) return
    cellPackRevRafRef.current = window.requestAnimationFrame(() => {
      cellPackRevRafRef.current = null
      setCellPackRev(v => v + 1)
    })
  }, [isOffscreenCapture])
  const [cellCovRev, setCellCovRev] = useState(0)
  const cellCovRevRafRef = useRef<number | null>(null)
  const scheduleCellCovRev = useCallback(() => {
    if (isOffscreenCapture || typeof window === 'undefined') {
      setCellCovRev(v => v + 1)
      setCellPackRev(v => v + 1)
      return
    }
    if (cellCovRevRafRef.current !== null) return
    cellCovRevRafRef.current = window.requestAnimationFrame(() => {
      cellCovRevRafRef.current = null
      setCellCovRev(v => v + 1)
      setCellPackRev(v => v + 1)
    })
  }, [isOffscreenCapture])
  useEffect(() => () => {
    if (cellCovRevRafRef.current !== null) {
      window.cancelAnimationFrame(cellCovRevRafRef.current)
      cellCovRevRafRef.current = null
    }
  }, [])
  const [cellRenderMode, setCellRenderMode] = useState<CellRenderMode>('idle')
  const [cellLabelModeState, setCellLabelMode] = useState<CellLabelMode>('auto')
  const [hoveredModule, setHoveredModule] = useState('')
  const [hoveredBistGroup, setHoveredBistGroup] = useState('')
  const [groupPillOffsetsState, setGroupPillOffsets] = useState<Record<string, [number, number]>>({})
  const [groupFlowArcOffsetsState, setGroupFlowArcOffsets] = useState<Record<string, [number, number]>>({})
  const [boundDrawDraft, setBoundDrawDraft] = useState<[number, number, number, number] | null>(null)
  const [boundTransformDraft, setBoundTransformDraft] = useState<{
    boundId: string
    points: [number, number][]
    extra_polygons?: [number, number][][]
  } | null>(null)
  const boundTransformDraftRef = useRef(boundTransformDraft)
  boundTransformDraftRef.current = boundTransformDraft
  const [localSelectedBlockageId, setLocalSelectedBlockageId] = useState<string | null>(null)
  const selectedBlockageId = controlledSelectedBlockageId !== undefined ? controlledSelectedBlockageId : localSelectedBlockageId
  const setSelectedBlockageId = useCallback((id: string | null) => {
    if (onSelectBlockageProp) onSelectBlockageProp(id)
    else setLocalSelectedBlockageId(id)
  }, [onSelectBlockageProp])
  const [localBlockageDrawKind, setLocalBlockageDrawKind] = useState<BlockageKind | null>(null)
  const blockageDrawKind = controlledBlockageDrawKind !== undefined ? controlledBlockageDrawKind : localBlockageDrawKind
  const setBlockageDrawKind = useCallback((kind: BlockageKind | null) => {
    if (onBlockageDrawKindChangeProp) onBlockageDrawKindChangeProp(kind)
    else setLocalBlockageDrawKind(kind)
  }, [onBlockageDrawKindChangeProp])
  const [blockageDrawDraft, setBlockageDrawDraft] = useState<[number, number, number, number] | null>(null)
  const [blockageTransformDraft, setBlockageTransformDraft] = useState<BlockageTransformDraft | null>(null)
  const blockageTransformDraftRef = useRef(blockageTransformDraft)
  blockageTransformDraftRef.current = blockageTransformDraft
  const [haloResizeDraft, setHaloResizeDraft] = useState<HaloResizeDraft | null>(null)
  const haloResizeDraftRef = useRef(haloResizeDraft)
  haloResizeDraftRef.current = haloResizeDraft
  const [sandboxHaloInput, setSandboxHaloInput] = useState('10')
  const effectiveBlockagesRes = useMemo(
    () => resolveEffectiveBlockages(scene.regions, userBlockages),
    [scene.regions, userBlockages],
  )
  const selectedBlockage = useMemo(
    () => (selectedBlockageId ? effectiveBlockagesRes.active.find(b => b.id === selectedBlockageId) ?? null : null),
    [effectiveBlockagesRes.active, selectedBlockageId],
  )
  const startBlockageDraw = useCallback((kind: BlockageKind) => {
    setLayers(prev => (prev.halo ? prev : { ...prev, halo: true }))
    setSelectedBlockageId(null)
    setBlockageDrawKind(kind)
  }, [setBlockageDrawKind, setSelectedBlockageId])
  const cellOpacity = 1.0
  const cellBlurStrength = 1.0
  const cellLabelMode = captureViewState ? captureViewState.cellLabelMode : cellLabelModeState
  const groupPillOffsets = captureViewState ? (captureViewState.groupPillOffsets ?? EMPTY_OFFSET_MAP) : groupPillOffsetsState
  const groupFlowArcOffsets = captureViewState ? (captureViewState.groupFlowArcOffsets ?? EMPTY_OFFSET_MAP) : groupFlowArcOffsetsState
  const [hoveredFlowSegId, setHoveredFlowSegId] = useState('')
  const [draggingFlowId, setDraggingFlowId] = useState('')
  const [modLegendOpen, setModLegendOpen] = useState(true)
  const [ctsLegendOpen, setCtsLegendOpen] = useState(true)
  const [frontLegend, setFrontLegend] = useState<'mod' | 'cts' | 'pt'>('mod')
  const [ptPaths, setPtPaths] = useState<PtTimingPath[]>([])
  const [hiddenPtPathIds, setHiddenPtPathIds] = useState<Set<string>>(() => new Set())
  const [selectedPtPathId, setSelectedPtPathId] = useState('')
  const [hoveredPtPathId, setHoveredPtPathId] = useState('')
  const [hoveredPtOnCanvas, setHoveredPtOnCanvas] = useState(false)
  const [ptShowWaypoints, setPtShowWaypoints] = useState(false)
  const [ptPanelOpen, setPtPanelOpen] = useState(false)
  const [ptImportOpen, setPtImportOpen] = useState(false)
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false)
  const [displayMenuTab, setDisplayMenuTab] = useState<'layers' | 'presets'>('layers')
  const [expandedPtStagesId, setExpandedPtStagesId] = useState('')
  const [modLegendRightSpan, setModLegendRightSpan] = useState(0)
  const [legendInteracting, setLegendInteracting] = useState(false)
  const legendInteractingRef = useRef(false)
  const flowDragRef = useRef<{ kind: 'pill' | 'arc'; id: string } | null>(null)
  const flowDragCleanupRef = useRef<(() => void) | null>(null)
  const pendingFlowHoverSyncRef = useRef<{ x: number; y: number } | null>(null)
  const flowDragMovedRef = useRef(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const marqueeRef = useRef<HTMLDivElement>(null)
  const activeTabElRef = useRef<HTMLDivElement | null>(null)
  const tabTrackRef = useRef<HTMLDivElement>(null)
  const tabElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const viewerTabsRef = useRef<ViewerTabItem[]>(viewerTabs || [])
  viewerTabsRef.current = viewerTabs || []
  const onReorderViewerTabsRef = useRef(onReorderViewerTabs)
  onReorderViewerTabsRef.current = onReorderViewerTabs
  const tabDragCleanupRef = useRef<(() => void) | null>(null)
  const suppressTabClickRef = useRef(false)
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameDoneRef = useRef(false)
  const [tabDragState, setTabDragState] = useState<{
    tabId: string
    fromIndex: number
    insertSlot: number
    indicatorX: number | null
    pointerX: number
    pointerY: number
    startY: number
    top: number
    trackLeft: number
    trackRight: number
    offsetX: number
    width: number
    height: number
  } | null>(null)

  useEffect(() => {
    if (isOffscreenCapture || !activeViewerTabId) return
    activeTabElRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [isOffscreenCapture, activeViewerTabId])

  useEffect(() => {
    if (!renamingTabId) return
    const input = renameInputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [renamingTabId])

  useEffect(() => {
    if (!renamingTabId) return
    const stillValid = Boolean(viewerTabs?.some(t => t.id === renamingTabId && t.renameable))
    if (!stillValid) setRenamingTabId(null)
  }, [viewerTabs, renamingTabId])

  useEffect(() => () => {
    tabDragCleanupRef.current?.()
  }, [])

  function startRenamingTab(tab: ViewerTabItem) {
    if (!tab.renameable || !onRenameViewerTab) return
    if (renamingTabId === tab.id) return
    renameDoneRef.current = false
    setRenamingTabId(tab.id)
    setRenameDraft(tab.label)
  }

  function commitRenamingTab(tabId: string) {
    if (renameDoneRef.current) return
    renameDoneRef.current = true
    const trimmed = renameDraft.trim()
    setRenamingTabId(null)
    if (trimmed && onRenameViewerTab) {
      onRenameViewerTab(tabId, trimmed)
    }
  }

  function cancelRenamingTab() {
    renameDoneRef.current = true
    setRenamingTabId(null)
  }

  function handleTabPointerDown(e: ReactPointerEvent<HTMLDivElement>, tab: ViewerTabItem, tabIndex: number) {
    if (e.button !== 0) return
    if (!onReorderViewerTabsRef.current || viewerTabsRef.current.length <= 1) return
    if (renamingTabId === tab.id) return
    const target = e.target as HTMLElement | null
    if (target?.closest('.fp-vtab-close, input, textarea')) return
    const el = tabElsRef.current.get(tab.id)
    if (!el) return

    tabDragCleanupRef.current?.()
    const rect = el.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const offsetX = startX - rect.left
    let started = false
    let currentSlot = tabIndex

    const computeInsertSlot = (clientX: number): number => {
      const tabs = viewerTabsRef.current
      const fromIdx = tabs.findIndex(x => x.id === tab.id)
      for (let i = 0; i < tabs.length; i += 1) {
        const tabEl = tabElsRef.current.get(tabs[i].id)
        if (!tabEl) continue
        const r = tabEl.getBoundingClientRect()
        const mid = r.left + r.width / 2
        if (fromIdx >= 0 && i < fromIdx ? clientX <= mid : clientX < mid) return i
      }
      return tabs.length
    }

    const cleanup = (cancel: boolean) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', onCancel)
      tabDragCleanupRef.current = null
      document.body.classList.remove('fp-tab-dragging')
      setTabDragState(null)
      if (!started) return
      window.setTimeout(() => {
        suppressTabClickRef.current = false
      }, 0)
      if (cancel) return
      const tabs = viewerTabsRef.current
      const latestFrom = tabs.findIndex(x => x.id === tab.id)
      if (latestFrom < 0) return
      const clampedSlot = Math.max(0, Math.min(tabs.length, currentSlot))
      if (clampedSlot !== latestFrom && clampedSlot !== latestFrom + 1) {
        const destIdx = clampedSlot > latestFrom ? clampedSlot - 1 : clampedSlot
        onReorderViewerTabsRef.current?.(tab.id, destIdx)
      }
    }

    const onMove = (ev: PointerEvent) => {
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return
        started = true
        suppressTabClickRef.current = true
        window.getSelection()?.removeAllRanges()
        document.body.classList.add('fp-tab-dragging')
      }
      const track = tabTrackRef.current
      if (track) {
        const tr = track.getBoundingClientRect()
        if (ev.clientX < tr.left + 28 && track.scrollLeft > 0) {
          track.scrollLeft -= 14
        } else if (ev.clientX > tr.right - 28 && track.scrollLeft + track.clientWidth < track.scrollWidth) {
          track.scrollLeft += 14
        }
      }
      const latestFrom = viewerTabsRef.current.findIndex(x => x.id === tab.id)
      const effectiveFrom = latestFrom >= 0 ? latestFrom : tabIndex
      currentSlot = computeInsertSlot(ev.clientX)
      const tabsNow = viewerTabsRef.current
      let indicatorX: number | null = null
      if (currentSlot !== effectiveFrom && currentSlot !== effectiveFrom + 1 && tabsNow.length > 0) {
        if (currentSlot < tabsNow.length) {
          const targetEl = tabElsRef.current.get(tabsNow[currentSlot].id)
          if (targetEl) indicatorX = targetEl.getBoundingClientRect().left - 1.5
        } else {
          const lastEl = tabElsRef.current.get(tabsNow[tabsNow.length - 1].id)
          if (lastEl) indicatorX = lastEl.getBoundingClientRect().right + 1.5
        }
      }
      const tr = track?.getBoundingClientRect()
      const liveRect = tabElsRef.current.get(tab.id)?.getBoundingClientRect()
      setTabDragState({
        tabId: tab.id,
        fromIndex: effectiveFrom,
        insertSlot: currentSlot,
        indicatorX,
        pointerX: ev.clientX,
        pointerY: ev.clientY,
        startY,
        top: liveRect ? liveRect.top : (tr ? tr.top : rect.top),
        trackLeft: tr ? tr.left : rect.left,
        trackRight: tr ? tr.right : rect.right,
        offsetX,
        width: liveRect ? liveRect.width : rect.width,
        height: liveRect ? liveRect.height : rect.height,
      })
    }

    const onUp = () => cleanup(false)
    const onCancel = () => cleanup(true)
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        cleanup(true)
      }
    }

    tabDragCleanupRef.current = () => cleanup(true)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', onCancel)
  }
  const spaceRef = useRef(false)
  const pointerInsideRef = useRef(false)
  /** A plain click on a macro that is already part of a multi-selection narrows the selection on release. */
  const narrowRef = useRef<{ name: string; x: number; y: number } | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const subbarRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const readoutRef = useRef<HTMLSpanElement>(null)
  const densityReadoutRef = useRef<HTMLSpanElement>(null)
  const zoomPctRef = useRef<HTMLElement>(null)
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
  const stageSizeRef = useRef(stageSize)
  stageSizeRef.current = stageSize
  const panMetricRef = useRef({ k: 1, w: 1000, h: 640 })
  const arrowPanRef = useRef<{
    keys: Set<ArrowKey>
    shift: boolean
    rafId: number | null
    holdSince: number
    lastFrame: number
  }>({ keys: new Set(), shift: false, rafId: null, holdSince: 0, lastFrame: 0 })

  function stopArrowPan() {
    const ap = arrowPanRef.current
    if (ap.rafId !== null) {
      cancelAnimationFrame(ap.rafId)
      ap.rafId = null
    }
    ap.keys.clear()
    ap.shift = false
  }

  function startArrowPanLoop() {
    const ap = arrowPanRef.current
    if (ap.rafId !== null) return
    const tick = (now: number) => {
      const cur = arrowPanRef.current
      if (!cur.keys.size) {
        cur.rafId = null
        return
      }
      const dtSec = Math.min(0.05, Math.max(0, (now - cur.lastFrame) / 1000))
      cur.lastFrame = now
      if (now - cur.holdSince >= ARROW_PAN_HOLD_DELAY_MS && dtSec > 0) {
        const vx = (cur.keys.has('ArrowRight') ? 1 : 0) - (cur.keys.has('ArrowLeft') ? 1 : 0)
        const vy = (cur.keys.has('ArrowDown') ? 1 : 0) - (cur.keys.has('ArrowUp') ? 1 : 0)
        if (vx !== 0 || vy !== 0) {
          const inv = vx !== 0 && vy !== 0 ? Math.SQRT1_2 : 1
          const { k: curK, w, h } = panMetricRef.current
          const speedPx = Math.max(520, Math.min(w, h) * 0.85) * (cur.shift ? 2.5 : 1)
          const dxUm = vx * inv * speedPx * dtSec * curK
          const dyUm = vy * inv * speedPx * dtSec * curK
          cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + 220)
          clearHoveredCell()
          setView(prev => ({ ...prev, panX: prev.panX + dxUm, panY: prev.panY + dyUm }))
        }
      }
      cur.rafId = requestAnimationFrame(tick)
    }
    ap.rafId = requestAnimationFrame(tick)
  }
  const [stageHeight, setStageHeight] = useState(560)
  const [subbarHeight, setSubbarHeight] = useState(0)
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
  const selectedCellsRef = useRef<Map<string, SelectedCellItem>>(selectedCells)
  selectedCellsRef.current = selectedCells
  /** Exactly two Ctrl+click selected cells → temporary shortest boundary distance overlay. */
  const cellPairDistance = useMemo(() => selectedCellsPairDistance(selectedCells), [selectedCells])
  const {
    flylineEnabled,
    setFlylineEnabled,
    flylineMode,
    setFlylineMode,
    flylineDirection,
    setFlylineDirection,
    flylineMaxFanout,
    setFlylineMaxFanout,
    flylineMaxDepth,
    setFlylineMaxDepth,
    flylineBundleByModule,
    setFlylineBundleByModule,
    flylineMinDistanceUm,
    setFlylineMinDistanceUm,
    flylinePinnedTargets,
    setFlylinePinnedTargets,
    togglePinTargets: toggleFlylinePinTargets,
    clearFlylines,
    activeTargets: flylineActiveTargets,
    flylineData,
    flylineLoading,
    flylineError,
    flylineHoverIndex,
    setFlylineHoverIndex,
  } = useFloorplanFlylines({
    fpVersionId,
    authRequest,
    connectivityPackSummary,
    selectedInst,
    selectedSet,
    selectedCells,
    highlightedCell,
  })
  const [selectionTruncated, setSelectionTruncated] = useState(false)
  const [paintedCells, setPaintedCells] = useState<Map<string, PaintedCellItem>>(() => new Map())
  const paintedCellsRef = useRef<Map<string, PaintedCellItem>>(paintedCells)
  paintedCellsRef.current = paintedCells
  const lastCanvasEmittedCellRef = useRef<string | null>(null)
  const prevHighlightedPathRef = useRef<string | null>(null)
  const [sinkTipPos, setSinkTipPos] = useState<{ x: number; y: number } | null>(null)
  const [densityMapState, setDensityMap] = useState<DensityMapMode>('off')
  const [vtFilterMode, setVtFilterMode] = useState<VtFilterMode>('all')
  const [vtSplitLlpLocal, setVtSplitLlpLocal] = useState<boolean>(false)
  const [vtFocusClass, setVtFocusClass] = useState<VtFocusClass>('all')
  const [vtCellsActive, setVtCellsActive] = useState<boolean>(false)
  const [gpuHeatmapKind, setGpuHeatmapKind] = useState<CellGpuHeatmapKind>('none')
  const [routingTileRev, setRoutingTileRev] = useState(0)
  const [routingRenderInfo, setRoutingRenderInfo] = useState<RoutingViewportRenderResult | null>(null)
  const vtSplitLlp = vtSplitLlpProp ?? vtSplitLlpLocal
  const setVtSplitLlp = (next: boolean) => {
    setVtSplitLlpLocal(next)
    onVtSplitLlpChange?.(next)
    if (!next) setVtFocusClass('all')
  }
  const {
    vtTargetDraftPct,
    setVtTargetDraftPct,
    effectiveTargetLvtPct: editorEffectiveTargetLvtPct,
    vtTargetSaving,
    vtTargetSavedFlash,
    setVtTargetSavedFlash,
    canPersistTargetLvt,
    vtTargetDirty,
    commitVtTarget,
  } = useVtTargetEditor({
    targetLvtPct,
    resetKey: scene.design_name,
    canEditTargetLvt,
    canWrite,
    onSaveTargetLvtPct,
    liveTargetLvtPct: vtTargetDraftProp,
    onLiveTargetLvtPctChange: onVtTargetDraftChange,
  })
  const [driveFocusBucket, setDriveFocusBucket] = useState<DriveFocusBucket>('all')
  const [driveMinPct, setDriveMinPct] = useState<number>(0)
  const [driveRelativeScale, setDriveRelativeScale] = useState<boolean>(true)
  const [driveExcludeClock, setDriveExcludeClock] = useState<boolean>(false)
  const [driveShowHotspots, setDriveShowHotspots] = useState<boolean>(true)
  const [routingLayerId, setRoutingLayerId] = useState<number>(0)
  const [routingMinPct, setRoutingMinPct] = useState<number>(0)
  useEffect(() => {
    setVtFilterMode('all')
    setVtFocusClass('all')
    setDriveFocusBucket('all')
    setDriveMinPct(0)
    setDriveRelativeScale(true)
    setDriveExcludeClock(false)
    setDriveShowHotspots(true)
    hoveredDriveBinRef.current = -1
    setHoveredDrive(null)
  }, [scene])
  useEffect(() => {
    if (!vtSplitLlp) setVtFocusClass('all')
  }, [vtSplitLlp])
  const effectiveTargetLvtPct = captureViewState
    ? (targetLvtPct ?? null)
    : editorEffectiveTargetLvtPct
  useEffect(() => {
    if (!routingPackStore) {
      setRoutingLayerId(0)
      setRoutingMinPct(0)
      return
    }
    setRoutingLayerId(routingPackStore.getDefaultLayerId())
    setRoutingMinPct(0)
  }, [routingPackStore])
  const [layersState, setLayers] = useState<Record<LayerKey, boolean>>({
    cellOutline: true,
    density: false,
    halo: true,
    bounds: true,
    notches: true,
    labels: false,
    pins: true,
    pinLabels: false,
    datapaths: false,
    reviewPins: false,
    diffOverlay: true,
  })
  const densityMap: DensityMapMode = captureViewState ? normalizeDensityMapMode(captureViewState.densityMap) : densityMapState
  const hasVtData = useMemo(() => hasVtHeatmapData(scene, metrics, cellPackStore), [scene, metrics, cellPackStore])
  const hasDriveData = useMemo(() => hasDriveHeatmapData(scene, metrics, cellPackStore), [scene, metrics, cellPackStore])
  const hasPowerData = useMemo(() => hasPowerHeatmapData(metrics), [metrics])
  const hasPpaAreaDelta = useMemo(() => hasPpaDeltaHeatmapData(ppaContext, 'ppa_area_delta'), [ppaContext])
  const hasPpaPowerDelta = useMemo(() => hasPpaDeltaHeatmapData(ppaContext, 'ppa_power_delta'), [ppaContext])
  const selectDensityMap = (next: DensityMapMode) => {
    const mode = normalizeDensityMapMode(next)
    if (mode !== 'off' && densityDeltaOn) onDensityDeltaChange?.(false)
    if (mode === 'routing_density' && !routingPackStore && routingPackSummary) {
      onRequestRoutingPack?.()
    }
    setDensityMap(mode)
  }
  useEffect(() => {
    if (!captureViewState) onDensityMapChange?.(densityMap)
  }, [captureViewState, densityMap, onDensityMapChange])
  const layers = useMemo(
    () => (captureViewState ? { ...DEFAULT_CANVAS_LAYERS, ...captureViewState.layers } : layersState),
    [captureViewState, layersState],
  )
  const [snapUm, setSnapUm] = useState(5)
  const [channelGapUm, setChannelGapUm] = useState('15')
  const setSelectedSet = onSelectedSetChange
  const [proposalTitle, setProposalTitle] = useState('')
  const [savingProp, setSavingProp] = useState(false)
  const [snapEnabled, setSnapEnabled] = useState(true)
  const [guides, setGuides] = useState<Guide[]>([])
  const [, setHistTick] = useState(0)
  const histRef = useRef({ undo: [] as Map<string, MacroOverride>[], redo: [] as Map<string, MacroOverride>[], prev: overrides, applying: false, inDrag: false, dragPushed: false })

  // EDA Ruler & Chop state
  const [rulerState, setRulerState] = useState<{ items: RulerItem[]; undo: RulerItem[][] }>({ items: [], undo: [] })
  const rulers = isOffscreenCapture ? (initialRulers ?? EMPTY_RULERS) : rulerState.items
  const rulersRef = useRef(rulers)
  rulersRef.current = rulers
  const rulerUndoCount = rulerState.undo.length
  const rulerSeqRef = useRef(1)
  const [rulerSubMode, setRulerSubMode] = useState<'measure' | 'chop'>('measure')
  const [rulerAutoChop, setRulerAutoChop] = useState(true)
  const [rulerChannelsOnly, setRulerChannelsOnly] = useState(false)
  const [rulerSnapOn, setRulerSnapOn] = useState(true)
  const [rulerManhattan, setRulerManhattan] = useState(false)
  const [rulerDraft, setRulerDraft] = useState<{ x1: number; y1: number; x2: number; y2: number; manhattan?: 'hv' | 'vh'; clickMode: boolean } | null>(null)
  const rulerGuideRef = useRef<RulerDragGuide>({ primaryAxis: null, unfolded: false })
  const rulerLastPtrRef = useRef<{ clientX: number; clientY: number } | null>(null)
  const [rulerSnapPreview, setRulerSnapPreview] = useState<RulerSnapResult | null>(null)
  const [chopHover, setChopHover] = useState<{ rulerId: string; x: number; y: number; t: number } | null>(null)
  const [chopBox, setChopBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)

  // STD Utilization ROI Probe tool state (supports controlled page state or standalone local fallback)
  const [localUtilProbes, setLocalUtilProbes] = useState<UtilProbeRegion[]>([])
  const [localSelectedUtilProbeId, setLocalSelectedUtilProbeId] = useState<string | null>(null)
  const utilProbes = controlledUtilProbes ?? localUtilProbes
  const utilProbesRef = useRef(utilProbes)
  utilProbesRef.current = utilProbes
  const selectedUtilProbeId = controlledSelectedUtilProbeId !== undefined ? controlledSelectedUtilProbeId : localSelectedUtilProbeId
  const setSelectedUtilProbeId = useCallback((id: string | null) => {
    if (onSelectUtilProbeProp) onSelectUtilProbeProp(id)
    else setLocalSelectedUtilProbeId(id)
  }, [onSelectUtilProbeProp])
  const commitUtilProbes = useCallback((updater: (prev: UtilProbeRegion[]) => UtilProbeRegion[]) => {
    const next = updater(utilProbesRef.current)
    if (onUtilProbesChange) onUtilProbesChange(next)
    else setLocalUtilProbes(next)
  }, [onUtilProbesChange])
  const utilProbeSeqRef = useRef(1)
  const utilDraftStore = useMemo(() => createUtilDraftStore(), [])

  const handleAddUtilProbe = useCallback((shape: UtilProbeShape, points: [number, number][]) => {
    if (points.length < 3) return
    const normPts = isRectilinearRoiPolygon(points) ? ensureCcwRoi(points) : points
    const cur = utilProbesRef.current
    const idx = Math.max(cur.length + 1, utilProbeSeqRef.current++)
    const id = `uprobe-${Date.now()}-${idx}`
    const created: UtilProbeRegion = {
      id,
      label: `ROI #${idx}`,
      shape: isPlainRectRoi(normPts) ? 'rect' : shape,
      points: normPts,
      color: pickUtilProbeColor(cur),
      visible: true,
      source: 'user',
    }
    commitUtilProbes(prev => [...prev, created])
    setSelectedUtilProbeId(id)
  }, [commitUtilProbes, setSelectedUtilProbeId])

  const handleUpdateUtilProbePoints = useCallback((probeId: string, points: [number, number][]) => {
    const normPts = isRectilinearRoiPolygon(points) ? ensureCcwRoi(points) : points
    const nextShape: UtilProbeShape = isPlainRectRoi(normPts) ? 'rect' : 'polygon'
    commitUtilProbes(prev => prev.map(p => (p.id === probeId ? { ...p, shape: nextShape, points: normPts } : p)))
  }, [commitUtilProbes])

  const handleDeleteUtilProbe = useCallback((probeId: string) => {
    commitUtilProbes(prev => prev.filter(p => p.id !== probeId))
    if (selectedUtilProbeId === probeId) setSelectedUtilProbeId(null)
  }, [commitUtilProbes, selectedUtilProbeId, setSelectedUtilProbeId])

  const handleClearUtilProbes = useCallback(() => {
    commitUtilProbes(() => [])
    setSelectedUtilProbeId(null)
  }, [commitUtilProbes, setSelectedUtilProbeId])

  const makeRulerId = () => `r-${rulerSeqRef.current++}`

  function commitRulers(updater: (prev: RulerItem[]) => RulerItem[]) {
    setRulerState(state => {
      const next = updater(state.items)
      if (next === state.items) return state
      return { items: next, undo: [...state.undo.slice(-29), state.items] }
    })
  }

  function undoRulers() {
    setRulerState(state => {
      if (!state.undo.length) return state
      return { items: state.undo[state.undo.length - 1], undo: state.undo.slice(0, -1) }
    })
  }

  const [captureContinuous, setCaptureContinuous] = useState(false)
  const [captureToast, setCaptureToast] = useState<CaptureFeedbackToast | null>(null)
  const [captureFlashRect, setCaptureFlashRect] = useState<CaptureFlashRect | null>(null)
  const captureToastTimerRef = useRef<number | null>(null)
  const captureToastHoveredRef = useRef(false)
  const captureToastDurationRef = useRef(3800)
  const captureFlashTimerRef = useRef<number | null>(null)

  const dismissCaptureToast = useCallback(() => {
    if (captureToastTimerRef.current !== null) {
      window.clearTimeout(captureToastTimerRef.current)
      captureToastTimerRef.current = null
    }
    setCaptureToast(null)
  }, [])

  const scheduleCaptureToastDismiss = useCallback((durationMs: number) => {
    if (captureToastTimerRef.current !== null) {
      window.clearTimeout(captureToastTimerRef.current)
      captureToastTimerRef.current = null
    }
    captureToastDurationRef.current = durationMs
    if (captureToastHoveredRef.current) return
    captureToastTimerRef.current = window.setTimeout(() => {
      captureToastTimerRef.current = null
      setCaptureToast(null)
    }, durationMs)
  }, [])

  const handleCaptureToastHoverChange = useCallback((hovered: boolean) => {
    captureToastHoveredRef.current = hovered
    if (hovered) {
      if (captureToastTimerRef.current !== null) {
        window.clearTimeout(captureToastTimerRef.current)
        captureToastTimerRef.current = null
      }
    } else {
      scheduleCaptureToastDismiss(Math.min(2600, captureToastDurationRef.current))
    }
  }, [scheduleCaptureToastDismiss])

  useEffect(() => () => {
    if (captureToastTimerRef.current !== null) window.clearTimeout(captureToastTimerRef.current)
    if (captureFlashTimerRef.current !== null) window.clearTimeout(captureFlashTimerRef.current)
  }, [])

  useEffect(() => {
    setCanvasDrag(null)
    if (tool !== 'ruler') {
      setRulerDraft(null)
      setChopBox(null)
      setChopHover(null)
      setRulerSnapPreview(null)
      rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      rulerLastPtrRef.current = null
    } else {
      setHoveredName('')
      setHoveredPinId(null)
    }
    if (tool !== 'util') {
      utilDraftStore.clearLiveDrafts()
    } else {
      setHoveredName('')
      setHoveredPinId(null)
    }
    if (tool === 'capture') {
      setHoveredName('')
      setHoveredPinId(null)
    }
  }, [tool, utilDraftStore])

  const suppressViewSyncRef = useRef(false)
  const applyGenRef = useRef(0)
  const viewSyncTimerRef = useRef<number | null>(null)
  const onViewStateChangeRef = useRef(onViewStateChange)
  onViewStateChangeRef.current = onViewStateChange
  const onCameraChangeRef = useRef(onCameraChange)
  onCameraChangeRef.current = onCameraChange
  const suppressCameraBroadcastRef = useRef(false)

  const currentViewStateRef = useRef<CanvasViewState>({
    layers,
    densityMap,
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    cellOpacity,
    cellBlurStrength,
    cellLabelMode,
    groupPillOffsets,
    groupFlowArcOffsets,
  })
  currentViewStateRef.current = {
    layers,
    densityMap,
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    cellOpacity,
    cellBlurStrength,
    cellLabelMode,
    groupPillOffsets,
    groupFlowArcOffsets,
  }

  function releaseViewSyncSuppression(gen: number) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (applyGenRef.current === gen) {
          suppressViewSyncRef.current = false
        }
      })
    })
  }

  function emitViewStateNow(state: CanvasViewState) {
    if (viewSyncTimerRef.current !== null) {
      window.clearTimeout(viewSyncTimerRef.current)
      viewSyncTimerRef.current = null
    }
    if (suppressViewSyncRef.current) return
    onViewStateChangeRef.current?.({
      ...state,
      layers: { ...state.layers },
      groupPillOffsets: normalizeOffsetMap(state.groupPillOffsets),
      groupFlowArcOffsets: normalizeOffsetMap(state.groupFlowArcOffsets),
    })
  }

  useEffect(() => {
    if (isOffscreenCapture) return
    stopArrowPan()
    if (viewSyncTimerRef.current !== null) {
      window.clearTimeout(viewSyncTimerRef.current)
      viewSyncTimerRef.current = null
    }
    const gen = ++applyGenRef.current
    suppressViewSyncRef.current = true
    currentViewStateRef.current = {
      ...currentViewStateRef.current,
      densityMap: 'off',
      zoom: 1,
      panX: 0,
      panY: 0,
      groupPillOffsets: {},
      groupFlowArcOffsets: {},
    }
    flowDragCleanupRef.current?.()
    suppressCameraBroadcastRef.current = true
    setView({ zoom: 1, panX: 0, panY: 0 })
    setDensityMap('off')
    setHoveredName('')
    setHoveredModule('')
    setGroupPillOffsets({})
    setGroupFlowArcOffsets({})
    setHoveredFlowSegId('')
    setDraggingFlowId('')
    setSelectedSet(new Set())
    setRulerState({ items: [], undo: [] })
    setRulerDraft(null)
    setChopBox(null)
    setChopHover(null)
    setRulerSnapPreview(null)
    rulerGuideRef.current = { primaryAxis: null, unfolded: false }
    rulerLastPtrRef.current = null
    histRef.current = { undo: [], redo: [], prev: overrides, applying: false, inDrag: false, dragPushed: false }
    setHistTick(t => t + 1)
    releaseViewSyncSuppression(gen)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- history restarts with the scene only
  }, [scene.design_name, scene.fp_ver])

  // Sync discrete layer/display edits immediately; debounce high-frequency pan/zoom/drag offsets to avoid full-page re-renders per frame
  useEffect(() => {
    if (isOffscreenCapture || suppressViewSyncRef.current) return
    onViewStateChangeRef.current?.(currentViewStateRef.current)
  }, [isOffscreenCapture, layers, densityMap, cellLabelMode])

  useEffect(() => {
    if (isOffscreenCapture || suppressViewSyncRef.current) return
    if (viewSyncTimerRef.current !== null) window.clearTimeout(viewSyncTimerRef.current)
    viewSyncTimerRef.current = window.setTimeout(() => {
      viewSyncTimerRef.current = null
      if (!suppressViewSyncRef.current) {
        onViewStateChangeRef.current?.(currentViewStateRef.current)
      }
    }, 160)
    return () => {
      if (viewSyncTimerRef.current !== null) {
        window.clearTimeout(viewSyncTimerRef.current)
        viewSyncTimerRef.current = null
      }
    }
  }, [isOffscreenCapture, view.zoom, view.panX, view.panY, groupPillOffsets, groupFlowArcOffsets])

  useEffect(() => {
    if (hoveredModule && !moduleLayers.some(l => moduleLayerFocusKey(l) === hoveredModule || l.path === hoveredModule)) {
      setHoveredModule('')
    }
  }, [hoveredModule, moduleLayers])

  // Placement history: one entry per discrete edit, one per macro drag (inspector edits included).
  useEffect(() => {
    const h = histRef.current
    if (h.prev === overrides) return
    if (h.applying) {
      h.applying = false
    } else if (!h.inDrag || !h.dragPushed) {
      h.undo.push(h.prev)
      if (h.undo.length > 100) h.undo.shift()
      h.redo = []
      if (h.inDrag) h.dragPushed = true
      setHistTick(t => t + 1)
    }
    h.prev = overrides
  }, [overrides])

  // The stage fills the remaining viewport height; tool sub-toolbars float over the stage top so
  // switching tools never resizes the stage or shifts/zooms the floorplan camera.
  const hasBottomDock = Boolean(bottomDock)
  const hasStageSubbar = !isOffscreenCapture && (tool === 'sandbox' || tool === 'ruler' || tool === 'util' || tool === 'capture')
  useLayoutEffect(() => {
    if (isOffscreenCapture || isFullscreen || fillContainer) return
    function measure() {
      const el = stageRef.current
      if (!el) return
      const top = el.getBoundingClientRect().top + scrollOffset(el)
      const dockReserve = hasBottomDock ? 276 : 0
      const nextH = Math.max(hasBottomDock ? 340 : 480, Math.round(window.innerHeight - top - 58 - dockReserve))
      setStageHeight(prev => (prev === nextH ? prev : nextH))
      const nextW = Math.round(el.clientWidth || el.getBoundingClientRect().width)
      if (nextW > 0) {
        setStageSize(prev => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }))
      }
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [isOffscreenCapture, isFullscreen, fillContainer, hasBottomDock])

  useLayoutEffect(() => {
    if (!hasStageSubbar) {
      setSubbarHeight(0)
      return
    }
    const el = subbarRef.current
    if (!el) return
    const sync = () => {
      const nextH = Math.round(el.getBoundingClientRect().height)
      setSubbarHeight(prev => (prev === nextH ? prev : nextH))
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasStageSubbar, tool])

  useEffect(() => {
    if (isOffscreenCapture) return
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(entries => {
      const r = entries[0]?.contentRect
      if (!r) return
      const nextW = Math.round(r.width)
      const nextH = Math.round(r.height)
      if (nextW > 0 && nextH > 0) {
        setStageSize(prev => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }))
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [isOffscreenCapture])

  const dragRef = useRef<DragState | null>(null)
  const suppressContextMenuUntilRef = useRef(0)
  function setCanvasDrag(next: DragState | null) {
    dragRef.current = next
    stageRef.current?.classList.toggle('is-canvas-dragging', next !== null)
    stageRef.current?.classList.toggle('is-zoom-boxing', next?.kind === 'zoom-box')
    stageRef.current?.classList.toggle('is-macro-dragging', next?.kind === 'macro')
  }

  const [x0, y0, x1, y1] = scene.die_bbox
  const dw = Math.max(x1 - x0, 10)
  const dh = Math.max(y1 - y0, 10)

  useEffect(() => {
    if (isOffscreenCapture) return
    if (suppressCameraBroadcastRef.current) {
      suppressCameraBroadcastRef.current = false
      return
    }
    onCameraChangeRef.current?.({
      zoom: view.zoom,
      panX: view.panX,
      panY: view.panY,
      dieW: dw,
      dieH: dh,
    })
  }, [isOffscreenCapture, view.zoom, view.panX, view.panY, dw, dh])
  const pad = Math.max(dw, dh) * 0.07
  const fitW = dw + pad * 2
  const fitH = dh + pad * 2
  const aspect = stageSize.w / Math.max(stageSize.h, 1)
  const baseW = fitW / fitH > aspect ? fitW : fitH * aspect
  const baseH = baseW / aspect
  /** Dynamic zoom ceiling allowing inspection all the way down to ~0.01 µm (10 nm) viewport span even on huge dies. */
  const effectiveMaxZoom = Math.min(MAX_ZOOM_ABS, Math.max(MAX_ZOOM, Math.ceil(Math.max(baseW, baseH) / 0.01)))
  const centerX = (x0 + x1) / 2
  const centerY = -(y0 + y1) / 2
  const vbW = baseW / view.zoom
  const vbH = baseH / view.zoom
  const vbX = centerX - vbW / 2 + view.panX
  const vbY = centerY - vbH / 2 + view.panY
  /** µm per screen pixel at the current zoom. */
  const k = vbW / Math.max(stageSize.w, 1)
  panMetricRef.current = { k, w: stageSize.w, h: stageSize.h }
  const lod = getLodTier(view.zoom)
  const px = (n: number) => n * k
  const screen = (x: number, y: number) => `translate(${x} ${y}) scale(${k})`

  const sandbox = useMemo(() => evaluateSandboxState(scene, overrides), [scene, overrides])

  const localStdUtilContext = useMemo(() => {
    if (controlledStdUtilContext !== undefined) return null
    if (tool !== 'util' && utilProbes.length === 0) return null
    void cellCovRev
    return buildStdUtilContext({
      scene,
      cellPackStore,
      effectiveMacros: sandbox.effectiveMacros,
      effectiveBlockages: effectiveBlockagesRes.active,
    })
  }, [controlledStdUtilContext, tool, utilProbes.length, cellCovRev, scene, cellPackStore, sandbox.effectiveMacros, effectiveBlockagesRes.active])

  const effectiveStdUtilContext = controlledStdUtilContext !== undefined ? controlledStdUtilContext : localStdUtilContext

  useEffect(() => {
    if (controlledStdUtilContext !== undefined || !cellPackStore || !localStdUtilContext?.missingCoverageNodeIds.length) return
    cellPackStore.ensureCoverage(localStdUtilContext.missingCoverageNodeIds, scheduleCellCovRev)
  }, [controlledStdUtilContext, cellPackStore, localStdUtilContext, scheduleCellCovRev])

  const localUtilProbeResults = useMemo(() => {
    if (controlledUtilProbeResults !== undefined) return null
    const map = new Map<string, RegionStdUtilResult>()
    if (!effectiveStdUtilContext || !utilProbes.length) return map
    for (const p of utilProbes) {
      map.set(p.id, computeRegionStdUtilization(effectiveStdUtilContext, [p.points], { cellPackStore, topN: 5 }))
    }
    return map
  }, [controlledUtilProbeResults, effectiveStdUtilContext, utilProbes, cellPackStore])

  const effectiveUtilProbeResults = controlledUtilProbeResults ?? localUtilProbeResults ?? new Map<string, RegionStdUtilResult>()

  const [ptExactCellHits, setPtExactCellHits] = useState<Map<string, ResolvedCellNameEntry> | null>(null)
  const cellPickReqRef = useRef(0)

  // Clear imported PrimeTime paths when switching to a different design block; keep them across
  // PnR steps of the same block so paths re-resolve automatically onto each step's placement.
  useEffect(() => {
    setPtPaths([])
    setHiddenPtPathIds(new Set())
    setSelectedPtPathId('')
    setHoveredPtPathId('')
    setExpandedPtStagesId('')
    setPtPanelOpen(false)
    setPtExactCellHits(null)
  }, [scene.design_name])

  // On-demand browser lookup for exact std-cell / FF / LAT coordinates of imported PrimeTime paths
  useEffect(() => {
    if (isOffscreenCapture || !cellNamePackStore || ptPaths.length === 0) {
      setPtExactCellHits(null)
      return
    }
    const ctrl = new AbortController()
    const candidates = extractPtLookupCandidates(ptPaths)
    void cellNamePackStore
      .lookupExactBatch(candidates, ctrl.signal)
      .then(hits => {
        if (!ctrl.signal.aborted) setPtExactCellHits(hits)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setPtExactCellHits(null)
      })
    return () => ctrl.abort()
  }, [isOffscreenCapture, cellNamePackStore, ptPaths])

  const resolvedPtPaths = useMemo(
    () => (
      isOffscreenCapture || ptPaths.length === 0
        ? []
        : resolvePtTimingPaths(ptPaths, scene, sandbox.effectiveMacros, cellPackStore, ctsPackStore, ptExactCellHits)
    ),
    [isOffscreenCapture, ptPaths, scene, sandbox.effectiveMacros, cellPackStore, ctsPackStore, ptExactCellHits],
  )
  const visiblePtPaths = useMemo(
    () => resolvedPtPaths.filter(rp => rp.resolved && !hiddenPtPathIds.has(rp.path.id)),
    [resolvedPtPaths, hiddenPtPathIds],
  )
  const ptResolvedCount = useMemo(
    () => resolvedPtPaths.filter(rp => rp.resolved).length,
    [resolvedPtPaths],
  )
  const ptViolatedCount = useMemo(
    () => resolvedPtPaths.filter(rp => rp.path.status === 'VIOLATED').length,
    [resolvedPtPaths],
  )

  function handleApplyPtPaths(incoming: PtTimingPath[], mode: 'replace' | 'append') {
    if (!incoming.length) return
    setPtPaths(prev => {
      if (mode === 'append' && prev.length > 0) {
        const merged = [...prev, ...incoming]
        return merged.map((p, idx) => ({ ...p, index: idx }))
      }
      return incoming.map((p, idx) => ({ ...p, index: idx }))
    })
    if (mode === 'replace') {
      setHiddenPtPathIds(new Set())
      setSelectedPtPathId('')
      setExpandedPtStagesId('')
    }
    setPtPanelOpen(true)
    setFrontLegend('pt')
  }

  function clearAllPtPaths() {
    setPtPaths([])
    setHiddenPtPathIds(new Set())
    setSelectedPtPathId('')
    setHoveredPtPathId('')
    setExpandedPtStagesId('')
    setPtPanelOpen(false)
  }

  function removePtPath(id: string) {
    setPtPaths(prev => prev.filter(p => p.id !== id).map((p, idx) => ({ ...p, index: idx })))
    setHiddenPtPathIds(prev => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    if (selectedPtPathId === id) setSelectedPtPathId('')
    if (hoveredPtPathId === id) setHoveredPtPathId('')
    if (expandedPtStagesId === id) setExpandedPtStagesId('')
  }

  function togglePtPathVisibility(id: string) {
    setHiddenPtPathIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function fitPtPaths(targets: ResolvedPtTimingPath[]) {
    const xs: number[] = []
    const ys: number[] = []
    for (const rp of targets) {
      if (!rp.resolved || rp.start.x === null || rp.start.y === null || rp.end.x === null || rp.end.y === null) continue
      if (ptShowWaypoints && rp.waypoints.length >= 2) {
        for (const wp of rp.waypoints) {
          xs.push(wp.x)
          ys.push(wp.y)
        }
      } else {
        xs.push(rp.start.x, rp.end.x)
        ys.push(rp.start.y, rp.end.y)
      }
    }
    if (!xs.length) return
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    const spanX = Math.max(maxX - minX, Math.min(dw, dh) * 0.08)
    const spanY = Math.max(maxY - minY, Math.min(dw, dh) * 0.08)
    const padX = Math.max(24, spanX * 0.3)
    const padY = Math.max(24, spanY * 0.3)
    const targetW = spanX + padX * 2
    const targetH = spanY + padY * 2
    const nextZoom = Math.min(Math.min(MAX_ZOOM, 12), Math.max(1, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (minX + maxX) * 0.5
    const midY = (minY + maxY) * 0.5
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }

  function focusPtCoord(xUm: number, yUm: number) {
    setView(prev => ({
      zoom: Math.max(prev.zoom, 2.2),
      panX: xUm - centerX,
      panY: -yUm - centerY,
    }))
  }
  const allCellNodeIds = useMemo(
    () => (cellPackStore ? Array.from(cellPackStore.coverageMetaByNode.keys()) : []),
    [cellPackStore],
  )
  const compareAllCellNodeIds = useMemo(
    () => (compareCellPackStore ? Array.from(compareCellPackStore.coverageMetaByNode.keys()) : []),
    [compareCellPackStore],
  )
  const [compareCellPackRev, setCompareCellPackRev] = useState(0)
  useEffect(() => {
    if (!cellPackStore) return
    if (
      cellPackStore.hasVtRaster
      && (densityMap === 'vt_ratio' || densityMap === 'cell_fc' || densityMap === 'drive_strength' || densityDeltaOn)
    ) {
      cellPackStore.ensureVtRaster(scheduleCellCovRev)
    }
    if (
      cellPackStore.hasDriveRaster
      && (densityMap === 'drive_strength' || densityMap === 'cell_fc' || densityDeltaOn)
    ) {
      cellPackStore.ensureDriveRaster(scheduleCellCovRev)
    }
    if (!allCellNodeIds.length) return
    if (densityMap !== 'off' || densityDeltaOn) {
      cellPackStore.ensureCoverage(allCellNodeIds, scheduleCellCovRev)
    }
  }, [cellPackStore, allCellNodeIds, densityMap, densityDeltaOn, scheduleCellCovRev])
  useEffect(() => {
    if (!compareCellPackStore) return
    if (compareCellPackStore.hasVtRaster && densityDeltaOn) {
      compareCellPackStore.ensureVtRaster(() => setCompareCellPackRev(v => v + 1))
    }
    if (compareCellPackStore.hasDriveRaster && (densityDeltaOn || (densityMap === 'drive_strength' && driveFocusBucket === 'delta'))) {
      compareCellPackStore.ensureDriveRaster(() => setCompareCellPackRev(v => v + 1))
    }
    if (!compareAllCellNodeIds.length || !densityDeltaOn) return
    compareCellPackStore.ensureCoverage(compareAllCellNodeIds, () => setCompareCellPackRev(v => v + 1))
  }, [compareCellPackStore, compareAllCellNodeIds, densityDeltaOn, densityMap, driveFocusBucket])

  const densityDeltaResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || !densityDeltaOn || !compareScene) return null
    void cellCovRev
    return computeDensityDeltaMap(
      scene,
      cellPackStore,
      allCellNodeIds,
      compareScene,
      compareCellPackStore,
      compareAllCellNodeIds,
    )
  }, [ctsPackStore, ctsView?.enabled, densityDeltaOn, compareScene, scene, cellPackStore, allCellNodeIds, cellCovRev, compareCellPackStore, compareAllCellNodeIds, compareCellPackRev])

  const densityMapResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || densityMap === 'off' || densityMap === 'routing_density') return null
    void cellCovRev
    return computeDensityMap(
      densityMap,
      scene,
      cellPackStore,
      allCellNodeIds,
      metrics,
      vtFilterMode,
      effectiveTargetLvtPct,
      vtSplitLlp,
      vtFocusClass,
      driveFocusBucket,
      driveMinPct,
      ppaContext,
      driveRelativeScale,
      driveExcludeClock,
      compareScene,
      compareCellPackStore,
    )
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, scene, cellPackStore, allCellNodeIds, cellCovRev, metrics, vtFilterMode, effectiveTargetLvtPct, vtSplitLlp, vtFocusClass, driveFocusBucket, driveMinPct, ppaContext, driveRelativeScale, driveExcludeClock, compareScene, compareCellPackStore, compareCellPackRev])
  useEffect(() => {
    hoveredDriveBinRef.current = -1
    setHoveredDrive(null)
  }, [densityMapResult])
  const vtLegendSpec = useMemo(
    () => (
      densityMapResult?.vtBreakdown
        ? buildVtLegendSpec(
            densityMapResult.vtBreakdown.targetLvtPct,
            densityMapResult.vtBreakdown.splitLlp,
            densityMapResult.vtBreakdown.focusClass,
            densityMapResult.vtBreakdown.hiLvtPct,
          )
        : null
    ),
    [
      densityMapResult?.vtBreakdown?.targetLvtPct,
      densityMapResult?.vtBreakdown?.splitLlp,
      densityMapResult?.vtBreakdown?.focusClass,
      densityMapResult?.vtBreakdown?.hiLvtPct,
    ],
  )

  useEffect(() => {
    if (densityMap !== 'routing_density') return
    if (!routingPackStore) {
      if (routingPackSummary) onRequestRoutingPack?.()
      return
    }
    routingPackStore.ensureLayer(routingLayerId, () => {
      setRoutingLayerRev(v => v + 1)
    })
  }, [densityMap, routingPackStore, routingPackSummary, onRequestRoutingPack, routingLayerId])

  const routingHeatmapResult = useMemo(() => {
    void routingLayerRev
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || densityMap !== 'routing_density' || !routingPackStore) {
      lastRoutingHeatmapRef.current = null
      return null
    }
    const rendered = routingPackStore.renderLayerHeatmap(routingLayerId, routingMinPct)
    if (rendered) {
      lastRoutingHeatmapRef.current = { store: routingPackStore, result: rendered }
      return rendered
    }
    // Keep previous layer bitmap visible for the ~2-10ms while a newly clicked metal layer decodes on demand.
    const prev = lastRoutingHeatmapRef.current
    return prev && prev.store === routingPackStore ? prev.result : null
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, routingPackStore, routingLayerId, routingMinPct, routingLayerRev])
  const isCtsEnabled = Boolean(ctsPackStore && ctsView?.enabled)
  const activeFocusBist = !isCtsEnabled && colorBy === 'bist' ? (hoveredBistGroup || selectedBistGroup) : ''

  useEffect(() => {
    if (colorBy !== 'bist' || isCtsEnabled) setHoveredBistGroup('')
  }, [colorBy, isCtsEnabled])

  const bistColorMap = useMemo(() => {
    const m = new Map<string, string>()
    sandbox.liveBist.forEach((b, idx) => m.set(b.bist_group, BIST_PALETTE[idx % BIST_PALETTE.length]))
    return m
  }, [sandbox.liveBist])

  const regionByPath = useMemo(() => new Map(scene.module_regions.map(mr => [mr.hier_path, mr])), [scene.module_regions])
  const preparedCache = useMemo(() => new Map<string, PreparedModuleRegion>(), [scene.module_regions, scene.die_bbox])

  // BIST group visual aggregation: SRAM memories + controller std-cells + controller macros + area-weighted centroid
  const { bistVisualGroups, bistControllerMacroMap } = useMemo(
    () => computeBistVisualGroups({
      isCtsEnabled,
      colorBy,
      liveBist: sandbox.liveBist,
      effectiveMacros: sandbox.effectiveMacros,
      bistColorMap,
      cellPackStore,
      moduleRegions: scene.module_regions,
    }),
    [isCtsEnabled, colorBy, sandbox.liveBist, sandbox.effectiveMacros, bistColorMap, cellPackStore, scene.module_regions],
  )

  const selectedModulesRef = useRef<string[]>(selectedModules)
  selectedModulesRef.current = selectedModules
  const selectedModuleSet = useMemo(() => new Set(selectedModules), [selectedModules])

  const moduleShapes = useMemo(() => {
    if (cellPackStore) return []
    const painted = moduleLayers.flatMap(layer => {
      const mr = regionByPath.get(layer.path)
      if (!mr) return []
      let prepared = preparedCache.get(layer.path)
      if (!prepared) {
        prepared = prepareModuleRegion(mr, scene.die_bbox)
        preparedCache.set(layer.path, prepared)
      }
      const contour = lod === 'coarse' ? prepared.coarse : prepared.fine
      return [{ layer, mr, prepared, contour }]
    })
    if (!selectedModules.length) return painted
    const paintedPaths = new Set(moduleLayers.map(l => l.path))
    const selColor = isDarkTheme ? '#38bdf8' : '#2563eb'
    const extras = selectedModules.flatMap(path => {
      if (paintedPaths.has(path)) return []
      const mr = regionByPath.get(path)
      if (!mr) return []
      let prepared = preparedCache.get(path)
      if (!prepared) {
        prepared = prepareModuleRegion(mr, scene.die_bbox)
        preparedCache.set(path, prepared)
      }
      const contour = lod === 'coarse' ? prepared.coarse : prepared.fine
      return [{ layer: { path, color: selColor }, mr, prepared, contour }]
    })
    return extras.length ? [...painted, ...extras] : painted
  }, [cellPackStore, moduleLayers, selectedModules, isDarkTheme, regionByPath, preparedCache, scene.die_bbox, lod])

  const bistModuleShapes = useMemo(() => {
    if (cellPackStore || !bistVisualGroups.length) return []
    const usedPaths = new Set(moduleLayers.map(l => l.path))
    const out: Array<{ layer: ModuleLayer; mr: (typeof scene.module_regions)[number]; prepared: PreparedModuleRegion; contour: PreparedModuleRegion['coarse'] }> = []
    for (const bg of bistVisualGroups) {
      if (activeFocusBist && activeFocusBist !== bg.bist.bist_group) continue
      for (const mr of bg.ctrlRegions) {
        if (usedPaths.has(mr.hier_path)) continue
        usedPaths.add(mr.hier_path)
        let prepared = preparedCache.get(mr.hier_path)
        if (!prepared) {
          prepared = prepareModuleRegion(mr, scene.die_bbox)
          preparedCache.set(mr.hier_path, prepared)
        }
        const contour = lod === 'coarse' ? prepared.coarse : prepared.fine
        out.push({
          layer: { path: mr.hier_path, color: bg.color, groupId: bg.key, groupName: bg.bist.bist_group },
          mr,
          prepared,
          contour,
        })
      }
    }
    return out
  }, [cellPackStore, bistVisualGroups, moduleLayers, activeFocusBist, preparedCache, scene.die_bbox, lod])

  const allLegacyShapes = useMemo(
    () => (bistModuleShapes.length > 0 ? [...moduleShapes, ...bistModuleShapes] : moduleShapes),
    [moduleShapes, bistModuleShapes],
  )

  const activeFocusModule = hoveredModule || selectedModule

  // Map each Hard Macro to its active highlight layer (exact Macro/Memory match beats parent hierarchy prefix)
  const macroModuleMap = useMemo(() => {
    const out = new Map<string, ModuleLayer>()
    if (!moduleLayers.length || !sandbox.effectiveMacros.length) return out
    const sep = cellPackStore?.index.hier_separator || '/'
    const exactByInst = new Map<string, ModuleLayer>()
    const prefixLayers: ModuleLayer[] = []
    for (const layer of moduleLayers) {
      if (layer.isPin || layer.path.toLowerCase().startsWith('pin:')) continue
      exactByInst.set(layer.path, layer)
      if (!layer.isMacro) prefixLayers.push(layer)
    }
    prefixLayers.sort((a, b) => b.path.length - a.path.length)
    for (const m of sandbox.effectiveMacros) {
      const exact = exactByInst.get(m.inst_name)
      if (exact) {
        out.set(m.inst_name, exact)
        continue
      }
      for (const layer of prefixLayers) {
        if (m.inst_name.startsWith(layer.path + sep)) {
          out.set(m.inst_name, layer)
          break
        }
      }
    }
    return out
  }, [moduleLayers, sandbox.effectiveMacros, cellPackStore])

  // Merge all grouped std-cell layers + active selected-module previews + BIST controller std-cells into ONE WebGL2 pass per group
  const cellHighlightLayers: CellHighlightLayer[] = useMemo(() => {
    if (!cellPackStore) return []
    const order: string[] = []
    const grouped = new Map<string, { path: string; color: string; focused: boolean; dimmed?: boolean; selected?: boolean; selectionPreview?: boolean; outlineOnly: boolean; nodeSet: Set<number>; deepPaths: Set<string> }>()
    const paintedModulePaths = new Set<string>()
    for (const layer of moduleLayers) {
      if (layer.isMacro || layer.isPin || layer.path.toLowerCase().startsWith('pin:')) continue
      paintedModulePaths.add(layer.path)
      const nodeIds = cellPackStore.descendantIdsForPath(layer.path)
      const isDeep = !nodeIds.length && Boolean(cellNamePackStore)
      if (!nodeIds.length && !isDeep) continue
      const fKey = moduleLayerFocusKey(layer)
      const focused = fKey === activeFocusModule || layer.path === activeFocusModule
      const isSelectedMod = selectedModuleSet.has(layer.path)
      const outlineOnly = layer.fillStyle === 'outline'
      let entry = grouped.get(fKey)
      if (!entry) {
        entry = { path: fKey, color: layer.color, focused, dimmed: Boolean(activeFocusBist), selected: isSelectedMod, outlineOnly, nodeSet: new Set<number>(), deepPaths: new Set<string>() }
        grouped.set(fKey, entry)
        order.push(fKey)
      } else {
        if (focused) entry.focused = true
        if (isSelectedMod) entry.selected = true
        if (!outlineOnly) entry.outlineOnly = false
      }
      if (isDeep) {
        entry.deepPaths.add(layer.path)
      } else {
        for (let i = 0; i < nodeIds.length; i++) {
          entry.nodeSet.add(nodeIds[i])
        }
      }
    }
    if (selectedModules.length > 0) {
      const unpaintedSelected = selectedModules.filter(path => !paintedModulePaths.has(path))
      const selColor = isDarkTheme ? '#38bdf8' : '#2563eb'
      if (unpaintedSelected.length > 0 && unpaintedSelected.length <= 16) {
        const multiVisible = order.length + unpaintedSelected.length > 1
        for (const path of unpaintedSelected) {
          const nodeIds = cellPackStore.descendantIdsForPath(path)
          const isDeep = !nodeIds.length && Boolean(cellNamePackStore)
          if (!nodeIds.length && !isDeep) continue
          const focused = path === activeFocusModule
          const dimmed = Boolean(activeFocusBist) || Boolean(multiVisible && activeFocusModule && !focused)
          grouped.set(path, {
            path,
            color: selColor,
            focused,
            dimmed,
            selected: true,
            selectionPreview: true,
            outlineOnly: false,
            nodeSet: new Set<number>(nodeIds),
            deepPaths: new Set<string>(isDeep ? [path] : []),
          })
          order.push(path)
        }
      } else if (unpaintedSelected.length > 16) {
        const selNodeSet = new Set<number>()
        const selDeepSet = new Set<string>()
        for (const path of unpaintedSelected) {
          const nodeIds = cellPackStore.descendantIdsForPath(path)
          if (nodeIds.length > 0) {
            for (let i = 0; i < nodeIds.length; i++) selNodeSet.add(nodeIds[i])
          } else if (cellNamePackStore) {
            selDeepSet.add(path)
          }
        }
        if (selNodeSet.size > 0 || selDeepSet.size > 0) {
          const previewKey = `__sel_preview__:${unpaintedSelected.join('|')}`
          grouped.set(previewKey, {
            path: previewKey,
            color: selColor,
            focused: false,
            dimmed: Boolean(activeFocusBist),
            selected: true,
            selectionPreview: true,
            outlineOnly: false,
            nodeSet: selNodeSet,
            deepPaths: selDeepSet,
          })
          order.push(previewKey)
        }
      }
    }
    if (order.length > 1 && activeFocusModule && !activeFocusBist) {
      for (const k of order) {
        const entry = grouped.get(k)
        if (entry && !entry.focused) entry.dimmed = true
      }
    }
    if (!isCtsEnabled && colorBy === 'bist' && bistVisualGroups.length > 0) {
      for (const bg of bistVisualGroups) {
        if (!bg.ctrlNodeIds.length) continue
        const focused = activeFocusBist === bg.bist.bist_group
        const dimmed = Boolean(activeFocusBist && !focused) || Boolean(activeFocusModule && moduleLayers.length > 0 && !activeFocusBist)
        grouped.set(bg.key, {
          path: bg.key,
          color: bg.color,
          focused,
          dimmed,
          outlineOnly: false,
          nodeSet: new Set(bg.ctrlNodeIds),
          deepPaths: new Set<string>(),
        })
        order.push(bg.key)
      }
    }
    return order.map(k => {
      const e = grouped.get(k)!
      const dp = e.deepPaths.size > 0 ? Array.from(e.deepPaths) : undefined
      return {
        path: e.path,
        color: e.color,
        focused: e.focused,
        dimmed: e.dimmed,
        ...(e.selected ? { selected: true } : {}),
        ...(e.selectionPreview ? { selectionPreview: true } : {}),
        ...(e.outlineOnly ? { outlineOnly: true } : {}),
        nodeIds: Array.from(e.nodeSet),
        ...(dp ? { deepPaths: dp } : {}),
      }
    })
  }, [cellPackStore, cellNamePackStore, moduleLayers, selectedModules, selectedModuleSet, isDarkTheme, activeFocusModule, isCtsEnabled, colorBy, bistVisualGroups, activeFocusBist])

  // Aggregate grouped instances + memories + boundary IO pin groups (+ selected module previews) into ONE clean legend & on-core label per item
  const cellLegendItems = useMemo(
    () => computeCellLegendItems({
      cellPackStore,
      cellNamePackStore,
      moduleLayers,
      selectedModules,
      selectionColor: isDarkTheme ? '#38bdf8' : '#2563eb',
      effectiveMacros: sandbox.effectiveMacros,
      pins: scene.pins,
      regionByPath,
    }),
    [cellPackStore, cellNamePackStore, cellPackRev, moduleLayers, selectedModules, isDarkTheme, sandbox.effectiveMacros, scene.pins, regionByPath],
  )

  // Highlight matched boundary IO pins for any `isPin` Data-path layers
  const pinHighlightMarkers = useMemo(() => {
    const pinLayers = moduleLayers.filter(l => l.isPin || l.path.toLowerCase().startsWith('pin:'))
    if (!pinLayers.length || !scene.pins.length) return [] as { x: number; y: number; color: string; dimmed: boolean }[]
    const out: { x: number; y: number; color: string; dimmed: boolean }[] = []
    const hasFocus = Boolean(activeFocusModule && cellLegendItems.some(it => it.key === activeFocusModule))
    for (const layer of pinLayers) {
      const fKey = moduleLayerFocusKey(layer)
      const dimmed = hasFocus && fKey !== activeFocusModule
      const matched = resolvePinPattern(layer.path, scene.pins)
      // Cap per-group markers cleanly while preserving spatial spread across the die edge
      const stride = matched.length > 64 ? Math.ceil(matched.length / 64) : 1
      for (let i = 0; i < matched.length; i += stride) {
        const p = matched[i]
        out.push({ x: p.x, y: p.y, color: layer.color, dimmed })
      }
    }
    return out
  }, [moduleLayers, scene.pins, activeFocusModule, cellLegendItems])

  // Physical detour / backtracking analysis for Mermaid DAG flowEdges
  const dataFlowDetourEdgeIds = useMemo(() => {
    if (!flowEdges || flowEdges.length < 2) return undefined
    return worstDetourEdgeIds(analyzeDataFlowPlacement(flowEdges, groupAnchorsOf(cellLegendItems)).detours)
  }, [flowEdges, cellLegendItems])

  // Ordered map of colored Data Chain groups (1, 2, 3 ...) shared by pills, arrows, and legend.
  // Diagram blocks branch and merge, so they get a number only when it stands in for the name.
  const isNumbered = !flowEdges?.length || cellLabelMode === 'number'
  const groupOrderByKey = useMemo(() => {
    const map = new Map<string, number>()
    if (!isNumbered) return map
    let idx = 0
    for (const it of cellLegendItems) {
      if ((it.layer.groupId || it.groupName) && it.anchor) {
        idx += 1
        map.set(it.key, idx)
      }
    }
    return map
  }, [cellLegendItems, isNumbered])

  const linkedKeys = useMemo(
    () => linkedGroupKeys(layers.datapaths && !isCtsEnabled && flowEdges || [], activeFocusModule),
    [layers.datapaths, isCtsEnabled, flowEdges, activeFocusModule],
  )

  // Direct-on-core centered labels for Instance groups AND BIST groups (collision-free slots + drag offsets)
  const cellLabelLayout = useMemo(
    () => computeCellLabelLayout({
      cellLegendItems,
      bistVisualGroups,
      isCtsEnabled,
      colorBy,
      cellLabelMode,
      k,
      vbX,
      vbY,
      stageSize,
      cellPackStore,
      groupOrderByKey,
      groupPillOffsets,
      activeFocusModule,
      linkedKeys,
      hoveredModule,
      selectedModule,
      activeFocusBist,
      hoveredBistGroup,
      selectedBistGroup,
    }),
    [
      cellLegendItems,
      bistVisualGroups,
      isCtsEnabled,
      colorBy,
      cellLabelMode,
      k,
      vbX,
      vbY,
      stageSize.w,
      stageSize.h,
      cellPackStore,
      groupOrderByKey,
      groupPillOffsets,
      activeFocusModule,
      linkedKeys,
      hoveredModule,
      selectedModule,
      activeFocusBist,
      hoveredBistGroup,
      selectedBistGroup,
    ],
  )

  // Ordered colored Data Chain group flow arrows (linear Group 1 -> 2 -> 3, or Mermaid DAG edges when present)
  const groupFlowOverlay = useMemo(
    () => computeGroupFlowOverlay({
      cellLegendItems,
      groupOrderByKey,
      ctsPackStore,
      ctsView,
      layersDatapaths: layers.datapaths,
      flowEdges,
      flowView,
      detourEdgeIds: dataFlowDetourEdgeIds,
      cellLabelLayout,
      groupPillOffsets,
      groupFlowArcOffsets,
      k,
      vbX,
      vbY,
      stageSize,
      activeFocusModule,
      linkedKeys,
      hoveredModule,
      hoveredFlowSegId,
      draggingFlowId,
    }),
    [
      cellLegendItems,
      groupOrderByKey,
      ctsPackStore,
      ctsView?.enabled,
      layers.datapaths,
      flowEdges,
      flowView,
      dataFlowDetourEdgeIds,
      cellLabelLayout,
      groupPillOffsets,
      groupFlowArcOffsets,
      k,
      vbX,
      vbY,
      stageSize.w,
      stageSize.h,
      activeFocusModule,
      linkedKeys,
      hoveredModule,
      hoveredFlowSegId,
      draggingFlowId,
    ],
  )

  const hasCustomFlowOffsets = useMemo(() => {
    const activePillKeys = new Set([
      ...cellLegendItems.map(it => it.key),
      ...bistVisualGroups.map(bg => bg.key),
    ])
    if (Object.keys(groupPillOffsets).some(key => activePillKeys.has(key))) return true
    const activeSegIds = new Set(groupFlowOverlay.segments.map(seg => seg.id))
    return Object.keys(groupFlowArcOffsets).some(id => activeSegIds.has(id))
  }, [cellLegendItems, bistVisualGroups, groupFlowOverlay.segments, groupPillOffsets, groupFlowArcOffsets])

  function resetAllFlowOffsets() {
    setGroupPillOffsets({})
    setGroupFlowArcOffsets({})
    const nextState: CanvasViewState = {
      ...currentViewStateRef.current,
      groupPillOffsets: {},
      groupFlowArcOffsets: {},
    }
    currentViewStateRef.current = nextState
    emitViewStateNow(nextState)
  }

  function syncFlowHoverAt(clientX: number, clientY: number) {
    if (flowDragRef.current) return
    const el = document.elementFromPoint(clientX, clientY)
    const pillKey = el?.closest<HTMLElement>('[data-pill-key]')?.dataset.pillKey || ''
    const segId = el?.closest<Element>('[data-flow-seg-id]')?.getAttribute('data-flow-seg-id') || ''
    if (pillKey.startsWith(BIST_PILL_PREFIX)) {
      setHoveredBistGroup(pillKey.slice(BIST_PILL_PREFIX.length))
      setHoveredModule('')
    } else {
      setHoveredBistGroup('')
      setHoveredModule(pillKey)
    }
    setHoveredFlowSegId(segId)
  }

  useLayoutEffect(() => {
    if (draggingFlowId) return
    const pending = pendingFlowHoverSyncRef.current
    if (!pending) return
    pendingFlowHoverSyncRef.current = null
    syncFlowHoverAt(pending.x, pending.y)
  }, [draggingFlowId])

  useEffect(() => () => {
    flowDragCleanupRef.current?.()
  }, [])

  function startFlowOffsetDrag(
    e: React.MouseEvent,
    opts: {
      kind: 'pill' | 'arc'
      id: string
      origDxUm: number
      origDyUm: number
      thresholdPx: number
      offsetKey: 'groupPillOffsets' | 'groupFlowArcOffsets'
      setOffsets: React.Dispatch<React.SetStateAction<Record<string, [number, number]>>>
      trackDragMoved: boolean
      prepareHover: () => void
    },
  ) {
    if (e.button !== 0 || tool !== 'inspect') return
    e.stopPropagation()
    e.preventDefault()
    flowDragCleanupRef.current?.()
    pendingFlowHoverSyncRef.current = null
    flowDragRef.current = { kind: opts.kind, id: opts.id }
    if (hoveredName) setHoveredName('')
    clearHoveredCell()
    opts.prepareHover()

    const startX = e.clientX
    const startY = e.clientY
    const kSnap = k
    let moved = false
    let finalOffset: [number, number] | null = null

    const onMove = (ev: globalThis.MouseEvent) => {
      const dxPx = ev.clientX - startX
      const dyPx = ev.clientY - startY
      if (!moved && Math.hypot(dxPx, dyPx) < opts.thresholdPx) return
      if (!moved) {
        moved = true
        if (opts.trackDragMoved) flowDragMovedRef.current = true
        setDraggingFlowId(opts.id)
      }
      const nextDx = round2(opts.origDxUm + dxPx * kSnap)
      const nextDy = round2(opts.origDyUm - dyPx * kSnap)
      if (!Number.isFinite(nextDx) || !Number.isFinite(nextDy)) return
      finalOffset = [nextDx, nextDy]
      const nextOffsets = { ...(currentViewStateRef.current[opts.offsetKey] || {}), [opts.id]: finalOffset }
      currentViewStateRef.current = { ...currentViewStateRef.current, [opts.offsetKey]: nextOffsets }
      opts.setOffsets(prev => ({
        ...prev,
        [opts.id]: finalOffset!,
      }))
    }
    const detach = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onBlur)
      if (flowDragCleanupRef.current === cleanup) flowDragCleanupRef.current = null
      flowDragRef.current = null
    }
    const cleanup = () => {
      detach()
      pendingFlowHoverSyncRef.current = null
      if (opts.trackDragMoved) flowDragMovedRef.current = false
    }
    const commitIfMoved = () => {
      if (moved && finalOffset) {
        const nextOffsets = { ...(currentViewStateRef.current[opts.offsetKey] || {}), [opts.id]: finalOffset }
        const nextState: CanvasViewState = { ...currentViewStateRef.current, [opts.offsetKey]: nextOffsets }
        currentViewStateRef.current = nextState
        emitViewStateNow(nextState)
        if (opts.trackDragMoved) {
          window.setTimeout(() => { flowDragMovedRef.current = false }, 0)
        }
      }
    }
    const onUp = (ev: globalThis.MouseEvent) => {
      detach()
      commitIfMoved()
      if (stageRef.current?.classList.contains('is-flow-dragging')) {
        pendingFlowHoverSyncRef.current = { x: ev.clientX, y: ev.clientY }
        setDraggingFlowId('')
      } else {
        setDraggingFlowId('')
        syncFlowHoverAt(ev.clientX, ev.clientY)
      }
    }
    const onBlur = () => {
      detach()
      pendingFlowHoverSyncRef.current = null
      commitIfMoved()
      if (opts.trackDragMoved) flowDragMovedRef.current = false
      setDraggingFlowId('')
      setHoveredModule('')
      setHoveredBistGroup('')
      setHoveredFlowSegId('')
      setHoveredName('')
    }
    flowDragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onBlur)
  }

  function startPillDrag(
    e: React.MouseEvent,
    item: { key: string; rawAx: number; rawAy: number; px: number; py: number; pillW: number; pillH: number },
  ) {
    const placedCx = item.px + item.pillW * 0.5
    const placedCy = item.py + item.pillH * 0.5
    startFlowOffsetDrag(e, {
      kind: 'pill',
      id: item.key,
      origDxUm: (placedCx - item.rawAx) * k,
      origDyUm: -(placedCy - item.rawAy) * k,
      thresholdPx: 4,
      offsetKey: 'groupPillOffsets',
      setOffsets: setGroupPillOffsets,
      trackDragMoved: true,
      prepareHover: () => {
        if (hoveredFlowSegId) setHoveredFlowSegId('')
        if (item.key.startsWith(BIST_PILL_PREFIX)) {
          const bName = item.key.slice(BIST_PILL_PREFIX.length)
          if (hoveredModule) setHoveredModule('')
          if (hoveredBistGroup !== bName) setHoveredBistGroup(bName)
        } else {
          if (hoveredBistGroup) setHoveredBistGroup('')
          if (hoveredModule !== item.key) setHoveredModule(item.key)
        }
      },
    })
  }

  function startArcDrag(
    e: React.MouseEvent,
    seg: { id: string; baseMx: number; baseMy: number; mx: number; my: number },
  ) {
    startFlowOffsetDrag(e, {
      kind: 'arc',
      id: seg.id,
      origDxUm: (seg.mx - seg.baseMx) * k,
      origDyUm: -(seg.my - seg.baseMy) * k,
      thresholdPx: 3,
      offsetKey: 'groupFlowArcOffsets',
      setOffsets: setGroupFlowArcOffsets,
      trackDragMoved: false,
      prepareHover: () => {
        if (hoveredModule) setHoveredModule('')
        if (hoveredFlowSegId !== seg.id) setHoveredFlowSegId(seg.id)
      },
    })
  }

  // Expose live high-DPI canvas snapshot capture (SVG + WebGL2 Cell/Pin/CTS/NetRoute + Hard Macro colors + labels)
  const captureFnRef = useRef<CanvasCaptureFn>(async () => null)
  captureFnRef.current = async opts => {
    await wakeGlIfHibernated()
    return captureFloorplanCanvasSnapshot({
      svg: svgRef.current,
      stage: stageRef.current,
      cellGlCanvas: cellGlCanvasRef.current,
      cellPaintCanvas: cellPaintCanvasRef.current,
      hasCellPaintOverlay: paintedCells.size > 0 || selectedCells.size > 0 || Boolean(highlightedCell),
      pmkCanvas: pmkCanvasRef.current,
      hasPmkOverlay: Boolean(pmkView?.enabled && pmkPackStore),
      pinGlCanvas: pinGlCanvasRef.current,
      hasPinGlOverlay: Boolean(pinPackStore && (showPhysicalPins || (netRouteEnabled && Boolean(matchedNetPinsSummary?.items.length)))),
      detailCanvas: detailCanvasRef.current,
      routingCanvas: routingCanvasRef.current,
      hasRoutingCanvasOverlay: Boolean(routingRenderInfo?.active && densityMap === 'routing_density'),
      ctsGlCanvas: ctsGlCanvasRef.current,
      netRouteGlCanvas: netRouteGlCanvasRef.current,
      hasNetRouteGlOverlay: Boolean(netRouteEnabled && netRoutePackSummary),
      hasFlylineOverlay: Boolean(flylineEnabled && connectivityPackSummary),
      onBeforeGlComposite: () => {
        cellRendererRef.current?.redrawLast()
        cellPaintRendererRef.current?.redrawLast()
        pinRendererRef.current?.redrawLast()
        ctsRendererRef.current?.redrawLast()
        netRouteRendererRef.current?.redrawLast()
      },
    stageSize,
    ctsPackStore,
    ctsView,
    ctsLongestPaths,
    showLongestPathGenPoints: ctsView?.showLongestPathGenPoints !== false,
    showLongestPathSinks: ctsView?.showLongestPathSinks !== false,
    densityMapResult,
    vtLegendSpec,
    routingHeatmapResult,
    colorBy,
    bistVisualGroups,
    moduleLayers,
    cellLabelLayout,
    groupFlowOverlay,
    groupOrderByKey,
    isDarkTheme,
    view,
    vbX,
    vbY,
    vbW,
    vbH,
    scene,
    effectiveMacros: sandbox.effectiveMacros,
    allLegacyShapes,
    cellPackStore,
    layers,
    cellHighlightLayers,
      userBounds: userBounds ?? [],
      boundAnalyses: boundAnalyses ?? new Map(),
      showUserBoundViolations: Boolean(showUserBoundViolations),
    }, opts)
  }

  const triggerCaptureFlash = useCallback((rect: CaptureStageRect) => {
    if (captureFlashTimerRef.current !== null) {
      window.clearTimeout(captureFlashTimerRef.current)
    }
    setCaptureFlashRect({ ...rect, key: Date.now() })
    captureFlashTimerRef.current = window.setTimeout(() => {
      captureFlashTimerRef.current = null
      setCaptureFlashRect(null)
    }, 340)
  }, [])

  const runClipboardCapture = useCallback((opts?: {
    cropStageRect?: CaptureStageRect
    cropBboxUm?: [number, number, number, number]
    physicalSizeUm?: { w: number; h: number }
    caption?: string
    includeLegend?: boolean
    exitToolAfter?: boolean
  }): Promise<ClipboardCaptureResult> => {
    if (opts?.cropStageRect) {
      triggerCaptureFlash(opts.cropStageRect)
    } else if (stageSizeRef.current.w > 0 && stageSizeRef.current.h > 0) {
      triggerCaptureFlash({ x: 0, y: 0, w: stageSizeRef.current.w, h: stageSizeRef.current.h })
    }
    if (opts?.exitToolAfter && !captureContinuous && tool === 'capture') {
      onToolChange('inspect')
    }
    const capturePromise = captureFnRef.current({
      caption: opts?.caption,
      cropStageRect: opts?.cropStageRect,
      cropBboxUm: opts?.cropBboxUm,
      includeLegend: opts?.includeLegend,
    })
    return copyCanvasCaptureToClipboard(capturePromise).then(res => {
      const toastId = `cap-toast-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`
      if (res.copied && res.snapshot) {
        const wPx = res.snapshot.width_px ?? 0
        const hPx = res.snapshot.height_px ?? 0
        const kb = Math.max(1, Math.round(res.snapshot.byte_length / 1024))
        const physLabel = opts?.physicalSizeUm
          ? ` · ${formatLength(opts.physicalSizeUm.w)} × ${formatLength(opts.physicalSizeUm.h)}`
          : opts?.cropBboxUm
            ? ` · ${formatLength(Math.abs(opts.cropBboxUm[2] - opts.cropBboxUm[0]))} × ${formatLength(Math.abs(opts.cropBboxUm[3] - opts.cropBboxUm[1]))}`
            : ' · 현재 화면 전체'
        const dimLabel = wPx > 0 && hPx > 0 ? `${wPx} × ${hPx} px · ` : ''
        const detailText = `${dimLabel}${kb} KB${physLabel}`
        setCaptureToast({
          id: toastId,
          status: 'copied',
          title: '클립보드에 복사되었습니다',
          detail: detailText,
          snapshot: res.snapshot,
        })
        scheduleCaptureToastDismiss(3800)
        return {
          ok: true,
          copied: true,
          snapshot: res.snapshot,
          widthPx: wPx || undefined,
          heightPx: hPx || undefined,
          detail: `클립보드 복사 완료 (${detailText})`,
        }
      }
      if (res.snapshot) {
        setCaptureToast({
          id: toastId,
          status: 'fallback',
          title: '클립보드 복사 실패 — PNG 저장 가능',
          detail: res.errorMessage || '브라우저 권한 제한으로 클립보드 복사에 실패했습니다.',
          snapshot: res.snapshot,
        })
        scheduleCaptureToastDismiss(7500)
        return {
          ok: true,
          copied: false,
          snapshot: res.snapshot,
          widthPx: res.snapshot.width_px,
          heightPx: res.snapshot.height_px,
          detail: res.errorMessage || '클립보드 복사에 실패했습니다. PNG 저장을 이용해 주세요.',
        }
      }
      setCaptureToast({
        id: toastId,
        status: 'error',
        title: '캡처에 실패했습니다',
        detail: res.errorMessage || '선택한 영역이 현재 화면에 표시되지 않거나 너무 작습니다.',
        snapshot: null,
      })
      scheduleCaptureToastDismiss(4500)
      return {
        ok: false,
        copied: false,
        snapshot: null,
        detail: res.errorMessage || '선택 영역 캡처에 실패했습니다.',
      }
    })
  }, [captureContinuous, onToolChange, scheduleCaptureToastDismiss, tool, triggerCaptureFlash])

  const copyCaptureToClipboardFnRef = useRef<CanvasHandle['copyCaptureToClipboard']>(
    async () => ({ ok: false, copied: false, snapshot: null, detail: '캔버스 준비 중' }),
  )
  copyCaptureToClipboardFnRef.current = opts => runClipboardCapture({
    cropStageRect: opts?.cropStageRect,
    cropBboxUm: opts?.cropBboxUm,
    caption: opts?.caption,
    includeLegend: opts?.includeLegend,
    exitToolAfter: false,
  })

  const handleCaptureRegionRect = useCallback((rect: CaptureStageRect, physicalSizeUm: { w: number; h: number }) => {
    void runClipboardCapture({
      cropStageRect: rect,
      physicalSizeUm,
      includeLegend: false,
      exitToolAfter: true,
    })
  }, [runClipboardCapture])

  const handleCaptureFullViewport = useCallback(() => {
    void runClipboardCapture({
      includeLegend: false,
      exitToolAfter: true,
    })
  }, [runClipboardCapture])

  const canvasAuxSnapshot = {
    vtFilterMode,
    vtSplitLlp,
    vtFocusClass,
    effectiveTargetLvtPct,
    targetLvtPct: targetLvtPct ?? null,
    driveFocusBucket,
    driveMinPct,
    driveRelativeScale,
    driveExcludeClock,
    driveShowHotspots,
    hasVtData,
    hasDriveData,
    routingLayerId,
    routingMinPct,
    modLegendOpen,
    ctsLegendOpen,
    ptPanelOpen,
    ptShowWaypoints,
    ptPathsCount: ptPaths.length,
    resolvedPtPaths,
    visiblePtPaths,
    dw,
    dh,
    baseW,
    baseH,
    centerX,
    centerY,
    rulerSubMode,
    rulerAutoChop,
    rulerChannelsOnly,
    rulerSnapOn,
    rulerManhattan,
    utilProbeCount: utilProbes.length,
    utilInspectInstancePath: instanceUtilResult?.path ?? null,
    utilTerritoryMode: instanceUtilResult?.options.territoryMode ?? 'tight',
    showPhysicalPins,
    pinColorMode,
    netRouteEnabled,
    netRouteMode,
    netRouteShowVias,
    netRouteOpacity,
    netRouteShowDiffContext,
    netRouteLayerMask,
    netRouteSearchQuery,
    netRouteSearchKind,
    flylineEnabled,
    flylineMode,
    flylineDirection,
    flylineMaxFanout,
    flylineMaxDepth,
    flylineBundleByModule,
    flylineMinDistanceUm,
    flylinePinnedTargets,
    flylineShownLines: flylineData?.stats.shown_lines ?? 0,
    flylineFaninCount: flylineData?.stats.total_fanin ?? 0,
    flylineFanoutCount: flylineData?.stats.total_fanout ?? 0,
    cellSelectMode,
    snapEnabled,
    snapUm,
    moduleLayers,
    onToggleModuleLayer,
    setVtSplitLlp,
    setVtTargetDraftPct,
    resetAllFlowOffsets,
    handleApplyPtPaths,
    clearAllPtPaths,
    removePtPath,
    togglePtPathVisibility,
    focusPtCoord,
    undoRulers,
    onOnlyChangedTclChange,
  }
  const canvasAuxRef = useRef(canvasAuxSnapshot)
  canvasAuxRef.current = canvasAuxSnapshot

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
    rulerObstaclesFor: (r: RulerItem) => ReturnType<typeof buildRulerObstacles>
    undo: () => void
    redo: () => void
    canWrite: boolean
    downloadClientExport: (format: 'innovus' | 'icc2' | 'csv', overrideOnlyChanged?: boolean, overrideCleanSlate?: boolean) => void
    onSelectCell?: (entry: ResolvedCellNameEntry | null) => void
    onRequestRoutingPack?: () => void
    routingPackSummary?: RoutingPackSummary | null
    routingPackStore?: RoutingPackStore | null
    avgCellHeightUm: number
  } | null>(null)

  useFloorplanImperativeHandle({
    canvasHandleRef,
    captureFnRef,
    copyCaptureToClipboardFnRef,
    currentViewStateRef,
    stageSizeRef,
    rulersRef,
    stopArrowPan,
    viewSyncTimerRef,
    applyGenRef,
    suppressViewSyncRef,
    setLayers,
    canvasOpsRef,
    setDensityMap,
    setView,
    setCellLabelMode,
    setGroupPillOffsets,
    setGroupFlowArcOffsets,
    setHoveredName,
    setHoveredPinId,
    setHoveredModule,
    releaseViewSyncSuppression,
    suppressCameraBroadcastRef,
    centerX,
    centerY,
    canvasAuxRef,
    setVtFocusClass,
    setVtFilterMode,
    setDriveFocusBucket,
    setDriveMinPct,
    setDriveRelativeScale,
    setDriveExcludeClock,
    setDriveShowHotspots,
    setRoutingLayerId,
    setRoutingMinPct,
    setModLegendOpen,
    setCtsLegendOpen,
    setPtPanelOpen,
    setShowPhysicalPins,
    setPinColorMode,
    setNetRouteEnabled,
    setNetRouteMode,
    setNetRouteDiffTick,
    setNetRouteShowVias,
    setNetRouteOpacity,
    setNetRouteShowDiffContext,
    setNetRouteForceViewport,
    setNetRouteLayerMask,
    setNetRouteSearchQuery,
    setNetRouteSearchKind,
    setFlylineEnabled,
    setFlylineMode,
    setFlylineDirection,
    setFlylineMaxFanout,
    setFlylineMaxDepth,
    setFlylineBundleByModule,
    setFlylineMinDistanceUm,
    setFlylinePinnedTargets,
    setCellSelectMode,
    selectedCellsRef,
    setSelectedCells,
    setSelectionTruncated,
    marqueeSelectReqRef,
    lastCanvasEmittedCellRef,
    setSnapEnabled,
    setSnapUm,
    histRef,
    makeRulerId,
    commitRulers,
    setRulerState,
    setRulerDraft,
    setRulerSubMode,
    setRulerAutoChop,
    setRulerChannelsOnly,
    setRulerSnapOn,
    setRulerManhattan,
    setFrontLegend,
    setPtImportOpen,
    setPtShowWaypoints,
    fitPtPaths,
    setSelectedPtPathId,
    setExpandedPtStagesId,
    paintedCellsRef,
  })

  const ctsActive = Boolean(ctsPackStore && ctsView?.enabled)
  const ctsBoundByName = useMemo(
    () => (ctsPackStore ? new Map(ctsPackStore.index.bounds.map(b => [b.name, b])) : null),
    [ctsPackStore],
  )
  const preparedRegions = useMemo(
    () => scene.regions.map((reg, idx) => {
      let minX = Infinity
      let maxX = -Infinity
      let minY = Infinity
      let maxY = -Infinity
      const pts: string[] = new Array(reg.points.length)
      for (let i = 0; i < reg.points.length; i++) {
        const [pxu, pyu] = reg.points[i]
        if (pxu < minX) minX = pxu
        if (pxu > maxX) maxX = pxu
        if (pyu < minY) minY = pyu
        if (pyu > maxY) maxY = pyu
        pts[i] = `${pxu},${-pyu}`
      }
      return { reg, idx, pointsStr: pts.join(' '), minX, maxX, minY, maxY }
    }),
    [scene.regions],
  )

  const ctsSubtreeNodeIds = useMemo(
    () => (ctsPackStore && ctsView?.selectedNodeId !== null && ctsView?.selectedNodeId !== undefined
      ? ctsPackStore.collectSubtreeNodeIds(ctsView.selectedNodeId)
      : null),
    [ctsPackStore, ctsView?.selectedNodeId],
  )

  const ctsMacroSinkBindings = useMemo(
    () => computeCtsMacroSinkBindings(ctsPackStore, sandbox.effectiveMacros),
    [ctsPackStore, sandbox.effectiveMacros],
  )

  const [focusedLongestClockId, setFocusedLongestClockId] = useState<number | null>(null)
  const [hoveredLongestInfo, setHoveredLongestInfo] = useState<CtsLongestPathHoverInfo | null>(null)
  const ctsFallbackNameVer = useCtsFallbackSinkNameVersion(ctsPackStore)

  const ctsLongestPaths = useMemo(
    () => computeClockLongestPaths(ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme),
    [ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme, ctsFallbackNameVer],
  )

  const ctsLongestPathSinkClockMap = useMemo(
    () => resolveLongestPathSinkClockMap(ctsPackStore, ctsView?.longestPathClockIds, focusedLongestClockId),
    [ctsPackStore, ctsView?.longestPathClockIds, focusedLongestClockId],
  )

  const ctsLongestPathSinkScale = useMemo(
    () => computeLongestPathSinkScale(ctsPackStore, ctsLongestPathSinkClockMap),
    [ctsPackStore, ctsLongestPathSinkClockMap],
  )

  const ctsLongestSinksActive = Boolean(
    ctsPackStore
    && ctsView
    && !ctsView.enabled
    && ctsView.showLongestPathSinks !== false
    && ctsLongestPathSinkClockMap.size > 0,
  )

  const ctsMacroOutlineMap = useMemo(
    () => computeCtsMacroOutlineMap({
      ctsPackStore,
      ctsView,
      ctsSubtreeNodeIds,
      ctsMacroSinkBindings,
      isDarkTheme,
      longestPathSinkClockMap: ctsLongestPathSinkClockMap,
      longestPathSinkScale: ctsLongestPathSinkScale,
      focusedLongestClockId,
    }),
    [ctsPackStore, ctsView, ctsSubtreeNodeIds, ctsMacroSinkBindings, isDarkTheme, ctsLongestPathSinkClockMap, ctsLongestPathSinkScale, focusedLongestClockId],
  )

  useEffect(() => {
    if (!ctsActive && !ctsLongestSinksActive && ctsHoveredSinkIdx !== null) {
      onCtsHoverSink?.(null)
    }
  }, [ctsActive, ctsLongestSinksActive, ctsHoveredSinkIdx, onCtsHoverSink])

  useEffect(() => {
    if (focusedLongestClockId !== null && !ctsLongestPaths.some(p => p.clockId === focusedLongestClockId)) {
      setFocusedLongestClockId(null)
    }
    if (hoveredLongestInfo && !ctsLongestPaths.some(p => p.clockId === hoveredLongestInfo.path.clockId)) {
      setHoveredLongestInfo(null)
    }
  }, [ctsLongestPaths, focusedLongestClockId, hoveredLongestInfo])

  function fitLongestPaths(targets: readonly CtsClockLongestPath[]) {
    if (!targets.length) return
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const lp of targets) {
      if (lp.bbox[0] < minX) minX = lp.bbox[0]
      if (lp.bbox[1] < minY) minY = lp.bbox[1]
      if (lp.bbox[2] > maxX) maxX = lp.bbox[2]
      if (lp.bbox[3] > maxY) maxY = lp.bbox[3]
    }
    if (!Number.isFinite(minX)) return
    const spanX = Math.max(maxX - minX, Math.min(dw, dh) * 0.12)
    const spanY = Math.max(maxY - minY, Math.min(dw, dh) * 0.12)
    const padX = Math.max(28, spanX * 0.25)
    const padY = Math.max(28, spanY * 0.25)
    const targetW = spanX + padX * 2
    const targetH = spanY + padY * 2
    const nextZoom = Math.min(Math.min(MAX_ZOOM, 10), Math.max(1, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (minX + maxX) * 0.5
    const midY = (minY + maxY) * 0.5
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }

  const selectedSinkPath = useMemo(() => {
    if (!ctsPackStore || (!ctsView?.enabled && !ctsLongestSinksActive) || ctsView?.selectedSinkIdx === null || ctsView?.selectedSinkIdx === undefined) return []
    return ctsPackStore.getSinkPathToRoot(ctsView.selectedSinkIdx)
  }, [ctsPackStore, ctsView?.enabled, ctsLongestSinksActive, ctsView?.selectedSinkIdx, ctsFallbackNameVer])

  const hoveredSinkRec = useMemo(() => {
    if (!ctsPackStore || (!ctsView?.enabled && !ctsLongestSinksActive) || ctsHoveredSinkIdx === null || ctsHoveredSinkIdx === undefined) return null
    return ctsPackStore.getSinkRecord(ctsHoveredSinkIdx)
  }, [ctsPackStore, ctsView?.enabled, ctsLongestSinksActive, ctsHoveredSinkIdx, ctsFallbackNameVer])

  useEffect(() => {
    if (isOffscreenCapture || !ctsPackStore || ctsPackStore.hasSinkNames || !cellNamePackStore) return
    if (!ctsView?.enabled && !ctsLongestSinksActive && ctsLongestPaths.length === 0) return
    const targetIdxs: number[] = []
    if (ctsHoveredSinkIdx !== null && ctsHoveredSinkIdx !== undefined) targetIdxs.push(ctsHoveredSinkIdx)
    if (ctsView?.selectedSinkIdx !== null && ctsView?.selectedSinkIdx !== undefined) targetIdxs.push(ctsView.selectedSinkIdx)
    for (const lp of ctsLongestPaths) {
      if (lp.sinkIdx !== null) targetIdxs.push(lp.sinkIdx)
    }
    if (!targetIdxs.length) return
    const ctrl = new AbortController()
    void resolveLegacyCtsSinkNames(ctsPackStore, cellNamePackStore, cellPackStore, targetIdxs, {
      maxBatch: 24,
      signal: ctrl.signal,
    })
    return () => ctrl.abort()
  }, [isOffscreenCapture, ctsPackStore, cellNamePackStore, cellPackStore, ctsView?.enabled, ctsView?.selectedSinkIdx, ctsLongestSinksActive, ctsHoveredSinkIdx, ctsLongestPaths])

  useLayoutEffect(() => {
    if (glHibernated) return
    if (!ctsPackStore || !ctsView || (!ctsView.enabled && !ctsLongestSinksActive)) {
      ctsRendererRef.current?.dispose()
      ctsRendererRef.current = null
      return
    }
    const canvas = ctsGlCanvasRef.current
    if (!canvas) {
      ctsRendererRef.current?.dispose()
      ctsRendererRef.current = null
      return
    }
    if (!ctsRendererRef.current) {
      ctsRendererRef.current = new CtsOverlayRenderer(canvas)
    }
    ctsRendererRef.current.render(ctsPackStore, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      zoom: view.zoom,
      view: ctsView,
      subtreeNodeIds: ctsSubtreeNodeIds,
      hoveredNodeId: ctsHoveredNodeId,
      hoveredSinkIdx: ctsHoveredSinkIdx,
      darkMode: isDarkTheme,
      longestPathSinkClockMap: ctsLongestPathSinkClockMap,
      longestPathSinkScale: ctsLongestPathSinkScale,
      focusedLongestClockId,
    })
  }, [ctsPackStore, ctsView, ctsLongestSinksActive, ctsLongestPathSinkClockMap, ctsLongestPathSinkScale, focusedLongestClockId, ctsSubtreeNodeIds, ctsHoveredNodeId, ctsHoveredSinkIdx, stageSize.w, stageSize.h, vbX, vbY, vbW, vbH, view.zoom, isDarkTheme, glHibernated, glCanvasEpoch])

  // ── Data Routes (DAFPNET1) WebGL2 overlay lifecycle, LOD loader & GPU draw ──
  const {
    cellKindMask,
    matchedNetPinsSummary,
    netRouteCanRunDiff,
    runNetRouteSearch,
    focusMatchedPin,
    netRouteZoomedOutForAutoLod,
    netRouteLodMaxWidthUm,
    focusNetRouteBbox,
  } = useFloorplanNetRoutesGl({
    glHibernated,
    glCanvasEpoch,
    dw,
    netRouteMode,
    vbW,
    netRouteForceViewport,
    fpVersionId,
    compareFpVersionId,
    compareHasNetRoutePack,
    netRouteAbortRef,
    netRouteRendererRef,
    pinPackRevRafRef,
    pinRendererRef,
    netRouteFetchedBoxRef,
    netRouteFetchedViasRef,
    netRouteClientCacheRef,
    setNetRouteBuffer,
    setNetRouteError,
    setNetRouteForceViewport,
    netRoutePackSummary,
    setNetRouteEnabled,
    effectiveMaxZoom,
    baseW,
    baseH,
    setView,
    centerX,
    centerY,
    netRouteSearchQuery,
    netRouteSearchKind,
    setNetRouteLoading,
    pinPackStore,
    scene,
    cellPackStore,
    sandbox,
    authRequest,
    stageSize,
    netRouteShowVias,
    netRouteEnabled,
    vbX,
    vbY,
    vbH,
    netRouteBuffer,
    x0,
    y0,
    x1,
    y1,
    netRouteDiffTick,
    netRouteGlCanvasRef,
    netRouteLayerMask,
    netRouteOpacity,
    netRouteShowDiffContext,
    isDarkTheme,
    netRouteTelemetryTsRef,
    setNetRouteGpuDrawMs,
    cellNamePackStore,
    cellPackRev,
    pinPackRev,
    setFocusedMatchedPinId,
    cellKindFilter,
    cameraMovingUntilRef,
    isOffscreenCapture,
  })

  const cellHoverZoomReady = useMemo(() => {
    if (isOffscreenCapture || !cellPackStore) return false
    return areCellsDistinguishable(
      cellPackStore.avgCellHeightUm,
      k,
      view.zoom,
      Math.min(stageSize.w, stageSize.h),
      cellBlurStrength,
    )
  }, [isOffscreenCapture, cellPackStore, k, view.zoom, stageSize.w, stageSize.h, cellBlurStrength])

  const allCellNodeIdSet = useMemo<ReadonlySet<number>>(() => new Set(allCellNodeIds), [allCellNodeIds])

  const cellHoverLayers = useMemo(() => {
    const emptyBistMap = new Map<number, string>()
    if (!cellPackStore) {
      return {
        entries: [] as {
          nodeIds: Set<number>
          color: string | null
          label: string | null
          groupName: string | null
          bistGroup: string | null
          isHighlightedLayer: boolean
        }[],
        nodeIdSets: [] as Set<number>[],
        bistNodeToGroup: emptyBistMap,
      }
    }
    const legendByKey = new Map(cellLegendItems.map(it => [it.key, it]))
    const bistByKey = new Map(bistVisualGroups.map(bg => [bg.key, bg]))
    const bistNodeToGroup = new Map<number, string>()
    for (const bg of bistVisualGroups) {
      for (const nid of bg.ctrlNodeIds) bistNodeToGroup.set(nid, bg.bist.bist_group)
    }
    const hasFocused = (cellHighlightLayers.length > 1 && cellHighlightLayers.some(l => l.focused)) || cellHighlightLayers.some(l => l.dimmed)
    const orderedLayers = hasFocused
      ? [...cellHighlightLayers.filter(l => !l.focused), ...cellHighlightLayers.filter(l => l.focused)]
      : cellHighlightLayers
    const entries: {
      nodeIds: Set<number>
      color: string | null
      label: string | null
      groupName: string | null
      bistGroup: string | null
      isHighlightedLayer: boolean
    }[] = []
    for (let i = orderedLayers.length - 1; i >= 0; i--) {
      const layer = orderedLayers[i]
      if (!layer.nodeIds.length) continue
      const bg = bistByKey.get(layer.path)
      const leg = legendByKey.get(layer.path)
      entries.push({
        nodeIds: new Set(layer.nodeIds),
        color: layer.color,
        label: bg ? bg.bist.bist_group : (leg?.groupName || leg?.layer.path || layer.path),
        groupName: leg?.groupName || null,
        bistGroup: bg ? bg.bist.bist_group : null,
        isHighlightedLayer: true,
      })
    }
    if (
      !ctsActive
      && allCellNodeIds.length > 0
      && (layers.cellOutline || cellSelectMode || (densityMap === 'vt_ratio' && cellPackStore.hasCellAttrs))
    ) {
      entries.push({
        nodeIds: new Set(allCellNodeIds),
        color: null,
        label: null,
        groupName: null,
        bistGroup: null,
        isHighlightedLayer: false,
      })
    }
    return { entries, nodeIdSets: entries.map(item => item.nodeIds), bistNodeToGroup }
  }, [cellPackStore, cellHighlightLayers, cellLegendItems, bistVisualGroups, ctsActive, layers.cellOutline, cellSelectMode, densityMap, allCellNodeIds])

  const vtColorOverlay = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (
      isCts
      || densityDeltaResult
      || densityMap !== 'vt_ratio'
      || !cellPackStore?.hasCellAttrs
      || !cellPackStore?.hasVtRaster
      || !allCellNodeIds.length
    ) {
      return null
    }
    return {
      nodeIds: allCellNodeIds,
      splitLlp: vtSplitLlp,
      focusClass: vtFocusClass,
      filterMode: vtFilterMode,
      onVtCellsReady: (ready: boolean) => setVtCellsActive(prev => (prev === ready ? prev : ready)),
    }
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, cellPackStore, allCellNodeIds, vtSplitLlp, vtFocusClass, vtFilterMode])
  useEffect(() => {
    if (!vtColorOverlay) setVtCellsActive(false)
  }, [vtColorOverlay])

  // Unified WebGL2 live viewport-resolution GPU heatmap / individual-cell overlay
  // Works on ALL DAFPCELL packs for `cell_fc`, and on DAFPCELL v3 for `vt_ratio` & `drive_strength`.
  const heatmapGpuOverlay = useMemo<CellHeatmapGpuOverlay | null>(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || !cellPackStore || !allCellNodeIds.length) return null
    if (densityMap === 'cell_fc') {
      return {
        mode: 'cell_fc',
        nodeIds: allCellNodeIds,
        onGpuHeatmapReady: (active, kind) => {
          setGpuHeatmapKind(prev => (prev === (active ? kind : 'none') ? prev : (active ? kind : 'none')))
        },
      }
    }
    if (densityMap === 'vt_ratio' && cellPackStore.hasCellAttrs) {
      const vt = densityMapResult?.vtBreakdown
      return {
        mode: 'vt_ratio',
        nodeIds: allCellNodeIds,
        vtSplitLlp,
        vtFocusClass,
        vtFilterMode,
        vtTargetFrac: vt ? vt.targetLvtPct / 100 : 0.30,
        vtNearFrac: vt ? vt.nearLvtPct / 100 : 0.22,
        vtHiFrac: vt ? vt.hiLvtPct / 100 : 0.55,
        onGpuHeatmapReady: (active, kind) => {
          const nextKind: CellGpuHeatmapKind = active ? kind : 'none'
          setGpuHeatmapKind(prev => (prev === nextKind ? prev : nextKind))
          const isVtCells = active && kind === 'gpu_cells'
          setVtCellsActive(prev => (prev === isVtCells ? prev : isVtCells))
        },
      }
    }
    if (densityMap === 'drive_strength' && cellPackStore.hasCellAttrs) {
      const drv = densityMapResult?.driveBreakdown
      // `delta` compares two versions -> keep high-res 2048px drive_raster diff image
      if ((drv?.focusBucket ?? driveFocusBucket) === 'delta') return null
      return {
        mode: 'drive_strength',
        nodeIds: allCellNodeIds,
        driveFocusBucket: drv?.focusBucket ?? driveFocusBucket,
        driveMinPct,
        driveExcludeClock: drv?.excludeClock ?? driveExcludeClock,
        driveScaleLo: drv?.activeScaleLo,
        driveScaleHi: drv?.activeScaleHi,
        driveLvtCut: drv?.lvtCrossCutPct != null ? drv.lvtCrossCutPct / 100 : 0.30,
        driveDriveCut: drv?.driveCrossCutPct != null ? drv.driveCrossCutPct / 100 : 0.25,
        onGpuHeatmapReady: (active, kind) => {
          const nextKind: CellGpuHeatmapKind = active ? kind : 'none'
          setGpuHeatmapKind(prev => (prev === nextKind ? prev : nextKind))
        },
      }
    }
    return null
  }, [
    ctsPackStore,
    ctsView?.enabled,
    densityDeltaResult,
    densityMap,
    cellPackStore,
    allCellNodeIds,
    vtSplitLlp,
    vtFocusClass,
    vtFilterMode,
    driveFocusBucket,
    driveMinPct,
    driveExcludeClock,
    densityMapResult?.vtBreakdown?.targetLvtPct,
    densityMapResult?.vtBreakdown?.nearLvtPct,
    densityMapResult?.vtBreakdown?.hiLvtPct,
    densityMapResult?.driveBreakdown?.focusBucket,
    densityMapResult?.driveBreakdown?.excludeClock,
    densityMapResult?.driveBreakdown?.activeScaleLo,
    densityMapResult?.driveBreakdown?.activeScaleHi,
    densityMapResult?.driveBreakdown?.lvtCrossCutPct,
    densityMapResult?.driveBreakdown?.driveCrossCutPct,
  ])
  useEffect(() => {
    if (!heatmapGpuOverlay) setGpuHeatmapKind('none')
  }, [heatmapGpuOverlay])

  // Viewport-resolution tiled Routing Density canvas renderer (`DAFPRTG1` v1 & v2 L0+L1 tiles)
  useLayoutEffect(() => {
    const activeRouting = Boolean(
      routingPackStore
      && routingHeatmapResult
      && densityMap === 'routing_density'
      && !ctsActive
      && !densityDeltaResult,
    )
    const canvas = routingCanvasRef.current
    if (!activeRouting || !routingPackStore || !canvas) {
      setRoutingRenderInfo(prev => (prev === null ? prev : null))
      return
    }
    void routingTileRev
    const info = routingPackStore.renderViewportToCanvas(canvas, {
      layerId: routingHeatmapResult!.layer.id,
      minPct: routingMinPct,
      vbX,
      vbY,
      vbW,
      vbH,
      cssW: stageSize.w,
      cssH: stageSize.h,
      diePolygon: scene.die_polygon,
      onTileReady: () => setRoutingTileRev(v => v + 1),
    })
    setRoutingRenderInfo(prev => (
      prev
      && prev.active === info.active
      && prev.mode === info.mode
      && prev.loadedTiles === info.loadedTiles
      && prev.totalVisibleTiles === info.totalVisibleTiles
      ? prev
      : info
    ))
  }, [
    routingPackStore,
    routingHeatmapResult,
    routingMinPct,
    routingTileRev,
    densityMap,
    ctsActive,
    densityDeltaResult,
    vbX,
    vbY,
    vbW,
    vbH,
    stageSize.w,
    stageSize.h,
    scene.die_polygon,
  ])

  const {
    previewPaintColorRef,
    paintPreviewRafRef,
    cellPaintDrawArgsRef,
    visiblePins,
    pinMarkerScale,
    highlightedCellResolution,
  } = useFloorplanPackGlRenderers({
    glHibernated,
    glCanvasEpoch,
    cellPackStore,
    cellNamePackStore,
    cellRendererRef,
    setCellRenderMode,
    cellGlCanvasRef,
    stageSize,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    view,
    cellOpacity,
    cellBlurStrength,
    cellKindMask,
    cellHighlightLayers,
    vtColorOverlay,
    heatmapGpuOverlay,
    ctsActive,
    layers,
    allCellNodeIds,
    activeFocusModule,
    activeFocusBist,
    densityMap,
    moduleLayers,
    scheduleCellPackRev,
    scheduleCellCovRev,
    cameraMovingUntilRef,
    isOffscreenCapture,
    cellPackRev,
    cellKindFilter,
    pinGlCanvasRef,
    netRouteEnabled,
    matchedNetPinsSummary,
    pinPackStore,
    showPhysicalPins,
    pinRendererRef,
    pinColorMode,
    sandbox,
    focusedMatchedPinId,
    isDarkTheme,
    schedulePinPackRev,
    pinPackRev,
    scene,
    setSelectedCells,
    setPaintedCells,
    setSelectionTruncated,
    setCellSelectMode,
    lastCanvasEmittedCellRef,
    prevHighlightedPathRef,
    cellSelectMode,
    cellHoverZoomReady,
    tool,
    boundDrawMode,
    highlightedCell,
    setCellPackRev,
    selectedCellsRef,
    paintedCellsRef,
    selectedCells,
    paintedCells,
    cellPaintCanvasRef,
    cellPaintRendererRef,
    marqueeSelectReqRef,
    detailCanvasRef,
    lod,
    allLegacyShapes,
    selectedModule,
  })

  useFloorplanPmkOverlay({
    pmkCanvasRef,
    width: stageSize.w,
    height: stageSize.h,
    vbX,
    vbY,
    k,
    isDarkTheme,
    pmkPackStore,
    pmkView,
  })

  const activeTargets = useMemo(() => {
    const names = selectedSet.size ? [...selectedSet] : (selectedInst ? [selectedInst] : [])
    return names
      .map(n => sandbox.effectiveMacros.find(m => m.inst_name === n))
      .filter((m): m is EffectiveMacroBox => Boolean(m))
  }, [selectedSet, selectedInst, sandbox.effectiveMacros])

  const kindsPresent = useMemo(() => KIND_ORDER.filter(kind => scene.macros.some(m => m.kind === kind)), [scene.macros])
  const hasSram = kindsPresent.includes('sram')
  const hasNonSram = scene.macros.some(m => m.kind !== 'sram')

  const primaryTarget = activeTargets[0]
  const anySelectedUnlocked = activeTargets.some(m => !m.locked)
  const allSelectedLocked = activeTargets.length > 0 && activeTargets.every(m => m.locked)

  const committedCamRef = useRef({
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    w: stageSize.w,
    h: stageSize.h,
    baseW,
    baseH,
    centerX,
    centerY,
    dw,
    dh,
  })
  committedCamRef.current = {
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    w: stageSize.w,
    h: stageSize.h,
    baseW,
    baseH,
    centerX,
    centerY,
    dw,
    dh,
  }
  const liveCamRef = useRef<{ active: boolean; zoom: number; panX: number; panY: number }>({
    active: false,
    zoom: view.zoom,
    panX: view.panX,
    panY: view.panY,
  })
  const liveCamCommitTimerRef = useRef<number | null>(null)
  const gpuWorldElsRef = useRef<HTMLElement[] | null>(null)
  const wheelStageRectRef = useRef<DOMRect | null>(null)
  const GPU_COMPOSITE_WORLD_SELECTOR = '.fp-svg, .fp-ubound-overlay-svg, .fp-util-overlay-svg, .fp-blockage-overlay, .fp-cts-longest-overlay, .fp-group-flow-overlay, .fp-cell-pill-layer, .fp-flyline-canvas, .fp-pmk-canvas, .fp-routing-canvas, .fp-schematic-trace-canvas'

  function clearGpuCameraTransform() {
    wheelStageRectRef.current = null
    const stage = stageRef.current
    if (!stage) {
      gpuWorldElsRef.current = null
      return
    }
    if (stage.classList.contains('is-gpu-camera-active')) {
      stage.classList.remove('is-gpu-camera-active')
    }
    const els = gpuWorldElsRef.current ?? Array.from(stage.querySelectorAll<HTMLElement>(GPU_COMPOSITE_WORLD_SELECTOR))
    gpuWorldElsRef.current = null
    for (let i = 0; i < els.length; i++) {
      if (els[i].style.transform) els[i].style.transform = ''
      if (els[i].style.transformOrigin) els[i].style.transformOrigin = ''
    }
  }

  useLayoutEffect(() => {
    if (liveCamCommitTimerRef.current !== null) {
      window.clearTimeout(liveCamCommitTimerRef.current)
      liveCamCommitTimerRef.current = null
    }
    clearGpuCameraTransform()
    liveCamRef.current = { active: false, zoom: view.zoom, panX: view.panX, panY: view.panY }
  }, [view.zoom, view.panX, view.panY, stageSize.w, stageSize.h])

  useEffect(() => () => {
    if (liveCamCommitTimerRef.current !== null) {
      window.clearTimeout(liveCamCommitTimerRef.current)
      liveCamCommitTimerRef.current = null
    }
  }, [])

  function getEffectiveCamera() {
    const cm = committedCamRef.current
    const cam = liveCamRef.current.active ? liveCamRef.current : { zoom: cm.zoom, panX: cm.panX, panY: cm.panY }
    const effVbW = cm.baseW / cam.zoom
    const effVbH = cm.baseH / cam.zoom
    const effVbX = cm.centerX - effVbW / 2 + cam.panX
    const effVbY = cm.centerY - effVbH / 2 + cam.panY
    const effK = effVbW / Math.max(cm.w, 1)
    return { ...cam, vbX: effVbX, vbY: effVbY, vbW: effVbW, vbH: effVbH, k: effK }
  }

  function redrawAllGlWithCamera(
    liveVbX: number,
    liveVbY: number,
    liveVbW: number,
    liveVbH: number,
    liveK: number,
    liveZoom: number,
    deferChunkFetch: boolean,
  ) {
    cellRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, liveK, liveZoom, deferChunkFetch)
    cellPaintRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveK)
    pinRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, deferChunkFetch)
    ctsRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, liveZoom)
    netRouteRendererRef.current?.redrawWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, deferChunkFetch)
  }

  function commitLiveCameraNow() {
    if (liveCamCommitTimerRef.current !== null) {
      window.clearTimeout(liveCamCommitTimerRef.current)
      liveCamCommitTimerRef.current = null
    }
    if (!liveCamRef.current.active) return
    const { zoom, panX, panY } = liveCamRef.current
    liveCamRef.current.active = false
    const cm = committedCamRef.current
    if (cm.zoom === zoom && cm.panX === panX && cm.panY === panY) {
      clearGpuCameraTransform()
      redrawAllGlWithCamera(cm.vbX, cm.vbY, cm.vbW, cm.vbH, cm.k, cm.zoom, false)
      return
    }
    setView({ zoom, panX, panY })
  }

  function driveLiveCamera(
    next: { zoom: number; panX: number; panY: number },
    opts?: { scheduleSettle?: boolean },
  ) {
    const cm = committedCamRef.current
    const stage = stageRef.current
    if (!stage || cm.w <= 0 || cm.h <= 0 || isOffscreenCapture) {
      setView(next)
      return
    }
    markCameraMoving(220)
    const liveVbW = cm.baseW / next.zoom
    const liveVbH = cm.baseH / next.zoom
    const liveVbX = cm.centerX - liveVbW / 2 + next.panX
    const liveVbY = cm.centerY - liveVbH / 2 + next.panY
    const liveK = liveVbW / Math.max(cm.w, 1)
    const scale = next.zoom / Math.max(1e-6, cm.zoom)
    const tx = ((cm.vbX - liveVbX) / Math.max(1e-6, liveVbW)) * cm.w
    const ty = ((cm.vbY - liveVbY) / Math.max(1e-6, liveVbH)) * cm.h

    onCameraChangeRef.current?.({ zoom: next.zoom, panX: next.panX, panY: next.panY, dieW: cm.dw, dieH: cm.dh })

    // Periodic React checkpoint only when zoom drifts far or actual exposed blank margin exceeds 45% of stage
    // (For zoom-in scale > 1, off-center cursor zoom produces large |tx|/|ty| while still covering 100% of the stage.)
    const maxBlankX = Math.max(Math.max(0, tx), Math.max(0, cm.w - (tx + scale * cm.w)))
    const maxBlankY = Math.max(Math.max(0, ty), Math.max(0, cm.h - (ty + scale * cm.h)))
    if (scale >= 2.4 || scale <= 0.42 || maxBlankX > cm.w * 0.45 || maxBlankY > cm.h * 0.45) {
      if (liveCamCommitTimerRef.current !== null) {
        window.clearTimeout(liveCamCommitTimerRef.current)
        liveCamCommitTimerRef.current = null
      }
      liveCamRef.current = { active: false, zoom: next.zoom, panX: next.panX, panY: next.panY }
      setView(next)
      return
    }

    // Zero-React GPU-Direct frame:
    // 1) Re-render all WebGL2 canvases at full 1:1 resolution straight on the GPU
    liveCamRef.current = { active: true, zoom: next.zoom, panX: next.panX, panY: next.panY }
    redrawAllGlWithCamera(liveVbX, liveVbY, liveVbW, liveVbH, liveK, next.zoom, true)

    // 2) Move/scale the base SVG & world-space overlays purely on the GPU compositor (0ms React, 0ms Skia CPU!)
    if (!gpuWorldElsRef.current) {
      stage.classList.add('is-gpu-camera-active')
      const found = Array.from(stage.querySelectorAll<HTMLElement>(GPU_COMPOSITE_WORLD_SELECTOR))
      for (let i = 0; i < found.length; i++) {
        found[i].style.transformOrigin = '0 0'
      }
      gpuWorldElsRef.current = found
    }
    const transformStr = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(6)})`
    const els = gpuWorldElsRef.current
    for (let i = 0; i < els.length; i++) {
      els[i].style.transform = transformStr
    }

    if (zoomPctRef.current) {
      zoomPctRef.current.textContent = Math.round(next.zoom * 100).toLocaleString()
    }

    if (opts?.scheduleSettle !== false) {
      if (liveCamCommitTimerRef.current !== null) window.clearTimeout(liveCamCommitTimerRef.current)
      liveCamCommitTimerRef.current = window.setTimeout(() => {
        liveCamCommitTimerRef.current = null
        if (pendingWheelZoomRef.current || dragRef.current?.kind === 'macro') return
        commitLiveCameraNow()
      }, 160)
    }
  }

  function clientToUm(clientX: number, clientY: number): [number, number] {
    const host = stageRef.current ?? svgRef.current
    if (!host) return [0, 0]
    const rect = host.getBoundingClientRect()
    const rx = (clientX - rect.left) / Math.max(rect.width, 1)
    const ry = (clientY - rect.top) / Math.max(rect.height, 1)
    const eff = getEffectiveCamera()
    return [eff.vbX + rx * eff.vbW, -(eff.vbY + ry * eff.vbH)]
  }

  function snap(val: number) {
    return snapUm > 0 ? Math.round(val / snapUm) * snapUm : Number(val.toFixed(2))
  }

  function zoomAt(factor: number, rx = 0.5, ry = 0.5) {
    commitLiveCameraNow()
    markCameraMoving(220)
    setView(prev => {
      const zoom = Math.min(effectiveMaxZoom, Math.max(MIN_ZOOM, Number((prev.zoom * factor).toFixed(4))))
      if (zoom === prev.zoom) return prev
      const w0 = baseW / prev.zoom, h0 = baseH / prev.zoom
      const ux = centerX - w0 / 2 + prev.panX + rx * w0
      const uy = centerY - h0 / 2 + prev.panY + ry * h0
      const w1 = baseW / zoom, h1 = baseH / zoom
      return { zoom, panX: ux - rx * w1 - centerX + w1 / 2, panY: uy - ry * h1 - centerY + h1 / 2 }
    })
  }

  function wheelZoomDirect(factor: number, rx: number, ry: number) {
    const cm = committedCamRef.current
    const cur = liveCamRef.current.active ? liveCamRef.current : { zoom: cm.zoom, panX: cm.panX, panY: cm.panY }
    const zoom = Math.min(effectiveMaxZoom, Math.max(MIN_ZOOM, Number((cur.zoom * factor).toFixed(4))))
    if (zoom === cur.zoom) return
    const w0 = cm.baseW / cur.zoom
    const h0 = cm.baseH / cur.zoom
    const ux = cm.centerX - w0 / 2 + cur.panX + rx * w0
    const uy = cm.centerY - h0 / 2 + cur.panY + ry * h0
    const w1 = cm.baseW / zoom
    const h1 = cm.baseH / zoom
    driveLiveCamera(
      { zoom, panX: ux - rx * w1 - cm.centerX + w1 / 2, panY: uy - ry * h1 - cm.centerY + h1 / 2 },
      { scheduleSettle: true },
    )
  }

  // Native non-passive listener so wheel zoom never scrolls the page; zoom is anchored at the cursor
  // and drives WebGL2 + GPU compositor directly at 60-144Hz without per-tick React/SVG re-renders.
  const wheelZoomRafRef = useRef<number | null>(null)
  const pendingWheelZoomRef = useRef<{ factor: number; rx: number; ry: number } | null>(null)
  const wheelZoomDirectRef = useRef(wheelZoomDirect)
  wheelZoomDirectRef.current = wheelZoomDirect
  useEffect(() => () => {
    if (wheelZoomRafRef.current !== null) {
      window.cancelAnimationFrame(wheelZoomRafRef.current)
      wheelZoomRafRef.current = null
    }
    pendingWheelZoomRef.current = null
  }, [])
  const wheelRef = useRef<(e: globalThis.WheelEvent) => void>(() => {})
  wheelRef.current = e => {
    e.preventDefault()
    const host = stageRef.current ?? svgRef.current
    if (!host) return
    // Cache stage rect during an active GPU camera burst to prevent forced synchronous style/layout reflow on every wheel tick
    let rect = wheelStageRectRef.current
    if (!rect || !liveCamRef.current.active) {
      rect = host.getBoundingClientRect()
      wheelStageRectRef.current = rect
    }
    const step = e.shiftKey ? 1.35 : 1.18
    const f = e.deltaY < 0 ? step : 1 / step
    const rx = (e.clientX - rect.left) / Math.max(rect.width, 1)
    const ry = (e.clientY - rect.top) / Math.max(rect.height, 1)
    const cur = pendingWheelZoomRef.current
    pendingWheelZoomRef.current = cur ? { factor: cur.factor * f, rx, ry } : { factor: f, rx, ry }
    if (wheelZoomRafRef.current === null) {
      wheelZoomRafRef.current = window.requestAnimationFrame(() => {
        wheelZoomRafRef.current = null
        const p = pendingWheelZoomRef.current
        pendingWheelZoomRef.current = null
        if (p) wheelZoomDirectRef.current(p.factor, p.rx, p.ry)
      })
    }
  }
  useEffect(() => {
    if (isOffscreenCapture) return
    const stage = stageRef.current
    if (!stage) return
    const handler = (e: globalThis.WheelEvent) => {
      if ((e.target as Element | null)?.closest('.fp-floating-legend, .fp-mod-legend, .fp-stage-subbar')) return
      wheelRef.current(e)
    }
    stage.addEventListener('wheel', handler, { passive: false })
    return () => stage.removeEventListener('wheel', handler)
  }, [isOffscreenCapture])

  const {
    clearSelection,
    clearCellSelection,
    currentSelection,
    selectSingleOrToggleCell,
    paintSelectedCells,
    unpaintSelectedCells,
    focusSelectedCells,
    focusCellsList,
    selectPaintedColorGroup,
    clearPaintedColorGroup,
    clearAllPaintedCells,
    previewPaintSelectedCells,
  } = useFloorplanCellSelection({
    selectedSet,
    selectedInst,
    setSelectedSet,
    onSelectInst,
    cellPickReqRef,
    setSelectedCells,
    setSelectionTruncated,
    highlightedCell,
    onSelectCell,
    lastCanvasEmittedCellRef,
    selectedCellsRef,
    paintedCellsRef,
    cellNamePackStore,
    moduleLayers,
    cellKindFilter,
    previewPaintColorRef,
    paintPreviewRafRef,
    cellPaintCanvasRef,
    cellPaintRendererRef,
    cellPaintDrawArgsRef,
    marqueeSelectReqRef,
    setPaintedCells,
    effectiveMaxZoom,
    baseW,
    baseH,
    stopArrowPan,
    setView,
    centerX,
    centerY,
  })

  // Keep unified selection unambiguous across Modules / Individual Cells / Hard Macros
  const selectedMacrosList = useMemo(() => {
    if (selectedSet.size > 0) return Array.from(selectedSet)
    return selectedInst ? [selectedInst] : []
  }, [selectedSet, selectedInst])

  useEffect(() => {
    if (selectedCells.size > 0 && selectedModulesRef.current.length > 0) {
      onSelectedModulesChange?.([])
    }
  }, [selectedCells.size, onSelectedModulesChange])

  useEffect(() => {
    if ((selectedInst || selectedSet.size > 0) && selectedModulesRef.current.length > 0) {
      onSelectedModulesChange?.([])
    }
  }, [selectedInst, selectedSet.size, onSelectedModulesChange])

  const prevSelectedModulesLenRef = useRef(selectedModules.length)
  useEffect(() => {
    const prevLen = prevSelectedModulesLenRef.current
    prevSelectedModulesLenRef.current = selectedModules.length
    if (selectedModules.length > 0 && (prevLen === 0 || selectedModules.length !== prevLen)) {
      if (selectedCellsRef.current.size > 0 || highlightedCell) clearCellSelection(true)
      if (selectedInst || selectedSet.size > 0) clearSelection()
    }
  }, [selectedModules.length])

  function focusModulePathsList(paths: readonly string[]) {
    if (!paths.length) return
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const includeBbox = (b: [number, number, number, number]) => {
      if (b[0] < minX) minX = b[0]
      if (b[1] < minY) minY = b[1]
      if (b[2] > maxX) maxX = b[2]
      if (b[3] > maxY) maxY = b[3]
    }
    for (const p of paths) {
      const anchor = cellPackStore?.anchorForPath(p)
      if (anchor?.bbox) {
        includeBbox(anchor.bbox)
        continue
      }
      const ht = cellNamePackStore?.hierTree
      if (ht) {
        const hid = ht.findIdByPath(p)
        if (hid >= 0) {
          includeBbox(ht.getBboxUm(hid))
          continue
        }
      }
      const deep = cellNamePackStore?.getDeepModuleCells(p)
      if (deep && deep.count > 0) {
        includeBbox(deep.bboxUm)
        continue
      }
      const mr = regionByPath.get(p)
      if (mr) {
        includeBbox([mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y])
        continue
      }
      const mac = sandbox.effectiveMacros.find(m => m.inst_name === p)
      if (mac) {
        const [ow, oh] = orientedSize(mac.width, mac.height, mac.orient)
        includeBbox([mac.llx, mac.lly, mac.llx + ow, mac.lly + oh])
      }
    }
    if (!(minX < maxX && minY < maxY)) return
    const spanX = Math.max(maxX - minX, Math.min(dw, dh) * 0.06)
    const spanY = Math.max(maxY - minY, Math.min(dw, dh) * 0.06)
    const padX = Math.max(12, spanX * 0.22)
    const padY = Math.max(12, spanY * 0.22)
    const nextZoom = Math.min(effectiveMaxZoom, Math.max(MIN_ZOOM, Math.min(baseW / (spanX + padX * 2), baseH / (spanY + padY * 2))))
    stopArrowPan()
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: (minX + maxX) * 0.5 - centerX,
      panY: -((minY + maxY) * 0.5) - centerY,
    })
  }

  function handleSelectModulesUnified(next: string[]) {
    if (next.length > 0) {
      if (selectedCellsRef.current.size > 0 || highlightedCell) clearCellSelection(true)
      if (selectedInst || selectedSet.size > 0) clearSelection()
    }
    onSelectedModulesChange?.(next)
  }

  function handleClickModuleUnified(path: string, options: boolean | ClickModuleOptions = false) {
    if (!onModuleLayersChange) {
      onToggleModuleLayer(path)
      return
    }
    const { nextLayers, nextSelected } = clickModuleWithAutoColor(moduleLayers, path, options)
    if (nextSelected.length > 0) {
      if (selectedCellsRef.current.size > 0 || highlightedCell) clearCellSelection(true)
      if (selectedInst || selectedSet.size > 0) clearSelection()
    }
    onModuleLayersChange(nextLayers)
    onSelectedModulesChange?.(nextSelected)
  }

  function handleSelectModulesDistinctUnified(paths: string[]) {
    if (!onModuleLayersChange) {
      handleSelectModulesUnified(paths)
      return
    }
    const { nextLayers, nextSelected } = selectModulesDistinctAutoColor(moduleLayers, paths)
    if (nextSelected.length > 0) {
      if (selectedCellsRef.current.size > 0 || highlightedCell) clearCellSelection(true)
      if (selectedInst || selectedSet.size > 0) clearSelection()
    }
    onModuleLayersChange(nextLayers)
    onSelectedModulesChange?.(nextSelected)
  }

  function handleUnifiedPaintSelected(color: string) {
    if (selectedCellsRef.current.size > 0) {
      paintSelectedCells(color)
      return
    }
    if (selectedModulesRef.current.length > 0 && onModuleLayersChange) {
      onModuleLayersChange(paintModulePaths(moduleLayers, selectedModulesRef.current, color))
      return
    }
    if (selectedMacrosList.length > 0 && onModuleLayersChange) {
      onModuleLayersChange(paintModulePaths(moduleLayers, selectedMacrosList, color, { isMacro: true }))
    }
  }

  function handleUnifiedPaintSelectedDistinct() {
    if (!onModuleLayersChange) return
    if (selectedModulesRef.current.length >= 2) {
      onModuleLayersChange(
        paintModulePaths(moduleLayers, selectedModulesRef.current, MODULE_PALETTE[0], { distinctColors: true }),
      )
      return
    }
    if (selectedMacrosList.length >= 2) {
      onModuleLayersChange(
        paintModulePaths(moduleLayers, selectedMacrosList, MODULE_PALETTE[0], { distinctColors: true, isMacro: true }),
      )
    }
  }

  function handleUnifiedSetFillStyle(style: ColorFillStyle) {
    if (!onModuleLayersChange) return
    if (selectedModulesRef.current.length > 0) {
      onModuleLayersChange(setModulePathsFillStyle(moduleLayers, selectedModulesRef.current, style))
      return
    }
    if (selectedMacrosList.length > 0) {
      onModuleLayersChange(setModulePathsFillStyle(moduleLayers, selectedMacrosList, style))
    }
  }

  function handleUnifiedUnpaintSelected() {
    if (selectedCellsRef.current.size > 0) {
      unpaintSelectedCells()
      return
    }
    if (selectedModulesRef.current.length > 0 && onModuleLayersChange) {
      onModuleLayersChange(unpaintModulePaths(moduleLayers, selectedModulesRef.current))
      onSelectedModulesChange?.([])
      return
    }
    if (selectedMacrosList.length > 0 && onModuleLayersChange) {
      onModuleLayersChange(unpaintModulePaths(moduleLayers, selectedMacrosList))
    }
  }

  function handleUnifiedFocusSelected() {
    if (selectedCellsRef.current.size > 0) {
      focusSelectedCells()
      return
    }
    if (selectedModulesRef.current.length > 0) {
      focusModulePathsList(selectedModulesRef.current)
      return
    }
    if (selectedMacrosList.length > 0) {
      focusModulePathsList(selectedMacrosList)
    }
  }

  function handleUnifiedClearSelection() {
    clearCellSelection(true)
    clearSelection()
    if (selectedModulesRef.current.length > 0) onSelectedModulesChange?.([])
  }

  function handleUnifiedSelectPaintedColor(color: string, focus = false) {
    const { modules, macros } = selectModulePathsByColor(moduleLayers, color)
    if (modules.length > 0) {
      handleSelectModulesUnified(modules)
      if (focus) focusModulePathsList(modules)
      return
    }
    if (macros.length > 0) {
      clearCellSelection(true)
      if (selectedModulesRef.current.length > 0) onSelectedModulesChange?.([])
      setSelectedSet(new Set(macros))
      onSelectInst(macros[0])
      if (focus) focusModulePathsList(macros)
      return
    }
    selectPaintedColorGroup(color, focus)
  }

  function handleUnifiedClearPaintedColor(color: string) {
    if (onModuleLayersChange && moduleLayers.length > 0) {
      const next = clearModuleLayersByColor(moduleLayers, color)
      if (next.length !== moduleLayers.length) {
        onModuleLayersChange(next)
        if (selectedModule && !next.some(l => moduleLayerFocusKey(l) === selectedModule || l.path === selectedModule)) {
          onFocusModule('')
        }
      }
    }
    clearPaintedColorGroup(color)
  }

  function handleUnifiedClearAllPainted() {
    if (onModuleLayersChange && moduleLayers.length > 0) {
      onModuleLayersChange([])
      onFocusModule('')
    }
    clearAllPaintedCells()
  }
  const {
    clearHoveredCell,
    markCameraMoving,
    placePopover,
    scheduleCellHoverSettleProbe,
  } = useFloorplanCellHover({
    stageRef,
    popoverRef,
    pointerRef,
    pendingHoverUmRef,
    cellHoverMoveRafRef,
    cellHoverSettleRafRef,
    cellHoverSettleTimerRef,
    cellHoverReqRef,
    cellHoverTimerRef,
    cellHoverAbortRef,
    hoveredCellRef,
    hoveredCellStore,
    cameraMovingUntilRef,
    isOffscreenCapture,
    reprobeHoveredCellAtPointerRef,
    cellPackRevRafRef,
    cellHoverZoomReady,
    cellPackStore,
    cellHoverLayers,
    tool,
    boundDrawMode,
    boundTransformDraftRef,
    legendInteractingRef,
    ctsActive,
    cellKindMask,
    k,
    cellNamePackStore,
    cellKindFilter,
    probeHoveredCellAtRef,
    dragRef,
    flowDragRef,
    arrowPanRef,
    pointerInsideRef,
    hoveredName,
    hoveredPinId,
    hoveredPtOnCanvas,
    clientToUm,
    prevCameraRef,
    view,
    cellPackRev,
    layers,
    cellHighlightLayers,
  })

  const {
    hoveredNetRoute,
    probeNetRouteHover,
    clearHoveredNetRoute,
  } = useFloorplanNetRouteHover({
    netRouteBuffer,
    netRouteEnabled,
    netRouteMode,
    netRouteLayerMask,
    netRouteShowDiffContext,
    fpVersionId,
    compareFpVersionId,
    authRequest,
    k,
    isOffscreenCapture,
  })

  const {
    resolveLiveRulerEnd,
    hideMarquee,
    stopDrag,
    updateMacroDrag,
    updateZoomBox,
    updateCaptureBox,
    updateBoundDrag,
    updateUtilDrag,
    updateBlockageOrHaloDrag,
    rulerObstacles,
    rulerObstaclesFor,
    onCanvasMouseDown,
    onCanvasDoubleClick,
    onMouseMove,
    onMacroMouseDown,
    computedRulers,
    draftComputed,
    hasAutoChoppedRuler,
  } = useFloorplanPointerDrag({
    marqueeRef,
    svgRef,
    clientToUm,
    baseW,
    baseH,
    effectiveMaxZoom,
    centerX,
    centerY,
    stageRef,
    stopArrowPan,
    markCameraMoving,
    setView,
    driveLiveCamera,
    flushLiveCamera: commitLiveCameraNow,
    getEffectiveCamera,
    emitViewStateNow,
    currentViewStateRef,
    cellPackStore,
    cellHoverZoomReady,
    cellHoverLayers,
    ctsActive,
    ctsLongestSinksActive,
    ctsLongestPathSinkClockMap,
    boundDrawMode,
    cellKindMask,
    clearSelection,
    selectedCellsRef,
    paintedCellsRef,
    setSelectedCells,
    setSelectionTruncated,
    marqueeSelectReqRef,
    scheduleCellPackRev,
    highlightedCell,
    onSelectCell,
    lastCanvasEmittedCellRef,
    sandbox,
    clearCellSelection,
    currentSelection,
    setSelectedSet,
    onSelectInst,
    selectedInst,
    scene,
    layers,
    effectiveBlockagesRes,
    rulers,
    rulerDraft,
    rulerAutoChop,
    rulerChannelsOnly,
    rulerManhattan,
    pinPackStore,
    cellPackRev,
    pinPackRev,
    allCellNodeIdSet,
    showPhysicalPins,
    schedulePinPackRev,
    k,
    rulerSnapOn,
    rulerGuideRef,
    tool,
    rulerSubMode,
    setRulerDraft,
    rulerLastPtrRef,
    setCanvasDrag,
    makeRulerId,
    commitRulers,
    hoveredCellRef,
    pendingHoverUmRef,
    mouseDownCellRef,
    hoveredPinId,
    setHoveredPinId,
    hoveredName,
    setHoveredName,
    clearHoveredCell,
    probeNetRouteHover,
    clearHoveredNetRoute,
    suppressContextMenuUntilRef,
    spaceRef,
    view,
    canWrite,
    setBoundDrawDraft,
    blockageDrawKind,
    setBlockageDrawDraft,
    selectedBlockageId,
    setSelectedBlockageId,
    setChopBox,
    setRulerSnapPreview,
    allowReviewTools,
    onAddPinAt,
    cellSelectMode,
    narrowRef,
    ctsPackStore,
    ctsView,
    onCtsViewChange,
    ctsSubtreeNodeIds,
    ctsMacroOutlineMap,
    onOpenCtsDockTab,
    histRef,
    x0,
    x1,
    y0,
    y1,
    setBoundTransformDraft,
    snapUm,
    setBlockageTransformDraft,
    setHaloResizeDraft,
    pointerInsideRef,
    flowDragRef,
    readoutRef,
    densityReadoutRef,
    densityDeltaResult,
    routingHeatmapResult,
    routingPackStore,
    densityMapResult,
    setHoveredDrive,
    hoveredDriveBinRef,
    dragRef,
    setChopHover,
    rulerSnapPreview,
    chopHover,
    ctsHoveredSinkIdx,
    onCtsHoverSink,
    setSinkTipPos,
    sinkTipPos,
    pointerRef,
    arrowPanRef,
    cameraMovingUntilRef,
    placePopover,
    cellHoverMoveRafRef,
    probeHoveredCellAtRef,
    snapEnabled,
    overrides,
    snap,
    onOverridesChange,
    guides,
    setGuides,
    liveGuidesRef,
    flylineOverlayRef,
    onStageContextMenu,
    onFinishDrawBound,
    boundTransformDraftRef,
    onUpdateUserBoundGeometry,
    onUserBlockagesChange,
    userBlockages,
    setBlockageDrawKind,
    blockageTransformDraftRef,
    haloResizeDraftRef,
    selectSingleOrToggleCell,
    scheduleCellHoverSettleProbe,
    utilDraftStore,
    onAddUtilProbe: handleAddUtilProbe,
    onUpdateUtilProbePoints: handleUpdateUtilProbePoints,
    onCaptureRegionRect: handleCaptureRegionRect,
  })

  const {
    undo,
    redo,
    selectByFilter,
    transformSelected,
    toggleLockSelected,
    alignEdges,
    stackSelected,
    unplaceSelected,
    autoPlaceMacros,
  } = useFloorplanSandboxTransforms({
    histRef,
    canWrite,
    overrides,
    onOverridesChange,
    setHistTick,
    activeTargets,
    tool,
    rulerSubMode,
    rulerLastPtrRef,
    dragRef,
    clientToUm,
    resolveLiveRulerEnd,
    setRulerDraft,
    setRulerSnapPreview,
    rulerDraft,
    spaceRef,
    svgRef,
    stopArrowPan,
    arrowPanRef,
    markCameraMoving,
    pointerInsideRef,
    scheduleCellHoverSettleProbe,
    panelRef,
    isPaneActive,
    hideMarquee,
    setCanvasDrag,
    rulerGuideRef,
    chopBox,
    setChopBox,
    setRulerSubMode,
    onToolChange,
    selectedInst,
    selectedSet,
    clearSelection,
    selectedCellsRef,
    highlightedCell,
    clearCellSelection,
    cellSelectMode,
    setCellSelectMode,
    selectedModule,
    selectedModules,
    onSelectedModulesChange,
    onFocusModule,
    hoveredModule,
    setHoveredModule,
    selectedBistGroup,
    onSelectBistGroup,
    selectedPtPathId,
    setSelectedPtPathId,
    boundDrawMode,
    setBoundDrawDraft,
    onCancelBoundDrawMode,
    selectedUserBoundId,
    onSelectUserBound,
    blockageDrawKind,
    setBlockageDrawDraft,
    setBlockageDrawKind,
    selectedBlockageId,
    setSelectedBlockageId,
    focusedLongestClockId,
    setFocusedLongestClockId,
    ctsView,
    onCtsViewChange,
    isFullscreen,
    onToggleFullscreen,
    undoRulers,
    rulers,
    commitRulers,
    setView,
    selectedBlockage,
    onUserBlockagesChange,
    userBlockages,
    snapUm,
    stageSize,
    k,
    startArrowPanLoop,
    stopDrag,
    updateMacroDrag,
    updateZoomBox,
    updateCaptureBox,
    onCaptureFullViewport: handleCaptureFullViewport,
    updateBoundDrag,
    updateUtilDrag,
    updateBlockageOrHaloDrag,
    utilDraftStore,
    onClearUtilProbes: handleClearUtilProbes,
    selectedUtilProbeId,
    onSelectUtilProbe: setSelectedUtilProbeId,
    onDeleteUtilProbe: handleDeleteUtilProbe,
    isOffscreenCapture,
    suppressContextMenuUntilRef,
    setBoundTransformDraft,
    setBlockageTransformDraft,
    setHaloResizeDraft,
    allSelectedLocked,
    channelGapUm,
    scene,
    pinPackStore,
    routingPackStore,
    baseW,
    baseH,
    centerX,
    centerY,
    sandbox,
    setSelectedSet,
    onSelectInst,
  })

  function handleLegendInteracting(active: boolean) {
    legendInteractingRef.current = active
    setLegendInteracting(active)
    if (active) {
      setHoveredName('')
      clearHoveredCell()
      clearHoveredNetRoute()
      hoveredDriveBinRef.current = -1
      setHoveredDrive(null)
    }
  }

  function onMacroHover(e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    clearHoveredCell()
    clearHoveredNetRoute()
    if (hoveredDriveBinRef.current !== -1) {
      hoveredDriveBinRef.current = -1
      setHoveredDrive(null)
    }
    if (dragRef.current || flowDragRef.current || legendInteractingRef.current || tool === 'ruler' || tool === 'util' || tool === 'capture') {
      if (hoveredName) setHoveredName('')
      return
    }
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (hoveredName !== macro.inst_name) setHoveredName(macro.inst_name)
    else placePopover()
  }

  function onPinHover(e: MouseEvent<SVGGElement>, pinEntry: VisiblePinEntry) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    clearHoveredCell()
    clearHoveredNetRoute()
    if (hoveredDriveBinRef.current !== -1) {
      hoveredDriveBinRef.current = -1
      setHoveredDrive(null)
    }
    if (dragRef.current || flowDragRef.current || tool === 'ruler' || tool === 'util' || tool === 'capture') {
      if (hoveredPinId !== null) setHoveredPinId(null)
      return
    }
    if (hoveredName) setHoveredName('')
    if (hoveredPinId !== pinEntry.id) setHoveredPinId(pinEntry.id)
    else placePopover()
  }

  function onPtPathHover(e: MouseEvent<SVGElement>, pathId: string) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    clearHoveredCell()
    clearHoveredNetRoute()
    if (hoveredDriveBinRef.current !== -1) {
      hoveredDriveBinRef.current = -1
      setHoveredDrive(null)
    }
    if (dragRef.current || flowDragRef.current || legendInteractingRef.current || tool === 'ruler' || tool === 'util' || tool === 'capture') {
      if (hoveredPtPathId) setHoveredPtPathId('')
      if (hoveredPtOnCanvas) setHoveredPtOnCanvas(false)
      return
    }
    if (hoveredName) setHoveredName('')
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (!hoveredPtOnCanvas) setHoveredPtOnCanvas(true)
    if (hoveredPtPathId !== pathId) setHoveredPtPathId(pathId)
    else placePopover()
  }

  const hoveredPin = hoveredPinId !== null ? visiblePins.find(item => item.id === hoveredPinId) : undefined
  const hoveredPtPath = hoveredPtOnCanvas && hoveredPtPathId ? visiblePtPaths.find(item => item.path.id === hoveredPtPathId) : undefined

  useLayoutEffect(() => {
    if (hoveredName || hoveredPin || hoveredPtPath || hoveredDrive || hoveredNetRoute) placePopover()
  }, [hoveredName, hoveredPin?.id, hoveredPin?.clusterCount, hoveredPtPath?.path.id, hoveredDrive?.xUm, hoveredDrive?.yUm, hoveredNetRoute?.hit.segIndex, hoveredNetRoute?.status, hoveredNetRoute?.net?.name])

  const focusDriveHotspot = (hs: DriveHotspotCluster) => {
    const [bx0, by0, bx1, by1] = hs.bboxUm
    const spanX = Math.max(bx1 - bx0, Math.min(dw, dh) * 0.10)
    const spanY = Math.max(by1 - by0, Math.min(dw, dh) * 0.10)
    const targetW = spanX * 2.2
    const targetH = spanY * 2.2
    const nextZoom = Math.min(MAX_ZOOM, Math.max(2.0, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (bx0 + bx1) * 0.5
    const midY = (by0 + by1) * 0.5
    stopArrowPan()
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
    if (hs.modulePath) {
      onFocusModule(hs.modulePath)
    }
  }

  const focusDriveModule = (mod: DriveModuleRanking) => {
    onFocusModule(mod.path)
    if (mod.bboxUm) {
      const [bx0, by0, bx1, by1] = mod.bboxUm
      const spanX = Math.max(bx1 - bx0, Math.min(dw, dh) * 0.10)
      const spanY = Math.max(by1 - by0, Math.min(dw, dh) * 0.10)
      const nextZoom = Math.min(MAX_ZOOM, Math.max(1.6, Math.min(baseW / (spanX * 1.9), baseH / (spanY * 1.9))))
      const midX = (bx0 + bx1) * 0.5
      const midY = (by0 + by1) * 0.5
      stopArrowPan()
      setView({
        zoom: Number(nextZoom.toFixed(4)),
        panX: midX - centerX,
        panY: -midY - centerY,
      })
    } else if (mod.cxUm !== null && mod.cyUm !== null) {
      stopArrowPan()
      setView(prev => ({
        zoom: Math.max(prev.zoom, 2.0),
        panX: mod.cxUm! - centerX,
        panY: -mod.cyUm! - centerY,
      }))
    }
  }

  function applyUniformHaloToSelected(marginUm: number) {
    if (!activeTargets.length || !canWrite) return
    const v = Math.max(0, Math.min(500, Number(marginUm.toFixed(2))))
    const nextHalo: [number, number, number, number] = [v, v, v, v]
    const next = new Map(overrides)
    for (const cur of activeTargets) {
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: nextHalo,
        locked: cur.locked,
      })
    }
    onOverridesChange(next)
    if (v > 0 && !layers.halo) setLayers(prev => ({ ...prev, halo: true }))
  }

  function downloadClientExport(format: 'innovus' | 'icc2' | 'csv', overrideOnlyChanged?: boolean, overrideCleanSlate?: boolean) {
    const useOnlyChanged = overrideOnlyChanged !== undefined ? overrideOnlyChanged : onlyChangedTcl
    const useCleanSlate = overrideCleanSlate !== undefined ? overrideCleanSlate : cleanSlateTcl
    const content = generateClientTcl(scene, overrides, format, proposalTitle || 'Designer_Draft', useOnlyChanged, userBlockages, useCleanSlate)
    const ext = format === 'csv' ? 'csv' : 'tcl'
    const suffix = useCleanSlate ? '_clean_slate' : useOnlyChanged ? '_delta' : ''
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${scene.design_name}_${scene.fp_ver}_${format}${suffix}.${ext}`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  canvasOpsRef.current = {
    ctsLongestPaths,
    fitLongestPaths,
    netRoutePackSummary,
    connectivityPackSummary,
    netRouteBuffer,
    netRouteCanRunDiff,
    runNetRouteSearch,
    matchedNetPinsSummary,
    focusMatchedPin,
    clearCellSelection,
    paintSelectedCells,
    unpaintSelectedCells,
    focusSelectedCells,
    focusCellsList,
    selectPaintedColorGroup,
    clearPaintedColorGroup,
    clearAllPaintedCells,
    clearFlylines,
    rulerObstacles,
    rulerObstaclesFor,
    undo,
    redo,
    canWrite,
    downloadClientExport,
    onSelectCell,
    onRequestRoutingPack,
    routingPackSummary,
    routingPackStore,
    avgCellHeightUm: cellPackStore?.avgCellHeightUm ?? 1.2,
  }

  const matchedAhbCount = useMemo(() => {
    if (!ahbHighlightInsts || ahbHighlightInsts.size === 0) return 0
    let count = 0
    for (const m of sandbox.effectiveMacros) {
      const sn = m.inst_name.split('/').pop() || m.inst_name
      if (ahbHighlightInsts.has(m.inst_name) || ahbHighlightInsts.has(sn)) count++
    }
    return count
  }, [ahbHighlightInsts, sandbox.effectiveMacros])

  const hoveredIndex = hoveredName ? sandbox.effectiveMacros.findIndex(m => m.inst_name === hoveredName) : -1
  const hovered = hoveredIndex >= 0 ? sandbox.effectiveMacros[hoveredIndex] : undefined
  const hoveredMacroPins = useMemo<ResolvedInstancePins | null>(() => {
    if (!hovered || hoveredIndex < 0 || !pinPackStore) return null
    return pinPackStore.getMacroPinInfo(hoveredIndex, hovered)
  }, [hovered, hoveredIndex, pinPackStore])
  const hoveredIsAhb = Boolean(
    hovered && ahbHighlightInsts && ahbHighlightInsts.size > 0 &&
    (ahbHighlightInsts.has(hovered.inst_name) || ahbHighlightInsts.has(hovered.inst_name.split('/').pop() || hovered.inst_name)),
  )
  const baseLayerItems = allowReviewTools
    ? LAYER_ITEMS
    : LAYER_ITEMS.filter(item => item.key !== 'reviewPins' && item.key !== 'datapaths')
  const layerItems = compareScene ? [...baseLayerItems, { key: 'diffOverlay' as const, label: `이전 버전 윤곽 (${compareScene.fp_ver})` }] : baseLayerItems
  const layersOn = layerItems.filter(item => layers[item.key]).length
  const hasWarnings = sandbox.outOfBounds.size > 0 || sandbox.overlapping.size > 0
  const hasModLegend =
    Boolean(cellPackStore && cellLegendItems.length > 0)
    || Boolean(!cellPackStore && moduleShapes.length > 0)
    || Boolean(!ctsActive && colorBy === 'bist' && bistVisualGroups.length > 0)
  const hasCtsLegend = Boolean(ctsPackStore && ctsView?.enabled)
  const focusLegend = (panel: 'mod' | 'cts' | 'pt') => {
    setFrontLegend(panel)
    onFocusFloatingPanel?.(panel)
  }
  const toggleModLegend = () => {
    setModLegendOpen(v => {
      const next = !v
      if (next) focusLegend('mod')
      return next
    })
  }
  const toggleCtsLegend = () => {
    setCtsLegendOpen(v => {
      const next = !v
      if (next) focusLegend('cts')
      return next
    })
  }
  const togglePtPanel = () => {
    setPtPanelOpen(v => {
      const next = !v
      if (next) focusLegend('pt')
      return next
    })
  }
  // '보기 ▾' 단일 진입점(Heatmap·레이어·분석 오버레이) — 켠 오버레이만 툴바 칩으로 노출한다.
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
    } else {
      setDensityMap('off')
    }
  }
  const ptTimingOn = ptPanelOpen || visiblePtPaths.length > 0
  const openPtTiming = () => {
    if (ptPaths.length === 0) {
      setPtImportOpen(true)
    } else {
      togglePtPanel()
    }
  }
  const canToggleCts = Boolean(ctsPackStore && ctsView && onCtsViewChange)
  const densityDeltaAvailable = Boolean(compareScene && !ctsActive && onDensityDeltaChange)
  const modLegendZIndex = floatingPanelZIndex?.mod ?? (frontLegend === 'mod' ? 14 : 13)
  const ctsLegendZIndex = floatingPanelZIndex?.cts ?? (frontLegend === 'cts' ? 14 : 13)
  const ptLegendZIndex = floatingPanelZIndex?.pt ?? (frontLegend === 'pt' ? 15 : 13)
  const baseRightEdge =
    isFullscreen && floatingNavRightSpan > 0 && stageSize.w >= floatingNavRightSpan + 300
      ? floatingNavRightSpan + 10
      : 12
  const ctsDefaultRight =
    hasModLegend && modLegendRightSpan > 0 && stageSize.w >= modLegendRightSpan + 220
      ? modLegendRightSpan + 10
      : baseRightEdge
  const ptDefaultRight =
    hasModLegend && modLegendRightSpan > 0 && stageSize.w >= modLegendRightSpan + 360
      ? modLegendRightSpan + 10
      : baseRightEdge
  const hasViewerTabbar = Boolean(viewerTabs && viewerTabs.length > 0)

  const gridMinor = niceStep(k * 22)
  const gridMajor = gridMinor * 5
  const scaleUm = niceStep(k * 110)
  const diePoints = useMemo(
    () => scene.die_polygon.map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' '),
    [scene.die_polygon],
  )

  return (
    <div ref={panelRef} className={isOffscreenCapture ? 'fp-offscreen-panel' : 'fp-canvas-panel'}>
      <FloorplanCanvasHeader
        isOffscreenCapture={isOffscreenCapture}
        viewerTabs={viewerTabs}
        tabDragState={tabDragState}
        onViewerTabContextMenu={onViewerTabContextMenu}
        activeViewerTabId={activeViewerTabId}
        tabTrackRef={tabTrackRef}
        pendingViewerTabId={pendingViewerTabId}
        onRenameViewerTab={onRenameViewerTab}
        renamingTabId={renamingTabId}
        tabElsRef={tabElsRef}
        activeTabElRef={activeTabElRef}
        handleTabPointerDown={handleTabPointerDown}
        renameInputRef={renameInputRef}
        renameDraft={renameDraft}
        setRenameDraft={setRenameDraft}
        commitRenamingTab={commitRenamingTab}
        cancelRenamingTab={cancelRenamingTab}
        suppressTabClickRef={suppressTabClickRef}
        onSelectViewerTab={onSelectViewerTab}
        startRenamingTab={startRenamingTab}
        onCloseViewerTab={onCloseViewerTab}
        onAddWindowTab={onAddWindowTab}
        tabbarExtraActions={tabbarExtraActions}
        onToggleFullscreen={onToggleFullscreen}
        isFullscreen={isFullscreen}
        fullscreenContextLabel={fullscreenContextLabel}
        tool={tool}
        onToolChange={onToolChange}
        rulers={rulers}
        utilProbeCount={utilProbes.length}
        canWrite={canWrite}
        allowReviewTools={allowReviewTools}
        onUserBlockagesChange={onUserBlockagesChange}
        blockageDrawKind={blockageDrawKind}
        startBlockageDraw={startBlockageDraw}
        setBlockageDrawKind={setBlockageDrawKind}
        displayMenuOpen={displayMenuOpen}
        setDisplayMenuOpen={setDisplayMenuOpen}
        setDisplayMenuTab={setDisplayMenuTab}
        layersOn={layersOn}
        layerItems={layerItems}
        renderViewerPresetPanel={renderViewerPresetPanel}
        displayMenuTab={displayMenuTab}
        viewerPresetCount={viewerPresetCount}
        scene={scene}
        colorBy={colorBy}
        onColorByChange={onColorByChange}
        hasVtData={hasVtData}
        hasDriveData={hasDriveData}
        hasPowerData={hasPowerData}
        hasPpaAreaDelta={hasPpaAreaDelta}
        hasPpaPowerDelta={hasPpaPowerDelta}
        hasRoutingPack={hasRoutingPack}
        routingGridCols={routingGridCols}
        routingGridRows={routingGridRows}
        densityMap={densityMap}
        selectDensityMap={selectDensityMap}
        layers={layers}
        setLayers={setLayers}
        ctsActive={ctsActive}
        densityMapResult={densityMapResult}
        driveFocusBucket={driveFocusBucket}
        densityDeltaOn={densityDeltaOn}
        routingDensityOn={routingDensityOn}
        toggleRoutingDensity={toggleRoutingDensity}
        routingMetalCount={routingMetalCount}
        netRoutePackSummary={netRoutePackSummary}
        netRouteEnabled={netRouteEnabled}
        setNetRouteEnabled={setNetRouteEnabled}
        connectivityPackSummary={connectivityPackSummary}
        flylineEnabled={flylineEnabled}
        setFlylineEnabled={setFlylineEnabled}
        onOpenSchematicSplit={onOpenSchematicSplit}
        pinPackStore={pinPackStore}
        showPhysicalPins={showPhysicalPins}
        setShowPhysicalPins={setShowPhysicalPins}
        canToggleCts={canToggleCts}
        ctsPackStore={ctsPackStore}
        ctsView={ctsView}
        onCtsViewChange={onCtsViewChange}
        ptTimingOn={ptTimingOn}
        openPtTiming={openPtTiming}
        ptPaths={ptPaths}
        visiblePtPaths={visiblePtPaths}
        densityDeltaAvailable={densityDeltaAvailable}
        onDensityDeltaChange={onDensityDeltaChange}
        routingPackStore={routingPackStore}
        pinColorMode={pinColorMode}
        setPinColorMode={setPinColorMode}
        isDarkTheme={isDarkTheme}
        ctsLongestPaths={ctsLongestPaths}
        focusedLongestClockId={focusedLongestClockId}
        setFocusedLongestClockId={setFocusedLongestClockId}
        fitLongestPaths={fitLongestPaths}
        onToggleCtsDock={onToggleCtsDock}
        ctsDockOpen={ctsDockOpen}
        ctsDockTab={ctsDockTab}
        hasScanPack={hasScanPack || Boolean(scanPackStore)}
        scanOverlayOn={Boolean(scanView?.enabled)}
        scanOccClusterCount={scanPackStore ? scanPackStore.getOccAnalysis(scanView?.occClusterThresholdUm).summary.cluster_count : 0}
        scanDockOpen={scanDockOpen}
        onToggleScanDock={onToggleScanDock}
        ptPanelOpen={ptPanelOpen}
        togglePtPanel={togglePtPanel}
        activeChecklistBanner={activeChecklistBanner}
        onAddActiveChecklistView={onAddActiveChecklistView}
        onClearChecklistView={onClearChecklistView}
        onAddCustomView={onAddCustomView}
        customViewCount={customViewCount}
        compareScene={compareScene}
        hasViewerTabbar={hasViewerTabbar}
      />

      <div
        ref={stageRef}
        className={isOffscreenCapture ? 'fp-offscreen-stage' : `fp-svg-stage${tool === 'capture' ? ' is-capture-mode' : ''}${draggingFlowId ? ' is-flow-dragging' : ''}${legendInteracting ? ' is-legend-interacting' : ''}`}
        tabIndex={isOffscreenCapture ? undefined : -1}
        style={isOffscreenCapture ? { width: stageSize.w, height: stageSize.h } : (isFullscreen || fillContainer) ? undefined : { height: stageHeight }}
        onMouseEnter={isOffscreenCapture ? undefined : e => { pointerInsideRef.current = true; pointerRef.current = { x: e.clientX, y: e.clientY } }}
        onMouseLeave={isOffscreenCapture ? undefined : () => { pointerInsideRef.current = false; clearHoveredCell(); clearHoveredNetRoute(); hoveredDriveBinRef.current = -1; setHoveredDrive(null) }}
      >
        <FloorplanSvgWorld
          svgRef={svgRef}
          vbX={vbX}
          vbY={vbY}
          vbW={vbW}
          vbH={vbH}
          tool={tool}
          rulerSubMode={rulerSubMode}
          boundDrawMode={boundDrawMode}
          blockageDrawKind={blockageDrawKind}
          cellSelectMode={cellSelectMode}
          cellHoverZoomReady={cellHoverZoomReady}
          onCanvasMouseDown={onCanvasMouseDown}
          onCanvasDoubleClick={onCanvasDoubleClick}
          onMouseMove={onMouseMove}
          stopDrag={stopDrag}
          dragRef={dragRef}
          setHoveredName={setHoveredName}
          setHoveredPinId={setHoveredPinId}
          setHoveredPtPathId={setHoveredPtPathId}
          setHoveredPtOnCanvas={setHoveredPtOnCanvas}
          clearHoveredCell={clearHoveredCell}
          clearHoveredNetRoute={clearHoveredNetRoute}
          hoveredNetRoute={hoveredNetRoute}
          setRulerSnapPreview={setRulerSnapPreview}
          setChopHover={setChopHover}
          setSinkTipPos={setSinkTipPos}
          onCtsHoverSink={onCtsHoverSink}
          readoutRef={readoutRef}
          uid={uid}
          gridMinor={gridMinor}
          px={px}
          gridMajor={gridMajor}
          diePoints={diePoints}
          allLegacyShapes={allLegacyShapes}
          sandbox={sandbox}
          densityMapResult={densityMapResult}
          hideDensityRasterImage={
            (vtCellsActive && densityMap === 'vt_ratio')
            || (gpuHeatmapKind !== 'none' && (densityMap === 'cell_fc' || densityMap === 'vt_ratio' || densityMap === 'drive_strength'))
          }
          driveShowHotspots={driveShowHotspots}
          onFocusDriveHotspot={focusDriveHotspot}
          x0={x0}
          y0={y0}
          dh={dh}
          dw={dw}
          routingHeatmapResult={routingHeatmapResult}
          hideRoutingRasterImage={Boolean(routingRenderInfo?.active && densityMap === 'routing_density')}
          view={view}
          densityDeltaResult={densityDeltaResult}
          screen={screen}
          y1={y1}
          scene={scene}
          matchedAhbCount={matchedAhbCount}
          x1={x1}
          ctsActive={ctsActive}
          ctsLongestSinksActive={ctsLongestSinksActive}
          layers={layers}
          effectiveBlockagesRes={effectiveBlockagesRes}
          blockageTransformDraft={blockageTransformDraft}
          selectedModule={selectedModule}
          activeFocusBist={activeFocusBist}
          lod={lod}
          preparedRegions={preparedRegions}
          ctsView={ctsView}
          ctsBoundByName={ctsBoundByName}
          activeFocusModule={activeFocusModule}
          moduleLayers={moduleLayers}
          isDarkTheme={isDarkTheme}
          k={k}
          isCameraMoving={!isOffscreenCapture && (cameraMovingUntilRef.current - performance.now()) > 80}
          compareScene={compareScene}
          selectedInst={selectedInst}
          selectedSet={selectedSet}
          hoveredName={hoveredName}
          colorBy={colorBy}
          bistControllerMacroMap={bistControllerMacroMap}
          macroModuleMap={macroModuleMap}
          bistColorMap={bistColorMap}
          ahbHighlightInsts={ahbHighlightInsts}
          ctsMacroOutlineMap={ctsMacroOutlineMap}
          cellOpacity={cellOpacity}
          onMacroMouseDown={onMacroMouseDown}
          onMacroHover={onMacroHover}
          moduleShapes={moduleShapes}
          guides={guides}
          liveGuidesRef={liveGuidesRef}
          visiblePins={visiblePins}
          pinMarkerScale={pinMarkerScale}
          isOffscreenCapture={isOffscreenCapture}
          hoveredPin={hoveredPin}
          onPinHover={onPinHover}
          allowReviewTools={allowReviewTools}
          datapaths={datapaths}
          groupFlowOverlay={groupFlowOverlay}
          pinHighlightMarkers={pinHighlightMarkers}
          reviewPins={reviewPins}
          visiblePtPaths={visiblePtPaths}
          hoveredPtPathId={hoveredPtPathId}
          selectedPtPathId={selectedPtPathId}
          ptShowWaypoints={ptShowWaypoints}
          ptPanelOpen={ptPanelOpen}
          onPtPathHover={onPtPathHover}
          setSelectedPtPathId={setSelectedPtPathId}
          setPtPanelOpen={setPtPanelOpen}
          setFrontLegend={setFrontLegend}
          highlightedCell={highlightedCell}
          highlightedCellResolution={highlightedCellResolution}
          cellPackStore={cellPackStore}
          selectedSinkPath={selectedSinkPath}
          ctsPackStore={ctsPackStore}
          hoveredSinkRec={hoveredSinkRec}
          computedRulers={computedRulers}
          draftComputed={draftComputed}
          rulerSnapPreview={rulerSnapPreview}
          cellPairDistance={cellPairDistance}
          chopHover={chopHover}
          chopBox={chopBox}
          commitRulers={commitRulers}
          scanPackStore={scanPackStore}
          scanView={scanView}
          onSelectScanCluster={onSelectScanCluster}
          onSelectScanElement={onSelectScanElement}
          onSelectScanHop={onSelectScanHop}
          miniDrcViolations={miniDrcViolations}
          showMiniDrcOverlay={showMiniDrcOverlay}
        />

        <FloorplanStageOverlays
          cellPackStore={cellPackStore}
          cellNamePackStore={cellNamePackStore}
          glHibernated={glHibernated}
          glCanvasEpoch={glCanvasEpoch}
          cellGlCanvasRef={cellGlCanvasRef}
          routingCanvasRef={routingCanvasRef}
          detailCanvasRef={detailCanvasRef}
          cellPaintCanvasRef={cellPaintCanvasRef}
          pmkCanvasRef={pmkCanvasRef}
          pmkPackSummary={pmkPackSummary}
          pmkPackLoading={pmkPackLoading}
          pmkView={pmkView}
          onPmkViewChange={onPmkViewChange}
          pinGlCanvasRef={pinGlCanvasRef}
          pinPackStore={pinPackStore}
          showPhysicalPins={showPhysicalPins}
          netRouteEnabled={netRouteEnabled}
          matchedNetPinsSummary={matchedNetPinsSummary}
          ctsGlCanvasRef={ctsGlCanvasRef}
          ctsPackStore={ctsPackStore}
          ctsView={ctsView}
          netRouteGlCanvasRef={netRouteGlCanvasRef}
          netRoutePackSummary={netRoutePackSummary}
          connectivityPackSummary={connectivityPackSummary}
          flylineEnabled={flylineEnabled}
          setFlylineEnabled={setFlylineEnabled}
          flylineMode={flylineMode}
          setFlylineMode={setFlylineMode}
          flylineDirection={flylineDirection}
          setFlylineDirection={setFlylineDirection}
          flylineMaxFanout={flylineMaxFanout}
          setFlylineMaxFanout={setFlylineMaxFanout}
          flylineBundleByModule={flylineBundleByModule}
          setFlylineBundleByModule={setFlylineBundleByModule}
          flylinePinnedTargets={flylinePinnedTargets}
          toggleFlylinePinTargets={toggleFlylinePinTargets}
          flylineActiveTargets={flylineActiveTargets}
          flylineData={flylineData}
          flylineLoading={flylineLoading}
          flylineError={flylineError}
          flylineHoverIndex={flylineHoverIndex}
          setFlylineHoverIndex={setFlylineHoverIndex}
          flylineOverlayRef={flylineOverlayRef}
          schematicTraceOverlay={schematicTraceOverlay}
          onOpenSchematicSplit={onOpenSchematicSplit}
          stageWidth={stageSize.w}
          stageHeight={stageSize.h}
          ctsLongestPaths={ctsLongestPaths}
          focusedLongestClockId={focusedLongestClockId}
          setFocusedLongestClockId={setFocusedLongestClockId}
          setHoveredLongestInfo={setHoveredLongestInfo}
          tool={tool}
          isOffscreenCapture={isOffscreenCapture}
          isDarkTheme={isDarkTheme}
          vbX={vbX}
          vbY={vbY}
          vbW={vbW}
          vbH={vbH}
          k={k}
          px={px}
          screen={screen}
          layers={layers}
          userBounds={userBounds}
          boundDrawDraft={boundDrawDraft}
          boundTransformDraft={boundTransformDraft}
          showUserBoundViolations={showUserBoundViolations}
          sandbox={sandbox}
          canWrite={canWrite}
          boundDrawMode={boundDrawMode}
          boundDrawFfOnly={boundDrawFfOnly}
          selectedUserBoundId={selectedUserBoundId}
          boundAnalyses={boundAnalyses}
          boundStdUtils={boundStdUtils}
          stdUtilContext={effectiveStdUtilContext}
          utilProbes={utilProbes}
          utilProbeResults={effectiveUtilProbeResults}
          selectedUtilProbeId={selectedUtilProbeId}
          onSelectUtilProbe={setSelectedUtilProbeId}
          onUpdateUtilProbePoints={handleUpdateUtilProbePoints}
          onDeleteUtilProbe={handleDeleteUtilProbe}
          onClearUtilProbes={handleClearUtilProbes}
          onFocusBbox={bbox => canvasHandleRef?.current?.focusBbox(bbox, 0.16)}
          onInspectInstanceFromProbe={onInspectInstanceFromProbe}
          utilDraftStore={utilDraftStore}
          instanceUtilResult={instanceUtilResult}
          instanceUtilColor={instanceUtilColor}
          selectedInstanceClusterId={selectedInstanceClusterId}
          onSelectInstanceCluster={onSelectInstanceCluster}
          showInstanceTerritory={showInstanceTerritory}
          showInstanceOutliers={showInstanceOutliers}
          spaceRef={spaceRef}
          onSelectUserBound={onSelectUserBound}
          clientToUm={clientToUm}
          stopArrowPan={stopArrowPan}
          setCanvasDrag={setCanvasDrag}
          ctsActive={ctsActive}
          ctsLongestSinksActive={ctsLongestSinksActive}
          ctsLongestPathSinkScale={ctsLongestPathSinkScale}
          effectiveBlockagesRes={effectiveBlockagesRes}
          selectedBlockageId={selectedBlockageId}
          blockageDrawKind={blockageDrawKind}
          blockageDrawDraft={blockageDrawDraft}
          blockageTransformDraft={blockageTransformDraft}
          selectedBlockage={selectedBlockage}
          activeTargets={activeTargets}
          primaryTarget={primaryTarget}
          haloResizeDraft={haloResizeDraft}
          cellSelectMode={cellSelectMode}
          setSelectedBlockageId={setSelectedBlockageId}
          clearSelection={clearSelection}
          setBlockageDrawKind={setBlockageDrawKind}
          onUserBlockagesChange={onUserBlockagesChange}
          userBlockages={userBlockages}
          subbarHeight={subbarHeight}
          onCancelBoundDrawMode={onCancelBoundDrawMode}
          hasStageSubbar={hasStageSubbar}
          subbarRef={subbarRef}
          selectByFilter={selectByFilter}
          scene={scene}
          hasSram={hasSram}
          hasNonSram={hasNonSram}
          anySelectedUnlocked={anySelectedUnlocked}
          transformSelected={transformSelected}
          allSelectedLocked={allSelectedLocked}
          toggleLockSelected={toggleLockSelected}
          alignEdges={alignEdges}
          stackSelected={stackSelected}
          unplaceSelected={unplaceSelected}
          autoPlaceMacros={autoPlaceMacros}
          channelGapUm={channelGapUm}
          setChannelGapUm={setChannelGapUm}
          sandboxHaloInput={sandboxHaloInput}
          setSandboxHaloInput={setSandboxHaloInput}
          applyUniformHaloToSelected={applyUniformHaloToSelected}
          histRef={histRef}
          undo={undo}
          redo={redo}
          overrides={overrides}
          onOverridesChange={onOverridesChange}
          snapEnabled={snapEnabled}
          setSnapEnabled={setSnapEnabled}
          snapUm={snapUm}
          setSnapUm={setSnapUm}
          hasWarnings={hasWarnings}
          proposalTitle={proposalTitle}
          setProposalTitle={setProposalTitle}
          savingProp={savingProp}
          setSavingProp={setSavingProp}
          onSaveProposal={onSaveProposal}
          downloadClientExport={downloadClientExport}
          onlyChangedTcl={onlyChangedTcl}
          onOnlyChangedTclChange={onOnlyChangedTclChange}
          cleanSlateTcl={cleanSlateTcl}
          onCleanSlateTclChange={onCleanSlateTclChange}
          onOpenAutoPlacementDock={onOpenAutoPlacementDock}
          miniDrcBadge={miniDrcBadge}
          rulerSubMode={rulerSubMode}
          setRulerSubMode={setRulerSubMode}
          setChopBox={setChopBox}
          setChopHover={setChopHover}
          setRulerDraft={setRulerDraft}
          rulerAutoChop={rulerAutoChop}
          setRulerAutoChop={setRulerAutoChop}
          rulerChannelsOnly={rulerChannelsOnly}
          setRulerChannelsOnly={setRulerChannelsOnly}
          rulers={rulers}
          commitRulers={commitRulers}
          rulerSnapOn={rulerSnapOn}
          setRulerSnapOn={setRulerSnapOn}
          rulerManhattan={rulerManhattan}
          setRulerManhattan={setRulerManhattan}
          hasAutoChoppedRuler={hasAutoChoppedRuler}
          rulerObstaclesFor={rulerObstaclesFor}
          makeRulerId={makeRulerId}
          rulerUndoCount={rulerUndoCount}
          undoRulers={undoRulers}
          rulerDraft={rulerDraft}
          selectedModules={selectedModules}
          onSelectModules={handleSelectModulesUnified}
          onClickModule={handleClickModuleUnified}
          onSelectModulesDistinct={handleSelectModulesDistinctUnified}
          selectedMacros={selectedMacrosList}
          cellHoverZoomReady={cellHoverZoomReady}
          setCellSelectMode={setCellSelectMode}
          selectedCells={selectedCells}
          selectionTruncated={selectionTruncated}
          paintedCells={paintedCells}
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
          clearHoveredCell={clearHoveredCell}
          cellLabelLayout={cellLabelLayout}
          groupFlowOverlay={groupFlowOverlay}
          groupOrderByKey={groupOrderByKey}
          cellLegendItems={cellLegendItems}
          draggingFlowId={draggingFlowId}
          selectedModule={selectedModule}
          selectedBistGroup={selectedBistGroup}
          stageSize={stageSize}
          hoveredCellStore={hoveredCellStore}
          hoveredNetRoute={hoveredNetRoute}
          flowDragRef={flowDragRef}
          flowDragMovedRef={flowDragMovedRef}
          currentViewStateRef={currentViewStateRef}
          startPillDrag={startPillDrag}
          startArcDrag={startArcDrag}
          setGroupPillOffsets={setGroupPillOffsets}
          setGroupFlowArcOffsets={setGroupFlowArcOffsets}
          emitViewStateNow={emitViewStateNow}
          setHoveredBistGroup={setHoveredBistGroup}
          setHoveredModule={setHoveredModule}
          setHoveredFlowSegId={setHoveredFlowSegId}
          onSelectBistGroup={onSelectBistGroup}
          onFocusModule={onFocusModule}
          stageRef={stageRef}
          marqueeRef={marqueeRef}
          hasCtsLegend={hasCtsLegend}
          onCtsViewChange={onCtsViewChange}
          ctsDefaultRight={ctsDefaultRight}
          ctsLegendZIndex={ctsLegendZIndex}
          ctsLegendOpen={ctsLegendOpen}
          toggleCtsLegend={toggleCtsLegend}
          resolvedPtPaths={resolvedPtPaths}
          visiblePtPaths={visiblePtPaths}
          ptResolvedCount={ptResolvedCount}
          ptViolatedCount={ptViolatedCount}
          ptDefaultRight={ptDefaultRight}
          ptLegendZIndex={ptLegendZIndex}
          ptPanelOpen={ptPanelOpen}
          togglePtPanel={togglePtPanel}
          setPtImportOpen={setPtImportOpen}
          ptShowWaypoints={ptShowWaypoints}
          setPtShowWaypoints={setPtShowWaypoints}
          fitPtPaths={fitPtPaths}
          clearAllPtPaths={clearAllPtPaths}
          selectedPtPathId={selectedPtPathId}
          setSelectedPtPathId={setSelectedPtPathId}
          hiddenPtPathIds={hiddenPtPathIds}
          expandedPtStagesId={expandedPtStagesId}
          setExpandedPtStagesId={setExpandedPtStagesId}
          setHoveredPtOnCanvas={setHoveredPtOnCanvas}
          setHoveredPtPathId={setHoveredPtPathId}
          togglePtPathVisibility={togglePtPathVisibility}
          removePtPath={removePtPath}
          focusPtCoord={focusPtCoord}
          moduleLayers={moduleLayers}
          onToggleModuleLayer={onToggleModuleLayer}
          moduleShapes={moduleShapes}
          colorBy={colorBy}
          bistVisualGroups={bistVisualGroups}
          baseRightEdge={baseRightEdge}
          modLegendZIndex={modLegendZIndex}
          modLegendOpen={modLegendOpen}
          toggleModLegend={toggleModLegend}
          setModLegendRightSpan={setModLegendRightSpan}
          cellLabelMode={cellLabelMode}
          setCellLabelMode={setCellLabelMode}
          hasCustomFlowOffsets={hasCustomFlowOffsets}
          resetAllFlowOffsets={resetAllFlowOffsets}
          hoveredModule={hoveredModule}
          hoveredBistGroup={hoveredBistGroup}
          focusLegend={focusLegend}
          handleLegendInteracting={handleLegendInteracting}
          routingHeatmapResult={routingHeatmapResult}
          routingPackStore={routingPackStore}
          setDensityMap={setDensityMap}
          setRoutingLayerId={setRoutingLayerId}
          routingMinPct={routingMinPct}
          setRoutingMinPct={setRoutingMinPct}
          densityMapResult={densityMapResult}
          densityMap={densityMap}
          vtCellsActive={vtCellsActive && densityMap === 'vt_ratio'}
          gpuHeatmapKind={gpuHeatmapKind}
          routingRenderInfo={routingRenderInfo}
          selectDensityMap={selectDensityMap}
          hasVtData={hasVtData}
          hasDriveData={hasDriveData}
          canPersistTargetLvt={canPersistTargetLvt}
          vtTargetDraftPct={vtTargetDraftPct}
          setVtTargetDraftPct={setVtTargetDraftPct}
          effectiveTargetLvtPct={effectiveTargetLvtPct}
          vtTargetSaving={vtTargetSaving}
          setVtTargetSavedFlash={setVtTargetSavedFlash}
          vtTargetSavedFlash={vtTargetSavedFlash}
          vtTargetDirty={vtTargetDirty}
          targetLvtPct={targetLvtPct}
          commitVtTarget={commitVtTarget}
          vtFilterMode={vtFilterMode}
          setVtFilterMode={setVtFilterMode}
          vtSplitLlp={vtSplitLlp}
          setVtSplitLlp={setVtSplitLlp}
          vtFocusClass={vtFocusClass}
          setVtFocusClass={setVtFocusClass}
          driveFocusBucket={driveFocusBucket}
          setDriveFocusBucket={setDriveFocusBucket}
          driveMinPct={driveMinPct}
          setDriveMinPct={setDriveMinPct}
          driveRelativeScale={driveRelativeScale}
          setDriveRelativeScale={setDriveRelativeScale}
          driveExcludeClock={driveExcludeClock}
          setDriveExcludeClock={setDriveExcludeClock}
          driveShowHotspots={driveShowHotspots}
          setDriveShowHotspots={setDriveShowHotspots}
          onFocusDriveHotspot={focusDriveHotspot}
          onFocusDriveModule={focusDriveModule}
          hoveredDrive={hoveredDrive}
          vtLegendSpec={vtLegendSpec}
          densityDeltaResult={densityDeltaResult}
          onDensityDeltaChange={onDensityDeltaChange}
          netRouteMode={netRouteMode}
          setNetRouteMode={setNetRouteMode}
          setNetRouteError={setNetRouteError}
          setNetRouteForceViewport={setNetRouteForceViewport}
          netRouteFetchedBoxRef={netRouteFetchedBoxRef}
          netRouteFetchedViasRef={netRouteFetchedViasRef}
          setNetRouteEnabled={setNetRouteEnabled}
          netRouteBuffer={netRouteBuffer}
          netRouteLoading={netRouteLoading}
          netRouteError={netRouteError}
          netRouteZoomedOutForAutoLod={netRouteZoomedOutForAutoLod}
          netRouteLodMaxWidthUm={netRouteLodMaxWidthUm}
          hasRoutingPack={hasRoutingPack}
          routingPackSummary={routingPackSummary}
          onRequestRoutingPack={onRequestRoutingPack}
          netRouteSearchQuery={netRouteSearchQuery}
          setNetRouteSearchQuery={setNetRouteSearchQuery}
          netRouteSearchKind={netRouteSearchKind}
          setNetRouteSearchKind={setNetRouteSearchKind}
          runNetRouteSearch={runNetRouteSearch}
          netRouteCanRunDiff={netRouteCanRunDiff}
          setNetRouteDiffTick={setNetRouteDiffTick}
          netRouteShowDiffContext={netRouteShowDiffContext}
          setNetRouteShowDiffContext={setNetRouteShowDiffContext}
          netRouteLayerMask={netRouteLayerMask}
          setNetRouteLayerMask={setNetRouteLayerMask}
          netRouteShowVias={netRouteShowVias}
          setNetRouteShowVias={setNetRouteShowVias}
          netRouteOpacity={netRouteOpacity}
          setNetRouteOpacity={setNetRouteOpacity}
          focusNetRouteBbox={focusNetRouteBbox}
          netRouteGpuDrawMs={netRouteGpuDrawMs}
          netRouteRendererRef={netRouteRendererRef}
          focusedMatchedPinId={focusedMatchedPinId}
          focusMatchedPin={focusMatchedPin}
          scaleUm={scaleUm}
          zoomAt={zoomAt}
          setView={setView}
          fitLongestPaths={fitLongestPaths}
          hoveredLongestInfo={hoveredLongestInfo}
          popoverRef={popoverRef}
          hoveredSinkRec={hoveredSinkRec}
          sinkTipPos={sinkTipPos}
          hovered={hovered}
          hoveredIsAhb={hoveredIsAhb}
          bistControllerMacroMap={bistControllerMacroMap}
          hoveredPin={hoveredPin}
          hoveredPtPath={hoveredPtPath}
          pinPackRev={pinPackRev}
          schedulePinPackRev={schedulePinPackRev}
          placePopover={placePopover}
          hoveredMacroPins={hoveredMacroPins}
          highlightedCell={highlightedCell}
          stageLoading={stageLoading}
          stageLoadingMode={stageLoadingMode}
          stageLoadingLabel={stageLoadingLabel}
          captureContinuous={captureContinuous}
          setCaptureContinuous={setCaptureContinuous}
          onCaptureFullViewport={handleCaptureFullViewport}
          onCancelCaptureTool={() => onToolChange('inspect')}
          captureToast={captureToast}
          onDismissCaptureToast={dismissCaptureToast}
          onCaptureToastHoverChange={handleCaptureToastHoverChange}
          captureFlashRect={captureFlashRect}
        />
      </div>

      <FloorplanCanvasFooter
        isOffscreenCapture={isOffscreenCapture}
        bottomDock={bottomDock}
        kindsPresent={kindsPresent}
        tool={tool}
        readoutRef={readoutRef}
        densityDeltaResult={densityDeltaResult}
        densityReadoutRef={densityReadoutRef}
        routingHeatmapResult={routingHeatmapResult}
        densityMapResult={densityMapResult}
        dw={dw}
        dh={dh}
        cellPackStore={cellPackStore}
        cellRenderMode={cellRenderMode}
        vtCellsActive={vtCellsActive && densityMap === 'vt_ratio'}
        gpuHeatmapKind={gpuHeatmapKind}
        lod={lod}
        view={view}
        zoomPctRef={zoomPctRef}
        ptImportOpen={ptImportOpen}
        setPtImportOpen={setPtImportOpen}
        scene={scene}
        sandbox={sandbox}
        cellNamePackStore={cellNamePackStore}
        ctsPackStore={ctsPackStore}
        ptPaths={ptPaths}
        handleApplyPtPaths={handleApplyPtPaths}
      />
    </div>
  )
}
