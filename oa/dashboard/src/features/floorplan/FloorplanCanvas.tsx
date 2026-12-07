import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { DropdownMenu, Popover } from 'radix-ui'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import {
  Activity,
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeStart,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeStart,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Cpu,
  Crosshair,
  Download,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  GitBranch,
  Layers,
  LoaderCircle,
  Lock,
  Magnet,
  MapPin,
  Maximize2,
  Minimize2,
  Minus,
  MousePointer2,
  Move,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Route,
  Ruler,
  Save,
  Scan,
  Scissors,
  ShieldBan,
  SplitSquareHorizontal,
  Trash2,
  Undo2,
  Unlock,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  BIST_PALETTE,
  DEF_TO_ICC2,
  evaluateSandboxState,
  flipOrientX,
  flipOrientY,
  generateClientTcl,
  largestInteriorRect,
  macroWorldPolygon,
  normalizeOffsetMap,
  offsetPolygonHalo,
  orientedSize,
  pin1Offset,
  pointInPolygon,
  polygonArea,
  rotateOrient90,
  type BlockageKind,
  type CapturedCanvasSnapshot,
  type ColorBy,
  type DatapathFlow,
  type EditableBlockage,
  type EffectiveMacroBox,
  type FloorplanMetricsData,
  type FloorplanScene,
  type MacroBox,
  type MacroOverride,
  type NetRoutePackSummary,
  type PinMarker,
  type ReviewPin,
} from './floorplanApi'
import {
  drawModuleDetailCanvas,
  getLodTier,
  LOD_LABEL,
  moduleLayerFocusKey,
  prepareModuleRegion,
  type ModuleLayer,
  type PreparedModuleRegion,
} from './moduleContours'
import type { CellPackStore } from './cellPack'
import { areCellsDistinguishable, CellPlacementRenderer, type CellHighlightLayer, type CellRenderMode } from './cellGl'
import {
  CTS_DEPTH_PALETTE,
  CTS_SINK_FLAG_MACRO_CLK,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  type CtsMacroSink,
  type CtsPackStore,
  type CtsViewState,
  clockColorHex,
  depthColorHex,
  metalColorHex,
} from './ctsPack'
import { CtsOverlayRenderer, resolveCtsSinkColorHex } from './ctsGl'
import { computeClockLongestPaths, type CtsClockLongestPath } from './canvas/ctsLongestPath'
import { CtsTargetClockMenu } from './canvas/CtsTargetClockMenu'
import {
  CtsLongestPathBar,
  CtsLongestPathOverlay,
  type CtsLongestPathHoverInfo,
} from './canvas/CtsLongestPathOverlay'
import { NetRouteOverlayRenderer } from './netRouteGl'
import {
  buildDemoNetRouteRenderBuffer,
  fetchNetRouteBinary,
  fetchNetRouteDiffBinary,
  type NetRouteOverlayMode,
  type NetRouteRenderBuffer,
} from './netRoutePack'
import { NetRouteOverlayPanel } from './NetRouteOverlayPanel'
import { PinOverlayRenderer, type PinColorMode } from './pinGl'
import type { MatchedNetPin, MatchedNetPinsSummary, PinPackStore, ResolvedInstancePins } from './pinPack'
import {
  ROUTING_DENSITY_GRADIENT_CSS,
  ROUTING_DENSITY_TICKS,
  type RenderedRoutingHeatmap,
  type RoutingPackStore,
  type RoutingPackSummary,
} from './routingPack'
import {
  buildVtLegendSpec,
  computeDensityDeltaMap,
  computeDensityMap,
  DEFAULT_VT_TARGET_LVT_PCT,
  DENSITY_DELTA_GRADIENT_CSS,
  DENSITY_DELTA_TICKS,
  DENSITY_MAP_META,
  DRIVE_FOCUS_META,
  DRIVE_FOCUS_ORDER,
  formatVtPct,
  hasDriveHeatmapData,
  hasVtHeatmapData,
  isDriveDensityMapMode,
  isVtDensityMapMode,
  isVtLvtFocus,
  normalizeDensityMapMode,
  sampleDensityAtUm,
  sampleDensityDeltaAtUm,
  sampleDriveAtUm,
  sampleVtAtUm,
  VT_DETAIL_CLASS_MAP,
  type DensityMapMode,
  type DriveFocusBucket,
  type VtFilterMode,
  type VtFocusClass,
} from './densityMap'
import {
  buildRulerObstacles,
  chopRulersByBox,
  computeChopSegments,
  expandChannelRuler,
  explodeRulerSegments,
  findClosestRulerHit,
  formatRulerDim,
  getRulerElbow,
  getRulerLegs,
  resolveRulerEnd,
  snapRulerPoint,
  splitRulerAtParam,
  type ChopSegment,
  type RulerDragGuide,
  type RulerItem,
  type RulerSnapResult,
} from './rulerGeometry'
import { FloatingLegendPanel } from './FloatingLegendPanel'
import { PtTimingImportDialog } from './PtTimingImportDialog'
import {
  PT_RESOLUTION_LABEL,
  extractPtLookupCandidates,
  formatPtTime,
  parsePrimeTimeTimingReport,
  resolvePtTimingPaths,
  shortPtName,
  type PtTimingPath,
  type ResolvedPtTimingPath,
} from './ptTiming'
import type { CellKindFilter, CellNamePackStore, ResolvedCellNameEntry } from './cellNamePack'
import {
  USER_BOUND_PALETTE,
  USER_BOUND_TYPE_LABELS,
  allBoundPolygons,
  boundBbox,
  isAxisAlignedRect,
  resizeRectFromHandle,
  translateBoundPoints,
  userBoundToolLabel,
  type BoundContainmentSummary,
  type BoundResizeHandle,
  type UserFloorplanBound,
} from './boundCommands'

import {
  ARROW_KEYS,
  ARROW_PAN_HOLD_DELAY_MS,
  BIST_PILL_PREFIX,
  DEFAULT_CANVAS_LAYERS,
  DENSITY_MODE_ORDER,
  EMPTY_OFFSET_MAP,
  EMPTY_RULERS,
  HUD_HEATMAP_MODES,
  KIND_LABEL,
  KIND_ORDER,
  LAYER_ITEMS,
  MAX_ZOOM,
  MAX_ZOOM_ABS,
  MIN_ZOOM,
  PIN_CLUSTER_SAMPLE_LIMIT,
  PIN_DEDUP_CELL_PX,
  PIN_DIRECTION_KR,
  PIN_DIR_ORDER,
  PIN_LABEL_MAX_COUNT,
  PIN_MARKER_HALF,
  PIN_MARKER_SIZE,
  PIN_SIDE_LABEL,
  PIN_SIDE_ORDER,
  SNAP_PX,
  TOOL_HINT,
  type ActiveChecklistBanner,
  type AlignEdge,
  type ArrowKey,
  type BistVisualGroup,
  type Box,
  type CanvasAuxStateSnapshot,
  type CanvasCameraSnapshot,
  type CanvasCaptureFn,
  type CanvasHandle,
  type CanvasLayerKey,
  type CanvasTool,
  type CanvasViewState,
  type CellLabelMode,
  type CellLegendItem,
  type DragState,
  type Guide,
  type HoveredCellInfo,
  type IndexedPin,
  type LayerKey,
  type MacroKind,
  type MacroOrigin,
  type SnapHit,
  type ViewerTabItem,
  type VisiblePinEntry,
} from './canvas/types'
import {
  DensitySwatch,
  IconButton,
  LayerSwatch,
  formatArea,
  formatLength,
  formatUm,
  hexWithAlpha,
  macroBox,
  matchControllerPath,
  niceStep,
  normalizeHierPath,
  resolveControllerCellNodes,
  resolvePinMarker,
  resolvePinMarkerScale,
  round2,
  scrollOffset,
  truncate,
} from './canvas/helpers'
import { computeCellLabelLayout, computeGroupFlowOverlay } from './canvas/flowLabelLayout'
import { captureFloorplanCanvasSnapshot } from './canvas/canvasCapture'
import { computeCtsMacroOutlineMap, computeCtsMacroSinkBindings } from './canvas/ctsCanvasHelpers'
import { PtTimingOverlay } from './canvas/PtTimingOverlay'
import { RulerOverlay } from './canvas/RulerOverlay'
import { FloatingCtsAndPtPanels } from './canvas/FloatingCtsAndPtPanels'
import { DensityHudOverlay } from './canvas/DensityHudOverlay'
import { CanvasHoverPopover } from './canvas/CanvasHoverPopover'
import { computeBistVisualGroups, computeCellLegendItems } from './canvas/bistAndLegendHelpers'
import { UserBoundsOverlay } from './canvas/UserBoundsOverlay'
import {
  BlockageAndHaloOverlay,
  BlockageSelectionBar,
  type BlockageTransformDraft,
  type HaloResizeDraft,
} from './canvas/BlockageAndHaloOverlay'
import {
  BLOCKAGE_KIND_META,
  allocateBlockageName,
  blockageBbox,
  createNewBlockage,
  deleteUserBlockage,
  findBlockageAtPoint,
  isBlockageRegion,
  makeRectPoints,
  resizeBlockageBbox,
  resolveEffectiveBlockages,
  restoreDefBlockage,
  translateBlockagePoints,
  upsertUserBlockage,
} from './canvas/blockageModel'
import { CellPillOverlay } from './canvas/CellPillOverlay'
import { CellSelectionBar } from './canvas/CellSelectionBar'
import {
  cellHitToSelectedCell,
  drawCellSelectionAndPaintCanvas,
  highlightedEntryToFallbackCell,
  type PaintedCellItem,
  type SelectedCellItem,
} from './canvas/cellPaintOverlay'

export type {
  ActiveChecklistBanner,
  CanvasAuxStateSnapshot,
  CanvasCameraSnapshot,
  CanvasCaptureFn,
  CanvasHandle,
  CanvasLayerKey,
  CanvasTool,
  CanvasViewState,
  ViewerTabItem,
} from './canvas/types'

interface FloorplanCanvasProps {
  scene: FloorplanScene
  compareScene: FloorplanScene | null
  metrics?: FloorplanMetricsData | null
  cellPackStore?: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  pinPackStore?: PinPackStore | null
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
  vtSplitLlp?: boolean
  onVtSplitLlpChange?: (split: boolean) => void
  ctsPackStore?: CtsPackStore | null
  routingPackStore?: RoutingPackStore | null
  routingPackSummary?: RoutingPackSummary | null
  onRequestRoutingPack?: () => void
  fpVersionId?: string | null
  compareFpVersionId?: string | null
  netRoutePackSummary?: NetRoutePackSummary | null
  compareHasNetRoutePack?: boolean
  authRequest?: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  demoMode?: boolean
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
  /** '표시 ▾' 메뉴의 '뷰 프리셋' 탭 본문. onClose로 메뉴를 닫는다. */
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
  moduleLayers: ModuleLayer[]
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
  reviewPins: ReviewPin[]
  onAddPinAt: (xUm: number, yUm: number) => void
  /** False on pure-viewing Window tabs (hides Review Pin & Confluence add-view actions). */
  allowReviewTools?: boolean
  canWrite: boolean
  onlyChangedTcl: boolean
  onOnlyChangedTclChange: (val: boolean) => void
  onSaveProposal: (title: string, note: string) => Promise<void>
  isFullscreen?: boolean
  onToggleFullscreen?: () => void
  fullscreenContextLabel?: string
  fillContainer?: boolean
  isPaneActive?: boolean
  onCameraChange?: (camera: CanvasCameraSnapshot) => void
  onStageContextMenu?: (pos: { clientX: number; clientY: number }) => void
  onViewerTabContextMenu?: (tabId: string, pos: { clientX: number; clientY: number }) => void
  tabbarExtraActions?: ReactNode
  floatingNavRightSpan?: number
  floatingPanelZIndex?: { mod: number; cts: number; pt: number }
  onFocusFloatingPanel?: (panel: 'mod' | 'cts' | 'pt') => void
  userBounds?: UserFloorplanBound[]
  boundAnalyses?: Map<string, BoundContainmentSummary>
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

/** '표시 ▾' 팝오버의 레이어·색상·Heatmap 항목 (팝오버 안 뷰 프리셋 입력과 함께 쓰기 위해 일반 버튼으로 구성). */
function DisplayMenuOption({
  kind,
  checked,
  disabled = false,
  title,
  onClick,
  swatch,
  label,
}: {
  kind: 'radio' | 'checkbox'
  checked: boolean
  disabled?: boolean
  title?: string
  onClick: () => void
  swatch: ReactNode
  label: string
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
      {checked && <span className="fp-layer-check"><Check size={14} aria-hidden="true" /></span>}
    </button>
  )
}


export function FloorplanCanvas({
  scene,
  compareScene,
  metrics = null,
  cellPackStore = null,
  cellNamePackStore = null,
  pinPackStore = null,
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
  vtSplitLlp: vtSplitLlpProp,
  onVtSplitLlpChange,
  ctsPackStore = null,
  routingPackStore = null,
  routingPackSummary = null,
  onRequestRoutingPack,
  fpVersionId = null,
  compareFpVersionId = null,
  netRoutePackSummary = null,
  compareHasNetRoutePack = false,
  authRequest,
  demoMode = false,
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
  moduleLayers,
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
  reviewPins,
  onAddPinAt,
  allowReviewTools = true,
  canWrite,
  onlyChangedTcl,
  onOnlyChangedTclChange,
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
  selectedUserBoundId = null,
  onSelectUserBound,
  showUserBoundViolations = true,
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
  const cellGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const cellPaintCanvasRef = useRef<HTMLCanvasElement>(null)
  const pinGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const pinRendererRef = useRef<PinOverlayRenderer | null>(null)
  const cellRendererRef = useRef<CellPlacementRenderer | null>(null)
  const ctsGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const ctsRendererRef = useRef<CtsOverlayRenderer | null>(null)
  const netRouteGlCanvasRef = useRef<HTMLCanvasElement>(null)
  const netRouteRendererRef = useRef<NetRouteOverlayRenderer | null>(null)
  const netRouteAbortRef = useRef<AbortController | null>(null)
  const netRouteFetchedBoxRef = useRef<[number, number, number, number] | null>(null)
  const netRouteFetchedViasRef = useRef(false)
  const netRouteClientCacheRef = useRef<Array<{
    box: [number, number, number, number]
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
  const [showPhysicalPins, setShowPhysicalPins] = useState(true)
  const [pinColorMode, setPinColorMode] = useState<PinColorMode>('layer')
  const [focusedMatchedPinId, setFocusedMatchedPinId] = useState<string | null>(null)
  const [pinPackRev, setPinPackRev] = useState(0)
  const pinPackRevRafRef = useRef<number | null>(null)
  const isOffscreenCapture = Boolean(captureStageSize)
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
  const [hoveredCell, setHoveredCell] = useState<HoveredCellInfo | null>(null)
  const hoveredCellRef = useRef<HoveredCellInfo | null>(null)
  hoveredCellRef.current = hoveredCell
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
  const vtSplitLlp = vtSplitLlpProp ?? vtSplitLlpLocal
  const setVtSplitLlp = (next: boolean) => {
    setVtSplitLlpLocal(next)
    onVtSplitLlpChange?.(next)
    if (!next) setVtFocusClass('all')
  }
  const [vtTargetDraft, setVtTargetDraft] = useState<string>(() => (targetLvtPct != null ? formatVtPct(targetLvtPct) : ''))
  const [vtTargetSaving, setVtTargetSaving] = useState(false)
  const [vtTargetSavedFlash, setVtTargetSavedFlash] = useState(false)
  const vtTargetFlashTimerRef = useRef<number | null>(null)
  const [driveFocusBucket, setDriveFocusBucket] = useState<DriveFocusBucket>('all')
  const [driveMinPct, setDriveMinPct] = useState<number>(0)
  const [routingLayerId, setRoutingLayerId] = useState<number>(0)
  const [routingMinPct, setRoutingMinPct] = useState<number>(0)
  useEffect(() => {
    setVtFilterMode('all')
    setVtFocusClass('all')
    setDriveFocusBucket('all')
    setDriveMinPct(0)
  }, [scene])
  useEffect(() => {
    if (!vtSplitLlp) setVtFocusClass('all')
  }, [vtSplitLlp])
  useEffect(() => {
    setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
  }, [targetLvtPct, scene.design_name])
  useEffect(() => () => {
    if (vtTargetFlashTimerRef.current !== null) window.clearTimeout(vtTargetFlashTimerRef.current)
  }, [])
  const canPersistTargetLvt = Boolean((canEditTargetLvt ?? canWrite) && onSaveTargetLvtPct)
  const parsedVtTargetDraft = useMemo(() => {
    const trimmed = vtTargetDraft.trim()
    if (!trimmed) return null
    const n = Number(trimmed)
    if (!Number.isFinite(n) || n < 0.1 || n > 100) return undefined
    return Math.round(n * 10) / 10
  }, [vtTargetDraft])
  const effectiveTargetLvtPct = captureViewState
    ? (targetLvtPct ?? null)
    : (parsedVtTargetDraft === undefined ? (targetLvtPct ?? null) : parsedVtTargetDraft)
  const vtTargetDirty =
    parsedVtTargetDraft !== undefined
    && parsedVtTargetDraft !== null
    && parsedVtTargetDraft !== (targetLvtPct ?? null)
  const commitVtTarget = async (nextVal: number | null) => {
    if (!canPersistTargetLvt || !onSaveTargetLvtPct || vtTargetSaving) return
    if (nextVal === (targetLvtPct ?? null)) {
      setVtTargetDraft(nextVal != null ? formatVtPct(nextVal) : '')
      return
    }
    setVtTargetSaving(true)
    try {
      await onSaveTargetLvtPct(nextVal)
      setVtTargetDraft(nextVal != null ? formatVtPct(nextVal) : '')
      setVtTargetSavedFlash(true)
      if (vtTargetFlashTimerRef.current !== null) window.clearTimeout(vtTargetFlashTimerRef.current)
      vtTargetFlashTimerRef.current = window.setTimeout(() => setVtTargetSavedFlash(false), 1600)
    } catch {
      setVtTargetDraft(targetLvtPct != null ? formatVtPct(targetLvtPct) : '')
    } finally {
      setVtTargetSaving(false)
    }
  }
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
  const hasVtData = useMemo(() => hasVtHeatmapData(scene, metrics), [scene, metrics])
  const hasDriveData = useMemo(() => hasDriveHeatmapData(scene, metrics), [scene, metrics])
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
  }, [tool])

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
  const hasStageSubbar = !isOffscreenCapture && (tool === 'sandbox' || tool === 'ruler')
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
    if (!cellPackStore || !allCellNodeIds.length) return
    if (densityMap !== 'off' || densityDeltaOn || layers.cellOutline) {
      cellPackStore.ensureCoverage(allCellNodeIds, () => setCellPackRev(v => v + 1))
    }
  }, [cellPackStore, allCellNodeIds, densityMap, densityDeltaOn, layers.cellOutline])
  useEffect(() => {
    if (!compareCellPackStore || !compareAllCellNodeIds.length || !densityDeltaOn) return
    compareCellPackStore.ensureCoverage(compareAllCellNodeIds, () => setCompareCellPackRev(v => v + 1))
  }, [compareCellPackStore, compareAllCellNodeIds, densityDeltaOn])

  const densityDeltaResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || !densityDeltaOn || !compareScene) return null
    return computeDensityDeltaMap(
      scene,
      cellPackStore,
      allCellNodeIds,
      compareScene,
      compareCellPackStore,
      compareAllCellNodeIds,
    )
  }, [ctsPackStore, ctsView?.enabled, densityDeltaOn, compareScene, scene, cellPackStore, allCellNodeIds, cellPackRev, compareCellPackStore, compareAllCellNodeIds, compareCellPackRev])

  const densityMapResult = useMemo(() => {
    const isCts = Boolean(ctsPackStore && ctsView?.enabled)
    if (isCts || densityDeltaResult || densityMap === 'off' || densityMap === 'routing_density') return null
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
    )
  }, [ctsPackStore, ctsView?.enabled, densityDeltaResult, densityMap, scene, cellPackStore, allCellNodeIds, cellPackRev, metrics, vtFilterMode, effectiveTargetLvtPct, vtSplitLlp, vtFocusClass, driveFocusBucket, driveMinPct])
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

  const moduleShapes = useMemo(() => {
    if (cellPackStore) return []
    return moduleLayers.flatMap(layer => {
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
  }, [cellPackStore, moduleLayers, regionByPath, preparedCache, scene.die_bbox, lod])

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

  // Merge all grouped std-cell layers + BIST controller std-cells into ONE WebGL2 pass per group
  const cellHighlightLayers: CellHighlightLayer[] = useMemo(() => {
    if (!cellPackStore) return []
    const order: string[] = []
    const grouped = new Map<string, { path: string; color: string; focused: boolean; dimmed?: boolean; nodeSet: Set<number> }>()
    for (const layer of moduleLayers) {
      if (layer.isMacro) continue
      const nodeIds = cellPackStore.descendantIdsForPath(layer.path)
      if (!nodeIds.length) continue
      const fKey = moduleLayerFocusKey(layer)
      const focused = fKey === activeFocusModule || layer.path === activeFocusModule
      let entry = grouped.get(fKey)
      if (!entry) {
        entry = { path: fKey, color: layer.color, focused, dimmed: Boolean(activeFocusBist), nodeSet: new Set<number>() }
        grouped.set(fKey, entry)
        order.push(fKey)
      } else if (focused) {
        entry.focused = true
      }
      for (let i = 0; i < nodeIds.length; i++) {
        entry.nodeSet.add(nodeIds[i])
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
          nodeSet: new Set(bg.ctrlNodeIds),
        })
        order.push(bg.key)
      }
    }
    return order.map(k => {
      const e = grouped.get(k)!
      return {
        path: e.path,
        color: e.color,
        focused: e.focused,
        dimmed: e.dimmed,
        nodeIds: Array.from(e.nodeSet),
      }
    })
  }, [cellPackStore, moduleLayers, activeFocusModule, isCtsEnabled, colorBy, bistVisualGroups, activeFocusBist])

  // Aggregate grouped instances + memories into ONE clean legend & on-core label per group
  const cellLegendItems = useMemo(
    () => computeCellLegendItems({
      cellPackStore,
      moduleLayers,
      effectiveMacros: sandbox.effectiveMacros,
      regionByPath,
    }),
    [cellPackStore, moduleLayers, sandbox.effectiveMacros, regionByPath],
  )

  // Ordered map of colored Data Chain groups (1, 2, 3 ...) shared by pills, arrows, and legend
  const groupOrderByKey = useMemo(() => {
    const map = new Map<string, number>()
    let idx = 0
    for (const it of cellLegendItems) {
      if ((it.layer.groupId || it.groupName) && it.anchor) {
        idx += 1
        map.set(it.key, idx)
      }
    }
    return map
  }, [cellLegendItems])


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
      hoveredModule,
      selectedModule,
      activeFocusBist,
      hoveredBistGroup,
      selectedBistGroup,
    ],
  )

  // Ordered colored Data Chain group flow arrows (Group 1 -> Group 2 -> Group 3 ...)
  const groupFlowOverlay = useMemo(
    () => computeGroupFlowOverlay({
      cellLegendItems,
      groupOrderByKey,
      ctsPackStore,
      ctsView,
      layersDatapaths: layers.datapaths,
      cellLabelLayout,
      groupPillOffsets,
      groupFlowArcOffsets,
      k,
      vbX,
      vbY,
      stageSize,
      activeFocusModule,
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
      cellLabelLayout,
      groupPillOffsets,
      groupFlowArcOffsets,
      k,
      vbX,
      vbY,
      stageSize.w,
      stageSize.h,
      activeFocusModule,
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

  function startPillDrag(
    e: React.MouseEvent,
    item: { key: string; rawAx: number; rawAy: number; px: number; py: number; pillW: number; pillH: number },
  ) {
    if (e.button !== 0 || tool !== 'inspect') return
    e.stopPropagation()
    e.preventDefault()
    flowDragCleanupRef.current?.()
    pendingFlowHoverSyncRef.current = null
    flowDragRef.current = { kind: 'pill', id: item.key }
    if (hoveredName) setHoveredName('')
    clearHoveredCell()
    if (hoveredFlowSegId) setHoveredFlowSegId('')
    if (item.key.startsWith(BIST_PILL_PREFIX)) {
      const bName = item.key.slice(BIST_PILL_PREFIX.length)
      if (hoveredModule) setHoveredModule('')
      if (hoveredBistGroup !== bName) setHoveredBistGroup(bName)
    } else {
      if (hoveredBistGroup) setHoveredBistGroup('')
      if (hoveredModule !== item.key) setHoveredModule(item.key)
    }

    const startX = e.clientX
    const startY = e.clientY
    const placedCx = item.px + item.pillW * 0.5
    const placedCy = item.py + item.pillH * 0.5
    const origDxUm = (placedCx - item.rawAx) * k
    const origDyUm = -(placedCy - item.rawAy) * k
    const kSnap = k
    let moved = false
    let finalOffset: [number, number] | null = null

    const onMove = (ev: globalThis.MouseEvent) => {
      const dxPx = ev.clientX - startX
      const dyPx = ev.clientY - startY
      if (!moved && Math.hypot(dxPx, dyPx) < 4) return
      if (!moved) {
        moved = true
        flowDragMovedRef.current = true
        setDraggingFlowId(item.key)
      }
      const nextDx = round2(origDxUm + dxPx * kSnap)
      const nextDy = round2(origDyUm - dyPx * kSnap)
      if (!Number.isFinite(nextDx) || !Number.isFinite(nextDy)) return
      finalOffset = [nextDx, nextDy]
      const nextOffsets = { ...(currentViewStateRef.current.groupPillOffsets || {}), [item.key]: finalOffset }
      currentViewStateRef.current = { ...currentViewStateRef.current, groupPillOffsets: nextOffsets }
      setGroupPillOffsets(prev => ({
        ...prev,
        [item.key]: finalOffset!,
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
      flowDragMovedRef.current = false
    }
    const commitIfMoved = () => {
      if (moved && finalOffset) {
        const nextOffsets = { ...(currentViewStateRef.current.groupPillOffsets || {}), [item.key]: finalOffset }
        const nextState: CanvasViewState = { ...currentViewStateRef.current, groupPillOffsets: nextOffsets }
        currentViewStateRef.current = nextState
        emitViewStateNow(nextState)
        window.setTimeout(() => { flowDragMovedRef.current = false }, 0)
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
      flowDragMovedRef.current = false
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

  function startArcDrag(
    e: React.MouseEvent,
    seg: { id: string; baseMx: number; baseMy: number; mx: number; my: number },
  ) {
    if (e.button !== 0 || tool !== 'inspect') return
    e.stopPropagation()
    e.preventDefault()
    flowDragCleanupRef.current?.()
    pendingFlowHoverSyncRef.current = null
    flowDragRef.current = { kind: 'arc', id: seg.id }
    if (hoveredName) setHoveredName('')
    clearHoveredCell()
    if (hoveredModule) setHoveredModule('')
    if (hoveredFlowSegId !== seg.id) setHoveredFlowSegId(seg.id)

    const startX = e.clientX
    const startY = e.clientY
    const origDxUm = (seg.mx - seg.baseMx) * k
    const origDyUm = -(seg.my - seg.baseMy) * k
    const kSnap = k
    let moved = false
    let finalOffset: [number, number] | null = null

    const onMove = (ev: globalThis.MouseEvent) => {
      const dxPx = ev.clientX - startX
      const dyPx = ev.clientY - startY
      if (!moved && Math.hypot(dxPx, dyPx) < 3) return
      if (!moved) {
        moved = true
        setDraggingFlowId(seg.id)
      }
      const nextDx = round2(origDxUm + dxPx * kSnap)
      const nextDy = round2(origDyUm - dyPx * kSnap)
      if (!Number.isFinite(nextDx) || !Number.isFinite(nextDy)) return
      finalOffset = [nextDx, nextDy]
      const nextOffsets = { ...(currentViewStateRef.current.groupFlowArcOffsets || {}), [seg.id]: finalOffset }
      currentViewStateRef.current = { ...currentViewStateRef.current, groupFlowArcOffsets: nextOffsets }
      setGroupFlowArcOffsets(prev => ({
        ...prev,
        [seg.id]: finalOffset!,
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
    }
    const commitIfMoved = () => {
      if (moved && finalOffset) {
        const nextOffsets = { ...(currentViewStateRef.current.groupFlowArcOffsets || {}), [seg.id]: finalOffset }
        const nextState: CanvasViewState = { ...currentViewStateRef.current, groupFlowArcOffsets: nextOffsets }
        currentViewStateRef.current = nextState
        emitViewStateNow(nextState)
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

  // Expose live high-DPI canvas snapshot capture (SVG + WebGL2 Cell View + Hard Macro colors + labels)
  const captureFnRef = useRef<CanvasCaptureFn>(async () => null)
  captureFnRef.current = opts => captureFloorplanCanvasSnapshot({
    svg: svgRef.current,
    stage: stageRef.current,
    cellGlCanvas: cellGlCanvasRef.current,
    cellPaintCanvas: cellPaintCanvasRef.current,
    hasCellPaintOverlay: paintedCells.size > 0 || selectedCells.size > 0 || Boolean(highlightedCell),
    detailCanvas: detailCanvasRef.current,
    ctsGlCanvas: ctsGlCanvasRef.current,
    stageSize,
    ctsPackStore,
    ctsView,
    ctsLongestPaths,
    showLongestPathGenPoints: ctsView?.showLongestPathGenPoints !== false,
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

  const canvasAuxRef = useRef({
    vtFilterMode,
    vtSplitLlp,
    vtFocusClass,
    effectiveTargetLvtPct,
    targetLvtPct: targetLvtPct ?? null,
    driveFocusBucket,
    driveMinPct,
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
    cellSelectMode,
    snapEnabled,
    snapUm,
    moduleLayers,
    onToggleModuleLayer,
    setVtSplitLlp,
    resetAllFlowOffsets,
    handleApplyPtPaths,
    clearAllPtPaths,
    removePtPath,
    togglePtPathVisibility,
    focusPtCoord,
    undoRulers,
    onOnlyChangedTclChange,
  })
  canvasAuxRef.current = {
    vtFilterMode,
    vtSplitLlp,
    vtFocusClass,
    effectiveTargetLvtPct,
    targetLvtPct: targetLvtPct ?? null,
    driveFocusBucket,
    driveMinPct,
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
    cellSelectMode,
    snapEnabled,
    snapUm,
    moduleLayers,
    onToggleModuleLayer,
    setVtSplitLlp,
    resetAllFlowOffsets,
    handleApplyPtPaths,
    clearAllPtPaths,
    removePtPath,
    togglePtPathVisibility,
    focusPtCoord,
    undoRulers,
    onOnlyChangedTclChange,
  }

  const canvasOpsRef = useRef<{
    ctsLongestPaths: readonly CtsClockLongestPath[]
    fitLongestPaths: (targets: readonly CtsClockLongestPath[]) => void
    netRoutePackSummary: NetRoutePackSummary | null | undefined
    netRouteBuffer: NetRouteRenderBuffer | null
    netRouteCanRunDiff: boolean
    runNetRouteSearch: (overrideQuery?: string, overrideKind?: 'prefix' | 'exact') => void
    matchedNetPinsSummary: MatchedNetPinsSummary | null
    focusMatchedPin: (mp: MatchedNetPin) => void
    pinPackStore: PinPackStore | null | undefined
    clearCellSelection: (syncExternal?: boolean) => void
    paintSelectedCells: (color: string) => void
    unpaintSelectedCells: () => void
    focusSelectedCells: () => void
    focusCellsList: (items: Iterable<SelectedCellItem>) => void
    selectPaintedColorGroup: (color: string, focus?: boolean) => void
    clearPaintedColorGroup: (color: string) => void
    clearAllPaintedCells: () => void
    rulerObstacles: ReturnType<typeof buildRulerObstacles>
    undo: () => void
    redo: () => void
    canWrite: boolean
    downloadClientExport: (format: 'innovus' | 'icc2' | 'csv', overrideOnlyChanged?: boolean) => void
    onSelectCell?: (entry: ResolvedCellNameEntry | null) => void
    onRequestRoutingPack?: () => void
    routingPackSummary?: RoutingPackSummary | null
    routingPackStore?: RoutingPackStore | null
    avgCellHeightUm: number
  } | null>(null)

  useEffect(() => {
    if (!canvasHandleRef) return
    canvasHandleRef.current = {
      capture: opts => captureFnRef.current(opts),
      getViewState: () => ({
        ...currentViewStateRef.current,
        layers: { ...currentViewStateRef.current.layers },
        groupPillOffsets: normalizeOffsetMap(currentViewStateRef.current.groupPillOffsets),
        groupFlowArcOffsets: normalizeOffsetMap(currentViewStateRef.current.groupFlowArcOffsets),
      }),
      getStageSize: () => ({ w: stageSizeRef.current.w, h: stageSizeRef.current.h }),
      getRulers: () => rulersRef.current.map(r => ({ ...r })),
      applyViewState: next => {
        stopArrowPan()
        if (viewSyncTimerRef.current !== null) {
          window.clearTimeout(viewSyncTimerRef.current)
          viewSyncTimerRef.current = null
        }
        const gen = ++applyGenRef.current
        suppressViewSyncRef.current = true
        const nextLayers = next.layers ? { ...DEFAULT_CANVAS_LAYERS, ...next.layers } : currentViewStateRef.current.layers
        const nextDensityMap: DensityMapMode = next.densityMap !== undefined
          ? normalizeDensityMapMode(next.densityMap)
          : (next.layers ? (next.layers.density ? 'cell_fc' : 'off') : normalizeDensityMapMode(currentViewStateRef.current.densityMap))
        const nextZoom = next.zoom ?? currentViewStateRef.current.zoom
        const nextPanX = next.panX ?? currentViewStateRef.current.panX
        const nextPanY = next.panY ?? currentViewStateRef.current.panY
        const nextCellLabelMode = next.cellLabelMode ?? currentViewStateRef.current.cellLabelMode
        const nextPillOffsets = next.groupPillOffsets !== undefined
          ? normalizeOffsetMap(next.groupPillOffsets)
          : normalizeOffsetMap(currentViewStateRef.current.groupPillOffsets)
        const nextArcOffsets = next.groupFlowArcOffsets !== undefined
          ? normalizeOffsetMap(next.groupFlowArcOffsets)
          : normalizeOffsetMap(currentViewStateRef.current.groupFlowArcOffsets)

        currentViewStateRef.current = {
          layers: { ...nextLayers },
          densityMap: nextDensityMap,
          zoom: nextZoom,
          panX: nextPanX,
          panY: nextPanY,
          cellOpacity: 1.0,
          cellBlurStrength: 1.0,
          cellLabelMode: nextCellLabelMode,
          groupPillOffsets: nextPillOffsets,
          groupFlowArcOffsets: nextArcOffsets,
        }

        if (next.layers) setLayers(nextLayers)
        if (next.densityMap !== undefined || next.layers) {
          if (nextDensityMap === 'routing_density') {
            const ops = canvasOpsRef.current
            if (ops && !ops.routingPackStore && ops.routingPackSummary) {
              ops.onRequestRoutingPack?.()
            }
          }
          setDensityMap(nextDensityMap)
        }
        if (next.zoom !== undefined || next.panX !== undefined || next.panY !== undefined) {
          setView(prev => ({
            zoom: next.zoom ?? prev.zoom,
            panX: next.panX ?? prev.panX,
            panY: next.panY ?? prev.panY,
          }))
        }
        if (next.cellLabelMode !== undefined) setCellLabelMode(next.cellLabelMode)
        if (next.groupPillOffsets !== undefined) setGroupPillOffsets(nextPillOffsets)
        if (next.groupFlowArcOffsets !== undefined) setGroupFlowArcOffsets(nextArcOffsets)
        setHoveredName('')
        setHoveredPinId(null)
        setHoveredModule('')
        releaseViewSyncSuppression(gen)
      },
      setCamera: next => {
        const cur = currentViewStateRef.current
        if (
          Math.abs(cur.zoom - next.zoom) < 1e-4 &&
          Math.abs(cur.panX - next.panX) < 1e-5 &&
          Math.abs(cur.panY - next.panY) < 1e-5
        ) {
          return
        }
        suppressCameraBroadcastRef.current = true
        currentViewStateRef.current = {
          ...cur,
          zoom: next.zoom,
          panX: next.panX,
          panY: next.panY,
        }
        setView({ zoom: next.zoom, panX: next.panX, panY: next.panY })
      },
      focusPoint: (xUm, yUm, minZoom = 1.6) => {
        setView(prev => ({
          zoom: Math.max(prev.zoom, minZoom),
          panX: xUm - centerX,
          panY: -yUm - centerY,
        }))
      },
      focusBbox: (bbox, paddingRatio = 0.28) => {
        const aux = canvasAuxRef.current
        const [bx0, by0, bx1, by1] = bbox
        const minX = Math.min(bx0, bx1)
        const maxX = Math.max(bx0, bx1)
        const minY = Math.min(by0, by1)
        const maxY = Math.max(by0, by1)
        const spanX = Math.max(maxX - minX, Math.min(aux.dw, aux.dh) * 0.06)
        const spanY = Math.max(maxY - minY, Math.min(aux.dw, aux.dh) * 0.06)
        const pad = Math.max(0.05, Math.min(1, paddingRatio))
        const padX = Math.max(12, spanX * pad)
        const padY = Math.max(12, spanY * pad)
        const targetW = spanX + padX * 2
        const targetH = spanY + padY * 2
        const auxMaxZoom = Math.min(MAX_ZOOM_ABS, Math.max(MAX_ZOOM, Math.ceil(Math.max(aux.baseW, aux.baseH) / 0.01)))
        const nextZoom = Math.min(auxMaxZoom, Math.max(1, Math.min(aux.baseW / targetW, aux.baseH / targetH)))
        const midX = (minX + maxX) * 0.5
        const midY = (minY + maxY) * 0.5
        stopArrowPan()
        setView({
          zoom: Number(nextZoom.toFixed(4)),
          panX: midX - aux.centerX,
          panY: -midY - aux.centerY,
        })
      },
      fitToDie: () => {
        stopArrowPan()
        setView({ zoom: 1, panX: 0, panY: 0 })
      },
      setHeatmapOptions: opts => {
        const aux = canvasAuxRef.current
        if (opts.vtSplitLlp !== undefined) aux.setVtSplitLlp(opts.vtSplitLlp)
        if (opts.vtFocusClass !== undefined) setVtFocusClass(opts.vtFocusClass)
        if (opts.vtTargetPct !== undefined) {
          const clampedTarget = Math.max(0.1, Math.min(100, Math.round(opts.vtTargetPct * 10) / 10))
          setVtTargetDraft(formatVtPct(clampedTarget))
        }
        if (opts.vtFilterMode !== undefined) {
          setVtFilterMode(opts.vtFilterMode)
        } else if (opts.vtMinLvtPct !== undefined) {
          const clamped = Math.max(0, Math.min(100, Math.round(opts.vtMinLvtPct)))
          if (clamped <= 0) {
            setVtFilterMode('all')
            const saved = aux.targetLvtPct
            setVtTargetDraft(saved != null ? formatVtPct(saved) : '')
          } else {
            setVtTargetDraft(formatVtPct(Math.max(0.1, clamped)))
            setVtFilterMode('over')
          }
        }
        if (opts.driveFocusBucket !== undefined) setDriveFocusBucket(opts.driveFocusBucket)
        if (opts.driveMinPct !== undefined) setDriveMinPct(Math.max(0, Math.min(100, Math.round(opts.driveMinPct))))
        if (opts.routingLayerId !== undefined) setRoutingLayerId(opts.routingLayerId)
        if (opts.routingMinPct !== undefined) setRoutingMinPct(Math.max(0, Math.min(150, Math.round(opts.routingMinPct))))
      },
      setFloatingPanels: opts => {
        if (opts.modLegendOpen !== undefined) setModLegendOpen(opts.modLegendOpen)
        if (opts.ctsLegendOpen !== undefined) setCtsLegendOpen(opts.ctsLegendOpen)
        if (opts.ptPanelOpen !== undefined) setPtPanelOpen(opts.ptPanelOpen)
      },
      setPhysicalPinsState: opts => {
        if (opts.enabled !== undefined) setShowPhysicalPins(opts.enabled)
        if (opts.colorMode !== undefined) setPinColorMode(opts.colorMode)
      },
      setNetRoutesState: opts => {
        const ops = canvasOpsRef.current
        if (!ops?.netRoutePackSummary) {
          return { ok: false, detail: '이 버전에 Net Routes (DAFPNET1) 데이터가 없습니다.' }
        }
        if (opts.mode === 'diff' && !ops.netRouteCanRunDiff) {
          return { ok: false, detail: 'ECO Diff를 실행하려면 DAFPNET1이 있는 비교 버전을 먼저 선택해야 합니다.' }
        }
        if (opts.enabled !== undefined) setNetRouteEnabled(opts.enabled)
        if (opts.mode !== undefined) {
          setNetRouteMode(opts.mode)
          if (opts.mode === 'diff') setNetRouteDiffTick(t => t + 1)
        }
        if (opts.showVias !== undefined) setNetRouteShowVias(opts.showVias)
        if (opts.opacity !== undefined) setNetRouteOpacity(Math.max(0.1, Math.min(1, opts.opacity)))
        if (opts.showDiffContext !== undefined) setNetRouteShowDiffContext(opts.showDiffContext)
        if (opts.forceViewport !== undefined) setNetRouteForceViewport(opts.forceViewport)
        if (opts.layers !== undefined) {
          if (opts.layers === 'all') {
            setNetRouteLayerMask(0xffffff)
          } else if (opts.layers === 'none') {
            setNetRouteLayerMask(0)
          } else {
            const metalLayers = ops.netRouteBuffer?.meta.metal_layers?.length
              ? ops.netRouteBuffer.meta.metal_layers
              : (ops.netRoutePackSummary.metal_layers?.length ? ops.netRoutePackSummary.metal_layers : ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'])
            const upperWanted = new Set(opts.layers.map(l => l.trim().toUpperCase()))
            let mask = 0
            for (let i = 0; i < Math.min(24, metalLayers.length); i++) {
              if (upperWanted.has(metalLayers[i].toUpperCase())) mask |= 1 << i
            }
            setNetRouteLayerMask(mask)
          }
        }
        return { ok: true, detail: 'Net Routes 상태 업데이트' }
      },
      searchNetRoutes: (query, kind = 'prefix', enable = true) => {
        const ops = canvasOpsRef.current
        if (!ops?.netRoutePackSummary) {
          return { ok: false, detail: '이 버전에 Net Routes (DAFPNET1) 데이터가 없습니다.' }
        }
        const trimmed = query.trim()
        if (!trimmed) return { ok: false, detail: '검색할 넷 이름 또는 프리픽스가 비어 있습니다.' }
        if (enable) setNetRouteEnabled(true)
        setNetRouteMode('search')
        setNetRouteSearchQuery(trimmed)
        setNetRouteSearchKind(kind)
        ops.runNetRouteSearch(trimmed, kind)
        return { ok: true, detail: `Net Routes ${kind === 'exact' ? '정확' : '프리픽스'} 검색: ${trimmed}` }
      },
      getMatchedNetPins: () => {
        const ops = canvasOpsRef.current
        return ops?.matchedNetPinsSummary?.items ?? []
      },
      focusMatchedNetPin: opts => {
        const ops = canvasOpsRef.current
        const items = ops?.matchedNetPinsSummary?.items ?? []
        if (!items.length) {
          return { ok: false, detail: '현재 활성 배선과 매칭된 물리 핀이 없습니다.' }
        }
        let target: MatchedNetPin | undefined
        if (opts.pinId) {
          target = items.find(p => p.id === opts.pinId)
        }
        if (!target && opts.pinName) {
          const q = opts.pinName.toLowerCase()
          target = items.find(p => `${p.instLabel}/${p.pinName}`.toLowerCase().includes(q) || p.pinName.toLowerCase() === q)
        }
        if (!target && opts.index !== undefined) {
          const idx = Math.max(0, Math.min(items.length - 1, Math.trunc(opts.index)))
          target = items[idx]
        }
        if (!target) target = items[0]
        ops?.focusMatchedPin(target)
        return { ok: true, detail: `매칭 핀 포커스: ${target.instLabel}/${target.pinName} (${target.layer})` }
      },
      controlCellsSelection: cmd => {
        const ops = canvasOpsRef.current
        if (cmd.selectMode !== undefined) setCellSelectMode(cmd.selectMode)
        if (cmd.mode === 'clear') {
          ops?.clearCellSelection(true)
          return { ok: true, count: 0, detail: '셀 선택 해제' }
        }
        const entries = cmd.entries ?? []
        if (!entries.length) {
          return { ok: true, count: selectedCellsRef.current.size, detail: cmd.selectMode !== undefined ? `셀 선택 모드 ${cmd.selectMode ? 'ON' : 'OFF'}` : '변경된 셀 없음' }
        }
        const next = cmd.mode === 'add' ? new Map(selectedCellsRef.current) : new Map<string, SelectedCellItem>()
        const avgH = ops?.avgCellHeightUm ?? 1.2
        for (const entry of entries) {
          const item = highlightedEntryToFallbackCell(entry, avgH)
          next.set(item.key, item)
        }
        setSelectedCells(next)
        setSelectionTruncated(false)
        if (next.size === 1 && entries.length === 1 && ops?.onSelectCell) {
          lastCanvasEmittedCellRef.current = entries[0].fullPath
          ops.onSelectCell(entries[0])
        } else if (ops?.onSelectCell && next.size !== 1) {
          lastCanvasEmittedCellRef.current = '__clearing__'
          ops.onSelectCell(null)
        }
        if (cmd.focus !== false && next.size > 0) {
          ops?.focusCellsList(next.values())
        }
        return { ok: true, count: next.size, detail: `셀 ${next.size}개 선택` }
      },
      controlCellsPaint: cmd => {
        const ops = canvasOpsRef.current
        if (!ops) return { ok: false, detail: '캔버스가 준비되지 않았습니다.' }
        if (cmd.action === 'clear_all') {
          ops.clearAllPaintedCells()
          return { ok: true, detail: '모든 셀 색칠 해제' }
        }
        if (cmd.action === 'focus_selected') {
          if (selectedCellsRef.current.size === 0) return { ok: false, detail: '선택된 셀이 없습니다.' }
          ops.focusSelectedCells()
          return { ok: true, detail: `선택 셀 ${selectedCellsRef.current.size}개 포커스` }
        }
        if (cmd.action === 'unpaint') {
          if (selectedCellsRef.current.size === 0) return { ok: false, detail: '선택된 셀이 없습니다.' }
          ops.unpaintSelectedCells()
          return { ok: true, detail: `선택 셀 ${selectedCellsRef.current.size}개 색칠 해제` }
        }
        const color = (cmd.color || '#ef4444').trim()
        if (cmd.action === 'paint') {
          if (selectedCellsRef.current.size === 0) return { ok: false, detail: '색칠할 선택 셀이 없습니다. 먼저 cells.select로 셀을 선택하세요.' }
          ops.paintSelectedCells(color)
          return { ok: true, detail: `선택 셀 ${selectedCellsRef.current.size}개 색칠 (${color})` }
        }
        if (cmd.action === 'select_color') {
          ops.selectPaintedColorGroup(color, Boolean(cmd.focus))
          return { ok: true, detail: `색칠 그룹 선택 (${color})` }
        }
        if (cmd.action === 'clear_color') {
          ops.clearPaintedColorGroup(color)
          return { ok: true, detail: `색칠 그룹 해제 (${color})` }
        }
        return { ok: false, detail: '알 수 없는 셀 색칠 동작입니다.' }
      },
      resetFlowOffsets: () => {
        canvasAuxRef.current.resetAllFlowOffsets()
      },
      fitCtsLongestPaths: () => {
        const ops = canvasOpsRef.current
        if (!ops?.ctsLongestPaths.length) {
          return { ok: false, detail: '현재 표시 중인 CTS 최장 경로가 없습니다.' }
        }
        ops.fitLongestPaths(ops.ctsLongestPaths)
        return { ok: true, detail: `CTS 최장 경로 ${ops.ctsLongestPaths.length}개 맞춤 확대` }
      },
      setSandboxSnapOptions: opts => {
        if (opts.enabled !== undefined) setSnapEnabled(opts.enabled)
        if (opts.gridUm !== undefined) setSnapUm(opts.gridUm)
      },
      runSandboxHistory: direction => {
        const ops = canvasOpsRef.current
        if (!ops?.canWrite) return { ok: false, detail: '쓰기 권한이 없어 Sandbox 실행 취소를 수행할 수 없습니다.' }
        if (direction === 'undo') {
          if (!histRef.current.undo.length) return { ok: false, detail: '되돌릴 Sandbox 이력이 없습니다.' }
          ops.undo()
          return { ok: true, detail: 'Sandbox 실행 취소 (Undo)' }
        }
        if (!histRef.current.redo.length) return { ok: false, detail: '다시 실행할 Sandbox 이력이 없습니다.' }
        ops.redo()
        return { ok: true, detail: 'Sandbox 다시 실행 (Redo)' }
      },
      exportSandboxTcl: (format, onlyChanged) => {
        const ops = canvasOpsRef.current
        if (!ops) return { ok: false, detail: '캔버스가 준비되지 않았습니다.' }
        if (onlyChanged !== undefined) canvasAuxRef.current.onOnlyChangedTclChange(onlyChanged)
        ops.downloadClientExport(format, onlyChanged)
        return { ok: true, detail: `Sandbox ${format.toUpperCase()} 파일 내보내기 완료` }
      },
      addRuler: (x1, y1, x2, y2, opts) => {
        const aux = canvasAuxRef.current
        const nextItem: RulerItem = {
          id: makeRulerId(),
          x1,
          y1,
          x2,
          y2,
          manhattan: opts?.manhattan ? 'hv' : undefined,
          autoChop: aux.rulerAutoChop,
          channelsOnly: aux.rulerChannelsOnly,
        }
        commitRulers(prev => [...prev, nextItem])
      },
      setRulers: items => {
        setRulerState({ items: items.map(r => ({ ...r })), undo: [] })
      },
      clearRulers: () => {
        commitRulers(() => [])
        setRulerDraft(null)
      },
      setRulerOptions: opts => {
        const aux = canvasAuxRef.current
        const ops = canvasOpsRef.current
        if (opts.subMode !== undefined) setRulerSubMode(opts.subMode)
        if (opts.autoChop !== undefined) setRulerAutoChop(opts.autoChop)
        if (opts.channelsOnly !== undefined) setRulerChannelsOnly(opts.channelsOnly)
        if (opts.snapOn !== undefined) setRulerSnapOn(opts.snapOn)
        if (opts.manhattan !== undefined) setRulerManhattan(opts.manhattan)
        if (opts.undo) {
          aux.undoRulers()
          return { ok: true, detail: '자 실행 취소' }
        }
        if (opts.removeIndex !== undefined) {
          const cur = rulersRef.current
          if (opts.removeIndex < 0 || opts.removeIndex >= cur.length) {
            return { ok: false, detail: `자 인덱스(${opts.removeIndex})가 범위를 벗어났습니다.` }
          }
          commitRulers(prev => prev.filter((_, idx) => idx !== opts.removeIndex))
          return { ok: true, detail: `자 #${opts.removeIndex + 1} 삭제` }
        }
        if (opts.explode && ops) {
          commitRulers(prev => prev.flatMap(r => (r.autoChop || r.manhattan ? explodeRulerSegments(r, ops.rulerObstacles, makeRulerId) : [r])))
          return { ok: true, detail: '자동 분할 자를 개별 자로 분해' }
        }
        return { ok: true, detail: '자 옵션 업데이트' }
      },
      controlPtTiming: cmd => {
        const aux = canvasAuxRef.current
        if (cmd.action === 'open_panel') {
          setPtPanelOpen(true)
          setFrontLegend('pt')
          return { ok: true, detail: 'PT 타이밍 패널 열기' }
        }
        if (cmd.action === 'close_panel') {
          setPtPanelOpen(false)
          return { ok: true, detail: 'PT 타이밍 패널 닫기' }
        }
        if (cmd.action === 'open_import') {
          setPtImportOpen(true)
          return { ok: true, detail: 'PT 타이밍 임포트 창 열기' }
        }
        if (cmd.action === 'import_text') {
          const raw = (cmd.reportText || '').trim()
          if (!raw) return { ok: false, detail: '파싱할 PrimeTime 리포트 텍스트가 비어 있습니다.' }
          const parsed = parsePrimeTimeTimingReport(raw)
          if (!parsed.paths.length) return { ok: false, detail: '유효한 PrimeTime 경로를 파싱하지 못했습니다.' }
          aux.handleApplyPtPaths(parsed.paths, cmd.importMode === 'append' ? 'append' : 'replace')
          return { ok: true, detail: `PT 타이밍 경로 ${parsed.paths.length}개 임포트 (${parsed.format})` }
        }
        if (cmd.action === 'clear_all') {
          aux.clearAllPtPaths()
          return { ok: true, detail: 'PT 타이밍 경로 전체 삭제' }
        }
        if (cmd.action === 'toggle_waypoints') {
          setPtShowWaypoints(prev => (cmd.showWaypoints !== undefined ? cmd.showWaypoints : !prev))
          return { ok: true, detail: 'PT 경유지 표시 전환' }
        }
        if (!aux.resolvedPtPaths.length) {
          return { ok: false, detail: '임포트된 PT 타이밍 경로가 없습니다.' }
        }
        if (cmd.action === 'fit_all') {
          fitPtPaths(aux.visiblePtPaths.length ? aux.visiblePtPaths : aux.resolvedPtPaths)
          return { ok: true, detail: `PT 경로 ${aux.visiblePtPaths.length || aux.resolvedPtPaths.length}개 맞춤 확대` }
        }
        const target = cmd.pathId
          ? aux.resolvedPtPaths.find(rp => rp.path.id === cmd.pathId || String(rp.path.index + 1) === cmd.pathId)
          : aux.resolvedPtPaths[0]
        if (!target) {
          return { ok: false, detail: `PT 경로 '${cmd.pathId}'를 찾지 못했습니다.` }
        }
        if (cmd.action === 'select') {
          setSelectedPtPathId(target.path.id)
          setPtPanelOpen(true)
          setFrontLegend('pt')
          fitPtPaths([target])
          return { ok: true, detail: `PT 경로 #${target.path.index + 1} 선택 및 확대` }
        }
        if (cmd.action === 'toggle_path') {
          aux.togglePtPathVisibility(target.path.id)
          return { ok: true, detail: `PT 경로 #${target.path.index + 1} 표시 전환` }
        }
        if (cmd.action === 'remove_path') {
          aux.removePtPath(target.path.id)
          return { ok: true, detail: `PT 경로 #${target.path.index + 1} 삭제` }
        }
        if (cmd.action === 'focus_stage') {
          const idx = Math.max(0, Math.trunc(cmd.stageIndex ?? 0))
          const stagePt = target.stages[idx]?.resolved
          if (stagePt && stagePt.x !== null && stagePt.y !== null) {
            setSelectedPtPathId(target.path.id)
            setExpandedPtStagesId(target.path.id)
            aux.focusPtCoord(stagePt.x, stagePt.y)
            return { ok: true, detail: `PT 경로 #${target.path.index + 1} 스테이지 #${idx + 1} 포커스` }
          }
          const wp = target.waypoints[idx]
          if (wp) {
            setSelectedPtPathId(target.path.id)
            aux.focusPtCoord(wp.x, wp.y)
            return { ok: true, detail: `PT 경로 #${target.path.index + 1} 경유지 #${idx + 1} 포커스` }
          }
          return { ok: false, detail: `스테이지 #${idx + 1}의 좌표를 찾지 못했습니다.` }
        }
        if (cmd.action === 'color_hierarchies') {
          const hiers = Array.from(new Set([target.start.hierPath, target.end.hierPath].filter((h): h is string => Boolean(h))))
          if (!hiers.length) return { ok: false, detail: '매칭된 계층이 없습니다.' }
          for (const h of hiers) {
            if (!aux.moduleLayers.some(l => l.path === h)) aux.onToggleModuleLayer(h)
          }
          return { ok: true, detail: `PT 경로 계층 ${hiers.length}개 색칠` }
        }
        return { ok: false, detail: '알 수 없는 PT 동작입니다.' }
      },
      getPtPaths: () => canvasAuxRef.current.resolvedPtPaths,
      getCanvasAuxState: () => {
        const aux = canvasAuxRef.current
        const ops = canvasOpsRef.current
        const effTarget = aux.effectiveTargetLvtPct ?? DEFAULT_VT_TARGET_LVT_PCT
        const vtMinLvtPct = aux.vtFilterMode === 'over'
          ? Math.round(effTarget)
          : aux.vtFilterMode === 'near'
            ? Math.round(effTarget * 0.8)
            : 0
        return {
          vtMinLvtPct,
          vtSplitLlp: aux.vtSplitLlp,
          vtFocusClass: aux.vtFocusClass,
          vtFilterMode: aux.vtFilterMode,
          targetLvtPct: aux.effectiveTargetLvtPct,
          driveFocusBucket: aux.driveFocusBucket,
          driveMinPct: aux.driveMinPct,
          hasVtData: aux.hasVtData,
          hasDriveData: aux.hasDriveData,
          routingLayerId: aux.routingLayerId,
          routingMinPct: aux.routingMinPct,
          modLegendOpen: aux.modLegendOpen,
          ctsLegendOpen: aux.ctsLegendOpen,
          ptPanelOpen: aux.ptPanelOpen,
          ptShowWaypoints: aux.ptShowWaypoints,
          ptPathCount: aux.ptPathsCount,
          rulerCount: rulersRef.current.length,
          rulerSubMode: aux.rulerSubMode,
          rulerAutoChop: aux.rulerAutoChop,
          rulerChannelsOnly: aux.rulerChannelsOnly,
          rulerSnapOn: aux.rulerSnapOn,
          rulerManhattan: aux.rulerManhattan,
          showPhysicalPins: aux.showPhysicalPins,
          pinColorMode: aux.pinColorMode,
          netRouteEnabled: aux.netRouteEnabled,
          netRouteMode: aux.netRouteMode,
          netRouteShowVias: aux.netRouteShowVias,
          netRouteOpacity: aux.netRouteOpacity,
          netRouteShowDiffContext: aux.netRouteShowDiffContext,
          netRouteLayerMask: aux.netRouteLayerMask,
          netRouteSearchQuery: aux.netRouteSearchQuery,
          netRouteSearchKind: aux.netRouteSearchKind,
          netRouteMatchedPinCount: ops?.matchedNetPinsSummary?.items.length ?? 0,
          cellSelectMode: aux.cellSelectMode,
          selectedCellsCount: selectedCellsRef.current.size,
          paintedCellsCount: paintedCellsRef.current.size,
          snapEnabled: aux.snapEnabled,
          snapUm: aux.snapUm,
        }
      },
    }
    return () => { canvasHandleRef.current = null }
  }, [canvasHandleRef, centerX, centerY])

  useEffect(() => {
    return () => {
      cellRendererRef.current?.dispose()
      cellRendererRef.current = null
      ctsRendererRef.current?.dispose()
      ctsRendererRef.current = null
    }
  }, [])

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

  const ctsMacroOutlineMap = useMemo(
    () => computeCtsMacroOutlineMap({
      ctsPackStore,
      ctsView,
      ctsSubtreeNodeIds,
      ctsMacroSinkBindings,
      isDarkTheme,
    }),
    [ctsPackStore, ctsView, ctsSubtreeNodeIds, ctsMacroSinkBindings, isDarkTheme],
  )

  const [focusedLongestClockId, setFocusedLongestClockId] = useState<number | null>(null)
  const [hoveredLongestInfo, setHoveredLongestInfo] = useState<CtsLongestPathHoverInfo | null>(null)

  const ctsLongestPaths = useMemo(
    () => computeClockLongestPaths(ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme),
    [ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme],
  )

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
    if (!ctsPackStore || !ctsView?.enabled || ctsView.selectedSinkIdx === null || ctsView.selectedSinkIdx === undefined) return []
    return ctsPackStore.getSinkPathToRoot(ctsView.selectedSinkIdx)
  }, [ctsPackStore, ctsView?.enabled, ctsView?.selectedSinkIdx])

  const hoveredSinkRec = useMemo(() => {
    if (!ctsPackStore || !ctsView?.enabled || ctsHoveredSinkIdx === null || ctsHoveredSinkIdx === undefined) return null
    return ctsPackStore.getSinkRecord(ctsHoveredSinkIdx)
  }, [ctsPackStore, ctsView?.enabled, ctsHoveredSinkIdx])

  useLayoutEffect(() => {
    const canvas = ctsGlCanvasRef.current
    if (!canvas) return
    if (!ctsPackStore || !ctsView?.enabled) {
      ctsRendererRef.current?.clear()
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
    })
  }, [ctsPackStore, ctsView, ctsSubtreeNodeIds, ctsHoveredNodeId, ctsHoveredSinkIdx, stageSize.w, stageSize.h, vbX, vbY, vbW, vbH, view.zoom, isDarkTheme])

  // ── Data Routes (DAFPNET1) WebGL2 overlay lifecycle, LOD loader & GPU draw ──
  const netRouteLodMaxWidthUm = Math.min(360, Math.max(120, dw * 0.35))
  const netRouteZoomedOutForAutoLod = netRouteMode === 'viewport' && vbW > netRouteLodMaxWidthUm && !netRouteForceViewport
  const netRouteCanRunDiff = Boolean(demoMode || (fpVersionId && compareFpVersionId && compareHasNetRoutePack))

  useEffect(() => {
    return () => {
      netRouteAbortRef.current?.abort()
      netRouteRendererRef.current?.dispose()
      netRouteRendererRef.current = null
      if (pinPackRevRafRef.current !== null) {
        window.cancelAnimationFrame(pinPackRevRafRef.current)
        pinPackRevRafRef.current = null
      }
      pinRendererRef.current?.dispose()
      pinRendererRef.current = null
    }
  }, [])

  useEffect(() => {
    netRouteAbortRef.current?.abort()
    netRouteFetchedBoxRef.current = null
    netRouteFetchedViasRef.current = false
    netRouteClientCacheRef.current = []
    setNetRouteBuffer(null)
    setNetRouteError(null)
    setNetRouteForceViewport(false)
    if (!netRoutePackSummary) setNetRouteEnabled(false)
  }, [fpVersionId, netRoutePackSummary?.pack_id])

  const focusNetRouteBbox = (bbox: [number, number, number, number]) => {
    const [bMinX, bMinY, bMaxX, bMaxY] = bbox
    const spanX = Math.max(bMaxX - bMinX, 10)
    const spanY = Math.max(bMaxY - bMinY, 10)
    const targetW = spanX * 1.4
    const targetH = spanY * 1.4
    const nextZoom = Math.min(effectiveMaxZoom, Math.max(1, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (bMinX + bMaxX) * 0.5
    const midY = (bMinY + bMaxY) * 0.5
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }

  const runNetRouteSearch = (overrideQuery?: string, overrideKind?: 'prefix' | 'exact') => {
    const q = (overrideQuery ?? netRouteSearchQuery).trim()
    const kind = overrideKind ?? netRouteSearchKind
    if (!q || !netRoutePackSummary) return
    netRouteAbortRef.current?.abort()
    const ac = new AbortController()
    netRouteAbortRef.current = ac
    setNetRouteLoading(true)
    setNetRouteError(null)

    if (demoMode) {
      const anchorPins = pinPackStore?.sampleAnchorPinsInBbox(scene.die_bbox, cellPackStore, sandbox.effectiveMacros, 48)
      const demoBuf = buildDemoNetRouteRenderBuffer(scene.die_bbox, 'routes', { prefix: q, anchorPins })
      setNetRouteBuffer(demoBuf)
      setNetRouteLoading(false)
      return
    }
    if (!fpVersionId || !authRequest) {
      setNetRouteLoading(false)
      setNetRouteError('인증 클라이언트를 사용할 수 없습니다.')
      return
    }
    const params = kind === 'exact'
      ? { net_names: q.split(/[\s,]+/).filter(Boolean), include_vias: true, max_nets: 2000, max_segments: 200_000 }
      : { net_prefix: q, include_vias: true, max_nets: 5000, max_segments: 200_000 }
    fetchNetRouteBinary(authRequest, fpVersionId, params, ac.signal)
      .then(buf => {
        if (!ac.signal.aborted) {
          setNetRouteBuffer(buf)
          setNetRouteLoading(false)
        }
      })
      .catch(err => {
        if (ac.signal.aborted) return
        setNetRouteError(err instanceof Error ? err.message : '배선 조회 실패')
        setNetRouteLoading(false)
      })
  }

  // Only request vias from OA server when vias are enabled AND zoomed in enough for WebGL2 to draw them
  const netRouteViewportPxPerUm = stageSize.w / Math.max(1e-4, vbW)
  const wantViewportVias = netRouteShowVias && netRouteViewportPxPerUm >= 0.5

  // Viewport auto-LOD debounced loader + client LRU viewport cache
  useEffect(() => {
    if (!netRouteEnabled || !netRoutePackSummary || netRouteMode !== 'viewport') return
    if (netRouteZoomedOutForAutoLod) {
      netRouteAbortRef.current?.abort()
      netRouteFetchedBoxRef.current = null
      netRouteFetchedViasRef.current = false
      setNetRouteBuffer(null)
      setNetRouteLoading(false)
      return
    }
    const cadX0 = vbX
    const cadX1 = vbX + vbW
    const cadY0 = -(vbY + vbH)
    const cadY1 = -vbY

    // Skip server refetch if camera stayed inside the 15% overscanned bbox already in GPU VBO
    // (when the loaded buffer was not truncated, zooming in deeper already has 100% of routes in GPU).
    const prev = netRouteFetchedBoxRef.current
    if (
      prev
      && netRouteBuffer
      && netRouteBuffer.meta.mode === 'routes'
      && (!wantViewportVias || netRouteFetchedViasRef.current)
      && cadX0 >= prev[0] && cadX1 <= prev[2] && cadY0 >= prev[1] && cadY1 <= prev[3]
      && (!netRouteBuffer.truncated || (prev[2] - prev[0]) <= vbW * 2.1)
    ) {
      return
    }

    // Client-side LRU cache hit for instant 0ms pan-back / zoom-in
    const cache = netRouteClientCacheRef.current
    for (let i = 0; i < cache.length; i++) {
      const entry = cache[i]
      const eb = entry.box
      if (
        (!wantViewportVias || entry.includeVias)
        && cadX0 >= eb[0] && cadX1 <= eb[2] && cadY0 >= eb[1] && cadY1 <= eb[3]
        && (!entry.buf.truncated || (eb[2] - eb[0]) <= vbW * 2.1)
      ) {
        netRouteAbortRef.current?.abort()
        if (i > 0) {
          cache.splice(i, 1)
          cache.unshift(entry)
        }
        netRouteFetchedBoxRef.current = entry.box
        netRouteFetchedViasRef.current = entry.includeVias
        setNetRouteBuffer(entry.buf)
        setNetRouteLoading(false)
        setNetRouteError(null)
        return
      }
    }

    const timer = window.setTimeout(() => {
      netRouteAbortRef.current?.abort()
      const ac = new AbortController()
      netRouteAbortRef.current = ac
      const padX = vbW * 0.15
      const padY = vbH * 0.15
      const reqBox: [number, number, number, number] = [
        Math.max(x0, cadX0 - padX),
        Math.max(y0, cadY0 - padY),
        Math.min(x1, cadX1 + padX),
        Math.min(y1, cadY1 + padY),
      ]
      setNetRouteLoading(true)
      setNetRouteError(null)
      if (demoMode) {
        const anchorPins = pinPackStore?.sampleAnchorPinsInBbox(reqBox, cellPackStore, sandbox.effectiveMacros, 48)
        const demoBuf = buildDemoNetRouteRenderBuffer(scene.die_bbox, 'routes', { bboxUm: reqBox, anchorPins })
        netRouteFetchedBoxRef.current = reqBox
        netRouteFetchedViasRef.current = true
        setNetRouteBuffer(demoBuf)
        setNetRouteLoading(false)
        return
      }
      if (!fpVersionId || !authRequest) {
        setNetRouteLoading(false)
        return
      }
      fetchNetRouteBinary(
        authRequest,
        fpVersionId,
        {
          bbox_um: reqBox,
          include_vias: wantViewportVias,
          include_net_names: false,
          max_nets: 15_000,
          max_segments: 200_000,
        },
        ac.signal,
      )
        .then(buf => {
          if (!ac.signal.aborted) {
            netRouteFetchedBoxRef.current = reqBox
            netRouteFetchedViasRef.current = wantViewportVias
            const lru = netRouteClientCacheRef.current
            lru.unshift({ box: reqBox, includeVias: wantViewportVias, buf })
            if (lru.length > 8) lru.length = 8
            setNetRouteBuffer(buf)
            setNetRouteLoading(false)
          }
        })
        .catch(err => {
          if (ac.signal.aborted) return
          setNetRouteError(err instanceof Error ? err.message : '배선 로드 실패')
          setNetRouteLoading(false)
        })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [
    netRouteEnabled,
    netRoutePackSummary,
    netRouteMode,
    netRouteZoomedOutForAutoLod,
    wantViewportVias,
    vbX,
    vbY,
    vbW,
    vbH,
    x0,
    y0,
    x1,
    y1,
    demoMode,
    fpVersionId,
    authRequest,
    scene.die_bbox,
  ])

  // ECO Diff auto loader
  useEffect(() => {
    if (!netRouteEnabled || !netRoutePackSummary || netRouteMode !== 'diff') return
    if (!netRouteCanRunDiff) {
      setNetRouteBuffer(null)
      return
    }
    netRouteAbortRef.current?.abort()
    const ac = new AbortController()
    netRouteAbortRef.current = ac
    setNetRouteLoading(true)
    setNetRouteError(null)

    if (demoMode) {
      const anchorPins = pinPackStore?.sampleAnchorPinsInBbox(scene.die_bbox, cellPackStore, sandbox.effectiveMacros, 32)
      const demoBuf = buildDemoNetRouteRenderBuffer(scene.die_bbox, 'diff', { anchorPins })
      setNetRouteBuffer(demoBuf)
      setNetRouteLoading(false)
      return
    }
    if (!fpVersionId || !compareFpVersionId || !authRequest) {
      setNetRouteLoading(false)
      return
    }
    fetchNetRouteDiffBinary(authRequest, fpVersionId, compareFpVersionId, { maxChangedNets: 2000, maxSegments: 250_000, includeVias: true }, ac.signal)
      .then(buf => {
        if (!ac.signal.aborted) {
          setNetRouteBuffer(buf)
          setNetRouteLoading(false)
        }
      })
      .catch(err => {
        if (ac.signal.aborted) return
        setNetRouteError(err instanceof Error ? err.message : 'ECO Diff 로드 실패')
        setNetRouteLoading(false)
      })
    return () => ac.abort()
  }, [netRouteEnabled, netRoutePackSummary, netRouteMode, netRouteCanRunDiff, demoMode, fpVersionId, compareFpVersionId, authRequest, scene.die_bbox, netRouteDiffTick])

  // Pure GPU draw on every camera/uniform change (zero VBO rebuild during pan/zoom)
  useLayoutEffect(() => {
    const canvas = netRouteGlCanvasRef.current
    if (!canvas) return
    if (!netRouteEnabled || !netRoutePackSummary) {
      netRouteRendererRef.current?.clear()
      return
    }
    if (!netRouteRendererRef.current) {
      netRouteRendererRef.current = new NetRouteOverlayRenderer(canvas)
    }
    netRouteRendererRef.current.render(netRouteBuffer, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      layerMask: netRouteLayerMask,
      opacity: netRouteOpacity,
      showVias: netRouteShowVias,
      showDiffContext: netRouteShowDiffContext,
      colorMode: netRouteMode === 'diff' ? 'diff' : 'metal',
      darkMode: isDarkTheme,
    })
    const now = performance.now()
    if (now - netRouteTelemetryTsRef.current >= 250) {
      netRouteTelemetryTsRef.current = now
      const ms = Number(netRouteRendererRef.current.lastDrawMs.toFixed(2))
      setNetRouteGpuDrawMs(prev => (prev === ms ? prev : ms))
    }
  }, [
    netRouteEnabled,
    netRoutePackSummary,
    netRouteBuffer,
    netRouteLayerMask,
    netRouteOpacity,
    netRouteShowVias,
    netRouteShowDiffContext,
    netRouteMode,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    isDarkTheme,
  ])

  // ── DAFPPIN1 real-time Net↔Pin spatial matching (runs in browser on active DAFPNET1 routes) ──
  const matchedNetPinsSummary = useMemo<MatchedNetPinsSummary | null>(() => {
    if (!netRouteEnabled || !netRouteBuffer || !pinPackStore) return null
    const cadBox: [number, number, number, number] = [vbX, -(vbY + vbH), vbX + vbW, -vbY]
    const raw = pinPackStore.matchNetRoutesToPins(
      netRouteBuffer,
      cellPackStore,
      sandbox.effectiveMacros,
      cadBox,
      { layerMask: netRouteLayerMask },
    )
    if (!cellNamePackStore || raw.items.length === 0) return raw
    const [ndx0, ndy0, ndx1, ndy1] = cellNamePackStore.index.die_bbox_um
    const matchTol = Math.max(0.35, (Math.hypot(ndx1 - ndx0, ndy1 - ndy0) / 65535) * 4)
    const enrichedItems = raw.items.map(item => {
      if (item.kind !== 'cell' || !item.cellHit) return item
      const cached = cellNamePackStore.findNearestCachedCellAt(item.cellHit.llx, item.cellHit.lly, matchTol, {
        preferredPrefixes: [item.cellHit.nodePath],
      })
      return cached.entry ? { ...item, instLabel: cached.entry.fullPath } : item
    })
    return { ...raw, items: enrichedItems }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cellPackRev/pinPackRev refresh matching as chunks decode
  }, [
    netRouteEnabled,
    netRouteBuffer,
    pinPackStore,
    cellPackStore,
    cellNamePackStore,
    sandbox.effectiveMacros,
    vbX,
    vbY,
    vbW,
    vbH,
    netRouteLayerMask,
    cellPackRev,
    pinPackRev,
  ])

  const focusMatchedPin = useCallback((mp: MatchedNetPin) => {
    setFocusedMatchedPinId(mp.id)
    const span = Math.max(6, Math.max(mp.bbox[2] - mp.bbox[0], mp.bbox[3] - mp.bbox[1]) * 10)
    focusNetRouteBbox([mp.cx - span * 0.5, mp.cy - span * 0.5, mp.cx + span * 0.5, mp.cy + span * 0.5])
  }, [focusNetRouteBbox])

  // Reset focused matched pin when routes close or pack changes
  useEffect(() => {
    if (!netRouteEnabled) setFocusedMatchedPinId(null)
  }, [netRouteEnabled, pinPackStore?.index.pack_id])

  const cellKindMask =
    cellKindFilter === 'ff' ? 2
    : cellKindFilter === 'lat' ? 4
    : cellKindFilter === 'seq' ? 6
    : cellKindFilter === 'std' ? 1
    : 7

  const cellHoverZoomReady = useMemo(() => {
    if (isOffscreenCapture || !cellPackStore) return false
    if (cellKindFilter === 'all' && k >= cellPackStore.index.coverage.pixel_um) return false
    return areCellsDistinguishable(
      cellPackStore.avgCellHeightUm,
      k,
      view.zoom,
      Math.min(stageSize.w, stageSize.h),
      cellBlurStrength,
    )
  }, [isOffscreenCapture, cellPackStore, cellKindFilter, k, view.zoom, stageSize.w, stageSize.h, cellBlurStrength])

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
    if (!ctsActive && layers.cellOutline && allCellNodeIds.length > 0) {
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
  }, [cellPackStore, cellHighlightLayers, cellLegendItems, bistVisualGroups, ctsActive, layers.cellOutline, allCellNodeIds])

  // WebGL2 EDA std-cell renderer when `cellPackStore` is active
  useLayoutEffect(() => {
    if (!cellPackStore) {
      cellRendererRef.current?.dispose()
      cellRendererRef.current = null
      setCellRenderMode('idle')
      return
    }
    const canvas = cellGlCanvasRef.current
    if (!canvas) return
    if (!cellRendererRef.current) {
      cellRendererRef.current = new CellPlacementRenderer(canvas)
    }
    const mode = cellRendererRef.current.render(cellPackStore, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      k,
      zoom: view.zoom,
      baseOpacity: cellOpacity,
      blurStrength: cellBlurStrength,
      kindMask: cellKindMask,
      layers: cellHighlightLayers,
      backgroundOutline: !ctsActive && layers.cellOutline && allCellNodeIds.length > 0
        ? {
            nodeIds: allCellNodeIds,
            color: '#64748b',
            opacity: activeFocusModule || activeFocusBist || densityMap !== 'off'
              ? 0.12
              : (cellHighlightLayers.length > 0 || moduleLayers.length > 0 ? 0.16 : 0.30),
          }
        : null,
      onDataReady: scheduleCellPackRev,
    })
    setCellRenderMode(prev => (prev === mode ? prev : mode))
  }, [
    cellPackStore,
    cellPackRev,
    scheduleCellPackRev,
    cellKindFilter,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    view.zoom,
    cellOpacity,
    cellBlurStrength,
    cellHighlightLayers,
    ctsActive,
    layers.cellOutline,
    allCellNodeIds,
    activeFocusModule,
    activeFocusBist,
    densityMap,
    moduleLayers.length,
  ])

  // WebGL2 physical pin geometry & Net↔Pin match overlay renderer (`DAFPPIN1` v1)
  useLayoutEffect(() => {
    const canvas = pinGlCanvasRef.current
    if (!canvas) return
    const activeMatched = netRouteEnabled ? (matchedNetPinsSummary?.items ?? []) : []
    if (!pinPackStore || (!showPhysicalPins && activeMatched.length === 0)) {
      pinRendererRef.current?.clear()
      return
    }
    if (!pinRendererRef.current) {
      pinRendererRef.current = new PinOverlayRenderer(canvas)
    }
    pinRendererRef.current.render(pinPackStore, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      showPhysicalPins: showPhysicalPins && !ctsActive,
      colorMode: pinColorMode,
      kindMask: cellKindMask,
      cellPackStore,
      effectiveMacros: sandbox.effectiveMacros,
      matchedNetPins: activeMatched,
      focusedMatchedPinId,
      darkMode: isDarkTheme,
      onDataReady: schedulePinPackRev,
    })
  }, [
    pinPackStore,
    pinPackRev,
    schedulePinPackRev,
    showPhysicalPins,
    pinColorMode,
    ctsActive,
    cellKindMask,
    cellPackStore,
    cellPackRev,
    sandbox.effectiveMacros,
    netRouteEnabled,
    matchedNetPinsSummary,
    focusedMatchedPinId,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    isDarkTheme,
  ])

  const cellPackResetKey = `${cellPackStore?.index.pack_id ?? ''}|${scene.design_name}|${scene.fp_ver}`
  useEffect(() => {
    setSelectedCells(prev => (prev.size ? new Map() : prev))
    setPaintedCells(prev => (prev.size ? new Map() : prev))
    setSelectionTruncated(false)
    setCellSelectMode(false)
    lastCanvasEmittedCellRef.current = null
    prevHighlightedPathRef.current = null
  }, [cellPackResetKey])

  useEffect(() => {
    if (cellSelectMode && (!cellHoverZoomReady || tool !== 'inspect' || ctsActive || boundDrawMode)) {
      setCellSelectMode(false)
    }
  }, [cellSelectMode, cellHoverZoomReady, tool, ctsActive, boundDrawMode])

  const highlightedCellResolution = useMemo(() => {
    if (!highlightedCell) return null
    if (cellPackStore) {
      const res = cellPackStore.findCellByOrigin(highlightedCell.x, highlightedCell.y, {
        preferredPath: highlightedCell.parentPath,
        kind: highlightedCell.kind,
      })
      if (res.hit) {
        return {
          item: cellHitToSelectedCell(res.hit, highlightedCell),
          isExact: true,
          missingChunks: res.missingChunks,
        }
      }
      return {
        item: highlightedEntryToFallbackCell(highlightedCell, cellPackStore.avgCellHeightUm),
        isExact: false,
        missingChunks: res.missingChunks,
      }
    }
    return {
      item: highlightedEntryToFallbackCell(highlightedCell, 1.8),
      isExact: false,
      missingChunks: [] as ReturnType<CellPackStore['visibleChunksForNodes']>,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cellPackRev triggers re-resolution after chunks decode
  }, [highlightedCell, cellPackStore, cellPackRev])

  useEffect(() => {
    if (!cellPackStore || !highlightedCellResolution?.missingChunks.length) return
    cellPackStore.ensureVisibleChunks(highlightedCellResolution.missingChunks, () => setCellPackRev(v => v + 1))
  }, [cellPackStore, highlightedCellResolution])

  useEffect(() => {
    const nextPath = highlightedCell?.fullPath ?? null
    if (nextPath === null) {
      if (prevHighlightedPathRef.current !== null && lastCanvasEmittedCellRef.current !== '__clearing__') {
        const cur = selectedCellsRef.current
        if (cur.size === 1) {
          const only = cur.values().next().value as SelectedCellItem | undefined
          if (only && (only.resolvedName?.fullPath === prevHighlightedPathRef.current || only.key === `name:${prevHighlightedPathRef.current}`)) {
            setSelectedCells(new Map())
            setSelectionTruncated(false)
          }
        }
      }
      prevHighlightedPathRef.current = null
      lastCanvasEmittedCellRef.current = null
      return
    }
    const prevPath = prevHighlightedPathRef.current
    prevHighlightedPathRef.current = nextPath
    if (lastCanvasEmittedCellRef.current === nextPath) return
    if (!highlightedCellResolution) return

    const item = highlightedCellResolution.item
    const fallbackKey = `name:${nextPath}`
    setSelectedCells(prev => {
      if (prevPath === nextPath && prev.size === 1 && prev.has(item.key)) return prev
      if (prevPath === nextPath && prev.size > 1) return prev
      return new Map([[item.key, item]])
    })
    if (highlightedCellResolution.isExact && paintedCellsRef.current.has(fallbackKey)) {
      setPaintedCells(prev => {
        const oldPainted = prev.get(fallbackKey)
        if (!oldPainted) return prev
        const next = new Map(prev)
        next.delete(fallbackKey)
        next.set(item.key, { ...item, color: oldPainted.color })
        return next
      })
    }
    setSelectionTruncated(false)
  }, [highlightedCell, highlightedCellResolution])

  const extraSelectedCell = useMemo<SelectedCellItem | null>(() => {
    if (!highlightedCell || selectedCells.size > 0) return null
    return highlightedCellResolution?.item ?? highlightedEntryToFallbackCell(highlightedCell, cellPackStore?.avgCellHeightUm ?? 1.8)
  }, [highlightedCell, selectedCells.size, highlightedCellResolution, cellPackStore])

  const previewPaintColorRef = useRef<string | null>(null)
  const paintPreviewRafRef = useRef<number | null>(null)
  const cellPaintDrawArgsRef = useRef({
    width: stageSize.w,
    height: stageSize.h,
    vbX,
    vbY,
    k,
    isDarkTheme,
    paintedCells,
    selectedCells,
    extraSelectedCell,
  })
  cellPaintDrawArgsRef.current = {
    width: stageSize.w,
    height: stageSize.h,
    vbX,
    vbY,
    k,
    isDarkTheme,
    paintedCells,
    selectedCells,
    extraSelectedCell,
  }

  useEffect(() => {
    return () => {
      if (paintPreviewRafRef.current !== null) {
        cancelAnimationFrame(paintPreviewRafRef.current)
        paintPreviewRafRef.current = null
      }
    }
  }, [])

  // Dedicated 2D canvas layer for custom painted cells & clean solid-filled selected cells (no origin dot/crosshair)
  useLayoutEffect(() => {
    const canvas = cellPaintCanvasRef.current
    if (!canvas) return
    drawCellSelectionAndPaintCanvas(canvas, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      k,
      isDarkTheme,
      paintedCells,
      selectedCells,
      extraSelectedCell,
      previewPaintColor: previewPaintColorRef.current,
    })
  }, [
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    k,
    isDarkTheme,
    paintedCells,
    selectedCells,
    extraSelectedCell,
  ])

  // Legacy 102 fallback canvas when `cellPackStore` is absent (pre-103 DB scenes)
  useLayoutEffect(() => {
    if (cellPackStore) return
    const canvas = detailCanvasRef.current
    if (!canvas) return
    drawModuleDetailCanvas(canvas, {
      width: stageSize.w,
      height: stageSize.h,
      vbX,
      vbY,
      vbW,
      vbH,
      k,
      zoom: view.zoom,
      lod,
      dieBbox: scene.die_bbox,
      diePolygon: scene.die_polygon,
      macros: sandbox.effectiveMacros,
      entries: allLegacyShapes,
      selectedModule,
    })
  }, [
    cellPackStore,
    stageSize.w,
    stageSize.h,
    vbX,
    vbY,
    vbW,
    vbH,
    k,
    view.zoom,
    lod,
    scene.die_bbox,
    scene.die_polygon,
    sandbox.effectiveMacros,
    allLegacyShapes,
    selectedModule,
  ])

  const indexedPins = useMemo<IndexedPin[]>(() => {
    if (!scene.pins.length) return []
    return scene.pins
      .map((pin, origIdx) => ({ pin, origIdx, marker: resolvePinMarker(pin.direction) }))
      .sort((a, b) => {
        const sa = PIN_SIDE_ORDER[a.pin.side] ?? 4
        const sb = PIN_SIDE_ORDER[b.pin.side] ?? 4
        if (sa !== sb) return sa - sb
        const vertical = a.pin.side === 'L' || a.pin.side === 'R'
        const pa = vertical ? a.pin.y : a.pin.x
        const pb = vertical ? b.pin.y : b.pin.x
        if (pa !== pb) return pa - pb
        const qa = vertical ? a.pin.x : a.pin.y
        const qb = vertical ? b.pin.x : b.pin.y
        if (qa !== qb) return qa - qb
        const da = PIN_DIR_ORDER[a.marker.label] ?? 4
        const db = PIN_DIR_ORDER[b.marker.label] ?? 4
        if (da !== db) return da - db
        return a.pin.name.localeCompare(b.pin.name) || (a.origIdx - b.origIdx)
      })
      .map((entry, sortedIdx) => ({
        id: sortedIdx,
        pin: entry.pin,
        marker: entry.marker,
      }))
  }, [scene.pins])

  const pinMarkerScale = resolvePinMarkerScale(view.zoom)

  const visiblePins = useMemo<VisiblePinEntry[]>(() => {
    if (!layers.pins || !indexedPins.length) return []
    // World-space dyadic quadtree deduplication:
    // cellUm = 2^floor(log2(k * PIN_DEDUP_CELL_PX)) stays invariant across pans and within each 2× zoom octave,
    // and nests strictly across octaves (floor(x / 2c) === floor(floor(x / c) / 2)) so overlapping ports merge
    // monotonically by (cell, direction) without index-shift flickering or dropping isolated edge clusters.
    const rawCellUm = Math.max(k * PIN_DEDUP_CELL_PX, 1e-4)
    const cellUm = Math.pow(2, Math.floor(Math.log2(rawCellUm)))
    const allowLabels = Boolean(layers.pins && layers.pinLabels)
    const labelStepX = allowLabels ? Math.pow(2, Math.ceil(Math.log2(Math.max(k * 72, 1e-4)))) : 0
    const labelStepY = allowLabels ? Math.pow(2, Math.ceil(Math.log2(Math.max(k * 14, 1e-4)))) : 0

    const renderMargin = k * 28
    const scanMargin = Math.max(renderMargin, cellUm * 2, allowLabels ? labelStepX : 0)
    const scanMinX = vbX - scanMargin
    const scanMaxX = vbX + vbW + scanMargin
    const scanMinY = -(vbY + vbH) - scanMargin
    const scanMaxY = -vbY + scanMargin

    const renderMinX = vbX - renderMargin
    const renderMaxX = vbX + vbW + renderMargin
    const renderMinY = -(vbY + vbH) - renderMargin
    const renderMaxY = -vbY + renderMargin

    const cellMap = new Map<string, VisiblePinEntry>()
    const deduped: VisiblePinEntry[] = []

    for (let i = 0; i < indexedPins.length; i += 1) {
      const entry = indexedPins[i]
      const p = entry.pin
      if (p.x < scanMinX || p.x > scanMaxX || p.y < scanMinY || p.y > scanMaxY) continue
      const gx = Math.floor(p.x / cellUm)
      const gy = Math.floor(p.y / cellUm)
      const key = `${gx},${gy},${entry.marker.label}`
      const existing = cellMap.get(key)
      if (existing) {
        existing.clusterCount += 1
        if (existing.sampleNames.length < PIN_CLUSTER_SAMPLE_LIMIT) existing.sampleNames.push(p.name)
        if (p.layer && existing.clusterLayers.length < 4 && !existing.clusterLayers.includes(p.layer)) {
          existing.clusterLayers.push(p.layer)
        }
      } else {
        const next: VisiblePinEntry = {
          id: entry.id,
          pin: p,
          marker: entry.marker,
          clusterCount: 1,
          sampleNames: [p.name],
          clusterLayers: p.layer ? [p.layer] : [],
          showLabel: false,
        }
        cellMap.set(key, next)
        deduped.push(next)
      }
    }

    if (allowLabels && deduped.length > 0) {
      const crowdedLabelSlots = new Set<string>()
      for (let i = 0; i < deduped.length; i += 1) {
        const item = deduped[i]
        if (item.clusterCount > 1) {
          const lx = Math.floor(item.pin.x / labelStepX)
          const ly = Math.floor(item.pin.y / labelStepY)
          crowdedLabelSlots.add(`${lx},${ly}`)
        }
      }
      const usedLabelSlots = new Set<string>()
      let shownLabels = 0
      for (let i = 0; i < deduped.length; i += 1) {
        const item = deduped[i]
        if (item.clusterCount > 1) continue
        const p = item.pin
        const lx = Math.floor(p.x / labelStepX)
        const ly = Math.floor(p.y / labelStepY)
        const lkey = `${lx},${ly}`
        if (crowdedLabelSlots.has(lkey) || usedLabelSlots.has(lkey)) continue
        usedLabelSlots.add(lkey)
        const inRender = p.x >= renderMinX && p.x <= renderMaxX && p.y >= renderMinY && p.y <= renderMaxY
        if (inRender && shownLabels < PIN_LABEL_MAX_COUNT) {
          item.showLabel = true
          shownLabels += 1
        }
      }
    }

    return deduped.filter(item => {
      const p = item.pin
      return p.x >= renderMinX && p.x <= renderMaxX && p.y >= renderMinY && p.y <= renderMaxY
    })
  }, [layers.pins, layers.pinLabels, indexedPins, vbX, vbY, vbW, vbH, k])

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

  function clientToUm(clientX: number, clientY: number): [number, number] {
    const svg = svgRef.current
    if (!svg) return [0, 0]
    const rect = svg.getBoundingClientRect()
    const rx = (clientX - rect.left) / Math.max(rect.width, 1)
    const ry = (clientY - rect.top) / Math.max(rect.height, 1)
    return [vbX + rx * vbW, -(vbY + ry * vbH)]
  }

  function snap(val: number) {
    return snapUm > 0 ? Math.round(val / snapUm) * snapUm : Number(val.toFixed(2))
  }

  function zoomAt(factor: number, rx = 0.5, ry = 0.5) {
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

  // Native non-passive listener so wheel zoom never scrolls the page; zoom is anchored at the cursor.
  const wheelRef = useRef<(e: globalThis.WheelEvent) => void>(() => {})
  wheelRef.current = e => {
    e.preventDefault()
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    const step = e.shiftKey ? 1.35 : 1.18
    zoomAt(e.deltaY < 0 ? step : 1 / step, (e.clientX - rect.left) / Math.max(rect.width, 1), (e.clientY - rect.top) / Math.max(rect.height, 1))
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

  function currentSelection(): Set<string> {
    return selectedSet.size ? selectedSet : new Set(selectedInst ? [selectedInst] : [])
  }

  function clearSelection() {
    setSelectedSet(new Set())
    onSelectInst('')
  }

  function clearCellSelection(syncExternal = true) {
    cellPickReqRef.current++
    setSelectedCells(prev => (prev.size ? new Map() : prev))
    setSelectionTruncated(false)
    if (syncExternal && highlightedCell && onSelectCell) {
      lastCanvasEmittedCellRef.current = '__clearing__'
      onSelectCell(null)
    }
  }

  function selectSingleOrToggleCell(
    hit: import('./cellPack').CellPackCellHit,
    resolvedName: ResolvedCellNameEntry | null,
    toggle: boolean,
  ) {
    cellPickReqRef.current++
    const existingSel = selectedCellsRef.current.get(hit.key)
    const existingPainted = paintedCellsRef.current.get(hit.key)
    const initialName = resolvedName ?? existingSel?.resolvedName ?? existingPainted?.resolvedName ?? null
    const item = cellHitToSelectedCell(hit, initialName)

    if (toggle) {
      const next = new Map(selectedCellsRef.current)
      if (next.has(hit.key)) next.delete(hit.key)
      else next.set(hit.key, item)
      setSelectedCells(next)
      setSelectionTruncated(false)
      if (next.size === 1) {
        const only = next.values().next().value as SelectedCellItem
        if (only.resolvedName && onSelectCell) {
          lastCanvasEmittedCellRef.current = only.resolvedName.fullPath
          onSelectCell(only.resolvedName)
        } else if (highlightedCell && onSelectCell) {
          lastCanvasEmittedCellRef.current = '__clearing__'
          onSelectCell(null)
        }
      } else if (highlightedCell && onSelectCell) {
        lastCanvasEmittedCellRef.current = '__clearing__'
        onSelectCell(null)
      }
      return
    }

    if (selectedCellsRef.current.size === 1 && selectedCellsRef.current.has(hit.key)) {
      clearCellSelection(true)
      return
    }

    setSelectedCells(new Map([[hit.key, item]]))
    setSelectionTruncated(false)
    if (initialName) {
      if (onSelectCell) {
        lastCanvasEmittedCellRef.current = initialName.fullPath
        onSelectCell(initialName)
      }
      return
    }
    if (cellNamePackStore) {
      const reqId = ++cellPickReqRef.current
      const [dx0, dy0, dx1, dy1] = cellNamePackStore.index.die_bbox_um
      const radiusUm = Math.max(
        0.35,
        (Math.hypot(dx1 - dx0, dy1 - dy0) / 65535) * 3.0,
        Math.min(hit.width, hit.height) * 0.6,
      )
      const prefPrefixes = hit.nodePath && hit.nodePath !== '(top)'
        ? [hit.nodePath]
        : moduleLayers.map(l => l.path)
      const kindHint = hit.hasCellKinds ? hit.kind : cellKindFilter
      void cellNamePackStore
        .findNearestCellAt(hit.llx, hit.lly, radiusUm, {
          preferredPrefixes: prefPrefixes,
          kindFilter: kindHint,
        })
        .then(entry => {
          if (cellPickReqRef.current !== reqId) return
          if (entry) {
            setSelectedCells(prev => {
              const cur = prev.get(hit.key)
              if (!cur) return prev
              const next = new Map(prev)
              next.set(hit.key, { ...cur, resolvedName: entry })
              return next
            })
            if (onSelectCell) {
              lastCanvasEmittedCellRef.current = entry.fullPath
              onSelectCell(entry)
            }
          } else if (highlightedCell && onSelectCell) {
            lastCanvasEmittedCellRef.current = '__clearing__'
            onSelectCell(null)
          }
        })
        .catch(() => {
          if (cellPickReqRef.current !== reqId) return
          if (highlightedCell && onSelectCell) {
            lastCanvasEmittedCellRef.current = '__clearing__'
            onSelectCell(null)
          }
        })
    } else if (highlightedCell && onSelectCell) {
      lastCanvasEmittedCellRef.current = '__clearing__'
      onSelectCell(null)
    }
  }

  function previewPaintSelectedCells(color: string | null) {
    if (previewPaintColorRef.current === color) return
    previewPaintColorRef.current = color
    if (paintPreviewRafRef.current !== null) return
    paintPreviewRafRef.current = requestAnimationFrame(() => {
      paintPreviewRafRef.current = null
      const canvas = cellPaintCanvasRef.current
      if (!canvas) return
      drawCellSelectionAndPaintCanvas(canvas, {
        ...cellPaintDrawArgsRef.current,
        previewPaintColor: previewPaintColorRef.current,
      })
    })
  }

  function paintSelectedCells(color: string) {
    if (paintPreviewRafRef.current !== null) {
      cancelAnimationFrame(paintPreviewRafRef.current)
      paintPreviewRafRef.current = null
    }
    previewPaintColorRef.current = null
    const cur = selectedCellsRef.current
    if (cur.size === 0) return
    setPaintedCells(prev => {
      let changed = false
      for (const key of cur.keys()) {
        if (prev.get(key)?.color !== color) {
          changed = true
          break
        }
      }
      if (!changed) return prev
      const next = new Map(prev)
      for (const [key, item] of cur) {
        next.set(key, { ...item, color })
      }
      return next
    })
  }

  function unpaintSelectedCells() {
    if (paintPreviewRafRef.current !== null) {
      cancelAnimationFrame(paintPreviewRafRef.current)
      paintPreviewRafRef.current = null
    }
    previewPaintColorRef.current = null
    const cur = selectedCellsRef.current
    if (cur.size === 0) return
    setPaintedCells(prev => {
      let changed = false
      const next = new Map(prev)
      for (const key of cur.keys()) {
        if (next.delete(key)) changed = true
      }
      return changed ? next : prev
    })
  }

  function focusCellsList(items: Iterable<SelectedCellItem>) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const item of items) {
      if (item.llx < minX) minX = item.llx
      if (item.lly < minY) minY = item.lly
      if (item.llx + item.width > maxX) maxX = item.llx + item.width
      if (item.lly + item.height > maxY) maxY = item.lly + item.height
    }
    if (!(minX < maxX && minY < maxY)) return
    const spanX = Math.max(maxX - minX, 24)
    const spanY = Math.max(maxY - minY, 24)
    const targetW = spanX * 2.1
    const targetH = spanY * 2.1
    const nextZoom = Math.min(effectiveMaxZoom, Math.max(6, Math.min(baseW / targetW, baseH / targetH)))
    stopArrowPan()
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: (minX + maxX) * 0.5 - centerX,
      panY: -((minY + maxY) * 0.5) - centerY,
    })
  }

  function focusSelectedCells() {
    focusCellsList(selectedCellsRef.current.values())
  }

  function selectPaintedColorGroup(color: string, focus = false) {
    const target = color.toLowerCase()
    const next = new Map<string, SelectedCellItem>()
    for (const [key, item] of paintedCellsRef.current) {
      if (item.color.toLowerCase() !== target) continue
      const { color: _c, ...selItem } = item
      void _c
      next.set(key, selItem)
    }
    if (next.size === 0) return
    clearSelection()
    setSelectedCells(next)
    setSelectionTruncated(false)
    if (highlightedCell && onSelectCell && next.size !== 1) {
      lastCanvasEmittedCellRef.current = '__clearing__'
      onSelectCell(null)
    }
    if (focus) {
      focusCellsList(next.values())
    }
  }

  function clearPaintedColorGroup(color: string) {
    const target = color.toLowerCase()
    setPaintedCells(prev => {
      let changed = false
      const next = new Map(prev)
      for (const [key, item] of prev) {
        if (item.color.toLowerCase() === target) {
          next.delete(key)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  function clearAllPaintedCells() {
    setPaintedCells(prev => (prev.size ? new Map() : prev))
  }

  function hideMarquee() {
    const box = marqueeRef.current
    if (!box) return
    box.style.display = 'none'
    delete box.dataset.label
    delete box.dataset.labelPos
  }

  function clampClientToStage(clientX: number, clientY: number): [number, number] {
    const rect = svgRef.current?.getBoundingClientRect()
    if (!rect) return [clientX, clientY]
    return [
      Math.max(rect.left, Math.min(rect.right, clientX)),
      Math.max(rect.top, Math.min(rect.bottom, clientY)),
    ]
  }

  function computeZoomBoxResult(startX: number, startY: number, endX: number, endY: number) {
    const [cx1, cy1] = clampClientToStage(startX, startY)
    const [cx2, cy2] = clampClientToStage(endX, endY)
    const [ax, ay] = clientToUm(cx1, cy1)
    const [bx, by] = clientToUm(cx2, cy2)
    const boxW = Math.abs(bx - ax)
    const boxH = Math.abs(by - ay)
    const midX = (ax + bx) / 2
    const midY = (ay + by) / 2
    const padFactor = 1.04
    const rawZoom = Math.min(
      baseW / Math.max(boxW * padFactor, 1e-6),
      baseH / Math.max(boxH * padFactor, 1e-6),
    )
    const zoom = Math.min(effectiveMaxZoom, Math.max(MIN_ZOOM, Number(rawZoom.toFixed(4))))
    return {
      cx1,
      cy1,
      cx2,
      cy2,
      boxW,
      boxH,
      zoom,
      panX: midX - centerX,
      panY: -midY - centerY,
    }
  }

  function updateZoomBox(drag: Extract<DragState, { kind: 'zoom-box' }>, clientX: number, clientY: number) {
    const stage = stageRef.current
    const box = marqueeRef.current
    if (!stage || !box) return
    const [cx1, cy1] = clampClientToStage(drag.startX, drag.startY)
    const [cx2, cy2] = clampClientToStage(clientX, clientY)
    if (!drag.moved && Math.hypot(cx2 - cx1, cy2 - cy1) <= 5) return
    drag.moved = true
    const r = stage.getBoundingClientRect()
    const left = Math.min(cx1, cx2) - r.left
    const top = Math.min(cy1, cy2) - r.top
    const w = Math.abs(cx2 - cx1)
    const h = Math.abs(cy2 - cy1)
    const res = computeZoomBoxResult(cx1, cy1, cx2, cy2)
    box.style.display = 'block'
    box.style.transform = `translate(${left}px, ${top}px)`
    box.style.width = `${w}px`
    box.style.height = `${h}px`
    box.dataset.mode = 'zoom'
    box.dataset.label = `${formatLength(res.boxW)} × ${formatLength(res.boxH)} · ${Math.round(res.zoom * 100).toLocaleString()}%`
    box.dataset.labelPos = top < 26 ? 'inside' : 'above'
  }

  function finishZoomBox(drag: Extract<DragState, { kind: 'zoom-box' }>, clientX: number, clientY: number) {
    const [cx1, cy1] = clampClientToStage(drag.startX, drag.startY)
    const [cx2, cy2] = clampClientToStage(clientX, clientY)
    if (Math.abs(cx2 - cx1) < 8 && Math.abs(cy2 - cy1) < 8) return
    const res = computeZoomBoxResult(cx1, cy1, cx2, cy2)
    stopArrowPan()
    markCameraMoving(220)
    setView({ zoom: res.zoom, panX: res.panX, panY: res.panY })
    emitViewStateNow({
      ...currentViewStateRef.current,
      zoom: res.zoom,
      panX: res.panX,
      panY: res.panY,
    })
  }

  function finishMarquee(drag: Extract<DragState, { kind: 'marquee' }>, clientX: number, clientY: number) {
    const [ax, ay] = clientToUm(drag.startX, drag.startY)
    const [bx, by] = clientToUm(clientX, clientY)
    const rx0 = Math.min(ax, bx), rx1 = Math.max(ax, bx), ry0 = Math.min(ay, by), ry1 = Math.max(ay, by)
    // Left→right drag selects fully enclosed items, right→left selects anything the box touches.
    const enclose = clientX >= drag.startX

    if (
      (drag.target === 'cells' || drag.target === 'auto')
      && cellPackStore
      && cellHoverZoomReady
      && cellHoverLayers.nodeIdSets.length > 0
      && !ctsActive
      && !boundDrawMode
    ) {
      const res = cellPackStore.findCellsInRect(rx0, ry0, rx1, ry1, {
        nodeIdLayers: cellHoverLayers.nodeIdSets,
        kindMask: cellKindMask,
        enclose,
        maxCells: 20000,
      })
      if (drag.target === 'cells' || res.hits.length > 0) {
        clearSelection()
        const next = drag.additive ? new Map(selectedCellsRef.current) : new Map<string, SelectedCellItem>()
        for (const hit of res.hits) {
          const prevSel = selectedCellsRef.current.get(hit.key)
          const prevPaint = paintedCellsRef.current.get(hit.key)
          next.set(hit.key, cellHitToSelectedCell(hit, prevSel?.resolvedName ?? prevPaint?.resolvedName ?? null))
        }
        setSelectedCells(next)
        setSelectionTruncated(res.truncated)
        if (highlightedCell && onSelectCell && next.size !== 1) {
          lastCanvasEmittedCellRef.current = '__clearing__'
          onSelectCell(null)
        }
        return
      }
    }

    const hits = sandbox.effectiveMacros.filter(m => {
      const b = macroBox(m)
      return enclose
        ? b.x0 >= rx0 && b.x1 <= rx1 && b.y0 >= ry0 && b.y1 <= ry1
        : b.x0 < rx1 && b.x1 > rx0 && b.y0 < ry1 && b.y1 > ry0
    }).map(m => m.inst_name)
    if (hits.length > 0 && !drag.additive) clearCellSelection(true)
    const next = drag.additive ? new Set([...currentSelection(), ...hits]) : new Set(hits)
    setSelectedSet(next)
    onSelectInst(hits[0] ?? (drag.additive ? selectedInst : ''))
  }

  const rulerObstacles = useMemo(
    () => buildRulerObstacles(scene, sandbox.effectiveMacros, {
      includeHalo: layers.halo,
      includeBlockages: layers.halo,
      effectiveBlockages: effectiveBlockagesRes.active,
    }),
    [scene, sandbox.effectiveMacros, layers.halo, effectiveBlockagesRes.active],
  )

  type ComputedRulerLeg = {
    x1: number
    y1: number
    x2: number
    y2: number
    allSegs: ChopSegment[]
    visibleSegs: ChopSegment[]
  }

  const computeLegsForRuler = (r: RulerItem): { legs: ComputedRulerLeg[]; totalUm: number } => {
    const rawLegs = getRulerLegs(r)
    const legs: ComputedRulerLeg[] = rawLegs.map(leg => {
      const allSegs = computeChopSegments(leg, rulerObstacles)
      const visibleSegs = leg.autoChop && leg.channelsOnly ? allSegs.filter(s => s.kind === 'channel') : allSegs
      return { x1: leg.x1, y1: leg.y1, x2: leg.x2, y2: leg.y2, allSegs, visibleSegs }
    })
    const totalUm = r.manhattan && legs.length === 2
      ? Math.abs(r.x2 - r.x1) + Math.abs(r.y2 - r.y1)
      : Math.hypot(r.x2 - r.x1, r.y2 - r.y1)
    return { legs, totalUm }
  }

  const computedRulers = useMemo(
    () => rulers.map(r => {
      const { legs, totalUm } = computeLegsForRuler(r)
      return { ruler: r, legs, totalUm }
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- computeLegsForRuler only depends on rulerObstacles
    [rulers, rulerObstacles],
  )

  const draftComputed = useMemo(() => {
    if (!rulerDraft) return null
    const item: RulerItem = {
      id: '__draft__',
      x1: rulerDraft.x1,
      y1: rulerDraft.y1,
      x2: rulerDraft.x2,
      y2: rulerDraft.y2,
      manhattan: rulerDraft.manhattan,
      autoChop: rulerAutoChop,
      channelsOnly: rulerChannelsOnly,
    }
    return { ruler: item, ...computeLegsForRuler(item) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- computeLegsForRuler only depends on rulerObstacles
  }, [rulerDraft, rulerAutoChop, rulerChannelsOnly, rulerObstacles])

  const hasAutoChoppedRuler = useMemo(
    () => computedRulers.some(cr => cr.legs.length > 1 || cr.legs.some(leg => cr.ruler.autoChop && leg.allSegs.length > 1)),
    [computedRulers],
  )

  function resolveLiveRulerEnd(x1: number, y1: number, ux: number, uy: number, shiftKey: boolean, altKey: boolean) {
    const useManhattan = rulerManhattan ? !shiftKey : shiftKey
    const res = resolveRulerEnd(
      x1,
      y1,
      ux,
      uy,
      k,
      useManhattan,
      rulerSnapOn && !altKey,
      rulerObstacles,
      rulers,
      10 * k,
      rulerGuideRef.current,
    )
    rulerGuideRef.current = res.nextGuide
    return res
  }

  function onCanvasDoubleClick(e: MouseEvent<SVGSVGElement>) {
    if (tool !== 'ruler' || rulerSubMode !== 'measure' || e.button !== 0) return
    const [ux, uy] = clientToUm(e.clientX, e.clientY)
    setRulerDraft(null)
    rulerGuideRef.current = { primaryAxis: null, unfolded: false }
    rulerLastPtrRef.current = null
    setCanvasDrag(null)
    const axis: 'x' | 'y' = e.shiftKey ? 'y' : 'x'
    const expanded = expandChannelRuler(ux, uy, axis, scene.die_bbox, rulerObstacles, makeRulerId)
    if (expanded) {
      commitRulers(prev => [...prev, expanded])
    }
  }

  function onCanvasMouseDown(e: MouseEvent<SVGSVGElement>) {
    if (e.button === 0 && hoveredCellRef.current && pendingHoverUmRef.current === null) {
      const [downUx, downUy] = clientToUm(e.clientX, e.clientY)
      const curHover = hoveredCellRef.current
      const padX = Math.max(k * 1.5, curHover.hit.width * 0.5)
      const padY = Math.max(k * 1.5, curHover.hit.height * 0.5)
      const matchesDown = (
        downUx >= curHover.hit.llx - padX
        && downUx <= curHover.hit.llx + curHover.hit.width + padX
        && downUy >= curHover.hit.lly - padY
        && downUy <= curHover.hit.lly + curHover.hit.height + padY
      )
      mouseDownCellRef.current = matchesDown ? curHover : null
    } else {
      mouseDownCellRef.current = null
    }
    if (hoveredPinId !== null) setHoveredPinId(null)
    if (hoveredName) setHoveredName('')
    clearHoveredCell()
    if (e.button === 0 || e.button === 1 || e.button === 2) {
      stageRef.current?.focus({ preventScroll: true })
    }
    if (e.button === 2) {
      e.preventDefault()
      suppressContextMenuUntilRef.current = performance.now() + 400
      stopArrowPan()
      setCanvasDrag({ kind: 'zoom-box', startX: e.clientX, startY: e.clientY, moved: false })
      return
    }
    if (e.button === 1 || (e.button === 0 && spaceRef.current)) {
      e.preventDefault()
      stopArrowPan()
      setCanvasDrag({ kind: 'pan', startX: e.clientX, startY: e.clientY, umPerPx: k, origPan: { x: view.panX, y: view.panY }, moved: false, clearOnClick: false })
      return
    }
    if (e.button !== 0) return
    if (boundDrawMode && canWrite) {
      const [rawX, rawY] = clientToUm(e.clientX, e.clientY)
      const sx = e.altKey ? Number(rawX.toFixed(2)) : Number((Math.round(rawX * 10) / 10).toFixed(2))
      const sy = e.altKey ? Number(rawY.toFixed(2)) : Number((Math.round(rawY * 10) / 10).toFixed(2))
      stopArrowPan()
      setBoundDrawDraft([sx, sy, sx, sy])
      setCanvasDrag({ kind: 'bound-draw', startUmX: sx, startUmY: sy, curUmX: sx, curUmY: sy, moved: false })
      return
    }
    if (blockageDrawKind && canWrite) {
      const [rawX, rawY] = clientToUm(e.clientX, e.clientY)
      const sx = e.altKey ? Number(rawX.toFixed(2)) : Number((Math.round(rawX * 10) / 10).toFixed(2))
      const sy = e.altKey ? Number(rawY.toFixed(2)) : Number((Math.round(rawY * 10) / 10).toFixed(2))
      stopArrowPan()
      setBlockageDrawDraft([sx, sy, sx, sy])
      setCanvasDrag({ kind: 'blockage-draw', blockageKind: blockageDrawKind, startUmX: sx, startUmY: sy, curUmX: sx, curUmY: sy, moved: false })
      return
    }
    if (selectedBlockageId) setSelectedBlockageId(null)
    if (tool === 'ruler') {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const snapLimit = 10 * k
      if (rulerSubMode === 'chop') {
        setCanvasDrag({ kind: 'ruler-chop', startClientX: e.clientX, startClientY: e.clientY, startUmX: ux, startUmY: uy, moved: false })
        setChopBox(null)
        return
      }
      if (rulerDraft?.clickMode) {
        const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
        const dist = res.manhattan
          ? Math.abs(res.x - rulerDraft.x1) + Math.abs(res.y - rulerDraft.y1)
          : Math.hypot(res.x - rulerDraft.x1, res.y - rulerDraft.y1)
        if (dist >= 0.2) {
          commitRulers(prev => [...prev, {
            id: makeRulerId(),
            x1: rulerDraft.x1,
            y1: rulerDraft.y1,
            x2: res.x,
            y2: res.y,
            manhattan: res.manhattan,
            autoChop: rulerAutoChop,
            channelsOnly: rulerChannelsOnly,
          }])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
        return
      }
      const start = snapRulerPoint(ux, uy, rulerObstacles, rulers, snapLimit, rulerSnapOn && !e.altKey)
      rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
      setRulerSnapPreview(start.snapped ? start : null)
      setRulerDraft({ x1: start.x, y1: start.y, x2: start.x, y2: start.y, clickMode: false })
      setCanvasDrag({ kind: 'ruler-draw', startClientX: e.clientX, startClientY: e.clientY, x1: start.x, y1: start.y, moved: false })
      return
    }
    if (tool === 'pin') {
      if (!allowReviewTools || !canWrite) return
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      onAddPinAt(Number(ux.toFixed(1)), Number(uy.toFixed(1)))
      return
    }
    const canCellMultiSelect =
      tool === 'inspect'
      && cellHoverZoomReady
      && Boolean(cellPackStore)
      && cellHoverLayers.nodeIdSets.length > 0
      && !ctsActive
      && !boundDrawMode
    if (tool === 'sandbox') {
      setCanvasDrag({ kind: 'marquee', startX: e.clientX, startY: e.clientY, additive: e.shiftKey || e.ctrlKey || e.metaKey, moved: false, target: 'macros' })
      return
    }
    if (canCellMultiSelect && cellSelectMode) {
      stopArrowPan()
      setCanvasDrag({ kind: 'marquee', startX: e.clientX, startY: e.clientY, additive: e.shiftKey || e.ctrlKey || e.metaKey, moved: false, target: 'cells' })
      return
    }
    if (e.shiftKey) {
      setCanvasDrag({
        kind: 'marquee',
        startX: e.clientX,
        startY: e.clientY,
        additive: true,
        moved: false,
        target: canCellMultiSelect ? 'auto' : 'macros',
      })
      return
    }
    stopArrowPan()
    setCanvasDrag({
      kind: 'pan',
      startX: e.clientX,
      startY: e.clientY,
      umPerPx: k,
      origPan: { x: view.panX, y: view.panY },
      moved: false,
      clearOnClick: true,
      toggleCell: e.ctrlKey || e.metaKey,
    })
  }

  function onMacroMouseDown(e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) {
    if (boundDrawMode || blockageDrawKind || tool === 'pin' || tool === 'ruler' || e.button !== 0 || spaceRef.current) return
    e.stopPropagation()
    if (selectedBlockageId) setSelectedBlockageId(null)
    stopArrowPan()
    stageRef.current?.focus({ preventScroll: true })
    const toggle = e.shiftKey || e.ctrlKey || e.metaKey
    if (!toggle && (selectedCellsRef.current.size > 0 || highlightedCell)) {
      clearCellSelection(true)
    }
    const nextSel = new Set(currentSelection())
    narrowRef.current = !toggle && nextSel.has(macro.inst_name) && nextSel.size > 1 ? { name: macro.inst_name, x: e.clientX, y: e.clientY } : null
    if (toggle) {
      if (nextSel.has(macro.inst_name)) nextSel.delete(macro.inst_name)
      else nextSel.add(macro.inst_name)
    } else if (!nextSel.has(macro.inst_name)) {
      nextSel.clear()
      nextSel.add(macro.inst_name)
    }
    setSelectedSet(nextSel)
    onSelectInst(nextSel.has(macro.inst_name) ? macro.inst_name : ([...nextSel][0] || ''))

    if (tool === 'inspect' && !toggle && ctsActive && ctsPackStore && ctsView && onCtsViewChange) {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const hitSink = ctsView.showSinks
        ? ctsPackStore.findNearestSink(ux, uy, Math.max(10, 14 * k), ctsView, ctsSubtreeNodeIds)
        : null
      const targetSink = hitSink ?? ctsMacroOutlineMap.get(macro.inst_name)?.primarySinkIdx ?? null
      if (targetSink !== null) {
        const nextSink = ctsView.selectedSinkIdx === targetSink ? null : targetSink
        onCtsViewChange({ ...ctsView, selectedSinkIdx: nextSink })
        if (nextSink !== null) onOpenCtsDockTab?.('sinks')
      }
    }

    if (tool === 'sandbox' && canWrite && nextSel.has(macro.inst_name)) {
      const [ux, uy] = clientToUm(e.clientX, e.clientY)
      const origins = new Map<string, MacroOrigin>()
      const moving: EffectiveMacroBox[] = []
      for (const name of nextSel) {
        const cur = sandbox.effectiveMacros.find(m => m.inst_name === name)
        if (cur && !cur.locked) {
          origins.set(name, { llx: cur.llx, lly: cur.lly, orient: cur.orient, halo_um: cur.halo_um })
          moving.push(cur)
        }
      }
      if (origins.size > 0) {
        const boxes = moving.map(macroBox)
        const pick = (better: (a: Box, b: Box) => boolean) => boxes.reduce((acc, b) => (better(b, acc) ? b : acc))
        const left = pick((a, b) => a.x0 < b.x0), right = pick((a, b) => a.x1 > b.x1)
        const bottom = pick((a, b) => a.y0 < b.y0), top = pick((a, b) => a.y1 > b.y1)
        const group: Box = { x0: left.x0, x1: right.x1, y0: bottom.y0, y1: top.y1, hl: left.hl, hr: right.hr, hb: bottom.hb, ht: top.ht }
        const statics = sandbox.effectiveMacros.filter(m => !origins.has(m.inst_name)).map(macroBox)
        setCanvasDrag({ kind: 'macro', startUmX: ux, startUmY: uy, origins, group, statics })
        histRef.current.inDrag = true
        histRef.current.dragPushed = false
      }
    }
  }

  /** Nearest snap target for the moving group along one axis: edge/centre alignment, halo-to-halo abutment, die edges. */
  function findSnap(axis: 'x' | 'y', drag: Extract<DragState, { kind: 'macro' }>, dx: number, dy: number): SnapHit | null {
    const g = drag.group
    const cur = axis === 'x' ? dx : dy
    const [a0, a1] = axis === 'x' ? [g.x0, g.x1] : [g.y0, g.y1]
    const [gLo, gHi] = axis === 'x' ? [g.hl, g.hr] : [g.hb, g.ht]
    const [p0, p1] = axis === 'x' ? [g.y0 + dy, g.y1 + dy] : [g.x0 + dx, g.x1 + dx]
    const [pLo, pHi] = axis === 'x' ? [g.hb, g.ht] : [g.hl, g.hr]
    const state: { best: SnapHit | null } = { best: null }
    const limit = SNAP_PX * k
    const consider = (offset: number, line: number, kind: SnapHit['kind'], span: [number, number]) => {
      const dist = Math.abs(offset - cur)
      if (dist <= limit && (!state.best || dist < state.best.dist)) state.best = { offset, dist, line, kind, span }
    }
    for (const sb of drag.statics) {
      const [s0, s1] = axis === 'x' ? [sb.x0, sb.x1] : [sb.y0, sb.y1]
      const [sLo, sHi] = axis === 'x' ? [sb.hl, sb.hr] : [sb.hb, sb.ht]
      const [q0, q1] = axis === 'x' ? [sb.y0, sb.y1] : [sb.x0, sb.x1]
      const [qLo, qHi] = axis === 'x' ? [sb.hb, sb.ht] : [sb.hl, sb.hr]
      const union: [number, number] = [Math.min(p0, q0), Math.max(p1, q1)]
      consider(s0 - a0, s0, 'align', union)
      consider(s1 - a1, s1, 'align', union)
      consider((s0 + s1) / 2 - (a0 + a1) / 2, (s0 + s1) / 2, 'align', union)
      if (p0 - pLo < q1 + qHi && p1 + pHi > q0 - qLo) {
        const overlap: [number, number] = Math.max(p0, q0) < Math.min(p1, q1) ? [Math.max(p0, q0), Math.min(p1, q1)] : union
        consider(s0 - sLo - gHi - a1, s0 - sLo, 'abut', overlap)
        consider(s1 + sHi + gLo - a0, s1 + sHi, 'abut', overlap)
      }
    }
    const [d0, d1] = axis === 'x' ? [x0, x1] : [y0, y1]
    consider(d0 - a0, d0, 'die', [p0, p1])
    consider(d1 - a1, d1, 'die', [p0, p1])
    return state.best
  }

  function updateBoundDrag(
    drag: Extract<DragState, { kind: 'bound-draw' | 'bound-move' | 'bound-resize' }>,
    clientX: number,
    clientY: number,
    altKey: boolean,
  ) {
    const [rawX, rawY] = clientToUm(clientX, clientY)
    const q = (v: number) => (altKey ? Number(v.toFixed(2)) : Number((Math.round(v * 10) / 10).toFixed(2)))
    const ux = q(rawX)
    const uy = q(rawY)
    if (drag.kind === 'bound-draw') {
      if (!drag.moved && Math.hypot(ux - drag.startUmX, uy - drag.startUmY) > Math.max(0.5, 4 * k)) drag.moved = true
      drag.curUmX = ux
      drag.curUmY = uy
      setBoundDrawDraft([
        Math.min(drag.startUmX, ux),
        Math.min(drag.startUmY, uy),
        Math.max(drag.startUmX, ux),
        Math.max(drag.startUmY, uy),
      ])
      return
    }
    if (drag.kind === 'bound-move') {
      const dx = q(ux - drag.startUmX)
      const dy = q(uy - drag.startUmY)
      if (!drag.moved && Math.hypot(dx, dy) > Math.max(0.2, 2.5 * k)) drag.moved = true
      if (!drag.moved) return
      const nextPoints = translateBoundPoints(drag.origPoints, dx, dy)
      const nextExtra = drag.origExtra?.map(ep => translateBoundPoints(ep, dx, dy))
      setBoundTransformDraft({ boundId: drag.boundId, points: nextPoints, extra_polygons: nextExtra })
      return
    }
    if (drag.kind === 'bound-resize') {
      drag.moved = true
      const minSize = Math.max(2, Number((6 * k).toFixed(1)))
      const nextPoints = resizeRectFromHandle(drag.origBbox, drag.handle, ux, uy, minSize)
      setBoundTransformDraft({ boundId: drag.boundId, points: nextPoints })
    }
  }

  function updateBlockageOrHaloDrag(
    drag: Extract<DragState, { kind: 'blockage-draw' | 'blockage-move' | 'blockage-resize' | 'halo-resize' }>,
    clientX: number,
    clientY: number,
    altKey: boolean,
    shiftKey: boolean,
  ) {
    const [rawX, rawY] = clientToUm(clientX, clientY)
    const step = !altKey && snapUm > 0 ? snapUm : 0.1
    const q = (v: number) => (altKey ? Number(v.toFixed(2)) : Number((Math.round(v / step) * step).toFixed(2)))
    const ux = q(rawX)
    const uy = q(rawY)
    if (drag.kind === 'blockage-draw') {
      if (!drag.moved && Math.hypot(ux - drag.startUmX, uy - drag.startUmY) > Math.max(0.5, 4 * k)) drag.moved = true
      drag.curUmX = ux
      drag.curUmY = uy
      setBlockageDrawDraft([
        Math.min(drag.startUmX, ux),
        Math.min(drag.startUmY, uy),
        Math.max(drag.startUmX, ux),
        Math.max(drag.startUmY, uy),
      ])
      return
    }
    if (drag.kind === 'blockage-move') {
      const dx = q(ux - drag.startUmX)
      const dy = q(uy - drag.startUmY)
      if (!drag.moved && Math.hypot(dx, dy) > Math.max(0.2, 2.5 * k)) drag.moved = true
      if (!drag.moved) return
      setBlockageTransformDraft({
        blockageId: drag.blockageId,
        points: translateBlockagePoints(drag.origPoints, dx, dy),
      })
      return
    }
    if (drag.kind === 'blockage-resize') {
      drag.moved = true
      const minSize = Math.max(2, Number((6 * k).toFixed(1)))
      const [nx0, ny0, nx1, ny1] = resizeBlockageBbox(drag.origBbox, drag.handle, ux, uy, minSize)
      setBlockageTransformDraft({
        blockageId: drag.blockageId,
        points: makeRectPoints(nx0, ny0, nx1, ny1),
      })
      return
    }
    if (drag.kind === 'halo-resize') {
      drag.moved = true
      const [mx0, my0, mx1, my1] = drag.macroBbox
      const nextHalo: [number, number, number, number] = [...drag.origHalo]
      let margin = 0
      if (drag.edge === 'left') margin = Math.max(0, Math.min(500, q(mx0 - rawX)))
      else if (drag.edge === 'right') margin = Math.max(0, Math.min(500, q(rawX - mx1)))
      else if (drag.edge === 'bottom') margin = Math.max(0, Math.min(500, q(my0 - rawY)))
      else margin = Math.max(0, Math.min(500, q(rawY - my1)))
      if (shiftKey) {
        nextHalo[0] = margin
        nextHalo[1] = margin
        nextHalo[2] = margin
        nextHalo[3] = margin
      } else {
        const idx = drag.edge === 'left' ? 0 : drag.edge === 'bottom' ? 1 : drag.edge === 'right' ? 2 : 3
        nextHalo[idx] = margin
      }
      setHaloResizeDraft({
        instName: drag.instName,
        edge: drag.edge,
        uniform: shiftKey,
        halo_um: nextHalo,
      })
    }
  }

  function onMouseMove(e: MouseEvent<SVGSVGElement>) {
    pointerInsideRef.current = true
    if (flowDragRef.current) return
    const [ux, uy] = clientToUm(e.clientX, e.clientY)
    const coordDigits = k < 0.05 ? 3 : k < 0.5 ? 2 : 1
    if (readoutRef.current) readoutRef.current.textContent = `${ux.toFixed(coordDigits)}, ${uy.toFixed(coordDigits)}`
    if (densityReadoutRef.current) {
      if (densityDeltaResult) {
        const dd = sampleDensityDeltaAtUm(densityDeltaResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = dd !== null ? `${dd > 0 ? '+' : ''}${dd}%p` : '—'
      } else if (routingHeatmapResult && routingPackStore) {
        const rd = routingPackStore.sampleAtUm(routingHeatmapResult.layer.id, ux, uy)
        densityReadoutRef.current.textContent = rd !== null ? `${rd}%` : '—'
      } else if (densityMapResult?.vtBreakdown) {
        const vb = densityMapResult.vtBreakdown
        const vt = sampleVtAtUm(densityMapResult, scene.die_bbox, ux, uy)
        if (vt !== null) {
          const tag = vt.status === 'over'
            ? (vt.deltaPct > 0 ? ` (목표 +${formatVtPct(vt.deltaPct)}%p)` : ' (목표 도달)')
            : vt.status === 'near'
              ? ' (목표 근접)'
              : ''
          if (vb.splitLlp) {
            if (vb.focusClass !== 'all') {
              const clsLabel = VT_DETAIL_CLASS_MAP[vb.focusClass].label
              const focusTag = isVtLvtFocus(vb.focusClass) ? tag : ''
              densityReadoutRef.current.textContent = `${clsLabel} ${vt.focusValPct}%${focusTag} · L ${vt.lvtReg}+${vt.lvtLlp}% · R ${vt.rvtReg}+${vt.rvtLlp}% · H ${vt.hvtReg}+${vt.hvtLlp}%`
            } else {
              densityReadoutRef.current.textContent = `L ${vt.lvtReg}+${vt.lvtLlp}%${tag} · R ${vt.rvtReg}+${vt.rvtLlp}% · H ${vt.hvtReg}+${vt.hvtLlp}%`
            }
          } else {
            densityReadoutRef.current.textContent = `L ${vt.lvt}%${tag} · R ${vt.rvt}% · H ${vt.hvt}%`
          }
        } else {
          densityReadoutRef.current.textContent = '—'
        }
      } else if (densityMapResult?.driveBreakdown) {
        const drv = sampleDriveAtUm(densityMapResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = drv !== null ? `Sub1x ${drv.sub1x}% · D1~3 ${drv.d1d3}% · D4+ ${drv.d4Plus}%` : '—'
      } else if (densityMapResult) {
        const d = sampleDensityAtUm(densityMapResult, scene.die_bbox, ux, uy)
        densityReadoutRef.current.textContent = d !== null ? `${d}%` : '—'
      }
    }
    const drag = dragRef.current
    if (!drag) {
      if (tool === 'ruler') {
        const snapLimit = 10 * k
        if (rulerSubMode === 'chop') {
          const hit = findClosestRulerHit(ux, uy, rulers, Math.max(8 * k, 0.5))
          setChopHover(hit ? { rulerId: hit.ruler.id, x: hit.x, y: hit.y, t: hit.t } : null)
          if (rulerSnapPreview) setRulerSnapPreview(null)
        } else {
          if (chopHover) setChopHover(null)
          if (rulerDraft?.clickMode) {
            rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
            const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
            setRulerDraft(prev => prev ? { ...prev, x2: res.x, y2: res.y, manhattan: res.manhattan } : null)
            setRulerSnapPreview(res.snap.snapped ? res.snap : null)
          } else {
            const sp = snapRulerPoint(ux, uy, rulerObstacles, rulers, snapLimit, rulerSnapOn && !e.altKey)
            setRulerSnapPreview(sp.snapped ? sp : null)
          }
        }
        return
      }
      if (ctsActive && ctsPackStore && ctsView?.showSinks && tool === 'inspect' && hoveredPinId === null) {
        clearHoveredCell()
        const hit = ctsPackStore.findNearestSink(ux, uy, Math.max(8, 12 * k), ctsView, ctsSubtreeNodeIds)
        if (hit !== ctsHoveredSinkIdx) onCtsHoverSink?.(hit)
        if (hit !== null && stageRef.current) {
          const r = stageRef.current.getBoundingClientRect()
          setSinkTipPos({ x: e.clientX - r.left, y: e.clientY - r.top })
        } else if (sinkTipPos) {
          setSinkTipPos(null)
        }
        return
      }
      if (sinkTipPos) {
        setSinkTipPos(null)
      }
      const targetEl = e.target as Element | null
      if (targetEl?.closest('.fp-macro-node, .fp-io-pin, .fp-pt-paths-layer')) {
        clearHoveredCell()
        return
      }
      pointerRef.current = { x: e.clientX, y: e.clientY }
      if (
        !cellHoverZoomReady
        || arrowPanRef.current.keys.size > 0
        || performance.now() < cameraMovingUntilRef.current
      ) {
        clearHoveredCell()
        return
      }
      const curHover = hoveredCellRef.current
      if (
        curHover
        && ux >= curHover.hit.llx
        && ux <= curHover.hit.llx + curHover.hit.width
        && uy >= curHover.hit.lly
        && uy <= curHover.hit.lly + curHover.hit.height
      ) {
        placePopover()
        return
      }
      pendingHoverUmRef.current = [ux, uy]
      if (cellHoverMoveRafRef.current === null) {
        cellHoverMoveRafRef.current = window.requestAnimationFrame(() => {
          cellHoverMoveRafRef.current = null
          const pt = pendingHoverUmRef.current
          pendingHoverUmRef.current = null
          if (!pt || dragRef.current || flowDragRef.current || arrowPanRef.current.keys.size > 0) return
          if (performance.now() < cameraMovingUntilRef.current) return
          probeHoveredCellAtRef.current(pt[0], pt[1])
        })
      }
      return
    }
    if (drag.kind === 'ruler-draw') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) > 4) drag.moved = true
      rulerLastPtrRef.current = { clientX: e.clientX, clientY: e.clientY }
      const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, e.shiftKey, e.altKey)
      setRulerDraft({ x1: drag.x1, y1: drag.y1, x2: res.x, y2: res.y, manhattan: res.manhattan, clickMode: false })
      setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      return
    }
    if (drag.kind === 'ruler-chop') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) > 4) drag.moved = true
      if (drag.moved) {
        setChopBox({ x1: drag.startUmX, y1: drag.startUmY, x2: ux, y2: uy })
        if (chopHover) setChopHover(null)
      }
      return
    }
    if (drag.kind === 'pan') {
      if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 3) drag.moved = true
      if (drag.moved) cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + 220)
      setView(prev => ({
        ...prev,
        panX: drag.origPan.x - (e.clientX - drag.startX) * drag.umPerPx,
        panY: drag.origPan.y - (e.clientY - drag.startY) * drag.umPerPx,
      }))
      return
    }
    if (drag.kind === 'zoom-box') {
      updateZoomBox(drag, e.clientX, e.clientY)
      return
    }
    if (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize') {
      updateBoundDrag(drag, e.clientX, e.clientY, e.altKey)
      return
    }
    if (
      drag.kind === 'blockage-draw'
      || drag.kind === 'blockage-move'
      || drag.kind === 'blockage-resize'
      || drag.kind === 'halo-resize'
    ) {
      updateBlockageOrHaloDrag(drag, e.clientX, e.clientY, e.altKey, e.shiftKey)
      return
    }
    if (drag.kind === 'marquee') {
      const stage = stageRef.current
      const box = marqueeRef.current
      if (!stage || !box) return
      if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) <= 3) return
      drag.moved = true
      const r = stage.getBoundingClientRect()
      const left = Math.min(drag.startX, e.clientX) - r.left
      const top = Math.min(drag.startY, e.clientY) - r.top
      const enclose = e.clientX >= drag.startX
      box.style.display = 'block'
      box.style.transform = `translate(${left}px, ${top}px)`
      box.style.width = `${Math.abs(e.clientX - drag.startX)}px`
      box.style.height = `${Math.abs(e.clientY - drag.startY)}px`
      if (drag.target !== 'macros' && cellPackStore && cellHoverZoomReady && cellHoverLayers.nodeIdSets.length > 0 && !ctsActive && !boundDrawMode) {
        const [ax, ay] = clientToUm(drag.startX, drag.startY)
        const [bx, by] = clientToUm(e.clientX, e.clientY)
        const count = cellPackStore.countCellsInRect(
          Math.min(ax, bx),
          Math.min(ay, by),
          Math.max(ax, bx),
          Math.max(ay, by),
          { nodeIdLayers: cellHoverLayers.nodeIdSets, kindMask: cellKindMask, enclose },
        )
        box.dataset.mode = enclose ? 'cell-enclose' : 'cell-touch'
        box.dataset.label = `${enclose ? '포함' : '걸침'} ${count.toLocaleString()} cells`
        box.dataset.labelPos = top < 26 ? 'inside' : 'above'
      } else {
        box.dataset.mode = enclose ? 'enclose' : 'touch'
        delete box.dataset.label
        delete box.dataset.labelPos
      }
      return
    }
    const dx = ux - drag.startUmX
    const dy = uy - drag.startUmY
    const snapOn = snapEnabled && !e.altKey
    const hitX = snapOn ? findSnap('x', drag, dx, dy) : null
    const hitY = snapOn ? findSnap('y', drag, hitX ? hitX.offset : dx, dy) : null
    const next = new Map(overrides)
    for (const [name, orig] of drag.origins.entries()) {
      const prevOv = next.get(name)
      next.set(name, {
        inst_name: name,
        llx: hitX ? round2(orig.llx + hitX.offset) : snap(orig.llx + dx),
        lly: hitY ? round2(orig.lly + hitY.offset) : snap(orig.lly + dy),
        orient: orig.orient,
        halo_um: prevOv?.halo_um ?? orig.halo_um,
        locked: false,
      })
    }
    onOverridesChange(next)
    const nextGuides: Guide[] = []
    if (hitX) nextGuides.push({ axis: 'x', line: hitX.line, kind: hitX.kind, span: hitX.span })
    if (hitY) nextGuides.push({ axis: 'y', line: hitY.line, kind: hitY.kind, span: hitY.span })
    if (nextGuides.length || guides.length) setGuides(nextGuides)
  }

  function stopDrag(clientX?: number, clientY?: number, altKey = false, shiftKey = false, button?: number) {
    const drag = dragRef.current
    if (drag?.kind === 'zoom-box' && button !== undefined && button !== 2) return
    const narrow = narrowRef.current
    setCanvasDrag(null)
    narrowRef.current = null
    histRef.current.inDrag = false
    if (narrow && clientX !== undefined && clientY !== undefined && Math.hypot(clientX - narrow.x, clientY - narrow.y) <= 3) {
      setSelectedSet(new Set([narrow.name]))
      onSelectInst(narrow.name)
    }
    if (guides.length) setGuides([])
    if (!drag) return
    if (drag.kind === 'zoom-box') {
      hideMarquee()
      suppressContextMenuUntilRef.current = performance.now() + 300
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        finishZoomBox(drag, clientX, clientY)
      } else if (!drag.moved && clientX !== undefined && clientY !== undefined) {
        onStageContextMenu?.({ clientX, clientY })
      }
      return
    }
    if (drag.kind === 'bound-draw') {
      const [bx0, by0, bx1, by1] = [
        Math.min(drag.startUmX, drag.curUmX),
        Math.min(drag.startUmY, drag.curUmY),
        Math.max(drag.startUmX, drag.curUmX),
        Math.max(drag.startUmY, drag.curUmY),
      ]
      setBoundDrawDraft(null)
      if (drag.moved && bx1 - bx0 >= 1 && by1 - by0 >= 1) {
        onFinishDrawBound?.([
          Number(bx0.toFixed(2)),
          Number(by0.toFixed(2)),
          Number(bx1.toFixed(2)),
          Number(by1.toFixed(2)),
        ])
      }
      return
    }
    if (drag.kind === 'bound-move' || drag.kind === 'bound-resize') {
      const draft = boundTransformDraftRef.current
      setBoundTransformDraft(null)
      if (drag.moved && draft && draft.boundId === drag.boundId) {
        onUpdateUserBoundGeometry?.(draft.boundId, draft.points, draft.extra_polygons)
      }
      return
    }
    if (drag.kind === 'blockage-draw') {
      const [bx0, by0, bx1, by1] = [
        Math.min(drag.startUmX, drag.curUmX),
        Math.min(drag.startUmY, drag.curUmY),
        Math.max(drag.startUmX, drag.curUmX),
        Math.max(drag.startUmY, drag.curUmY),
      ]
      setBlockageDrawDraft(null)
      if (drag.moved && bx1 - bx0 >= 2 && by1 - by0 >= 2 && onUserBlockagesChange) {
        const created = createNewBlockage(effectiveBlockagesRes.active, drag.blockageKind, bx0, by0, bx1, by1)
        onUserBlockagesChange(upsertUserBlockage(userBlockages || [], created))
        setSelectedBlockageId(created.id)
        setBlockageDrawKind(null)
      }
      return
    }
    if (drag.kind === 'blockage-move' || drag.kind === 'blockage-resize') {
      const draft = blockageTransformDraftRef.current
      setBlockageTransformDraft(null)
      if (drag.moved && draft && draft.blockageId === drag.blockageId && onUserBlockagesChange) {
        const cur = effectiveBlockagesRes.active.find(b => b.id === drag.blockageId)
        if (cur) {
          onUserBlockagesChange(upsertUserBlockage(userBlockages || [], { ...cur, points: draft.points }))
        }
      }
      return
    }
    if (drag.kind === 'halo-resize') {
      const draft = haloResizeDraftRef.current
      setHaloResizeDraft(null)
      if (drag.moved && draft && draft.instName === drag.instName) {
        const cur = sandbox.effectiveMacros.find(m => m.inst_name === drag.instName)
        if (cur) {
          const next = new Map(overrides)
          next.set(cur.inst_name, {
            inst_name: cur.inst_name,
            llx: cur.llx,
            lly: cur.lly,
            orient: cur.orient,
            halo_um: draft.halo_um,
            locked: cur.locked,
          })
          onOverridesChange(next)
        }
      }
      return
    }
    if (drag.kind === 'ruler-draw') {
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, shiftKey, altKey)
        const dist = res.manhattan
          ? Math.abs(res.x - drag.x1) + Math.abs(res.y - drag.y1)
          : Math.hypot(res.x - drag.x1, res.y - drag.y1)
        if (dist >= 0.2) {
          commitRulers(prev => [...prev, {
            id: makeRulerId(),
            x1: drag.x1,
            y1: drag.y1,
            x2: res.x,
            y2: res.y,
            manhattan: res.manhattan,
            autoChop: rulerAutoChop,
            channelsOnly: rulerChannelsOnly,
          }])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
      } else {
        setRulerDraft(prev => prev ? { ...prev, clickMode: true } : null)
      }
      return
    }
    if (drag.kind === 'ruler-chop') {
      setChopBox(null)
      if (clientX === undefined || clientY === undefined) return
      const [ux, uy] = clientToUm(clientX, clientY)
      if (drag.moved) {
        const { next, affected } = chopRulersByBox(rulers, drag.startUmX, drag.startUmY, ux, uy, makeRulerId)
        if (affected > 0) commitRulers(() => next)
      } else {
        const hit = findClosestRulerHit(ux, uy, rulers, Math.max(10 * k, 0.5))
        if (hit) {
          const pieces = splitRulerAtParam(hit.ruler, hit.t, rulerObstacles, rulerSnapOn ? 10 * k : 0, makeRulerId, hit.legIndex)
          if (pieces.length >= 2) {
            commitRulers(prev => prev.flatMap(r => r.id === hit.ruler.id ? pieces : [r]))
          }
        }
      }
      return
    }
    if (drag.kind === 'marquee') {
      hideMarquee()
      if (drag.moved && clientX !== undefined && clientY !== undefined) {
        mouseDownCellRef.current = null
        finishMarquee(drag, clientX, clientY)
      } else if (
        (drag.target === 'cells' || drag.target === 'auto')
        && cellPackStore
        && cellHoverZoomReady
        && cellHoverLayers.nodeIdSets.length > 0
        && clientX !== undefined
        && clientY !== undefined
      ) {
        const downCell = mouseDownCellRef.current
        mouseDownCellRef.current = null
        let hit = downCell?.hit ?? null
        let resolvedName = downCell?.resolvedName ?? null
        if (!hit) {
          const [ux, uy] = clientToUm(clientX, clientY)
          const found = cellPackStore.findCellAt(ux, uy, {
            nodeIdLayers: cellHoverLayers.nodeIdSets,
            kindMask: cellKindMask,
            padUm: Math.min(k * 1.5, cellPackStore.avgCellHeightUm * 0.45),
          })
          if (found) {
            hit = found.hit
            resolvedName = null
          }
        }
        if (hit) {
          clearSelection()
          selectSingleOrToggleCell(hit, resolvedName, true)
        } else if (!drag.additive) {
          clearCellSelection(true)
          clearSelection()
        }
      } else if (!drag.additive) {
        mouseDownCellRef.current = null
        clearSelection()
        if (!ctsActive && layers.halo && !boundDrawMode && !blockageDrawKind && !cellSelectMode && clientX !== undefined && clientY !== undefined) {
          const [ux, uy] = clientToUm(clientX, clientY)
          const hitBlk = findBlockageAtPoint(effectiveBlockagesRes.active, ux, uy)
          if (hitBlk) {
            setSelectedBlockageId(hitBlk.id)
          }
        }
      } else {
        mouseDownCellRef.current = null
      }
    } else if (drag.kind === 'pan' && drag.moved) {
      mouseDownCellRef.current = null
      emitViewStateNow(currentViewStateRef.current)
      if (clientX !== undefined && clientY !== undefined) {
        pointerRef.current = { x: clientX, y: clientY }
      }
      markCameraMoving(220)
      if (pointerInsideRef.current) scheduleCellHoverSettleProbe(220, true)
    } else if (drag.kind === 'pan' && !drag.moved && drag.clearOnClick) {
      if (ctsPackStore && ctsView?.enabled && onCtsViewChange && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        if (ctsView.showSinks) {
          const hitSink = ctsPackStore.findNearestSink(ux, uy, Math.max(8, 13 * k), ctsView, ctsSubtreeNodeIds)
          if (hitSink !== null) {
            onCtsViewChange({ ...ctsView, selectedSinkIdx: ctsView.selectedSinkIdx === hitSink ? null : hitSink })
            if (ctsView.selectedSinkIdx !== hitSink) onOpenCtsDockTab?.('sinks')
            return
          }
        }
        if (ctsView.showClockCells) {
          const hitRadius = Math.max(8, 12 * k)
          let bestId: number | null = null
          let bestDist = hitRadius
          const nd = ctsPackStore.nodes
          const activeClockIds = ctsPackStore.resolveActiveClockIds(ctsView)
          for (let i = 0; i < nd.count; i++) {
            if (activeClockIds !== null && !activeClockIds.has(nd.clockId[i])) continue
            const d = Math.hypot(nd.xUm[i] - ux, nd.yUm[i] - uy)
            if (d < bestDist) {
              bestDist = d
              bestId = nd.nodeId[i]
            }
          }
          if (bestId !== null) {
            onCtsViewChange({ ...ctsView, selectedNodeId: ctsView.selectedNodeId === bestId ? null : bestId })
            return
          }
        }
        if (ctsView.selectedSinkIdx !== null) {
          onCtsViewChange({ ...ctsView, selectedSinkIdx: null })
        }
      } else if (
        cellPackStore
        && cellHoverZoomReady
        && cellHoverLayers.nodeIdSets.length > 0
        && clientX !== undefined
        && clientY !== undefined
      ) {
        const downCell = mouseDownCellRef.current
        mouseDownCellRef.current = null
        let hit = downCell?.hit ?? null
        let resolvedName = downCell?.resolvedName ?? null
        if (!hit) {
          const [ux, uy] = clientToUm(clientX, clientY)
          const found = cellPackStore.findCellAt(ux, uy, {
            nodeIdLayers: cellHoverLayers.nodeIdSets,
            kindMask: cellKindMask,
            padUm: Math.min(k * 1.5, cellPackStore.avgCellHeightUm * 0.45),
          })
          if (found) {
            hit = found.hit
            resolvedName = null
          }
        }
        if (hit) {
          clearSelection()
          selectSingleOrToggleCell(hit, resolvedName, Boolean(drag.toggleCell))
          return
        }
        if (!drag.toggleCell) {
          clearCellSelection(true)
          clearSelection()
          if (!ctsActive && layers.halo && !boundDrawMode && !blockageDrawKind && !cellSelectMode) {
            const [ux, uy] = clientToUm(clientX, clientY)
            const hitBlk = findBlockageAtPoint(effectiveBlockagesRes.active, ux, uy)
            if (hitBlk) {
              setSelectedBlockageId(hitBlk.id)
              return
            }
          }
        }
        return
      } else if (!drag.toggleCell && (selectedCellsRef.current.size > 0 || highlightedCell)) {
        mouseDownCellRef.current = null
        clearCellSelection(true)
      }
      mouseDownCellRef.current = null
      clearSelection()
      if (!drag.toggleCell && !ctsActive && layers.halo && !boundDrawMode && !blockageDrawKind && !cellSelectMode && clientX !== undefined && clientY !== undefined) {
        const [ux, uy] = clientToUm(clientX, clientY)
        const hitBlk = findBlockageAtPoint(effectiveBlockagesRes.active, ux, uy)
        if (hitBlk) {
          setSelectedBlockageId(hitBlk.id)
        }
      }
    }
  }

  function undo() {
    const h = histRef.current
    if (!canWrite || !h.undo.length) return
    const prev = h.undo.pop()!
    h.redo.push(overrides)
    h.applying = true
    onOverridesChange(prev)
    setHistTick(t => t + 1)
  }

  function redo() {
    const h = histRef.current
    if (!canWrite || !h.redo.length) return
    const next = h.redo.pop()!
    h.undo.push(overrides)
    h.applying = true
    onOverridesChange(next)
    setHistTick(t => t + 1)
  }

  function nudge(dxUm: number, dyUm: number) {
    const movable = activeTargets.filter(m => !m.locked)
    if (!movable.length) return
    const next = new Map(overrides)
    for (const m of movable) {
      const prevOv = next.get(m.inst_name)
      next.set(m.inst_name, { inst_name: m.inst_name, llx: round2(m.llx + dxUm), lly: round2(m.lly + dyUm), orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
    }
    onOverridesChange(next)
  }

  const keyRef = useRef<(e: globalThis.KeyboardEvent, isDown: boolean) => void>(() => {})
  keyRef.current = (e, isDown) => {
    if ((e.key === 'Shift' || e.key === 'Alt') && tool === 'ruler' && rulerSubMode === 'measure' && rulerLastPtrRef.current) {
      const drag = dragRef.current
      if (drag?.kind === 'ruler-draw') {
        const [ux, uy] = clientToUm(rulerLastPtrRef.current.clientX, rulerLastPtrRef.current.clientY)
        const res = resolveLiveRulerEnd(drag.x1, drag.y1, ux, uy, e.shiftKey, e.altKey)
        setRulerDraft({ x1: drag.x1, y1: drag.y1, x2: res.x, y2: res.y, manhattan: res.manhattan, clickMode: false })
        setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      } else if (rulerDraft?.clickMode) {
        const [ux, uy] = clientToUm(rulerLastPtrRef.current.clientX, rulerLastPtrRef.current.clientY)
        const res = resolveLiveRulerEnd(rulerDraft.x1, rulerDraft.y1, ux, uy, e.shiftKey, e.altKey)
        setRulerDraft(prev => prev ? { ...prev, x2: res.x, y2: res.y, manhattan: res.manhattan } : null)
        setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      }
    }
    if (!isDown) {
      if (e.key === ' ') {
        spaceRef.current = false
        svgRef.current?.classList.remove('is-space')
        if (tool === 'sandbox' && canWrite && activeTargets.length > 0) stopArrowPan()
        return
      }
      if (e.key === 'Shift') {
        arrowPanRef.current.shift = false
        return
      }
      if (ARROW_KEYS.has(e.key)) {
        const ap = arrowPanRef.current
        ap.keys.delete(e.key as ArrowKey)
        if (ap.keys.size === 0) {
          stopArrowPan()
          markCameraMoving(160)
          if (pointerInsideRef.current) scheduleCellHoverSettleProbe(160, true)
        }
      }
      return
    }
    if (e.key === 'Shift' && arrowPanRef.current.keys.size > 0) {
      arrowPanRef.current.shift = true
    }
    const target = e.target as HTMLElement | null
    if (target?.closest('input:not([type="range"]), textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]')) return
    const activeEl = document.activeElement as HTMLElement | null
    const inBottomDock = Boolean(activeEl?.closest('.fp-cts-dock'))
    const inPanel = Boolean(panelRef.current && activeEl && panelRef.current.contains(activeEl) && !inBottomDock)
    if (e.key === 'Escape') {
      if (!isPaneActive && !pointerInsideRef.current && !inPanel) return
      if (dragRef.current?.kind === 'zoom-box') {
        hideMarquee()
        setCanvasDrag(null)
        return
      }
      if (rulerDraft) {
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
        setCanvasDrag(null)
        return
      }
      if (chopBox) {
        setChopBox(null)
        setCanvasDrag(null)
        return
      }
      if (tool === 'ruler' && rulerSubMode === 'chop') {
        setRulerSubMode('measure')
        return
      }
      let didCancel = false
      if (tool === 'pin' || tool === 'ruler') {
        onToolChange('inspect')
        didCancel = true
      }
      if (selectedInst || selectedSet.size > 0) {
        clearSelection()
        didCancel = true
      }
      if (selectedCellsRef.current.size > 0 || highlightedCell) {
        clearCellSelection(true)
        didCancel = true
      } else if (cellSelectMode) {
        setCellSelectMode(false)
        didCancel = true
      }
      if (selectedModule) {
        onFocusModule('')
        didCancel = true
      }
      if (hoveredModule) {
        setHoveredModule('')
        didCancel = true
      }
      if (selectedBistGroup) {
        onSelectBistGroup?.('')
        didCancel = true
      }
      if (selectedPtPathId) {
        setSelectedPtPathId('')
        didCancel = true
      }
      if (boundDrawMode) {
        setBoundDrawDraft(null)
        setCanvasDrag(null)
        onCancelBoundDrawMode?.()
        didCancel = true
      } else if (selectedUserBoundId) {
        onSelectUserBound?.(null)
        didCancel = true
      }
      if (blockageDrawKind) {
        setBlockageDrawDraft(null)
        setCanvasDrag(null)
        setBlockageDrawKind(null)
        didCancel = true
      } else if (selectedBlockageId) {
        setSelectedBlockageId(null)
        didCancel = true
      }
      if (focusedLongestClockId !== null) {
        setFocusedLongestClockId(null)
        didCancel = true
      }
      if (ctsView?.enabled && onCtsViewChange && (
        ctsView.selectedNodeId !== null ||
        ctsView.selectedSinkIdx !== null ||
        ctsView.selectedDepth !== null ||
        ctsView.selectedBoundId !== null ||
        ctsView.latencyRangePs !== null ||
        ctsView.skewRangePs !== null
      )) {
        onCtsViewChange({
          ...ctsView,
          selectedNodeId: null,
          selectedSinkIdx: null,
          selectedDepth: null,
          selectedBoundId: null,
          latencyRangePs: null,
          skewRangePs: null,
        })
        didCancel = true
      }
      if (
        !didCancel &&
        !e.defaultPrevented &&
        isFullscreen &&
        onToggleFullscreen &&
        (!target || target.isConnected) &&
        !target?.closest('[role="menu"], [role="menubar"], [role="listbox"], [data-radix-popper-content-wrapper], [aria-expanded="true"]') &&
        !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]')
      ) {
        onToggleFullscreen()
      }
      return
    }
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="menubar"], [role="listbox"], [role="combobox"], [role="slider"], [role="tablist"], [role="tab"], [role="tree"], [role="grid"], [aria-expanded="true"]')) return
    if (!pointerInsideRef.current && !inPanel) return
    const mod = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    if (e.key === ' ') {
      e.preventDefault()
      spaceRef.current = true
      svgRef.current?.classList.add('is-space')
    } else if (mod && key === 'a') {
      e.preventDefault()
      selectByFilter('all')
    } else if (mod && key === 'z') {
      e.preventDefault()
      if (tool === 'ruler' && !e.shiftKey) undoRulers()
      else if (e.shiftKey) redo()
      else undo()
    } else if (mod && key === 'y') {
      e.preventDefault()
      redo()
    } else if (!mod && key === 'k') {
      e.preventDefault()
      if (e.shiftKey) {
        if (rulers.length) commitRulers(() => [])
        setRulerDraft(null)
      } else {
        onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')
      }
    } else if (!mod && key === 'c' && tool === 'ruler') {
      e.preventDefault()
      setRulerSubMode(m => (m === 'chop' ? 'measure' : 'chop'))
      setRulerDraft(null)
    } else if (!mod && key === 'f') {
      stopArrowPan()
      setView({ zoom: 1, panX: 0, panY: 0 })
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedBlockage && canWrite && onUserBlockagesChange) {
      e.preventDefault()
      onUserBlockagesChange(deleteUserBlockage(userBlockages || [], selectedBlockage))
      setSelectedBlockageId(null)
    } else if (!mod && !e.altKey && ARROW_KEYS.has(e.key)) {
      e.preventDefault()
      if (tool === 'sandbox' && canWrite && activeTargets.length > 0 && !spaceRef.current) {
        const step = (snapUm || 1) * (e.shiftKey ? 10 : 1)
        if (e.key === 'ArrowLeft') nudge(-step, 0)
        else if (e.key === 'ArrowRight') nudge(step, 0)
        else if (e.key === 'ArrowUp') nudge(0, step)
        else if (e.key === 'ArrowDown') nudge(0, -step)
      } else {
        const arrowKey = e.key as ArrowKey
        const ap = arrowPanRef.current
        ap.shift = e.shiftKey
        if (!ap.keys.has(arrowKey)) {
          markCameraMoving(220)
          const stepPx = Math.max(64, Math.min(stageSize.w, stageSize.h) * 0.1) * (e.shiftKey ? 3 : 1)
          const dx = (arrowKey === 'ArrowRight' ? 1 : arrowKey === 'ArrowLeft' ? -1 : 0) * stepPx * k
          const dy = (arrowKey === 'ArrowDown' ? 1 : arrowKey === 'ArrowUp' ? -1 : 0) * stepPx * k
          setView(prev => ({ ...prev, panX: prev.panX + dx, panY: prev.panY + dy }))
          if (ap.keys.size === 0) {
            const now = performance.now()
            ap.holdSince = now
            ap.lastFrame = now
          }
          ap.keys.add(arrowKey)
          startArrowPanLoop()
        }
      }
    }
  }
  const stopDragRef = useRef(stopDrag)
  stopDragRef.current = stopDrag
  const updateZoomBoxRef = useRef(updateZoomBox)
  updateZoomBoxRef.current = updateZoomBox
  const updateBoundDragRef = useRef(updateBoundDrag)
  updateBoundDragRef.current = updateBoundDrag
  const updateBlockageOrHaloDragRef = useRef(updateBlockageOrHaloDrag)
  updateBlockageOrHaloDragRef.current = updateBlockageOrHaloDrag
  useEffect(() => {
    if (isOffscreenCapture) return
    const down = (e: globalThis.KeyboardEvent) => keyRef.current(e, true)
    const up = (e: globalThis.KeyboardEvent) => keyRef.current(e, false)
    const onWindowMouseMove = (e: globalThis.MouseEvent) => {
      const drag = dragRef.current
      if (drag?.kind === 'zoom-box' && !svgRef.current?.contains(e.target as Node | null)) {
        updateZoomBoxRef.current(drag, e.clientX, e.clientY)
      } else if (drag && (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize')) {
        updateBoundDragRef.current(drag, e.clientX, e.clientY, e.altKey)
      } else if (
        drag && (
          drag.kind === 'blockage-draw'
          || drag.kind === 'blockage-move'
          || drag.kind === 'blockage-resize'
          || drag.kind === 'halo-resize'
        )
      ) {
        updateBlockageOrHaloDragRef.current(drag, e.clientX, e.clientY, e.altKey, e.shiftKey)
      }
    }
    const onWindowMouseUp = (e: globalThis.MouseEvent) => {
      const drag = dragRef.current
      if (drag?.kind === 'ruler-draw') {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (drag?.kind === 'zoom-box' && e.button === 2) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (drag && (drag.kind === 'bound-draw' || drag.kind === 'bound-move' || drag.kind === 'bound-resize')) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      } else if (
        drag && (
          drag.kind === 'blockage-draw'
          || drag.kind === 'blockage-move'
          || drag.kind === 'blockage-resize'
          || drag.kind === 'halo-resize'
        )
      ) {
        stopDragRef.current(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)
      }
    }
    const onWindowContextMenu = (e: globalThis.MouseEvent) => {
      if (dragRef.current?.kind === 'zoom-box' || performance.now() < suppressContextMenuUntilRef.current) {
        e.preventDefault()
      }
    }
    const blur = () => {
      spaceRef.current = false
      svgRef.current?.classList.remove('is-space')
      stopArrowPan()
      if (dragRef.current?.kind === 'zoom-box') {
        hideMarquee()
        setCanvasDrag(null)
      } else if (dragRef.current?.kind === 'ruler-draw') {
        setCanvasDrag(null)
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        rulerLastPtrRef.current = null
      } else if (
        dragRef.current?.kind === 'bound-draw'
        || dragRef.current?.kind === 'bound-move'
        || dragRef.current?.kind === 'bound-resize'
      ) {
        setCanvasDrag(null)
        setBoundDrawDraft(null)
        setBoundTransformDraft(null)
      } else if (
        dragRef.current?.kind === 'blockage-draw'
        || dragRef.current?.kind === 'blockage-move'
        || dragRef.current?.kind === 'blockage-resize'
        || dragRef.current?.kind === 'halo-resize'
      ) {
        setCanvasDrag(null)
        setBlockageDrawDraft(null)
        setBlockageTransformDraft(null)
        setHaloResizeDraft(null)
      }
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('mousemove', onWindowMouseMove)
    window.addEventListener('mouseup', onWindowMouseUp)
    window.addEventListener('contextmenu', onWindowContextMenu)
    window.addEventListener('blur', blur)
    return () => {
      stopArrowPan()
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('mousemove', onWindowMouseMove)
      window.removeEventListener('mouseup', onWindowMouseUp)
      window.removeEventListener('contextmenu', onWindowContextMenu)
      window.removeEventListener('blur', blur)
    }
  }, [isOffscreenCapture])

  function transformSelected(fn: (m: EffectiveMacroBox) => Partial<MacroOverride>) {
    if (!activeTargets.length) return
    const next = new Map(overrides)
    for (const cur of activeTargets) {
      if (cur.locked) continue
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: cur.locked,
        ...fn(cur),
      })
    }
    onOverridesChange(next)
  }

  function toggleLockSelected() {
    if (!activeTargets.length) return
    const targetLocked = !allSelectedLocked
    const next = new Map(overrides)
    for (const cur of activeTargets) {
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: targetLocked,
      })
    }
    onOverridesChange(next)
  }

  function alignEdges(edge: AlignEdge) {
    if (activeTargets.length < 2) return
    const horizontal = edge === 'left' || edge === 'right' || edge === 'hcenter'
    const keyOf = (m: EffectiveMacroBox) => {
      const b = macroBox(m)
      switch (edge) {
        case 'left': return b.x0
        case 'right': return b.x1
        case 'hcenter': return (b.x0 + b.x1) / 2
        case 'bottom': return b.y0
        case 'top': return b.y1
        default: return (b.y0 + b.y1) / 2
      }
    }
    const lockedAnchor = activeTargets.find(m => m.locked)
    const values = activeTargets.map(keyOf)
    const refVal = lockedAnchor
      ? keyOf(lockedAnchor)
      : edge === 'left' || edge === 'bottom'
        ? Math.min(...values)
        : edge === 'right' || edge === 'top'
          ? Math.max(...values)
          : values.reduce((a, b) => a + b, 0) / values.length
    const next = new Map(overrides)
    for (const m of activeTargets) {
      if (m.locked) continue
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const size = horizontal ? ow : oh
      const start = edge === 'right' || edge === 'top' ? refVal - size : edge === 'hcenter' || edge === 'vcenter' ? refVal - size / 2 : refVal
      const prevOv = next.get(m.inst_name)
      next.set(m.inst_name, {
        inst_name: m.inst_name,
        llx: horizontal ? round2(start) : m.llx,
        lly: horizontal ? m.lly : round2(start),
        orient: m.orient,
        halo_um: prevOv?.halo_um ?? m.halo_um,
        locked: false,
      })
    }
    onOverridesChange(next)
  }

  function stackSelected(axis: 'x' | 'y') {
    if (activeTargets.length < 2) return
    const gap = Math.max(0, Number(channelGapUm) || 0)
    const sorted = [...activeTargets].sort((a, b) => axis === 'x' ? a.llx - b.llx : a.lly - b.lly)
    const anchor = sorted.find(m => m.locked) || sorted[0]
    let cursor = axis === 'x' ? anchor.llx : anchor.lly
    const next = new Map(overrides)
    for (const m of sorted) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const prevOv = next.get(m.inst_name)
      if (!m.locked) {
        if (axis === 'x') {
          next.set(m.inst_name, { inst_name: m.inst_name, llx: Number(cursor.toFixed(2)), lly: anchor.lly, orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
        } else {
          next.set(m.inst_name, { inst_name: m.inst_name, llx: anchor.llx, lly: Number(cursor.toFixed(2)), orient: m.orient, halo_um: prevOv?.halo_um ?? m.halo_um, locked: false })
        }
      } else {
        cursor = axis === 'x' ? m.llx : m.lly
      }
      cursor += (axis === 'x' ? ow : oh) + gap
    }
    onOverridesChange(next)
  }

  function selectByFilter(filter: 'all' | 'sram' | 'non_sram' | 'master' | 'bist') {
    const primary = activeTargets[0]
    const matched = sandbox.effectiveMacros.filter(m => {
      if (filter === 'sram') return m.kind === 'sram'
      if (filter === 'non_sram') return m.kind !== 'sram'
      if (filter === 'master') return Boolean(primary) && m.master === primary.master
      if (filter === 'bist') return Boolean(primary?.bist_group) && m.bist_group === primary.bist_group
      return true
    })
    setSelectedSet(new Set(matched.map(m => m.inst_name)))
    const focus = (filter === 'master' || filter === 'bist') && primary ? primary : matched[0]
    if (focus) onSelectInst(focus.inst_name)
  }

  function placePopover() {
    const stage = stageRef.current
    const pop = popoverRef.current
    if (!stage || !pop) return
    const r = stage.getBoundingClientRect()
    const x = pointerRef.current.x - r.left
    const y = pointerRef.current.y - r.top
    let left = x + 16
    let top = y + 18
    if (left + pop.offsetWidth > r.width - 8) left = x - 16 - pop.offsetWidth
    if (top + pop.offsetHeight > r.height - 8) top = y - 14 - pop.offsetHeight
    pop.style.transform = `translate(${Math.round(Math.max(8, left))}px, ${Math.round(Math.max(8, top))}px)`
  }

  function cancelCellHoverMoveRaf() {
    pendingHoverUmRef.current = null
    if (cellHoverMoveRafRef.current !== null) {
      window.cancelAnimationFrame(cellHoverMoveRafRef.current)
      cellHoverMoveRafRef.current = null
    }
  }

  function cancelCellHoverSettleTimer() {
    if (cellHoverSettleRafRef.current !== null) {
      window.cancelAnimationFrame(cellHoverSettleRafRef.current)
      cellHoverSettleRafRef.current = null
    }
    if (cellHoverSettleTimerRef.current !== null) {
      window.clearTimeout(cellHoverSettleTimerRef.current)
      cellHoverSettleTimerRef.current = null
    }
  }

  function cancelCellHoverLookup() {
    cellHoverReqRef.current++
    cancelCellHoverMoveRaf()
    if (cellHoverTimerRef.current !== null) {
      window.clearTimeout(cellHoverTimerRef.current)
      cellHoverTimerRef.current = null
    }
    if (cellHoverAbortRef.current) {
      cellHoverAbortRef.current.abort()
      cellHoverAbortRef.current = null
    }
  }

  function clearHoveredCell() {
    cancelCellHoverLookup()
    cancelCellHoverSettleTimer()
    if (hoveredCellRef.current !== null) {
      hoveredCellRef.current = null
      setHoveredCell(null)
    }
  }

  function markCameraMoving(cooldownMs = 220) {
    cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + cooldownMs)
    clearHoveredCell()
  }

  function scheduleCellHoverSettleProbe(delayMs = 220, afterPaint = false) {
    cancelCellHoverSettleTimer()
    if (isOffscreenCapture || typeof window === 'undefined') return
    const armTimer = () => {
      cellHoverSettleTimerRef.current = window.setTimeout(() => {
        cellHoverSettleTimerRef.current = null
        reprobeHoveredCellAtPointerRef.current()
      }, delayMs)
    }
    if (afterPaint) {
      // Wait until the WebGL/paint frame actually completes before counting the settle delay
      // so slow 5K / heavy chunk frames never expire the cooldown mid-motion.
      cellHoverSettleRafRef.current = window.requestAnimationFrame(() => {
        cellHoverSettleRafRef.current = null
        cameraMovingUntilRef.current = Math.max(cameraMovingUntilRef.current, performance.now() + Math.max(0, delayMs - 10))
        armTimer()
      })
    } else {
      armTimer()
    }
  }

  useEffect(() => () => {
    if (cellPackRevRafRef.current !== null) {
      window.cancelAnimationFrame(cellPackRevRafRef.current)
      cellPackRevRafRef.current = null
    }
    if (cellHoverMoveRafRef.current !== null) {
      window.cancelAnimationFrame(cellHoverMoveRafRef.current)
      cellHoverMoveRafRef.current = null
    }
    if (cellHoverSettleRafRef.current !== null) {
      window.cancelAnimationFrame(cellHoverSettleRafRef.current)
      cellHoverSettleRafRef.current = null
    }
    if (cellHoverSettleTimerRef.current !== null) {
      window.clearTimeout(cellHoverSettleTimerRef.current)
      cellHoverSettleTimerRef.current = null
    }
    if (cellHoverTimerRef.current !== null) {
      window.clearTimeout(cellHoverTimerRef.current)
      cellHoverTimerRef.current = null
    }
    cellHoverAbortRef.current?.abort()
    cellHoverAbortRef.current = null
  }, [])

  function probeHoveredCellAt(ux: number, uy: number) {
    if (
      !cellHoverZoomReady
      || !cellPackStore
      || !cellHoverLayers.nodeIdSets.length
      || tool !== 'inspect'
      || boundDrawMode
      || Boolean(boundTransformDraftRef.current)
      || legendInteractingRef.current
      || ctsActive
    ) {
      clearHoveredCell()
      return
    }
    const found = cellPackStore.findCellAt(ux, uy, {
      nodeIdLayers: cellHoverLayers.nodeIdSets,
      kindMask: cellKindMask,
      padUm: Math.min(k * 1.5, cellPackStore.avgCellHeightUm * 0.45),
    })
    if (!found) {
      clearHoveredCell()
      return
    }
    const { hit, layerIndex } = found
    const prev = hoveredCellRef.current
    if (prev && prev.hit.key === hit.key) {
      placePopover()
      return
    }
    cancelCellHoverLookup()
    const matchedLayer = cellHoverLayers.entries[layerIndex]
    const bistGroup = matchedLayer?.bistGroup || cellHoverLayers.bistNodeToGroup.get(hit.nodeId) || null
    const hasNamePack = Boolean(cellNamePackStore)

    let resolvedName: ResolvedCellNameEntry | null = null
    let needsFetch = false
    if (cellNamePackStore) {
      const [x0, y0, x1, y1] = cellNamePackStore.index.die_bbox_um
      const qTol = (Math.hypot(x1 - x0, y1 - y0) / 65535) * 3.0
      const matchTolUm = Math.max(0.25, qTol, Math.min(hit.width, hit.height) * 0.55)
      const prefPrefixes = hit.nodePath && hit.nodePath !== '(top)' ? [hit.nodePath] : []
      const kindHint = hit.hasCellKinds ? hit.kind : (cellKindFilter === 'all' ? 'all' : cellKindFilter)
      const cached = cellNamePackStore.findNearestCachedCellAt(hit.llx, hit.lly, matchTolUm, {
        preferredPrefixes: prefPrefixes,
        kindFilter: kindHint,
        maxBlocks: 6,
      })
      if (cached.entry) {
        resolvedName = cached.entry
      } else if (cached.needsFetch) {
        needsFetch = true
      }
    }

    const nextInfo: HoveredCellInfo = {
      hit,
      layerColor: matchedLayer?.color ?? null,
      layerLabel: matchedLayer?.label ?? null,
      groupName: matchedLayer?.groupName ?? null,
      bistGroup,
      isHighlightedLayer: Boolean(matchedLayer?.isHighlightedLayer),
      resolvedName,
      nameLoading: needsFetch,
      hasNamePack,
    }
    hoveredCellRef.current = nextInfo
    setHoveredCell(nextInfo)

    if (needsFetch && cellNamePackStore) {
      const reqId = ++cellHoverReqRef.current
      const store = cellNamePackStore
      const [x0, y0, x1, y1] = store.index.die_bbox_um
      const qTol = (Math.hypot(x1 - x0, y1 - y0) / 65535) * 3.0
      const matchTolUm = Math.max(0.25, qTol, Math.min(hit.width, hit.height) * 0.55)
      const prefPrefixes = hit.nodePath && hit.nodePath !== '(top)' ? [hit.nodePath] : []
      const kindHint = hit.hasCellKinds ? hit.kind : (cellKindFilter === 'all' ? 'all' : cellKindFilter)
      cellHoverTimerRef.current = window.setTimeout(() => {
        cellHoverTimerRef.current = null
        if (cellHoverReqRef.current !== reqId) return
        const ctrl = new AbortController()
        cellHoverAbortRef.current = ctrl
        void store
          .findNearestCellAt(
            hit.llx,
            hit.lly,
            matchTolUm,
            {
              preferredPrefixes: prefPrefixes,
              kindFilter: kindHint,
              maxBlocks: 6,
            },
            ctrl.signal,
          )
          .then(entry => {
            if (cellHoverReqRef.current !== reqId) return
            setHoveredCell(cur => {
              if (!cur || cur.hit.key !== hit.key) return cur
              const updated: HoveredCellInfo = { ...cur, resolvedName: entry, nameLoading: false }
              hoveredCellRef.current = updated
              return updated
            })
          })
          .catch(() => {
            if (cellHoverReqRef.current !== reqId) return
            setHoveredCell(cur => {
              if (!cur || cur.hit.key !== hit.key) return cur
              const updated: HoveredCellInfo = { ...cur, nameLoading: false }
              hoveredCellRef.current = updated
              return updated
            })
          })
      }, 110)
    }
  }

  probeHoveredCellAtRef.current = probeHoveredCellAt

  reprobeHoveredCellAtPointerRef.current = () => {
    if (
      !cellHoverZoomReady
      || tool !== 'inspect'
      || boundDrawMode
      || ctsActive
      || dragRef.current
      || flowDragRef.current
      || arrowPanRef.current.keys.size > 0
      || performance.now() < cameraMovingUntilRef.current
    ) {
      clearHoveredCell()
      return
    }
    if (!pointerInsideRef.current || hoveredName || hoveredPinId !== null || hoveredPtOnCanvas || legendInteractingRef.current) {
      clearHoveredCell()
      return
    }
    const elUnderPtr = typeof document !== 'undefined'
      ? document.elementFromPoint(pointerRef.current.x, pointerRef.current.y)
      : null
    if (!elUnderPtr || elUnderPtr.closest('.fp-macro-node, .fp-io-pin, .fp-pt-paths-layer, .fp-cell-pill, .fp-floating-legend, .fp-stage-subbar, .fp-cell-select-bar, .fp-zoom-stack')) {
      clearHoveredCell()
      return
    }
    const [ux, uy] = clientToUm(pointerRef.current.x, pointerRef.current.y)
    probeHoveredCellAt(ux, uy)
  }

  // Suspend cell hover probing during active pan/zoom camera motion and reprobe once settled
  useEffect(() => {
    const prev = prevCameraRef.current
    if (!prev) {
      prevCameraRef.current = { zoom: view.zoom, panX: view.panX, panY: view.panY }
      return
    }
    if (prev.zoom === view.zoom && prev.panX === view.panX && prev.panY === view.panY) return
    prevCameraRef.current = { zoom: view.zoom, panX: view.panX, panY: view.panY }
    markCameraMoving(220)
    if (
      !cellHoverZoomReady
      || tool !== 'inspect'
      || boundDrawMode
      || ctsActive
      || dragRef.current
      || flowDragRef.current
      || arrowPanRef.current.keys.size > 0
      || !pointerInsideRef.current
    ) {
      return
    }
    scheduleCellHoverSettleProbe(220, true)
  }, [view.zoom, view.panX, view.panY])

  // When newly decoded chunks land after the camera has settled, populate hover if nothing is shown yet
  useEffect(() => {
    if (!cellHoverZoomReady || tool !== 'inspect' || boundDrawMode || ctsActive) {
      clearHoveredCell()
      return
    }
    if (
      dragRef.current
      || flowDragRef.current
      || arrowPanRef.current.keys.size > 0
      || performance.now() < cameraMovingUntilRef.current
      || !pointerInsideRef.current
      || hoveredCellRef.current !== null
    ) {
      return
    }
    scheduleCellHoverSettleProbe(32)
  }, [cellPackRev])

  // Re-sync hover when mode, layers, or store change (skipping active camera motion)
  useEffect(() => {
    if (!cellHoverZoomReady || tool !== 'inspect' || boundDrawMode || ctsActive) {
      clearHoveredCell()
      return
    }
    if (
      dragRef.current
      || flowDragRef.current
      || arrowPanRef.current.keys.size > 0
      || performance.now() < cameraMovingUntilRef.current
      || !pointerInsideRef.current
    ) {
      return
    }
    scheduleCellHoverSettleProbe(40)
  }, [
    cellHoverZoomReady,
    cellPackStore,
    cellNamePackStore,
    cellKindFilter,
    tool,
    boundDrawMode,
    ctsActive,
    layers.cellOutline,
    cellHighlightLayers,
  ])

  function handleLegendInteracting(active: boolean) {
    legendInteractingRef.current = active
    setLegendInteracting(active)
    if (active) {
      setHoveredName('')
      clearHoveredCell()
    }
  }

  function onMacroHover(e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    clearHoveredCell()
    if (dragRef.current || flowDragRef.current || legendInteractingRef.current || tool === 'ruler') {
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
    if (dragRef.current || flowDragRef.current || tool === 'ruler') {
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
    if (dragRef.current || flowDragRef.current || legendInteractingRef.current || tool === 'ruler') {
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
    if (hoveredName || hoveredPin || hoveredPtPath || hoveredCell) placePopover()
  }, [hoveredName, hoveredPin?.id, hoveredPin?.clusterCount, hoveredPtPath?.path.id, hoveredCell?.hit.key, hoveredCell?.resolvedName?.fullPath, hoveredCell?.nameLoading])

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

  function downloadClientExport(format: 'innovus' | 'icc2' | 'csv', overrideOnlyChanged?: boolean) {
    const useOnlyChanged = overrideOnlyChanged !== undefined ? overrideOnlyChanged : onlyChangedTcl
    const content = generateClientTcl(scene, overrides, format, proposalTitle || 'Designer_Draft', useOnlyChanged, userBlockages)
    const ext = format === 'csv' ? 'csv' : 'tcl'
    const suffix = useOnlyChanged ? '_delta' : ''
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
    netRouteBuffer,
    netRouteCanRunDiff,
    runNetRouteSearch,
    matchedNetPinsSummary,
    focusMatchedPin,
    pinPackStore,
    clearCellSelection,
    paintSelectedCells,
    unpaintSelectedCells,
    focusSelectedCells,
    focusCellsList,
    selectPaintedColorGroup,
    clearPaintedColorGroup,
    clearAllPaintedCells,
    rulerObstacles,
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
  const hoveredCellPins = useMemo<ResolvedInstancePins | null>(() => {
    if (!hoveredCell || !pinPackStore) return null
    return pinPackStore.getCellPinInfo(hoveredCell.hit)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinPackRev refreshes when hovered cell pin chunk finishes decoding
  }, [hoveredCell, pinPackStore, pinPackRev])
  useEffect(() => {
    if (!hoveredCell || !pinPackStore) return
    if (hoveredCell.hit.chunkIndex >= 0 && !pinPackStore.getChunk(hoveredCell.hit.chunkIndex)) {
      pinPackStore.ensureChunks([hoveredCell.hit.chunkIndex], schedulePinPackRev)
    }
  }, [hoveredCell, pinPackStore, schedulePinPackRev])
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
  // '분석 보기 ▾' 단일 진입점 — 켠 오버레이만 툴바 칩으로 노출한다.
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
  const analysisOnCount = [
    routingDensityOn,
    netRouteEnabled && Boolean(netRoutePackSummary),
    showPhysicalPins && Boolean(pinPackStore),
    ctsActive,
    ptTimingOn,
    densityDeltaAvailable && densityDeltaOn,
  ].filter(Boolean).length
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
  const diePoints = scene.die_polygon.map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')

  return (
    <div ref={panelRef} className={isOffscreenCapture ? 'fp-offscreen-panel' : 'fp-canvas-panel'}>
      {!isOffscreenCapture && (
        <>
      {viewerTabs && viewerTabs.length > 0 && (
        <div
          className={`fp-view-tabbar${tabDragState ? ' is-dragging-tabs' : ''}`}
          role="tablist"
          aria-label="도면 뷰 탭"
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
                ? `${t.title || t.label}${isActive ? ' · 이름 클릭하여 변경' : ' · 더블클릭으로 이름 변경'}`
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
                        aria-label="Window 탭 이름 변경"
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
                        title={canRename && isActive ? `${t.title || t.label} · 클릭하여 이름 변경` : undefined}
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
                        {t.label}
                      </span>
                      {t.ctsActive && t.kind === 'window' && <span className="fp-vtab-cts">CTS</span>}
                      {t.subBadge && <span className="fp-vtab-sub">{t.subBadge}</span>}
                    </button>
                  )}
                  {t.closable && onCloseViewerTab && (
                    <button
                      type="button"
                      className="fp-vtab-close"
                      aria-label={`${t.badge ? `${t.badge} ` : ''}${t.label} 탭 닫기`}
                      title="탭 닫기"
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
                  <span className="fp-vtab-label">{dragTab.label}</span>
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
              title="새 Window 탭 열기"
              aria-label="새 Window 탭 열기"
              onClick={onAddWindowTab}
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
                  title={isFullscreen ? '전체화면 모드 종료 (Esc)' : '전체화면 모드 켜기 (우측 네비게이션 플로팅)'}
                  onClick={onToggleFullscreen}
                >
                  {isFullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                  <span>{isFullscreen ? '전체화면 종료' : '전체화면'}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className="fp-canvas-toolbar" role="toolbar" aria-label="도면 도구">
        <div className="fp-seg" role="group" aria-label="도구">
          <button type="button" aria-pressed={tool === 'inspect'} title="선택 · 정보 보기" onClick={() => onToolChange('inspect')}>
            <MousePointer2 size={14} aria-hidden="true" />선택
          </button>
          <button
            type="button"
            aria-pressed={tool === 'ruler'}
            title="자 · Chop 거리 측정 (단축키 K · 모두 지우기 Shift+K)"
            onClick={() => onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')}
          >
            <Ruler size={14} aria-hidden="true" />자
            {rulers.length > 0 && <span className="fp-menu-count">{rulers.length}</span>}
          </button>
          {canWrite && allowReviewTools && (
            <button
              type="button"
              className="fp-seg-icon"
              aria-pressed={tool === 'pin'}
              aria-label="리뷰 핀"
              title="리뷰 핀 — 도면을 클릭해 코멘트 핀 남기기"
              onClick={() => onToolChange('pin')}
            >
              <MapPin size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="fp-seg-icon"
            aria-pressed={tool === 'sandbox'}
            aria-label="Macro 배치"
            title="Macro 배치 — Hard Macro 이동 · 정렬 샌드박스"
            onClick={() => onToolChange('sandbox')}
          >
            <Move size={14} aria-hidden="true" />
          </button>
          {canWrite && onUserBlockagesChange && (
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  className={`fp-seg-icon${blockageDrawKind ? ' is-on' : ''}`}
                  aria-pressed={Boolean(blockageDrawKind)}
                  aria-label="Blockage 추가"
                  title="Placement Blockage 추가 (Soft / Hard / Partial 그리기)"
                >
                  <ShieldBan size={14} aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content className="fp-layer-menu" align="start" sideOffset={6} collisionPadding={12}>
                  <DropdownMenu.Label className="fp-layer-menu-label">Blockage 추가 (도면 드래그)</DropdownMenu.Label>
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
                        <span>그리기 취소</span>
                      </DropdownMenu.Item>
                    </>
                  )}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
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
            <button type="button" className="fp-menu-trigger" title="표시 레이어 · 색상 기준 · Heatmap · 뷰 프리셋">
              <Layers size={14} aria-hidden="true" />표시<span className="fp-menu-count">{layersOn}/{layerItems.length}</span>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="fp-layer-menu fp-display-menu" align="start" sideOffset={6} collisionPadding={12}>
              {renderViewerPresetPanel && (
                <div className="fp-display-tabs" role="tablist" aria-label="표시 메뉴">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={displayMenuTab === 'layers'}
                    onClick={() => setDisplayMenuTab('layers')}
                  >
                    레이어 · 색상
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={displayMenuTab === 'presets'}
                    onClick={() => setDisplayMenuTab('presets')}
                  >
                    뷰 프리셋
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
                  <div className="fp-layer-menu-label">색상 기준</div>
                  {([
                    ['kind', '매크로 종류', true],
                    ['bist', 'BIST 그룹', scene.bist_summary.length > 0],
                  ] as const).map(([value, label, enabled]) => (
                    <DisplayMenuOption
                      key={value}
                      kind="radio"
                      checked={colorBy === value}
                      disabled={!enabled}
                      onClick={() => onColorByChange(value as ColorBy)}
                      swatch={(
                        <svg className="fp-layer-swatch" viewBox="0 0 16 16" aria-hidden="true">
                          {value === 'kind' && <><rect x="1.5" y="1.5" width="6" height="6" className="sw-box" /><rect x="8.5" y="8.5" width="6" height="6" className="sw-ip" /></>}
                          {value === 'bist' && <><rect x="1.5" y="1.5" width="6" height="6" className="sw-b1" /><rect x="8.5" y="8.5" width="6" height="6" className="sw-b2" /></>}
                        </svg>
                      )}
                      label={label}
                    />
                  ))}
                  <div className="fp-layer-sep" />
                  <div className="fp-layer-menu-label">Std-Cell Heatmap</div>
                  {DENSITY_MODE_ORDER.map(mode => {
                    const meta = DENSITY_MAP_META[mode]
                    const vtMissing = isVtDensityMapMode(mode) && !hasVtData
                    const driveMissing = isDriveDensityMapMode(mode) && !hasDriveData
                    const routingMissing = mode === 'routing_density' && !hasRoutingPack
                    const label = mode === 'routing_density' && hasRoutingPack
                      ? `Routing Density (${routingGridCols}×${routingGridRows})`
                      : `${meta.label}${(vtMissing || driveMissing) ? ' (없음)' : ''}`
                    return (
                      <DisplayMenuOption
                        key={mode}
                        kind="radio"
                        checked={densityMap === mode}
                        disabled={vtMissing || driveMissing || routingMissing}
                        title={
                          vtMissing
                            ? 'DEF VT 그리드 또는 Area CSV 연결 시 표시됩니다'
                            : driveMissing
                              ? 'DEF Drive 그리드 또는 Area CSV 연결 시 표시됩니다'
                              : undefined
                        }
                        onClick={() => selectDensityMap(mode)}
                        swatch={<DensitySwatch mode={mode} />}
                        label={label}
                      />
                    )
                  })}
                  <div className="fp-layer-sep" />
                  <div className="fp-layer-menu-label">표시 레이어</div>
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
                </div>
              )}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>

        {(densityMap === 'cell_fc' || densityMap === 'vt_ratio' || densityMap === 'drive_strength') && !ctsActive && (
          <div className="fp-density-chip" title={`${DENSITY_MAP_META[densityMap].label} 활성 중 — 클릭하여 끄기`}>
            <DensitySwatch mode={densityMap} />
            <span>
              {densityMapResult?.vtBreakdown
                ? (() => {
                    const vb = densityMapResult.vtBreakdown
                    if (vb.splitLlp && vb.focusClass !== 'all') {
                      const cls = VT_DETAIL_CLASS_MAP[vb.focusClass].label
                      return isVtLvtFocus(vb.focusClass)
                        ? `Vth(${cls}) · 목표 ${formatVtPct(vb.targetLvtPct)}%`
                        : `Vth · ${cls}`
                    }
                    return vb.splitLlp
                      ? `Vth(LLP) · 목표 ${formatVtPct(vb.targetLvtPct)}%`
                      : `Vth · 목표 ${formatVtPct(vb.targetLvtPct)}%`
                  })()
                : densityMap === 'drive_strength'
                  ? DRIVE_FOCUS_META[driveFocusBucket].shortLabel
                  : DENSITY_MAP_META[densityMap].shortLabel}
              {(isVtDensityMapMode(densityMap) || isDriveDensityMapMode(densityMap)) && !densityMapResult && !densityDeltaOn ? ' (데이터 없음)' : ''}
            </span>
            <button type="button" className="fp-preset-x" aria-label="Heatmap 끄기" onClick={() => selectDensityMap('off')}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              className={`fp-menu-trigger fp-analysis-trigger${analysisOnCount > 0 ? ' is-on' : ''}`}
              title="Routing · Data Routes · 물리 핀(Pins) · CTS Clock Tree · PT Timing 분석 오버레이를 한 곳에서 켜고 끕니다"
            >
              <Activity size={14} aria-hidden="true" />분석 보기
              {analysisOnCount > 0 && <span className="fp-menu-count">{analysisOnCount}</span>}
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="fp-layer-menu fp-analysis-menu" align="start" sideOffset={6} collisionPadding={12}>
              <DropdownMenu.Label className="fp-layer-menu-label">분석 오버레이</DropdownMenu.Label>
              {hasRoutingPack && (
                <DropdownMenu.CheckboxItem
                  className="fp-layer-option"
                  checked={routingDensityOn}
                  onCheckedChange={toggleRoutingDensity}
                  title={`고해상도 Routing Density (${routingGridCols}×${routingGridRows} · ${routingMetalCount} 메탈 레이어)`}
                >
                  <Route size={14} aria-hidden="true" className="fp-analysis-ico" />
                  <span>Routing Density</span>
                  <span className="fp-menu-count">{routingGridCols}² · {routingMetalCount}L</span>
                  <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                </DropdownMenu.CheckboxItem>
              )}
              {netRoutePackSummary && (
                <DropdownMenu.CheckboxItem
                  className="fp-layer-option"
                  checked={netRouteEnabled}
                  onCheckedChange={checked => setNetRouteEnabled(checked === true)}
                  title={`WebGL2 데이터 배선 · ECO Diff 뷰어 (${netRoutePackSummary.net_count.toLocaleString()} nets · ${netRoutePackSummary.segment_count.toLocaleString()} segs)`}
                >
                  <Layers size={14} aria-hidden="true" className="fp-analysis-ico" />
                  <span>Data Routes</span>
                  <span className="fp-menu-count">
                    {netRoutePackSummary.net_count >= 10_000
                      ? `${Math.round(netRoutePackSummary.net_count / 1000)}K`
                      : netRoutePackSummary.net_count}
                  </span>
                  <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                </DropdownMenu.CheckboxItem>
              )}
              {pinPackStore && (
                <DropdownMenu.CheckboxItem
                  className="fp-layer-option"
                  checked={showPhysicalPins}
                  onCheckedChange={checked => setShowPhysicalPins(checked === true)}
                  title={`물리 핀 형상 오버레이 (DAFPPIN1 · ${pinPackStore.index.totals.template_count.toLocaleString()} templates · ${pinPackStore.index.totals.pin_count.toLocaleString()} pins)`}
                >
                  <Cpu size={14} aria-hidden="true" className="fp-analysis-ico" />
                  <span>물리 핀 (Pins)</span>
                  <span className="fp-menu-count">{pinPackStore.index.totals.template_count}</span>
                  <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                </DropdownMenu.CheckboxItem>
              )}
              {canToggleCts && ctsPackStore && ctsView && onCtsViewChange && (
                <DropdownMenu.CheckboxItem
                  className="fp-layer-option"
                  checked={ctsView.enabled}
                  onCheckedChange={checked => onCtsViewChange({ ...ctsView, enabled: checked === true })}
                  title="Clock Tree 오버레이(Depth별 색칠 · Sink-Pin · Clock Routing · Bounds)"
                >
                  <GitBranch size={14} aria-hidden="true" className="fp-analysis-ico" />
                  <span>CTS · Clock Tree</span>
                  <span className="fp-menu-count">{ctsPackStore.index.totals.clock_count}</span>
                  <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                </DropdownMenu.CheckboxItem>
              )}
              <DropdownMenu.CheckboxItem
                className="fp-layer-option"
                checked={ptTimingOn}
                onCheckedChange={openPtTiming}
                title={ptPaths.length > 0
                  ? 'PrimeTime Timing 경로 패널 열기/닫기'
                  : 'PrimeTime Timing Report를 붙여넣어 도면에 Start → End 경로를 표시합니다'}
              >
                <Route size={14} aria-hidden="true" className="fp-analysis-ico" />
                <span>PT Timing</span>
                <span className="fp-menu-count">{ptPaths.length > 0 ? `${visiblePtPaths.length}/${ptPaths.length}` : '리포트 불러오기'}</span>
                <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
              </DropdownMenu.CheckboxItem>
              {densityDeltaAvailable && onDensityDeltaChange && (
                <DropdownMenu.CheckboxItem
                  className="fp-layer-option"
                  checked={densityDeltaOn}
                  onCheckedChange={checked => onDensityDeltaChange(checked === true)}
                  title="비교 대상 대비 Std-cell 밀도 증감(현재 − 비교) 히트맵"
                >
                  <span className="fp-analysis-ico fp-analysis-delta" aria-hidden="true">Δ</span>
                  <span>밀도 증감 (비교 대상 대비)</span>
                  <DropdownMenu.ItemIndicator className="fp-layer-check"><Check size={14} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                </DropdownMenu.CheckboxItem>
              )}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        {routingDensityOn && hasRoutingPack && (
          <div className="fp-density-chip fp-analysis-chip" title="Routing Density 표시 중">
            <Route size={13} aria-hidden="true" />
            <span>Routing {routingGridCols}²{!routingPackStore ? ' · 로딩…' : ''}</span>
            <button type="button" className="fp-preset-x" aria-label="Routing Density 끄기" onClick={toggleRoutingDensity}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {netRouteEnabled && netRoutePackSummary && (
          <div className="fp-density-chip fp-analysis-chip" title="Data Routes 표시 중">
            <Layers size={13} aria-hidden="true" />
            <span>Data Routes</span>
            <button type="button" className="fp-preset-x" aria-label="Data Routes 끄기" onClick={() => setNetRouteEnabled(false)}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {showPhysicalPins && pinPackStore && (
          <div className="fp-density-chip fp-analysis-chip fp-pin-chip" title={`물리 핀 형상 표시 중 (${pinPackStore.index.totals.template_count.toLocaleString()} templates · ${pinPackStore.index.totals.pin_count.toLocaleString()} pins)`}>
            <Cpu size={13} aria-hidden="true" />
            <span>Pins</span>
            <button
              type="button"
              className="fp-pin-mode-btn"
              title={pinColorMode === 'layer' ? '현재: 메탈 레이어 색상 (클릭하여 방향별 색상 전환)' : '현재: 핀 방향 색상 (IN/OUT/CLK · 클릭하여 레이어 색상 전환)'}
              onClick={() => setPinColorMode(m => (m === 'layer' ? 'direction' : 'layer'))}
            >
              {pinColorMode === 'layer' ? 'Layer' : 'Dir'}
            </button>
            <button type="button" className="fp-preset-x" aria-label="물리 핀 끄기" onClick={() => setShowPhysicalPins(false)}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {ctsActive && ctsPackStore && ctsView && onCtsViewChange && (
          <div className="fp-cts-tb-group" role="group" aria-label="CTS Clock Tree 분석">
            <div className="fp-density-chip fp-analysis-chip" title="CTS Clock Tree 표시 중">
              <GitBranch size={13} aria-hidden="true" />
              <span>CTS</span>
              <button
                type="button"
                className="fp-preset-x"
                aria-label="CTS Clock Tree 끄기"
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
                  title="오른쪽 패널에서 Sink Pins 테이블 · 클럭 경로 추적 보기"
                  onClick={() => onToggleCtsDock('sinks')}
                >
                  Sink Pins
                  <span className="fp-menu-count">{ctsPackStore.uniqueSinkCount.toLocaleString()}</span>
                </button>
                <button
                  type="button"
                  className={`fp-menu-trigger fp-cts-dock-btn${ctsDockOpen && ctsDockTab === 'tree' ? ' is-on' : ''}`}
                  aria-pressed={ctsDockOpen && ctsDockTab === 'tree'}
                  title="오른쪽 패널에서 Clock Tree 계층도 · Latency Graph 보기"
                  onClick={() => onToggleCtsDock('tree')}
                >
                  Clock Tree
                </button>
              </>
            )}
          </div>
        )}

        {ptTimingOn && ptPaths.length > 0 && (
          <button
            type="button"
            className={`fp-menu-trigger fp-timing-tb-btn is-on`}
            aria-pressed={ptPanelOpen}
            title="PrimeTime Timing 경로 패널 열기/닫기"
            onClick={togglePtPanel}
          >
            <Route size={14} aria-hidden="true" />
            <span>PT Timing</span>
            <span className="fp-menu-count">{visiblePtPaths.length}/{ptPaths.length}</span>
          </button>
        )}

        {densityDeltaAvailable && densityDeltaOn && onDensityDeltaChange && (
          <div className="fp-density-chip fp-analysis-chip" title="비교 대상 대비 밀도 증감 표시 중">
            <span className="fp-analysis-delta" aria-hidden="true">Δ</span>
            <span>밀도 증감</span>
            <button type="button" className="fp-preset-x" aria-label="밀도 증감 끄기" onClick={() => onDensityDeltaChange(false)}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        )}

        {activeChecklistBanner ? (
          <div className="fp-preset-chip" title={`${activeChecklistBanner.badgeLabel} (${activeChecklistBanner.itemTitle}) Cell 뷰어 화면 편집 중 — 도면 변경이 Confluence 스크린샷에 자동 반영됩니다`}>
            <span className="fp-preset-dot" aria-hidden="true" />
            {viewerTabs && viewerTabs.length > 0 ? (
              <span>
                <strong>{activeChecklistBanner.badgeLabel}</strong>
                {activeChecklistBanner.viewCount > 1 ? ` (${activeChecklistBanner.viewIndex + 1}/${activeChecklistBanner.viewCount})` : ''}
                <small className="fp-preset-hint"> · 자동 반영</small>
              </span>
            ) : (
              <span>
                <strong>{activeChecklistBanner.badgeLabel}</strong> {activeChecklistBanner.viewCaption}
                {activeChecklistBanner.viewCount > 1 ? ` (${activeChecklistBanner.viewIndex + 1}/${activeChecklistBanner.viewCount})` : ''}
                <small className="fp-preset-hint"> · 자동 반영</small>
              </span>
            )}
            {onAddActiveChecklistView && (
              <button type="button" className="fp-preset-cap" onClick={onAddActiveChecklistView}>
                <Plus size={12} aria-hidden="true" />뷰 추가
              </button>
            )}
            {!(viewerTabs && viewerTabs.length > 0) && onClearChecklistView && (
              <button type="button" className="fp-preset-x" aria-label="뷰 편집 종료" onClick={onClearChecklistView}>
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        ) : (
          canWrite && allowReviewTools && onAddCustomView && (
            <button
              type="button"
              className="fp-toolbar-add-view-btn"
              title="현재 도면 화면(색칠·확대·레이어 포함)을 Confluence Floorplan 스크린샷 뷰로 추가합니다"
              onClick={onAddCustomView}
            >
              <Plus size={13} aria-hidden="true" />
              <span>Confluence 뷰 추가</span>
              {customViewCount > 0 && <span className="fp-menu-count">{customViewCount}</span>}
            </button>
          )
        )}

        {compareScene && layers.diffOverlay && (
          <span className="fp-compare-note" title={`${compareScene.fp_ver} 윤곽 비교 중`}>
            <i aria-hidden="true" />
            {compareScene.fp_ver.includes('@') ? compareScene.fp_ver.split('@').pop()!.toUpperCase() : compareScene.fp_ver} 윤곽 비교 중
          </span>
        )}

        {!hasViewerTabbar && onToggleFullscreen && (
          <div className="fp-toolbar-legend-toggles" role="group" aria-label="화면 표시">
            <button
              type="button"
              className={`fp-menu-trigger fp-legend-tb-btn fp-fs-toggle-btn${isFullscreen ? ' is-on' : ''}`}
              aria-pressed={isFullscreen}
              title={isFullscreen ? '전체화면 모드 종료 (Esc)' : '전체화면 모드 켜기 (우측 네비게이션 플로팅)'}
              onClick={onToggleFullscreen}
            >
              {isFullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
              <span>{isFullscreen ? '전체화면 종료' : '전체화면'}</span>
            </button>
          </div>
        )}
      </div>
        </>
      )}

      <div
        ref={stageRef}
        className={isOffscreenCapture ? 'fp-offscreen-stage' : `fp-svg-stage${draggingFlowId ? ' is-flow-dragging' : ''}${legendInteracting ? ' is-legend-interacting' : ''}`}
        tabIndex={isOffscreenCapture ? undefined : -1}
        style={isOffscreenCapture ? { width: stageSize.w, height: stageSize.h } : (isFullscreen || fillContainer) ? undefined : { height: stageHeight }}
        onMouseEnter={isOffscreenCapture ? undefined : e => { pointerInsideRef.current = true; pointerRef.current = { x: e.clientX, y: e.clientY } }}
        onMouseLeave={isOffscreenCapture ? undefined : () => { pointerInsideRef.current = false; clearHoveredCell() }}
      >
        <svg
          ref={svgRef}
          viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
          preserveAspectRatio="none"
          className={`fp-svg mode-${tool}${tool === 'ruler' && rulerSubMode === 'chop' ? ' is-chop' : ''}${boundDrawMode || blockageDrawKind ? ' is-bound-draw' : ''}${tool === 'inspect' && cellSelectMode && cellHoverZoomReady ? ' is-cell-select' : ''}`}
          onMouseDown={onCanvasMouseDown}
          onContextMenu={e => e.preventDefault()}
          onDoubleClick={onCanvasDoubleClick}
          onMouseMove={onMouseMove}
          onMouseUp={e => stopDrag(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)}
          onMouseLeave={e => {
            const dk = dragRef.current?.kind
            if (
              dk !== 'ruler-draw'
              && dk !== 'zoom-box'
              && dk !== 'bound-draw'
              && dk !== 'bound-move'
              && dk !== 'bound-resize'
              && dk !== 'blockage-draw'
              && dk !== 'blockage-move'
              && dk !== 'blockage-resize'
              && dk !== 'halo-resize'
            ) {
              stopDrag(e.clientX, e.clientY, e.altKey, e.shiftKey)
            }
            setHoveredName('')
            setHoveredPinId(null)
            setHoveredPtPathId('')
            setHoveredPtOnCanvas(false)
            clearHoveredCell()
            setRulerSnapPreview(null)
            setChopHover(null)
            setSinkTipPos(null)
            onCtsHoverSink?.(null)
            if (readoutRef.current) readoutRef.current.textContent = '—'
          }}
        >
          <defs>
            <pattern id={`${uid}-grid-minor`} width={gridMinor} height={gridMinor} patternUnits="userSpaceOnUse">
              <path d={`M ${gridMinor} 0 L 0 0 0 ${gridMinor}`} className="fp-grid-minor" strokeWidth={px(2)} />
            </pattern>
            <pattern id={`${uid}-grid-major`} width={gridMajor} height={gridMajor} patternUnits="userSpaceOnUse">
              <path d={`M ${gridMajor} 0 L 0 0 0 ${gridMajor}`} className="fp-grid-major" strokeWidth={px(2)} />
            </pattern>
            <pattern id={`${uid}-hatch-danger`} width={px(6)} height={px(6)} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1={0} y1={0} x2={0} y2={px(6)} className="fp-hatch-danger" strokeWidth={px(1.25)} />
            </pattern>
            <pattern id={`${uid}-hatch-warn`} width={px(7)} height={px(7)} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1={0} y1={0} x2={0} y2={px(7)} className="fp-hatch-warn" strokeWidth={px(1)} />
            </pattern>
            <pattern id={`${uid}-hatch-partial`} width={px(9)} height={px(9)} patternUnits="userSpaceOnUse">
              <circle cx={px(2.5)} cy={px(2.5)} r={px(1.1)} className="fp-hatch-partial" />
              <circle cx={px(7)} cy={px(7)} r={px(1.1)} className="fp-hatch-partial" />
            </pattern>
            <clipPath id={`${uid}-die`}>
              <polygon points={diePoints} />
            </clipPath>
            {allLegacyShapes.length > 0 && (
              <mask id={`${uid}-cells`} maskUnits="userSpaceOnUse" x={vbX} y={vbY} width={vbW} height={vbH}>
                <rect x={vbX} y={vbY} width={vbW} height={vbH} fill="white" />
                {sandbox.effectiveMacros.map(m => {
                  if (m.polygon && m.polygon.length >= 3) {
                    const pts = macroWorldPolygon(m).map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')
                    return <polygon key={m.inst_name} points={pts} fill="black" />
                  }
                  const b = macroBox(m)
                  return <rect key={m.inst_name} x={b.x0} y={-b.y1} width={b.x1 - b.x0} height={b.y1 - b.y0} fill="black" />
                })}
              </mask>
            )}
          </defs>

          {/* Die, Cell Density Map and µm grid */}
          <polygon points={diePoints} className="fp-die-fill" />
          {densityMapResult && (
            <image
              href={densityMapResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={`url(#${uid}-die)`}
              pointerEvents="none"
              style={{ imageRendering: 'auto' }}
            />
          )}
          {routingHeatmapResult && (
            <image
              href={routingHeatmapResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={`url(#${uid}-die)`}
              pointerEvents="none"
              style={{ imageRendering: view.zoom >= 4 ? 'pixelated' : 'auto' }}
            />
          )}
          {densityDeltaResult && (
            <image
              href={densityDeltaResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={`url(#${uid}-die)`}
              pointerEvents="none"
              style={{ imageRendering: 'auto' }}
            />
          )}
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={`url(#${uid}-grid-minor)`} pointerEvents="none" />
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={`url(#${uid}-grid-major)`} pointerEvents="none" />
          <polygon points={diePoints} className="fp-die-line" strokeWidth={px(1.25)} />

          <g pointerEvents="none" className="fp-die-annot">
            <g transform={screen(x0, -y1)}>
              <text x={0} y={-10} className="fp-die-title">
                {scene.design_name}<tspan dx={8} className="fp-die-sub">{scene.fp_ver}</tspan>
              </text>
            </g>
            {matchedAhbCount > 0 && (
              <g transform={screen((x0 + x1) * 0.5, -y1)} className="fp-ahb-unified-label">
                <rect x={-96} y={-25} width={192} height={20} rx={5} />
                <rect x={-86} y={-20} width={10} height={10} rx={2} className="fp-ahb-swatch" />
                <text x={-70} y={-11}>AHB Access Memory ({matchedAhbCount})</text>
              </g>
            )}
            <g transform={screen(x1, -y1)}>
              <text x={0} y={-10} textAnchor="end" className="fp-coord">{formatUm(x1)}, {formatUm(y1)}</text>
            </g>
            <g transform={screen(x0, -y0)}>
              <text x={0} y={18} className="fp-coord">{formatUm(x0)}, {formatUm(y0)}</text>
            </g>
          </g>

          {/* Placement Blockages (Soft / Hard / Partial) — rendered at the VERY BOTTOM under std-cells, bounds, and macros, with zero labels */}
          {!ctsActive && layers.halo && effectiveBlockagesRes.active.length > 0 && (
            <g className="fp-base-blockages" pointerEvents="none">
              {effectiveBlockagesRes.active.map(blk => {
                const pts = blockageTransformDraft && blockageTransformDraft.blockageId === blk.id
                  ? blockageTransformDraft.points
                  : blk.points
                if (pts.length < 3) return null
                const [bx0, by0, bx1, by1] = blockageBbox(pts)
                if (bx1 < vbX || bx0 > vbX + vbW || -by0 < vbY || -by1 > vbY + vbH) return null
                const ptsStr = pts.map(([x, y]) => `${x},${-y}`).join(' ')
                const fillUrl = blk.kind === 'blockage'
                  ? `url(#${uid}-hatch-danger)`
                  : blk.kind === 'partial_blockage'
                    ? `url(#${uid}-hatch-partial)`
                    : `url(#${uid}-hatch-warn)`
                const cls = blk.kind === 'blockage'
                  ? 'fp-blockage'
                  : blk.kind === 'partial_blockage'
                    ? 'fp-partial-blockage'
                    : 'fp-soft-blockage'
                const dash = blk.kind === 'soft_blockage'
                  ? `${px(4)} ${px(3)}`
                  : blk.kind === 'partial_blockage'
                    ? `${px(5)} ${px(2.5)} ${px(1.5)} ${px(2.5)}`
                    : undefined
                return (
                  <polygon
                    key={blk.id}
                    points={ptsStr}
                    className={cls}
                    fill={fillUrl}
                    strokeWidth={px(1.1)}
                    strokeDasharray={dash}
                  />
                )
              })}
            </g>
          )}

          {/* Std-cell hierarchy placement contours — EDA zoom-dependent LOD (coarse → regional → detail) */}
          {allLegacyShapes.length > 0 && (
            <g clipPath={`url(#${uid}-die)`} mask={`url(#${uid}-cells)`} pointerEvents="none">
              {allLegacyShapes.map(({ layer, mr, prepared, contour }) => {
                const focused = layer.path === selectedModule || (Boolean(layer.groupName) && layer.groupName === activeFocusBist)
                const outerFillOp = lod === 'detail'
                  ? (focused ? 0.05 : 0.025) * contour.fillScale
                  : lod === 'regional'
                    ? (focused ? 0.13 : 0.075) * contour.fillScale
                    : (focused ? 0.21 : 0.125) * contour.fillScale
                const coreFillOp = lod === 'detail'
                  ? 0
                  : lod === 'regional'
                    ? (focused ? 0.15 : 0.09) * contour.fillScale
                    : (focused ? 0.29 : 0.18) * contour.fillScale
                const hasPoints = Boolean(prepared.pointsUm && prepared.pointsUm.length > 0)
                return (
                  <g key={layer.path}>
                    {contour.outer ? (
                      <path
                        d={contour.outer}
                        fillRule="evenodd"
                        style={{ fill: layer.color, stroke: layer.color }}
                        fillOpacity={outerFillOp}
                        strokeOpacity={lod === 'detail' ? (focused ? 0.72 : 0.45) : 0.9}
                        strokeDasharray={lod === 'detail' ? `${px(4)} ${px(3)}` : undefined}
                        strokeWidth={px(focused ? 1.9 : 1.2)}
                        strokeLinejoin="round"
                      />
                    ) : (
                      (!hasPoints || focused) && (
                        <circle
                          cx={mr.cx}
                          cy={-mr.cy}
                          r={Math.max(prepared.equivRadiusUm, px(7))}
                          style={{ fill: layer.color, stroke: layer.color }}
                          fillOpacity={hasPoints ? 0.04 : 0.12}
                          strokeOpacity={0.75}
                          strokeDasharray={`${px(4)} ${px(3)}`}
                          strokeWidth={px(focused ? 1.6 : 1.1)}
                        />
                      )
                    )}
                    {contour.core && coreFillOp > 0 && (
                      <path d={contour.core} fillRule="evenodd" style={{ fill: layer.color }} fillOpacity={coreFillOp} />
                    )}
                  </g>
                )
              })}
            </g>
          )}

          {/* Floorplan Bounds (FENCE / GUIDE / EXCLUSIVE / SOFT / MOVEBOUND); Blockages are rendered interactively by BlockageAndHaloOverlay */}
          {preparedRegions.map(({ reg, idx, pointsStr, minX, maxX, minY, maxY }) => {
            if (isBlockageRegion(reg)) return null
            if (!layers.bounds && !(ctsView?.enabled && ctsView.showBounds)) return null
            if (maxX < vbX || minX > vbX + vbW || -minY < vbY || -maxY > vbY + vbH) return null
            const bType = reg.bound_type || 'region'
            const ctsBound = ctsBoundByName ? ctsBoundByName.get(reg.name) : undefined
            const isBoundSelected = Boolean(ctsBound && ctsView?.selectedBoundId === ctsBound.id)
            const isBoundDimmed = Boolean(ctsView?.enabled && ctsView.selectedBoundId !== null && (!ctsBound || ctsBound.id !== ctsView.selectedBoundId))
            const isFocusDimmed = Boolean((activeFocusModule && moduleLayers.length > 0) || activeFocusBist)
            const isRegionDimmed = isBoundDimmed || isFocusDimmed
            const boundColor = bType === 'fence' ? (isDarkTheme ? '#a78bfa' : '#7c3aed')
              : bType === 'exclusive' ? (isDarkTheme ? '#f472b6' : '#db2777')
              : bType === 'guide' ? (isDarkTheme ? '#38bdf8' : '#0284c7')
              : bType === 'soft' || bType === 'movebound' ? (isDarkTheme ? '#2dd4bf' : '#0d9488')
              : (isDarkTheme ? '#818cf8' : '#4f46e5')
            const dash = bType === 'fence' || bType === 'exclusive' ? undefined
              : bType === 'soft' ? `${px(2.5)} ${px(2.5)}`
              : `${px(6)} ${px(3.5)}`
            const badgeText = `${reg.name} [${bType.toUpperCase()}]${ctsBound ? ` · ${ctsBound.sink_count.toLocaleString()} sinks${ctsBound.violation_sink_count > 0 ? ` · 이탈 ${ctsBound.violation_sink_count}` : ''}` : ''}`
            return (
              <g key={`${reg.name}-${idx}`} pointerEvents="none" opacity={isRegionDimmed ? 0.22 : 1}>
                <polygon
                  points={pointsStr}
                  className="fp-region fp-bound-poly"
                  fill={boundColor}
                  fillOpacity={isBoundSelected ? (isDarkTheme ? 0.14 : 0.08) : (ctsActive ? (isDarkTheme ? 0.05 : 0.02) : (isDarkTheme ? 0.08 : 0.05))}
                  stroke={boundColor}
                  strokeDasharray={dash}
                  strokeWidth={px(isBoundSelected ? 2.0 : (ctsActive ? 1.15 : (bType === 'fence' || bType === 'exclusive' ? 1.8 : 1.2)))}
                />
                {(maxX - minX) / k > 70 && (
                  <g transform={screen(minX, -maxY)}>
                    <text
                      x={5}
                      y={14}
                      className="fp-region-label"
                      style={{ fill: boundColor }}
                    >
                      {badgeText}
                    </text>
                  </g>
                )}
              </g>
            )
          })}

          {/* Previous FP_VER outlines */}
          {compareScene && layers.diffOverlay && compareScene.macros.map(pm => {
            if (pm.polygon && pm.polygon.length >= 3) {
              const pts = macroWorldPolygon(pm).map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')
              return (
                <polygon
                  key={`prev-${pm.inst_name}`}
                  points={pts}
                  className="fp-ghost"
                  strokeDasharray={`${px(3)} ${px(3)}`}
                  strokeWidth={px(1)}
                  pointerEvents="none"
                />
              )
            }
            const [ow, oh] = orientedSize(pm.width, pm.height, pm.orient)
            return (
              <rect
                key={`prev-${pm.inst_name}`}
                x={pm.llx}
                y={-(pm.lly + oh)}
                width={ow}
                height={oh}
                className="fp-ghost"
                strokeDasharray={`${px(3)} ${px(3)}`}
                strokeWidth={px(1)}
                pointerEvents="none"
              />
            )
          })}

          {/* Hard macros: SRAM / Hard IP / custom macro / sub-block (BIST memories + controller macros colored without dashed boxes) */}
          {sandbox.effectiveMacros.map(m => {
            const kind: MacroKind = KIND_LABEL[m.kind] ? m.kind : 'macro'
            const [ow, oh] = orientedSize(m.width, m.height, m.orient)
            const rx = m.llx
            const ry = -(m.lly + oh)
            const wPx = ow / k
            const hPx = oh / k
            const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
            const worldPoly = isPoly ? macroWorldPolygon(m) : null
            const polyPoints = worldPoly ? worldPoly.map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ') : ''
            const isSelected = m.inst_name === selectedInst || selectedSet.has(m.inst_name)
            const isHovered = m.inst_name === hoveredName
            const ctrlBistInfo = colorBy === 'bist' ? bistControllerMacroMap.get(m.inst_name) : undefined
            const effBistGroup = m.bist_group || ctrlBistInfo?.bistGroup || ''
            const isBistFocused = Boolean(activeFocusBist && effBistGroup === activeFocusBist)
            const bistDimmed = Boolean(activeFocusBist && effBistGroup !== activeFocusBist)
            const modLayer = !activeFocusBist ? macroModuleMap.get(m.inst_name) : undefined
            const modFocusKey = modLayer ? moduleLayerFocusKey(modLayer) : ''
            const isModFocused = Boolean(activeFocusModule && modLayer && (modFocusKey === activeFocusModule || modLayer.path === activeFocusModule))
            const modDimmed = Boolean(activeFocusModule && moduleLayers.length > 0 && !isModFocused)
            const dimmed = bistDimmed || modDimmed
            const hasCollision = sandbox.outOfBounds.has(m.inst_name) || sandbox.overlapping.has(m.inst_name)
            const bCol = colorBy === 'bist' && effBistGroup ? (ctrlBistInfo?.color || bistColorMap.get(effBistGroup)) : undefined
            const shortName = m.inst_name.split('/').pop() || m.inst_name
            const isAhbHighlighted = Boolean(
              ahbHighlightInsts && ahbHighlightInsts.size > 0 &&
              (ahbHighlightInsts.has(m.inst_name) || ahbHighlightInsts.has(shortName)),
            )
            const accentCol = modLayer ? modLayer.color : bCol
            const ctsMacroEntry = ctsActive ? ctsMacroOutlineMap.get(m.inst_name) : undefined
            const ctsMacroCol = ctsMacroEntry?.color
            const ctsMacroDimmed = Boolean(ctsMacroEntry?.dimmed)
            const line = hasCollision
              ? 'var(--fp-danger)'
              : ctsActive
                ? (ctsMacroCol ? (ctsMacroDimmed ? hexWithAlpha(ctsMacroCol, 0.35) : ctsMacroCol) : 'var(--fp-cts-macro-line)')
                : isAhbHighlighted
                  ? '#7c3aed'
                  : m.locked
                    ? 'var(--fp-locked)'
                    : accentCol || (m.changed ? 'var(--fp-changed)' : `var(--fp-${kind}-line)`)
            const fill = ctsActive
              ? (ctsMacroCol
                  ? hexWithAlpha(
                      ctsMacroCol,
                      ctsMacroEntry?.isSelected
                        ? (isDarkTheme ? 0.36 : 0.26)
                        : ctsMacroDimmed
                          ? (isDarkTheme ? 0.08 : 0.05)
                          : (isDarkTheme ? 0.26 : 0.16),
                    )
                  : 'var(--fp-cts-macro-fill)')
              : modLayer
                ? hexWithAlpha(modLayer.color, isModFocused ? Math.min(0.56, Math.max(0.24, cellOpacity * 0.62)) : Math.min(0.40, Math.max(0.14, cellOpacity * 0.42)))
                : bCol
                  ? hexWithAlpha(bCol, isBistFocused ? Math.min(0.56, Math.max(0.26, cellOpacity * 0.62)) : Math.min(0.40, Math.max(0.20, cellOpacity * 0.42)))
                  : isAhbHighlighted
                    ? '#7c3aed18'
                    : `var(--fp-${kind}-fill)`
            const [hl, hb, hr, ht] = m.halo_um
            const hasHalo = hl > 0 || hb > 0 || hr > 0 || ht > 0
            const haloPoints = isPoly && worldPoly && hasHalo
              ? offsetPolygonHalo(worldPoly, m.halo_um).map(([hx, hy]) => `${hx},${-hy}`).join(' ')
              : ''
            const [nx, ny] = pin1Offset(m.width, m.height, m.orient)
            const p1UmX = m.llx + nx
            const p1UmY = m.lly + ny
            const ix = nx === 0 ? 1 : -1
            const cadIy = ny === 0 ? 1 : -1
            const iy = -cadIy
            const p1InsidePoly = !worldPoly || (
              pointInPolygon(p1UmX, p1UmY, worldPoly, true, 0.05) &&
              pointInPolygon(p1UmX + ix * Math.min(0.5, ow * 0.05), p1UmY + cadIy * Math.min(0.5, oh * 0.05), worldPoly, true, 0.02)
            )
            let p1SnapPt: [number, number] | null = null
            if (worldPoly && !p1InsidePoly) {
              let bestD = Infinity
              for (const pt of worldPoly) {
                const d = (pt[0] - p1UmX) ** 2 + (pt[1] - p1UmY) ** 2
                if (d < bestD) { bestD = d; p1SnapPt = pt }
              }
            }
            const notch = Math.min(px(10), Math.min(ow, oh) * 0.3)
            const ncx = p1UmX
            const ncy = -p1UmY
            const [labX0, labY0, labX1, labY1] = worldPoly ? largestInteriorRect(worldPoly) : [m.llx, m.lly, m.llx + ow, m.lly + oh]
            const labWPx = (labX1 - labX0) / k
            const labHPx = (labY1 - labY0) / k
            const showName = layers.labels && labWPx > 44 && labHPx > 20
            const showMaster = showName && labHPx > 40
            const strokePx = ctsActive
              ? (ctsMacroEntry?.isSelected ? 2.6 : ctsMacroCol ? (ctsMacroDimmed ? 1.1 : 2.2) : isSelected || isHovered ? 1.5 : 0.85)
              : isAhbHighlighted
                ? 2.75
                : isSelected || isBistFocused || isModFocused
                  ? 2
                  : isHovered
                    ? 1.75
                    : m.changed
                      ? 1.5
                      : modLayer || bCol
                        ? 1.35
                        : 1
            const selPolyPoints = isSelected && worldPoly
              ? offsetPolygonHalo(worldPoly, [px(3), px(3), px(3), px(3)]).map(([sx, sy]) => `${sx},${-sy}`).join(' ')
              : ''

            return (
              <g
                key={m.inst_name}
                className={`fp-macro-node${m.locked ? ' is-locked' : ''}`}
                onMouseDown={e => { setHoveredName(''); onMacroMouseDown(e, m) }}
                onMouseEnter={e => onMacroHover(e, m)}
                onMouseMove={e => onMacroHover(e, m)}
                onMouseLeave={() => setHoveredName(prev => (prev === m.inst_name ? '' : prev))}
              >
                {/* Opaque solid die-paper backing stays opacity=1 even when dimmed so blockages behind never bleed through (0 SVG mask cost) */}
                {isPoly ? (
                  <polygon points={polyPoints} style={{ fill: 'var(--fp-die)', stroke: 'none' }} pointerEvents="none" />
                ) : (
                  <rect x={rx} y={ry} width={ow} height={oh} style={{ fill: 'var(--fp-die)', stroke: 'none' }} pointerEvents="none" />
                )}
                <g opacity={dimmed ? 0.28 : 1}>
                {!ctsActive && layers.halo && hasHalo && (lod !== 'coarse' || Math.max(hl, hb, hr, ht) / k >= 1.5) && (
                  isPoly ? (
                    <polygon
                      points={haloPoints}
                      className="fp-halo"
                      strokeDasharray={`${px(2)} ${px(2)}`}
                      strokeWidth={px(1)}
                    />
                  ) : (
                    <rect
                      x={rx - hl}
                      y={ry - ht}
                      width={ow + hl + hr}
                      height={oh + hb + ht}
                      className="fp-halo"
                      strokeDasharray={`${px(2)} ${px(2)}`}
                      strokeWidth={px(1)}
                    />
                  )
                )}
                {isPoly ? (
                  <polygon
                    points={polyPoints}
                    style={{ fill, stroke: line }}
                    strokeDasharray={m.locked ? `${px(5)} ${px(2.5)}` : undefined}
                    strokeWidth={px(strokePx)}
                    strokeLinejoin="miter"
                  />
                ) : (
                  <rect
                    x={rx}
                    y={ry}
                    width={ow}
                    height={oh}
                    style={{ fill, stroke: line }}
                    strokeDasharray={m.locked ? `${px(5)} ${px(2.5)}` : undefined}
                    strokeWidth={px(strokePx)}
                  />
                )}
                {hasCollision && (
                  isPoly ? (
                    <polygon points={polyPoints} fill={`url(#${uid}-hatch-danger)`} pointerEvents="none" />
                  ) : (
                    <rect x={rx} y={ry} width={ow} height={oh} fill={`url(#${uid}-hatch-danger)`} pointerEvents="none" />
                  )
                )}
                {!ctsActive && layers.notches && notch > 0 && (lod !== 'coarse' || Math.min(wPx, hPx) >= 12) && (
                  p1SnapPt ? (
                    <circle
                      cx={p1SnapPt[0]}
                      cy={-p1SnapPt[1]}
                      r={Math.min(px(4), Math.min(ow, oh) * 0.12)}
                      style={{ fill: line }}
                      pointerEvents="none"
                    />
                  ) : (
                    <polygon
                      points={`${ncx},${ncy} ${ncx + ix * notch},${ncy} ${ncx},${ncy + iy * notch}`}
                      style={{ fill: line }}
                      pointerEvents="none"
                    />
                  )
                )}
                {showName && (
                  <g transform={screen(labX0, -labY1)} pointerEvents="none" opacity={ctsActive ? (ctsMacroCol ? 0.84 : 0.48) : 1}>
                    <text x={7} y={17} className="fp-macro-name">
                      {truncate(`${shortName}${m.changed ? ' Δ' : ''}`, Math.floor((labWPx - 14 - (m.locked ? 18 : 0)) / 7.3))}
                    </text>
                    {showMaster && !ctsActive && (
                      <text x={7} y={32} className="fp-macro-master">{truncate(m.master, Math.floor((labWPx - 14) / 6.7))}</text>
                    )}
                  </g>
                )}
                {m.locked && labWPx > 28 && labHPx > 24 && (
                  <g transform={screen(labX1, -labY1)} pointerEvents="none" className="fp-lock-badge">
                    <rect x={-19} y={4} width={15} height={15} rx={3} />
                    <path d="M-14.5 10.5V8.8a2 2 0 0 1 4 0v1.7" />
                    <rect x={-15.75} y={10.5} width={6.5} height={5} rx={1} className="fp-lock-body" />
                  </g>
                )}
                {isSelected && (
                  <g pointerEvents="none" className="fp-selection">
                    {isPoly ? (
                      <polygon points={selPolyPoints} strokeWidth={px(1.4)} strokeLinejoin="miter" />
                    ) : (
                      <rect x={rx - px(3)} y={ry - px(3)} width={ow + px(6)} height={oh + px(6)} strokeWidth={px(1.25)} />
                    )}
                    {[[rx - px(3), ry - px(3)], [rx + ow + px(3), ry - px(3)], [rx - px(3), ry + oh + px(3)], [rx + ow + px(3), ry + oh + px(3)]].map(([hx, hy], hi) => (
                      <g key={hi} transform={screen(hx, hy)}>
                        <rect x={-3.5} y={-3.5} width={7} height={7} className="fp-handle" />
                      </g>
                    ))}
                  </g>
                )}
                </g>
              </g>
            )
          })}

          {moduleShapes.map(({ layer, mr }) => (
            <g key={`mod-${layer.path}`} transform={screen(mr.cx, -mr.cy)} pointerEvents="none" className={`fp-mod-marker${layer.path === selectedModule ? ' is-focused' : ''}`} style={{ color: layer.color }}>
              <circle r={4} />
              <text x={9} y={4}>{layer.path}</text>
            </g>
          ))}

          {guides.map((g, gi) => (g.axis === 'x' ? (
            <line key={gi} x1={g.line} x2={g.line} y1={-g.span[1] - px(16)} y2={-g.span[0] + px(16)} className={`fp-guide is-${g.kind}`} strokeWidth={px(1)} strokeDasharray={g.kind === 'abut' ? `${px(4)} ${px(3)}` : undefined} pointerEvents="none" />
          ) : (
            <line key={gi} y1={-g.line} y2={-g.line} x1={g.span[0] - px(16)} x2={g.span[1] + px(16)} className={`fp-guide is-${g.kind}`} strokeWidth={px(1)} strokeDasharray={g.kind === 'abut' ? `${px(4)} ${px(3)}` : undefined} pointerEvents="none" />
          )))}

          {/* IO pins (Fusion Compiler square [I]/[O]/[IO] markers, dyadic spatial LOD + zoom-scaled markers + opt-in label layer + hover popover) */}
          {layers.pins && visiblePins.map(item => {
            const p = item.pin
            const marker = item.marker
            const markerHalfPx = PIN_MARKER_HALF * pinMarkerScale
            const hitHalf = Math.max(markerHalfPx + 2.5, 6.5)
            const isPinHovered = !isOffscreenCapture && hoveredPin?.id === item.id
            const label = p.side === 'R'
              ? { x: -(markerHalfPx + 4.5), y: 3.5, a: 'end' as const }
              : p.side === 'B'
                ? { x: 0, y: -(markerHalfPx + 4.5), a: 'middle' as const }
                : p.side === 'T'
                  ? { x: 0, y: markerHalfPx + 11.5, a: 'middle' as const }
                  : { x: markerHalfPx + 4.5, y: 3.5, a: 'start' as const }
            const markerTransform = pinMarkerScale < 0.999 ? `scale(${pinMarkerScale.toFixed(4)})` : undefined
            return (
              <g
                key={item.id}
                transform={screen(p.x, -p.y)}
                className={`fp-io-pin ${marker.dirClass}${isPinHovered ? ' is-hovered' : ''}`}
                data-pin-glyph={marker.label}
                data-pin-name={p.name}
                data-pin-scale={pinMarkerScale.toFixed(3)}
                onMouseEnter={isOffscreenCapture ? undefined : e => onPinHover(e, item)}
                onMouseMove={isOffscreenCapture ? undefined : e => onPinHover(e, item)}
                onMouseLeave={isOffscreenCapture ? undefined : () => setHoveredPinId(prev => (prev === item.id ? null : prev))}
              >
                <rect
                  x={-hitHalf}
                  y={-hitHalf}
                  width={hitHalf * 2}
                  height={hitHalf * 2}
                  fill="transparent"
                  stroke="none"
                  className="fp-pin-hit"
                />
                <g transform={markerTransform} pointerEvents="none">
                  <rect x={-PIN_MARKER_HALF} y={-PIN_MARKER_HALF} width={PIN_MARKER_SIZE} height={PIN_MARKER_SIZE} rx={1.25} className="fp-pin-box" />
                  <path d={marker.path} className="fp-pin-glyph" />
                </g>
                {item.showLabel && (
                  <text x={label.x} y={label.y} textAnchor={label.a} className="fp-pin-label" pointerEvents="none">{p.name}</text>
                )}
              </g>
            )
          })}

          {/* Data-path flows (dimmed subtly when live Group Data Chain arrows are active) */}
          {!ctsActive && allowReviewTools && layers.datapaths && datapaths.map(dp => {
            const color = dp.color || 'var(--fp-changed)'
            const pts = dp.waypoints
            const last = pts[pts.length - 1]
            const prev = pts[pts.length - 2]
            const angle = last && prev ? (Math.atan2(-(last.y - prev.y), last.x - prev.x) * 180) / Math.PI : 0
            return (
              <g key={dp.id} pointerEvents="none" opacity={groupFlowOverlay.segments.length > 0 ? 0.2 : 1}>
                <polyline
                  points={pts.map(wp => `${wp.x},${-wp.y}`).join(' ')}
                  fill="none"
                  stroke={color}
                  strokeWidth={px(2.25)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {pts.map((wp, wi) => (
                  <g key={wi} transform={screen(wp.x, -wp.y)}>
                    {wi < pts.length - 1 || pts.length < 2 ? <circle r={3.5} className="fp-waypoint" style={{ stroke: color }} /> : null}
                    {layers.labels && wp.label && <text x={7} y={-7} className="fp-waypoint-label">{wp.label}</text>}
                  </g>
                ))}
                {last && prev && (
                  <g transform={`${screen(last.x, -last.y)} rotate(${angle})`}>
                    <path d="M-10 -5 L0 0 L-10 5 Z" style={{ fill: color }} />
                  </g>
                )}
              </g>
            )
          })}

          {/* Review pins (hidden in clean CTS mode and pure-viewing Window tabs) */}
          {!ctsActive && allowReviewTools && layers.reviewPins && reviewPins.map(pin => (
            <g key={pin.id} pointerEvents="none" transform={screen(pin.x, -pin.y)} className={`fp-review-pin sev-${pin.resolved ? 'resolved' : (pin.severity === 'PASS' ? 'ok' : pin.severity.toLowerCase())}`}>
              <path d="M0 0C-1.6-4.2-9-8.6-9-16.5A9 9 0 1 1 9-16.5C9-8.6 1.6-4.2 0 0Z" />
              <text x={0} y={-12.8} textAnchor="middle">{pin.number}</text>
            </g>
          ))}

          <PtTimingOverlay
            visiblePtPaths={visiblePtPaths}
            hoveredPtPathId={hoveredPtPathId}
            selectedPtPathId={selectedPtPathId}
            tool={tool}
            ptShowWaypoints={ptShowWaypoints}
            ptPanelOpen={ptPanelOpen}
            k={k}
            px={px}
            screen={screen}
            onPtPathHover={onPtPathHover}
            setHoveredPtOnCanvas={setHoveredPtOnCanvas}
            setHoveredPtPathId={setHoveredPtPathId}
            setSelectedPtPathId={setSelectedPtPathId}
            setPtPanelOpen={setPtPanelOpen}
            setFrontLegend={setFrontLegend}
          />

          {/* Selected / Searched Std-Cell solid fill fallback for offscreen capture (no origin dot/crosshair) */}
          {isOffscreenCapture && highlightedCell && (() => {
            const item = highlightedCellResolution?.item ?? highlightedEntryToFallbackCell(highlightedCell, cellPackStore?.avgCellHeightUm ?? 1.8)
            const fillColor = isDarkTheme ? '#38bdf8' : '#2563eb'
            const edgeColor = isDarkTheme ? '#e0f2fe' : '#1e40af'
            return (
              <rect
                x={item.llx}
                y={-(item.lly + item.height)}
                width={Math.max(item.width, px(3))}
                height={Math.max(item.height, px(3))}
                fill={fillColor}
                fillOpacity={0.82}
                stroke={edgeColor}
                strokeWidth={px(1.4)}
                pointerEvents="none"
              />
            )
          })()}

          {/* Selected Sink Pin Root → Sink Clock Path Trace & Hovered Sink Cross-Probe Frame */}
          {ctsActive && selectedSinkPath.length > 0 && (
            <g pointerEvents="none" className="fp-cts-trace-layer">
              {selectedSinkPath.length >= 2 && (
                <polyline
                  points={selectedSinkPath.map(st => `${st.xUm},${-st.yUm}`).join(' ')}
                  fill="none"
                  stroke="var(--fp-cts-trace-ink)"
                  strokeWidth={px(2.4)}
                  strokeDasharray={`${px(6)} ${px(3)}`}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity={0.92}
                />
              )}
              {selectedSinkPath.map((st, idx) => (
                <g key={`stp-${idx}`} transform={screen(st.xUm, -st.yUm)}>
                  {st.kind === 'sink' ? (
                    <>
                      <rect x={-9} y={-7} width={18} height={14} rx={2} fill="none" stroke="var(--fp-cts-trace-ink)" strokeWidth={2.2} />
                      <line x1={-13} y1={0} x2={-9} y2={0} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={9} y1={0} x2={13} y2={0} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={0} y1={-11} x2={0} y2={-7} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={0} y1={7} x2={0} y2={11} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <text x={13} y={-6} className="fp-cts-trace-lbl">
                        {st.idLabel}{st.arrivalPs !== null ? ` · ${st.arrivalPs}ps` : ''}
                      </text>
                    </>
                  ) : (
                    <>
                      <rect
                        x={-5}
                        y={-4}
                        width={10}
                        height={8}
                        rx={1.5}
                        fill="var(--fp-cts-stage-fill)"
                        stroke={depthColorHex(
                          st.depth,
                          isDarkTheme,
                          ctsPackStore && ctsView
                            ? { min: 0, max: Math.max(1, ctsPackStore.resolveDepthScale(ctsView).maxNodeDepth) }
                            : null,
                        )}
                        strokeWidth={2}
                      />
                      <text x={8} y={3.5} className="fp-cts-stage-lbl">
                        L{st.depth} {st.roleLabel}
                      </text>
                    </>
                  )}
                </g>
              ))}
            </g>
          )}
          {ctsActive && hoveredSinkRec && hoveredSinkRec.sinkIdx !== ctsView?.selectedSinkIdx && (
            <g pointerEvents="none" transform={screen(hoveredSinkRec.xUm, -hoveredSinkRec.yUm)}>
              <rect x={-7} y={-5.5} width={14} height={11} rx={1.5} fill="none" stroke="var(--fp-cts-trace-ink)" strokeWidth={1.8} />
            </g>
          )}

          <RulerOverlay
            computedRulers={computedRulers}
            draftComputed={draftComputed}
            rulerSnapPreview={rulerSnapPreview}
            chopHover={chopHover}
            chopBox={chopBox}
            tool={tool}
            rulerSubMode={rulerSubMode}
            k={k}
            px={px}
            screen={screen}
            commitRulers={commitRulers}
          />
        </svg>

        {cellPackStore ? (
          <canvas key="cell-gl" ref={cellGlCanvasRef} className="fp-detail-canvas fp-cell-gl-canvas" aria-hidden="true" />
        ) : (
          <canvas key="legacy-2d" ref={detailCanvasRef} className="fp-detail-canvas" aria-hidden="true" />
        )}

        <canvas ref={cellPaintCanvasRef} className="fp-detail-canvas fp-cell-paint-canvas" aria-hidden="true" />

        <canvas
          ref={pinGlCanvasRef}
          className="fp-detail-canvas fp-pin-gl-canvas"
          style={{
            display: pinPackStore && (showPhysicalPins || (netRouteEnabled && Boolean(matchedNetPinsSummary?.items.length)))
              ? 'block'
              : 'none',
          }}
          aria-hidden="true"
        />

        <canvas
          ref={ctsGlCanvasRef}
          className="fp-detail-canvas fp-cts-gl-canvas"
          style={{ display: ctsPackStore && ctsView?.enabled ? 'block' : 'none' }}
          aria-hidden="true"
        />

        <canvas
          ref={netRouteGlCanvasRef}
          className="fp-detail-canvas fp-netroute-gl-canvas"
          style={{ display: netRouteEnabled && netRoutePackSummary ? 'block' : 'none' }}
          aria-hidden="true"
        />

        {ctsLongestPaths.length > 0 && (
          <CtsLongestPathOverlay
            paths={ctsLongestPaths}
            showGenPoints={ctsView?.showLongestPathGenPoints !== false}
            focusedClockId={focusedLongestClockId}
            onSelectClockId={setFocusedLongestClockId}
            onHoverInfo={setHoveredLongestInfo}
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
          />
        )}

        <UserBoundsOverlay
          layers={layers}
          ctsView={ctsView}
          userBounds={userBounds}
          boundDrawDraft={boundDrawDraft}
          boundTransformDraft={boundTransformDraft}
          showUserBoundViolations={showUserBoundViolations}
          effectiveMacros={sandbox.effectiveMacros}
          isOffscreenCapture={isOffscreenCapture}
          canWrite={canWrite}
          tool={tool}
          boundDrawMode={boundDrawMode}
          boundDrawFfOnly={boundDrawFfOnly}
          vbX={vbX}
          vbY={vbY}
          vbW={vbW}
          vbH={vbH}
          k={k}
          px={px}
          screen={screen}
          selectedUserBoundId={selectedUserBoundId}
          boundAnalyses={boundAnalyses}
          isDarkTheme={isDarkTheme}
          spaceRef={spaceRef}
          onSelectUserBound={onSelectUserBound}
          clientToUm={clientToUm}
          stopArrowPan={stopArrowPan}
          setCanvasDrag={setCanvasDrag}
        />

        <BlockageAndHaloOverlay
          layers={layers}
          ctsActive={ctsActive}
          blockages={effectiveBlockagesRes.active}
          selectedBlockageId={selectedBlockageId}
          blockageDrawKind={blockageDrawKind}
          blockageDrawDraft={blockageDrawDraft}
          blockageTransformDraft={blockageTransformDraft}
          selectedHaloMacro={!selectedBlockage && activeTargets.length === 1 ? primaryTarget : null}
          haloResizeDraft={haloResizeDraft}
          isOffscreenCapture={isOffscreenCapture}
          canWrite={canWrite}
          tool={tool}
          boundDrawMode={boundDrawMode}
          cellSelectMode={cellSelectMode}
          vbX={vbX}
          vbY={vbY}
          vbW={vbW}
          vbH={vbH}
          k={k}
          px={px}
          screen={screen}
          isDarkTheme={isDarkTheme}
          spaceRef={spaceRef}
          onSelectBlockage={id => {
            setSelectedBlockageId(id)
            if (id) clearSelection()
          }}
          clientToUm={clientToUm}
          stopArrowPan={stopArrowPan}
          setCanvasDrag={setCanvasDrag}
        />

        {!isOffscreenCapture && blockageDrawKind && (
          <div className="fp-bound-draw-banner fp-blk-draw-banner" role="status">
            <span>{BLOCKAGE_KIND_META[blockageDrawKind].label} 그리기 모드 — 도면에서 드래그하여 영역을 지정하세요 (Esc 취소)</span>
            <div className="fp-seg is-small" role="group" aria-label="Blockage 종류 전환">
              {(['soft_blockage', 'blockage', 'partial_blockage'] as const).map(bk => (
                <button
                  key={bk}
                  type="button"
                  aria-pressed={blockageDrawKind === bk}
                  onClick={() => setBlockageDrawKind(bk)}
                >
                  {bk === 'soft_blockage' ? 'Soft' : bk === 'blockage' ? 'Hard' : 'Partial'}
                </button>
              ))}
            </div>
            <button type="button" onClick={() => setBlockageDrawKind(null)}>
              <X size={12} />취소
            </button>
          </div>
        )}

        {!isOffscreenCapture && selectedBlockage && !ctsActive && onUserBlockagesChange && (
          <BlockageSelectionBar
            blockage={selectedBlockage}
            canWrite={canWrite}
            onUpdate={nextBlk => onUserBlockagesChange(upsertUserBlockage(userBlockages || [], nextBlk))}
            onDuplicate={blk => {
              const offsetPts = translateBlockagePoints(blk.points, 20, -20)
              const dup: EditableBlockage = {
                ...blk,
                id: `blk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                source_key: null,
                name: allocateBlockageName(effectiveBlockagesRes.active, blk.kind),
                points: offsetPts,
                deleted: false,
                modified: true,
              }
              onUserBlockagesChange(upsertUserBlockage(userBlockages || [], dup))
              setSelectedBlockageId(dup.id)
            }}
            onResetDef={sourceKey => {
              onUserBlockagesChange(restoreDefBlockage(userBlockages || [], sourceKey))
            }}
            onDelete={blk => {
              onUserBlockagesChange(deleteUserBlockage(userBlockages || [], blk))
              setSelectedBlockageId(null)
            }}
            onClose={() => setSelectedBlockageId(null)}
            topOffset={subbarHeight}
          />
        )}

        {!isOffscreenCapture && boundDrawMode && (
          <div className="fp-bound-draw-banner" role="status">
            <span>{boundDrawFfOnly ? 'Bound 그리기 모드 (FF only · FF+LAT)' : 'Bound 그리기 모드'} — 도면에서 드래그하여 영역을 지정하세요 (Esc 취소)</span>
            <button type="button" onClick={() => onCancelBoundDrawMode?.()}>
              <X size={12} />취소
            </button>
          </div>
        )}

        {!isOffscreenCapture && (
          <>
        {hasStageSubbar && (
          <div ref={subbarRef} className="fp-stage-subbar">
            {tool === 'sandbox' && (
              <div className="fp-sandbox" aria-label="Hard Macro 배치 툴바">
                <div className="fp-sandbox-row">
                  <span className="fp-sb-count"><b>{activeTargets.length}</b>개 선택</span>
                  <div className="fp-seg is-small" role="group" aria-label="빠른 선택">
                    <button type="button" title="Ctrl+A" onClick={() => selectByFilter('all')}>전체 <span className="fp-num">{scene.macros.length}</span></button>
                    {hasSram && <button type="button" onClick={() => selectByFilter('sram')}>SRAM</button>}
                    {hasNonSram && <button type="button" onClick={() => selectByFilter('non_sram')}>SRAM 외</button>}
                    <button type="button" disabled={!primaryTarget} title="선택한 Hard Macro와 같은 Master 전체 선택" onClick={() => selectByFilter('master')}>같은 Master</button>
                    {scene.bist_summary.length > 0 && (
                      <button type="button" disabled={!primaryTarget?.bist_group} title="선택한 Hard Macro와 같은 BIST 그룹 전체 선택" onClick={() => selectByFilter('bist')}>같은 BIST</button>
                    )}
                  </div>
                  <IconButton label="선택 해제 (Esc)" disabled={!activeTargets.length} onClick={clearSelection}><X size={15} /></IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className="fp-sb-label">방향</span>
                  <IconButton label="좌우 미러링 (MY)" disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: flipOrientX(m.orient) }))}><FlipHorizontal2 size={15} /></IconButton>
                  <IconButton label="상하 미러링 (MX)" disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: flipOrientY(m.orient) }))}><FlipVertical2 size={15} /></IconButton>
                  <IconButton label="90° 회전" disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: rotateOrient90(m.orient) }))}><RotateCw size={15} /></IconButton>
                  <IconButton label={allSelectedLocked ? '잠금 해제' : '위치 잠금 (정렬·배열 기준점)'} pressed={allSelectedLocked} disabled={!canWrite || !activeTargets.length} onClick={toggleLockSelected}>
                    {allSelectedLocked ? <Unlock size={15} /> : <Lock size={15} />}
                  </IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className="fp-sb-label">정렬</span>
                  <IconButton label="왼쪽 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('left')}><AlignStartVertical size={15} /></IconButton>
                  <IconButton label="가로 가운데 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('hcenter')}><AlignCenterVertical size={15} /></IconButton>
                  <IconButton label="오른쪽 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('right')}><AlignEndVertical size={15} /></IconButton>
                  <IconButton label="위쪽 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('top')}><AlignStartHorizontal size={15} /></IconButton>
                  <IconButton label="세로 가운데 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('vcenter')}><AlignCenterHorizontal size={15} /></IconButton>
                  <IconButton label="아래쪽 맞춤" disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('bottom')}><AlignEndHorizontal size={15} /></IconButton>
                  <IconButton label="가로 배열 (채널 간격)" disabled={!canWrite || activeTargets.length < 2} onClick={() => stackSelected('x')}><AlignHorizontalDistributeStart size={15} /></IconButton>
                  <IconButton label="세로 배열 (채널 간격)" disabled={!canWrite || activeTargets.length < 2} onClick={() => stackSelected('y')}><AlignVerticalDistributeStart size={15} /></IconButton>
                  <label className="fp-field" title="배열 시 Hard Macro 사이 채널 간격">
                    <span>채널</span>
                    <input type="number" min={0} max={500} value={channelGapUm} onChange={e => setChannelGapUm(e.target.value)} />
                    <em>µm</em>
                  </label>
                  {canWrite && (
                    <>
                      <i className="fp-divider" aria-hidden="true" />
                      <label className="fp-field" title="선택된 Hard Macro에 일괄 적용할 Halo 마진 (µm)">
                        <span>Halo</span>
                        <input
                          type="number"
                          min={0}
                          max={500}
                          step={1}
                          value={sandboxHaloInput}
                          onChange={e => setSandboxHaloInput(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter' && activeTargets.length > 0) {
                              applyUniformHaloToSelected(Number(sandboxHaloInput) || 0)
                            }
                          }}
                        />
                        <em>µm</em>
                      </label>
                      <button
                        type="button"
                        className="fp-sb-mini-btn"
                        disabled={!activeTargets.length}
                        title="선택한 Hard Macro에 Halo 일괄 적용"
                        onClick={() => applyUniformHaloToSelected(Number(sandboxHaloInput) || 0)}
                      >
                        적용
                      </button>
                      <IconButton
                        label="선택한 Hard Macro Halo 삭제 (0 µm)"
                        disabled={!activeTargets.length}
                        onClick={() => applyUniformHaloToSelected(0)}
                      >
                        <Trash2 size={14} />
                      </IconButton>
                    </>
                  )}
                </div>

                <div className="fp-sandbox-row is-foot">
                  <IconButton label="실행 취소 (Ctrl+Z)" disabled={!canWrite || !histRef.current.undo.length} onClick={undo}><Undo2 size={15} /></IconButton>
                  <IconButton label="다시 실행 (Ctrl+Shift+Z)" disabled={!canWrite || !histRef.current.redo.length} onClick={redo}><Redo2 size={15} /></IconButton>
                  <IconButton label="전체 초기화" disabled={!overrides.size} onClick={() => onOverridesChange(new Map())}><RotateCcw size={14} /></IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <IconButton label={`자석 스냅 ${snapEnabled ? '켜짐' : '꺼짐'} — 다른 Hard Macro의 Halo 경계·모서리·중심, Die 경계에 붙음 (드래그 중 Alt로 일시 해제)`} pressed={snapEnabled} onClick={() => setSnapEnabled(v => !v)}><Magnet size={15} /></IconButton>
                  <label className="fp-field is-tight">
                    <span>그리드</span>
                    <select value={snapUm} onChange={e => setSnapUm(Number(e.target.value))}>
                      <option value={0}>자유</option>
                      <option value={1}>1 µm</option>
                      <option value={5}>5 µm</option>
                      <option value={10}>10 µm</option>
                    </select>
                  </label>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className={`fp-sb-status${hasWarnings ? ' is-warn' : ''}`}>
                    <i aria-hidden="true" />
                    {hasWarnings ? `경계 이탈 ${sandbox.outOfBounds.size} · 충돌 ${sandbox.overlapping.size}` : '충돌 없음'}
                  </span>
                  <span className="fp-sb-meta">변경 <b>{sandbox.changedCount}</b> · 잠금 <b>{sandbox.lockedCount}</b></span>
                  <span className="fp-push-right" />
                  {canWrite && (
                    <>
                      <input
                        type="text"
                        className="fp-proposal-input"
                        placeholder="제안안 이름"
                        value={proposalTitle}
                        onChange={e => setProposalTitle(e.target.value)}
                      />
                      <Button
                        size="sm"
                        disabled={savingProp || !sandbox.changedCount}
                        onClick={async () => {
                          setSavingProp(true)
                          try {
                            await onSaveProposal(proposalTitle.trim() || `Hard Macro 배치안 (${new Date().toLocaleTimeString('ko-KR')})`, '')
                            setProposalTitle('')
                          } finally {
                            setSavingProp(false)
                          }
                        }}
                      >
                        <Save size={13} />제안안 저장
                      </Button>
                      <i className="fp-divider" aria-hidden="true" />
                    </>
                  )}
                  <span className="fp-sb-label" title="Tcl/CSV 내보내기"><Download size={14} aria-hidden="true" /></span>
                  <div className="fp-seg is-small" role="group" aria-label="내보내기 형식">
                    <button type="button" title="Innovus Tcl 내려받기" onClick={() => downloadClientExport('innovus')}>Innovus</button>
                    <button type="button" title="ICC2 Tcl 내려받기" onClick={() => downloadClientExport('icc2')}>ICC2</button>
                    <button type="button" title="CSV 내려받기" onClick={() => downloadClientExport('csv')}>CSV</button>
                  </div>
                  <label className="fp-check" title="위치·방향·Halo가 수정된 Hard Macro만 Tcl/CSV로 내보냅니다">
                    <input type="checkbox" checked={onlyChangedTcl} onChange={e => onOnlyChangedTclChange(e.target.checked)} />
                    <span>변경분만</span>
                  </label>
                </div>
              </div>
            )}

            {tool === 'ruler' && (
              <div className="fp-sandbox fp-ruler-bar" aria-label="자 · Chop 측정 도구바">
                <div className="fp-sandbox-row">
                  <div className="fp-seg is-small" role="group" aria-label="자 동작 모드">
                    <button
                      type="button"
                      aria-pressed={rulerSubMode === 'measure'}
                      title="드래그하거나 시작·끝점을 클릭해 거리를 측정합니다 (빈 공간 더블클릭: 양쪽 경계까지 자동 측정)"
                      onClick={() => { setRulerSubMode('measure'); setChopBox(null); setChopHover(null) }}
                    >
                      <Ruler size={13} aria-hidden="true" />측정
                    </button>
                    <button
                      type="button"
                      aria-pressed={rulerSubMode === 'chop'}
                      title="Chop 자르기 (단축키 C) — 자 위 클릭: 2개로 분할 / 드래그 영역: 해당 구간 잘라내기"
                      onClick={() => { setRulerSubMode('chop'); setRulerDraft(null) }}
                    >
                      <Scissors size={13} aria-hidden="true" />Chop 자르기
                    </button>
                  </div>

                  <i className="fp-divider" aria-hidden="true" />

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerAutoChop ? ' is-on' : ''}`}
                    aria-pressed={rulerAutoChop}
                    title="Hard Macro·다각형 매크로·Blockage·Die 경계를 지날 때 구간별로 자동 분할(Chop)해 각 채널 간격과 매크로 폭을 표시합니다"
                    onClick={() => setRulerAutoChop(v => !v)}
                  >
                    <Scissors size={12} aria-hidden="true" />경계 자동 Chop
                  </button>

                  {rulerAutoChop && (
                    <button
                      type="button"
                      className={`fp-ruler-chip${rulerChannelsOnly ? ' is-on' : ''}`}
                      aria-pressed={rulerChannelsOnly}
                      title="자동 Chop 시 매크로·Blockage 내부 구간을 잘라내고 빈 채널 간격만 표시합니다"
                      onClick={() => {
                        const nextVal = !rulerChannelsOnly
                        setRulerChannelsOnly(nextVal)
                        if (rulers.some(r => r.autoChop)) {
                          commitRulers(prev => prev.map(r => (r.autoChop ? { ...r, channelsOnly: nextVal } : r)))
                        }
                      }}
                    >
                      채널만 표시
                    </button>
                  )}

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerSnapOn ? ' is-on' : ''}`}
                    aria-pressed={rulerSnapOn}
                    title="Hard Macro 모서리·변·Halo·Blockage·Die 경계에 자동 스냅합니다 (Alt 키로 일시 해제)"
                    onClick={() => setRulerSnapOn(v => !v)}
                  >
                    <Magnet size={12} aria-hidden="true" />경계 스냅
                  </button>

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerManhattan ? ' is-on' : ''}`}
                    aria-pressed={rulerManhattan}
                    title="가로·세로 L자 맨하탄 거리 측정 모드 (기본은 자유 대각선 · Shift+드래그로 즉시 전환)"
                    onClick={() => setRulerManhattan(v => !v)}
                  >
                    {rulerManhattan ? '맨하탄 L자' : '자유 (Shift: 맨하탄)'}
                  </button>

                  <i className="fp-divider" aria-hidden="true" />

                  {hasAutoChoppedRuler && (
                    <button
                      type="button"
                      className="fp-ruler-action-btn"
                      title="자동 Chop되거나 L자로 펼쳐진 구간을 개별 자(Ruler)로 분리 확정해 개별 삭제·재분할할 수 있게 합니다"
                      onClick={() => {
                        commitRulers(prev => prev.flatMap(r => (r.autoChop || r.manhattan ? explodeRulerSegments(r, rulerObstacles, makeRulerId) : [r])))
                      }}
                    >
                      <SplitSquareHorizontal size={13} aria-hidden="true" />구간 개별화
                    </button>
                  )}

                  <span className="fp-sb-count">측정 <b>{rulers.length}</b>개</span>
                  <IconButton label="자 실행 취소 (Ctrl+Z)" disabled={rulerUndoCount === 0} onClick={undoRulers}><Undo2 size={14} /></IconButton>
                  <button
                    type="button"
                    className="fp-ruler-action-btn is-danger"
                    disabled={rulers.length === 0 && !rulerDraft}
                    title="모든 자 지우기 (Shift+K)"
                    onClick={() => {
                      if (rulers.length) commitRulers(() => [])
                      setRulerDraft(null)
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />모두 지우기
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {!isOffscreenCapture && tool === 'inspect' && !ctsActive && !boundDrawMode && !blockageDrawKind && !selectedBlockage && cellPackStore && (
          <CellSelectionBar
            cellHoverZoomReady={cellHoverZoomReady}
            cellSelectMode={cellSelectMode}
            onToggleCellSelectMode={() => setCellSelectMode(v => !v)}
            selectedCells={selectedCells}
            selectionTruncated={selectionTruncated}
            paintedCells={paintedCells}
            onPaintSelected={paintSelectedCells}
            onPreviewPaintSelected={previewPaintSelectedCells}
            onUnpaintSelected={unpaintSelectedCells}
            onFocusSelected={focusSelectedCells}
            onClearSelection={() => clearCellSelection(true)}
            onSelectPaintedColor={selectPaintedColorGroup}
            onClearPaintedColor={clearPaintedColorGroup}
            onClearAllPainted={clearAllPaintedCells}
            onMouseEnterBar={clearHoveredCell}
            topOffset={subbarHeight}
          />
        )}

        <CellPillOverlay
          cellLabelLayout={cellLabelLayout}
          groupFlowOverlay={groupFlowOverlay}
          groupOrderByKey={groupOrderByKey}
          cellLegendItems={cellLegendItems}
          tool={tool}
          boundDrawMode={boundDrawMode}
          boundTransformDraft={boundTransformDraft}
          draggingFlowId={draggingFlowId}
          selectedModule={selectedModule}
          selectedBistGroup={selectedBistGroup}
          stageSize={stageSize}
          isOffscreenCapture={isOffscreenCapture}
          hoveredCell={hoveredCell}
          k={k}
          vbX={vbX}
          vbY={vbY}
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
        />

        <FloatingCtsAndPtPanels
          stageSize={stageSize}
          stageRef={stageRef}
          marqueeRef={marqueeRef}
          subbarHeight={subbarHeight}
          isDarkTheme={isDarkTheme}
          hasCtsLegend={hasCtsLegend}
          ctsActive={ctsActive}
          ctsPackStore={ctsPackStore}
          ctsView={ctsView}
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
          cellPackStore={cellPackStore}
          cellLegendItems={cellLegendItems}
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
          cellLabelLayout={cellLabelLayout}
          groupFlowOverlay={groupFlowOverlay}
          selectedModule={selectedModule}
          hoveredModule={hoveredModule}
          setHoveredModule={setHoveredModule}
          onFocusModule={onFocusModule}
          selectedBistGroup={selectedBistGroup}
          hoveredBistGroup={hoveredBistGroup}
          setHoveredBistGroup={setHoveredBistGroup}
          onSelectBistGroup={onSelectBistGroup}
          flowDragRef={flowDragRef}
          focusLegend={focusLegend}
          handleLegendInteracting={handleLegendInteracting}
        />

        <DensityHudOverlay
          routingHeatmapResult={routingHeatmapResult}
          routingPackStore={routingPackStore}
          setDensityMap={setDensityMap}
          setRoutingLayerId={setRoutingLayerId}
          routingMinPct={routingMinPct}
          setRoutingMinPct={setRoutingMinPct}
          densityMapResult={densityMapResult}
          densityMap={densityMap}
          selectDensityMap={selectDensityMap}
          hasVtData={hasVtData}
          hasDriveData={hasDriveData}
          canPersistTargetLvt={canPersistTargetLvt}
          vtTargetDraft={vtTargetDraft}
          setVtTargetDraft={setVtTargetDraft}
          vtTargetSaving={vtTargetSaving}
          setVtTargetSavedFlash={setVtTargetSavedFlash}
          vtTargetSavedFlash={vtTargetSavedFlash}
          vtTargetDirty={vtTargetDirty}
          parsedVtTargetDraft={parsedVtTargetDraft}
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
          vtLegendSpec={vtLegendSpec}
          densityDeltaResult={densityDeltaResult}
          onDensityDeltaChange={onDensityDeltaChange}
        />

        {netRouteEnabled && netRoutePackSummary && (
          <NetRouteOverlayPanel
            summary={netRoutePackSummary}
            mode={netRouteMode}
            onModeChange={nextMode => {
              setNetRouteMode(nextMode)
              setNetRouteError(null)
              setNetRouteForceViewport(false)
              netRouteFetchedBoxRef.current = null
              netRouteFetchedViasRef.current = false
            }}
            onClose={() => setNetRouteEnabled(false)}
            buffer={netRouteBuffer}
            loading={netRouteLoading}
            error={netRouteError}
            zoomedOutForAutoLod={netRouteZoomedOutForAutoLod}
            viewportWidthUm={vbW}
            viewportHeightUm={vbH}
            lodMaxWidthUm={netRouteLodMaxWidthUm}
            onForceLoadViewport={() => {
              netRouteFetchedBoxRef.current = null
              netRouteFetchedViasRef.current = false
              setNetRouteForceViewport(true)
            }}
            hasRoutingPack={hasRoutingPack}
            onSwitchToRoutingHeatmap={() => {
              setNetRouteEnabled(false)
              if (!routingPackStore && routingPackSummary) onRequestRoutingPack?.()
              setDensityMap('routing_density')
            }}
            searchQuery={netRouteSearchQuery}
            onSearchQueryChange={setNetRouteSearchQuery}
            searchKind={netRouteSearchKind}
            onSearchKindChange={setNetRouteSearchKind}
            onRunSearch={runNetRouteSearch}
            canRunDiff={netRouteCanRunDiff}
            onReloadDiff={() => setNetRouteDiffTick(t => t + 1)}
            showDiffContext={netRouteShowDiffContext}
            onShowDiffContextChange={setNetRouteShowDiffContext}
            layerMask={netRouteLayerMask}
            onLayerMaskChange={setNetRouteLayerMask}
            showVias={netRouteShowVias}
            onShowViasChange={setNetRouteShowVias}
            opacity={netRouteOpacity}
            onOpacityChange={setNetRouteOpacity}
            onFitBbox={focusNetRouteBbox}
            gpuDrawMs={netRouteGpuDrawMs}
            isWebGl2={netRouteRendererRef.current?.isWebGl2() ?? true}
            hasPinPack={Boolean(pinPackStore)}
            matchedPins={matchedNetPinsSummary}
            focusedMatchedPinId={focusedMatchedPinId}
            onFocusMatchedPin={focusMatchedPin}
          />
        )}

        <div className="fp-scalebar" aria-hidden="true">
          <span style={{ width: scaleUm / k }} />
          <em>{formatLength(scaleUm)}</em>
        </div>

        <div className="fp-zoom-stack" role="group" aria-label="확대/축소">
          <button type="button" title="확대" aria-label="확대" onClick={() => zoomAt(1.4)}><Plus size={15} /></button>
          <button type="button" title="축소" aria-label="축소" onClick={() => zoomAt(1 / 1.4)}><Minus size={15} /></button>
          <button type="button" title="화면 맞춤" aria-label="화면 맞춤" onClick={() => setView({ zoom: 1, panX: 0, panY: 0 })}><Scan size={14} /></button>
        </div>

        {ctsLongestPaths.length > 0 && ctsView && onCtsViewChange && (
          <CtsLongestPathBar
            paths={ctsLongestPaths}
            showGenPoints={ctsView.showLongestPathGenPoints !== false}
            focusedClockId={focusedLongestClockId}
            onToggleFocus={cid => setFocusedLongestClockId(prev => (prev === cid ? null : cid))}
            onFocusPath={cid => {
              setFocusedLongestClockId(cid)
              const target = ctsLongestPaths.find(p => p.clockId === cid)
              if (target) fitLongestPaths([target])
            }}
            onRemoveClock={cid => {
              const nextIds = (ctsView.longestPathClockIds || []).filter(id => id !== cid)
              const nextNames = nextIds
                .map(id => ctsPackStore?.clockById.get(id)?.name)
                .filter((nm): nm is string => Boolean(nm))
              onCtsViewChange({
                ...ctsView,
                longestPathClockIds: nextIds,
                longestPathClockNames: nextNames,
              })
            }}
            onToggleGenPoints={() => onCtsViewChange({
              ...ctsView,
              showLongestPathGenPoints: ctsView.showLongestPathGenPoints === false,
            })}
            onFitAll={() => fitLongestPaths(ctsLongestPaths)}
            onClearAll={() => {
              setFocusedLongestClockId(null)
              onCtsViewChange({
                ...ctsView,
                longestPathClockIds: [],
                longestPathClockNames: [],
              })
            }}
            elevatedAboveHud={Boolean(densityMapResult || routingHeatmapResult || densityDeltaResult)}
          />
        )}

        {hoveredLongestInfo && stageRef.current && (() => {
          const rect = stageRef.current.getBoundingClientRect()
          const rawX = hoveredLongestInfo.clientX - rect.left + 14
          const rawY = hoveredLongestInfo.clientY - rect.top + 14
          const left = Math.max(8, Math.min(stageSize.w - 310, rawX))
          const top = Math.max(8, Math.min(stageSize.h - 170, rawY))
          const lp = hoveredLongestInfo.path
          const gp = hoveredLongestInfo.genPoint
          return (
            <div
              className="fp-macro-popover fp-cts-lp-tooltip"
              style={{ transform: `translate(${Math.round(left)}px, ${Math.round(top)}px)` }}
              role="tooltip"
            >
              {hoveredLongestInfo.kind === 'gen' && gp ? (
                <>
                  <div className="fp-cts-lp-tip-head">
                    <span className="fp-cts-lp-tip-badge is-gen">Generated Point</span>
                    <strong>{gp.clockName}</strong>
                    {gp.genRule && <span className="fp-cts-rule-tag">{gp.genRule}</span>}
                  </div>
                  <div className="fp-cts-lp-tip-grid">
                    {gp.rootPin && <div><span>생성 핀</span><code>{gp.rootPin}</code></div>}
                    {gp.parentClockName && <div><span>상위 Clock</span><b>{gp.parentClockName}</b></div>}
                    <div><span>역할 · Depth</span><b>{gp.roleLabel} · L{gp.depth}</b></div>
                    {gp.arrivalPs !== null && <div><span>Arrival</span><b>{gp.arrivalPs.toFixed(1)} ps</b></div>}
                    <div><span>좌표</span><code>({gp.xUm.toFixed(1)}, {gp.yUm.toFixed(1)}) µm</code></div>
                  </div>
                </>
              ) : (
                <>
                  <div className="fp-cts-lp-tip-head">
                    <i className="fp-cts-dot" style={{ background: lp.color }} aria-hidden="true" />
                    <em className={`fp-cts-mg-badge ${lp.isGenerated ? 'is-g' : 'is-m'}`}>{lp.isGenerated ? 'G' : 'M'}</em>
                    <strong>{lp.clockName}</strong>
                    {lp.genRule && <span className="fp-cts-rule-tag">{lp.genRule}</span>}
                  </div>
                  {lp.ancestorChainNames.length > 1 && (
                    <div className="fp-cts-lp-tip-chain">{lp.ancestorChainNames.join(' → ')}</div>
                  )}
                  <div className="fp-cts-lp-tip-grid">
                    <div><span>Longest Sink</span><b>{lp.sinkLabel} (L{lp.depth})</b></div>
                    {lp.arrivalPs !== null && (
                      <div>
                        <span>Insertion Delay</span>
                        <b>{lp.arrivalPs.toFixed(1)} ps{lp.skewPs !== null ? ` (${lp.skewPs >= 0 ? '+' : ''}${lp.skewPs.toFixed(1)}ps)` : ''}</b>
                      </div>
                    )}
                    <div>
                      <span>Routing 길이</span>
                      <b>
                        {lp.totalManhattanUm.toLocaleString()} µm
                        {lp.actualRouteHopCount > 0 ? ` · 실배선 ${lp.actualRouteHopCount}/${lp.hops.length}` : ' · 직교 배선'}
                      </b>
                    </div>
                    <div>
                      <span>Generated Point</span>
                      <b>{lp.generatedPoints.length > 0 ? lp.generatedPoints.map(g => g.clockName).join(', ') : '없음 (Master)'}</b>
                    </div>
                  </div>
                </>
              )}
            </div>
          )
        })()}

        <CanvasHoverPopover
          popoverRef={popoverRef}
          stageSize={stageSize}
          isDarkTheme={isDarkTheme}
          ctsActive={ctsActive}
          ctsPackStore={ctsPackStore}
          ctsView={ctsView}
          hoveredSinkRec={hoveredSinkRec}
          sinkTipPos={sinkTipPos}
          hovered={hovered}
          hoveredIsAhb={hoveredIsAhb}
          bistControllerMacroMap={bistControllerMacroMap}
          hoveredPin={hoveredPin}
          hoveredPtPath={hoveredPtPath}
          hoveredCell={hoveredCell}
          hoveredCellPins={hoveredCellPins}
          hoveredMacroPins={hoveredMacroPins}
          highlightedCell={highlightedCell}
          isSelectedCell={Boolean(hoveredCell && selectedCells.has(hoveredCell.hit.key))}
          paintedCellColor={hoveredCell ? (paintedCells.get(hoveredCell.hit.key)?.color ?? null) : null}
          cellSelectMode={cellSelectMode}
          canSelectCell={Boolean(cellPackStore)}
        />

        {stageLoading && (
          <div
            className={stageLoadingMode === 'blocking' ? 'fp-stage-loading-overlay' : 'fp-stage-loading-toast'}
            style={stageLoadingMode !== 'blocking' && subbarHeight > 0 ? { top: 12 + subbarHeight } : undefined}
            role="status"
            aria-live="polite"
          >
            <div className="fp-stage-loading-chip">
              <LoaderCircle size={stageLoadingMode === 'blocking' ? 18 : 14} className="spin" aria-hidden="true" />
              <span>{stageLoadingLabel || 'Floorplan DB 불러오는 중…'}</span>
            </div>
          </div>
        )}
          </>
        )}
      </div>

      {!isOffscreenCapture && (
        <>
      {bottomDock}

      <div className="fp-statusbar">
        <div className="fp-legend">
          {kindsPresent.map(kind => (
            <span key={kind}><i className={`fp-swatch k-${kind}`} aria-hidden="true" />{KIND_LABEL[kind]}</span>
          ))}
        </div>
        <span className="fp-status-hint">{TOOL_HINT[tool]}</span>
        <div className="fp-readout">
          <span>X, Y <b ref={readoutRef}>—</b> µm</span>
          {densityDeltaResult ? (
            <span className="fp-readout-density">Δ 밀도 <b ref={densityReadoutRef}>—</b></span>
          ) : routingHeatmapResult ? (
            <span className="fp-readout-density">배선({routingHeatmapResult.layer.name}) <b ref={densityReadoutRef}>—</b></span>
          ) : densityMapResult ? (
            <span className="fp-readout-density">
              {densityMapResult.vtBreakdown
                ? 'Vth(Std-cell)'
                : densityMapResult.driveBreakdown
                  ? 'Drive(Std-cell)'
                  : DENSITY_MAP_META[densityMapResult.mode].readoutLabel}{' '}
              <b ref={densityReadoutRef}>—</b>
            </span>
          ) : null}
          <span>Die <b>{formatUm(dw)} × {formatUm(dh)}</b> µm</span>
          {cellPackStore ? (
            <span
              className={`fp-lod-badge ${cellRenderMode === 'cells' ? 'is-detail' : cellRenderMode === 'coverage' ? 'is-regional' : ''}`}
              title="실제 Std-cell 사각형 배치 뷰 (줌아웃: L0 면적 개요 · 줌인: 개별 셀 사각형 + 1px 테두리)"
            >
              {cellRenderMode === 'cells' ? (
                <>셀 뷰 <b>셀</b></>
              ) : cellRenderMode === 'coverage' ? (
                <>셀 뷰 <b>L0 개요</b></>
              ) : (
                <>셀 팩 <b>{cellPackStore.index.totals.cell_count.toLocaleString()}</b></>
              )}
            </span>
          ) : (
            <span className={`fp-lod-badge is-${lod}`} title="줌 배율에 따라 광역(뭉갬) → 구역(64×64) → 정밀(타일·셀) 단계로 자동 전환됩니다">LOD <b>{LOD_LABEL[lod]}</b></span>
          )}
          <span><b>{Math.round(view.zoom * 100).toLocaleString()}</b>%</span>
        </div>
      </div>
      <PtTimingImportDialog
        open={ptImportOpen}
        onOpenChange={setPtImportOpen}
        scene={scene}
        effectiveMacros={sandbox.effectiveMacros}
        cellPackStore={cellPackStore}
        cellNamePackStore={cellNamePackStore}
        ctsPackStore={ctsPackStore}
        existingPathCount={ptPaths.length}
        onApplyPaths={handleApplyPtPaths}
      />
        </>
      )}
    </div>
  )
}
