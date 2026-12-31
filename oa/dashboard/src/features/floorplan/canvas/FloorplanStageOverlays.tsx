import { useCallback } from 'react'
import { AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignHorizontalDistributeStart, AlignStartHorizontal, AlignStartVertical, AlignVerticalDistributeStart, AlertCircle, ArrowDownToLine, Camera, ClipboardCheck, Download, FlipHorizontal2, FlipVertical2, LayoutGrid, LoaderCircle, Lock, Magnet, Minus, Plus, Redo2, RotateCcw, RotateCw, Ruler, Save, Scan, Scissors, Sparkles, SplitSquareHorizontal, Trash2, Undo2, Unlock, X } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Toast } from '@/components/ui/toast'
import { shortcutLabel } from '@/lib/shortcuts'
import { Button } from '@/components/ui/button'
import { flipOrientX, flipOrientY, rotateOrient90, rotateOrientCw90, type BlockageKind, type ColorBy, type ConnectivityPackSummary, type EditableBlockage, type EffectiveMacroBox, type FloorplanScene, type FlylineDirection, type FlylineMode, type FlylineQueryResponse, type MacroOverride, type NetRoutePackSummary } from '../floorplanApi'
import { type ColorFillStyle, type ModuleLayer, type PreparedModuleRegion } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import type { CellGpuHeatmapKind } from '../cellGl'
import { type CtsPackStore, type CtsViewState } from '../ctsPack'
import { type CtsClockLongestPath, type CtsLongestPathSinkScale } from './ctsLongestPath'
import {
  CtsLongestPathBar,
  CtsLongestPathOverlay,
  type CtsLongestPathHoverInfo,
} from './CtsLongestPathOverlay'
import { NetRouteOverlayRenderer } from '../netRouteGl'
import { type NetRouteOverlayMode, type NetRouteRenderBuffer } from '../netRoutePack'
import { NetRouteOverlayPanel } from '../NetRouteOverlayPanel'
import type { MatchedNetPin, MatchedNetPinsSummary, PinPackStore, ResolvedInstancePins } from '../pinPack'
import { type RenderedRoutingHeatmap, type RoutingPackStore, type RoutingPackSummary, type RoutingViewportRenderResult } from '../routingPack'
import { type DensityMapMode, type DriveFocusBucket, type HeatmapCellScope, type VtFilterMode, type VtFocusClass } from '../densityMap'
import { explodeRulerSegments, type RulerItem } from '../rulerGeometry'
import { type ResolvedPtTimingPath } from '../ptTiming'
import type { CellNamePackStore, ResolvedCellNameEntry } from '../cellNamePack'
import { type BoundContainmentSummary, type UserFloorplanBound } from '../boundCommands'
import { type AlignEdge, type BistVisualGroup, type CanvasLayerKey, type CanvasTool, type CanvasViewState, type CapturedCanvasSnapshot, type CellLabelMode, type CellLegendItem, type DragState, type VisiblePinEntry } from './types'
import { downloadCapturedSnapshot } from './canvasCapture'
import { IconButton, formatLength } from './helpers'
import { FloatingCtsAndPtPanels } from './FloatingCtsAndPtPanels'
import type { FloorplanStaController } from './useFloorplanPtTimingPaths'
import type { CellLabelLayoutResult, GroupFlowOverlayResult } from './flowLabelLayout'
import type { FlowStepMode } from '../mermaidDataPath'
import { DensityHudOverlay } from './DensityHudOverlay'
import { CanvasHoverPopover } from './CanvasHoverPopover'
import type { HoveredNetRouteInfo } from './useFloorplanNetRouteHover'
import { UserBoundsOverlay } from './UserBoundsOverlay'
import { UtilProbeOverlay, type UtilDraftStore } from './UtilProbeOverlay'
import type {
  InstanceStdUtilResult,
  RegionStdUtilResult,
  StdUtilRasterContext,
  UtilProbeRegion,
} from '../stdUtilization'
import {
  BlockageAndHaloOverlay,
  BlockageSelectionBar,
  type BlockageTransformDraft,
  type HaloResizeDraft,
} from './BlockageAndHaloOverlay'
import { BLOCKAGE_KIND_META, allocateBlockageName, deleteUserBlockage, restoreDefBlockage, translateBlockagePoints, upsertUserBlockage } from './blockageModel'
import { CellPillOverlay } from './CellPillOverlay'
import { CellSelectionBar } from './CellSelectionBar'
import { FlylineOverlay, type FlylineOverlayHandle } from './FlylineOverlay'
import { FlylineControlPanel } from './FlylineControlPanel'
import { SchematicTraceOverlay } from './SchematicTraceOverlay'
import type { SchematicPhysicalOverlayState } from '../schematicTraceApi'
import { type PaintedCellItem, type SelectedCellItem } from './cellPaintOverlay'
import type { HoveredCellStore } from './useFloorplanCellHover'
import { PMK_KIND_META, PMK_KIND_ORDER, type PmkKind, type PmkPackSummary, type PmkViewState } from '../pmkPack'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export interface CaptureFeedbackToast {
  id: string
  status: 'copied' | 'fallback' | 'error'
  title: string
  detail: string
  snapshot: CapturedCanvasSnapshot | null
}

export interface CaptureFlashRect {
  x: number
  y: number
  w: number
  h: number
  key: number
}

export interface FloorplanStageOverlaysProps {
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  glHibernated: boolean
  glCanvasEpoch: number
  cellGlCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  routingCanvasRef?: import("react").RefObject<HTMLCanvasElement | null>
  detailCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  cellPaintCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  pmkCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  pmkPackSummary?: PmkPackSummary | null
  pmkPackLoading?: boolean
  pmkView?: PmkViewState
  onPmkViewChange?: (next: PmkViewState) => void
  pinGlCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  pinPackStore: PinPackStore | null
  showPhysicalPins: boolean
  netRouteEnabled: boolean
  matchedNetPinsSummary: MatchedNetPinsSummary | null
  ctsGlCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  ctsPackStore: CtsPackStore | null
  ctsView: CtsViewState | undefined
  netRouteGlCanvasRef: import("react").RefObject<HTMLCanvasElement | null>
  netRoutePackSummary: NetRoutePackSummary | null
  connectivityPackSummary: ConnectivityPackSummary | null
  flylineEnabled: boolean
  setFlylineEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  flylineMode: FlylineMode
  setFlylineMode: import("react").Dispatch<import("react").SetStateAction<FlylineMode>>
  flylineDirection: FlylineDirection
  setFlylineDirection: import("react").Dispatch<import("react").SetStateAction<FlylineDirection>>
  flylineMaxFanout: number
  setFlylineMaxFanout: import("react").Dispatch<import("react").SetStateAction<number>>
  flylineBundleByModule: boolean
  setFlylineBundleByModule: import("react").Dispatch<import("react").SetStateAction<boolean>>
  flylinePinnedTargets: string[] | null
  toggleFlylinePinTargets: () => void
  flylineActiveTargets: string[]
  flylineData: FlylineQueryResponse | null
  flylineLoading: boolean
  flylineError: string | null
  flylineHoverIndex: number | null
  setFlylineHoverIndex: import("react").Dispatch<import("react").SetStateAction<number | null>>
  flylineOverlayRef?: import("react").RefObject<FlylineOverlayHandle | null>
  schematicTraceOverlay?: SchematicPhysicalOverlayState | null
  onOpenSchematicSplit?: (target?: string) => void
  stageWidth: number
  stageHeight: number
  ctsLongestPaths: CtsClockLongestPath[]
  focusedLongestClockId: number | null
  setFocusedLongestClockId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  setHoveredLongestInfo: import("react").Dispatch<import("react").SetStateAction<CtsLongestPathHoverInfo | null>>
  tool: CanvasTool
  isOffscreenCapture: boolean
  isDarkTheme: boolean
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  k: number
  px: (n: number) => number
  screen: (x: number, y: number) => string
  layers: Record<CanvasLayerKey, boolean>
  userBounds: UserFloorplanBound[] | undefined
  boundDrawDraft: [number, number, number, number] | null
  boundTransformDraft: { boundId: string; points: [number, number][]; extra_polygons?: [number, number][][]; } | null
  showUserBoundViolations: boolean
  sandbox: { effectiveMacros: EffectiveMacroBox[]; outOfBounds: Set<string>; overlapping: Set<string>; unplaced?: Set<string>; liveBist: import("../floorplanApi").BistGroupSummary[]; changedCount: number; lockedCount: number; unplacedCount?: number; }
  canWrite: boolean
  boundDrawMode: boolean
  boundDrawFfOnly: boolean
  selectedUserBoundId: string | null
  boundAnalyses: Map<string, BoundContainmentSummary> | undefined
  boundStdUtils?: Map<string, RegionStdUtilResult>
  stdUtilContext?: StdUtilRasterContext | null
  utilProbes?: UtilProbeRegion[]
  utilProbeResults?: Map<string, RegionStdUtilResult>
  selectedUtilProbeId?: string | null
  onSelectUtilProbe?: (id: string | null) => void
  onUpdateUtilProbePoints?: (probeId: string, points: [number, number][]) => void
  onDeleteUtilProbe?: (id: string) => void
  onClearUtilProbes?: () => void
  onFocusBbox?: (bbox: [number, number, number, number]) => void
  onInspectInstanceFromProbe?: (path: string) => void
  utilDraftStore?: UtilDraftStore
  instanceUtilResult?: InstanceStdUtilResult | null
  instanceUtilColor?: string
  selectedInstanceClusterId?: number | null
  onSelectInstanceCluster?: (clusterId: number | null) => void
  showInstanceTerritory?: boolean
  showInstanceOutliers?: boolean
  spaceRef: import("react").RefObject<boolean>
  onSelectUserBound: ((id: string | null) => void) | undefined
  clientToUm: (clientX: number, clientY: number) => [number, number]
  stopArrowPan: () => void
  setCanvasDrag: (next: DragState | null) => void
  ctsActive: boolean
  ctsLongestSinksActive: boolean
  ctsLongestPathSinkScale: CtsLongestPathSinkScale | null
  effectiveBlockagesRes: { active: EditableBlockage[]; deletedDef: EditableBlockage[]; modifiedCount: number; }
  selectedBlockageId: string | null
  blockageDrawKind: BlockageKind | null
  blockageDrawDraft: [number, number, number, number] | null
  blockageTransformDraft: BlockageTransformDraft | null
  selectedBlockage: EditableBlockage | null
  activeTargets: EffectiveMacroBox[]
  primaryTarget: EffectiveMacroBox
  haloResizeDraft: HaloResizeDraft | null
  cellSelectMode: boolean
  setSelectedBlockageId: (id: string | null) => void
  clearSelection: () => void
  setBlockageDrawKind: (kind: BlockageKind | null) => void
  onUserBlockagesChange: ((next: EditableBlockage[]) => void) | undefined
  userBlockages: EditableBlockage[] | undefined
  subbarHeight: number
  onCancelBoundDrawMode: (() => void) | undefined
  hasStageSubbar: boolean
  subbarRef: import("react").RefObject<HTMLDivElement | null>
  selectByFilter: (filter: "all" | "sram" | "non_sram" | "master" | "bist") => void
  scene: FloorplanScene
  hasSram: boolean
  hasNonSram: boolean
  anySelectedUnlocked: boolean
  transformSelected: (fn: (m: EffectiveMacroBox) => Partial<MacroOverride>) => void
  allSelectedLocked: boolean
  toggleLockSelected: () => void
  alignEdges: (edge: AlignEdge) => void
  stackSelected: (axis: "x" | "y") => void
  unplaceSelected: () => void
  autoPlaceMacros: () => void
  channelGapUm: string
  setChannelGapUm: import("react").Dispatch<import("react").SetStateAction<string>>
  sandboxNotice?: string | null
  onDismissSandboxNotice?: () => void
  sandboxHaloInput: string
  setSandboxHaloInput: import("react").Dispatch<import("react").SetStateAction<string>>
  applyUniformHaloToSelected: (marginUm: number) => void
  histRef: import("react").RefObject<import("./editHistory").CanvasEditHistory>
  undo: () => void
  redo: () => void
  overrides: Map<string, MacroOverride>
  onOverridesChange: (next: Map<string, MacroOverride>) => void
  snapEnabled: boolean
  setSnapEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  snapUm: number
  setSnapUm: import("react").Dispatch<import("react").SetStateAction<number>>
  hasWarnings: boolean
  proposalTitle: string
  setProposalTitle: import("react").Dispatch<import("react").SetStateAction<string>>
  savingProp: boolean
  setSavingProp: import("react").Dispatch<import("react").SetStateAction<boolean>>
  onSaveProposal: (title: string, note: string) => Promise<void>
  downloadClientExport: (format: "innovus" | "icc2" | "csv", overrideOnlyChanged?: boolean, overrideCleanSlate?: boolean) => void
  onlyChangedTcl: boolean
  onOnlyChangedTclChange: (val: boolean) => void
  cleanSlateTcl?: boolean
  onCleanSlateTclChange?: (val: boolean) => void
  onOpenAutoPlacementDock?: (tab?: 'candidates' | 'golden' | 'drc' | 'corpus') => void
  miniDrcBadge?: { errors: number; warnings: number } | null
  rulerSubMode: "measure" | "chop"
  setRulerSubMode: import("react").Dispatch<import("react").SetStateAction<"measure" | "chop">>
  setChopBox: import("react").Dispatch<import("react").SetStateAction<{ x1: number; y1: number; x2: number; y2: number; } | null>>
  setChopHover: import("react").Dispatch<import("react").SetStateAction<{ rulerId: string; x: number; y: number; t: number; } | null>>
  setRulerDraft: import("react").Dispatch<import("react").SetStateAction<{ x1: number; y1: number; x2: number; y2: number; manhattan?: "hv" | "vh"; clickMode: boolean; } | null>>
  rulerAutoChop: boolean
  setRulerAutoChop: import("react").Dispatch<import("react").SetStateAction<boolean>>
  rulerChannelsOnly: boolean
  setRulerChannelsOnly: import("react").Dispatch<import("react").SetStateAction<boolean>>
  rulers: RulerItem[]
  commitRulers: (updater: (prev: RulerItem[]) => RulerItem[]) => void
  rulerSnapOn: boolean
  setRulerSnapOn: import("react").Dispatch<import("react").SetStateAction<boolean>>
  rulerManhattan: boolean
  setRulerManhattan: import("react").Dispatch<import("react").SetStateAction<boolean>>
  hasAutoChoppedRuler: boolean
  rulerObstacles: import("../rulerGeometry").RulerObstacle[]
  makeRulerId: () => string
  rulerUndoCount: number
  undoRulers: () => void
  rulerDraft: { x1: number; y1: number; x2: number; y2: number; manhattan?: "hv" | "vh"; clickMode: boolean; } | null
  selectedModules: string[]
  onSelectModules: (next: string[]) => void
  onClickModule?: (path: string, options?: boolean | import("../paintHelpers").ClickModuleOptions) => void
  onSelectModulesDistinct?: (paths: string[]) => void
  selectedMacros: string[]
  setCellSelectMode: import("react").Dispatch<import("react").SetStateAction<boolean>>
  selectedCells: Map<string, SelectedCellItem>
  selectionTruncated: boolean
  paintedCells: Map<string, PaintedCellItem>
  paintSelectedCells: (color: string) => void
  onPaintSelectedDistinct?: () => void
  onSetSelectedFillStyle?: (style: ColorFillStyle) => void
  previewPaintSelectedCells: (color: string | null) => void
  unpaintSelectedCells: () => void
  focusSelectedCells: () => void
  clearCellSelection: () => void
  selectPaintedColorGroup: (color: string, focus?: boolean) => void
  clearPaintedColorGroup: (color: string) => void
  clearAllPaintedCells: () => void
  clearHoveredCell: () => void
  cellLabelLayout: CellLabelLayoutResult
  groupFlowOverlay: GroupFlowOverlayResult
  groupOrderByKey: Map<string, number>
  flowStepMode?: FlowStepMode
  onFlowStepChange?: (step: number) => void
  onFlowStepModeChange?: (mode: FlowStepMode) => void
  cellLegendItems: CellLegendItem[]
  draggingFlowId: string
  selectedModule: string
  selectedBistGroup: string
  stageSize: { w: number; h: number; }
  hoveredCellStore: HoveredCellStore
  hoveredNetRoute: HoveredNetRouteInfo | null
  flowDragRef: import("react").RefObject<{ kind: "pill" | "arc"; id: string; } | null>
  flowDragMovedRef: import("react").RefObject<boolean>
  currentViewStateRef: import("react").RefObject<CanvasViewState>
  startPillDrag: (e: React.MouseEvent, item: { key: string; rawAx: number; rawAy: number; px: number; py: number; pillW: number; pillH: number; }) => void
  startArcDrag: (e: React.MouseEvent, seg: { id: string; baseMx: number; baseMy: number; mx: number; my: number; }) => void
  setGroupPillOffsets: import("react").Dispatch<import("react").SetStateAction<Record<string, [number, number]>>>
  setGroupFlowArcOffsets: import("react").Dispatch<import("react").SetStateAction<Record<string, [number, number]>>>
  emitViewStateNow: (state: CanvasViewState) => void
  setHoveredBistGroup: import("react").Dispatch<import("react").SetStateAction<string>>
  setHoveredModule: import("react").Dispatch<import("react").SetStateAction<string>>
  hoveredFlowSegId: string
  openFlowUnit: (key: string) => boolean
  setHoveredFlowSegId: import("react").Dispatch<import("react").SetStateAction<string>>
  onSelectBistGroup: ((group: string) => void) | undefined
  onFocusModule: (path: string) => void
  stageRef: import("react").RefObject<HTMLDivElement | null>
  marqueeRef: import("react").RefObject<HTMLDivElement | null>
  hasCtsLegend: boolean
  onCtsViewChange: ((next: CtsViewState) => void) | undefined
  ctsDefaultRight: number
  ctsLegendZIndex: number
  ctsLegendOpen: boolean
  toggleCtsLegend: () => void
  resolvedPtPaths: ResolvedPtTimingPath[]
  visiblePtPaths: ResolvedPtTimingPath[]
  ptResolvedCount: number
  ptViolatedCount: number
  staCtrl?: FloorplanStaController
  ptDefaultRight: number
  ptLegendZIndex: number
  ptPanelOpen: boolean
  togglePtPanel: () => void
  setPtImportOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  ptShowWaypoints: boolean
  setPtShowWaypoints: import("react").Dispatch<import("react").SetStateAction<boolean>>
  fitPtPaths: (targets: ResolvedPtTimingPath[]) => void
  clearAllPtPaths: () => void
  selectedPtPathId: string
  setSelectedPtPathId: import("react").Dispatch<import("react").SetStateAction<string>>
  hiddenPtPathIds: Set<string>
  expandedPtStagesId: string
  setExpandedPtStagesId: import("react").Dispatch<import("react").SetStateAction<string>>
  setHoveredPtOnCanvas: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setHoveredPtPathId: import("react").Dispatch<import("react").SetStateAction<string>>
  togglePtPathVisibility: (id: string) => void
  removePtPath: (id: string) => void
  focusPtCoord: (xUm: number, yUm: number) => void
  moduleLayers: ModuleLayer[]
  onToggleModuleLayer: (path: string) => void
  moduleShapes: { layer: ModuleLayer; mr: import("../floorplanApi").ModuleRegionSummary; prepared: PreparedModuleRegion; contour: import("../moduleContours").ModuleContour; }[]
  colorBy: ColorBy
  bistVisualGroups: BistVisualGroup[]
  baseRightEdge: number
  modLegendZIndex: number
  modLegendOpen: boolean
  toggleModLegend: () => void
  setModLegendRightSpan: import("react").Dispatch<import("react").SetStateAction<number>>
  cellLabelMode: CellLabelMode
  setCellLabelMode: import("react").Dispatch<import("react").SetStateAction<CellLabelMode>>
  hasCustomFlowOffsets: boolean
  resetAllFlowOffsets: () => void
  hoveredModule: string
  hoveredBistGroup: string
  focusLegend: (panel: "mod" | "cts" | "pt") => void
  handleLegendInteracting: (active: boolean) => void
  routingHeatmapResult: RenderedRoutingHeatmap | null
  routingPackStore: RoutingPackStore | null
  setDensityMap: import("react").Dispatch<import("react").SetStateAction<DensityMapMode>>
  setRoutingLayerId: import("react").Dispatch<import("react").SetStateAction<number>>
  routingMinPct: number
  setRoutingMinPct: import("react").Dispatch<import("react").SetStateAction<number>>
  densityMapResult: import("../densityMap").ComputedDensityMap | null
  densityMap: DensityMapMode
  vtCellsActive?: boolean
  gpuHeatmapKind?: CellGpuHeatmapKind
  routingRenderInfo?: RoutingViewportRenderResult | null
  selectDensityMap: (next: DensityMapMode) => void
  hasKindRatioData?: boolean
  heatmapCellScope?: HeatmapCellScope
  setHeatmapCellScope?: import("react").Dispatch<import("react").SetStateAction<HeatmapCellScope>>
  hasVtData: boolean
  hasDriveData: boolean
  canPersistTargetLvt: boolean
  vtTargetDraftPct: number | null
  setVtTargetDraftPct: (next: number | null) => void
  effectiveTargetLvtPct: number | null
  vtTargetSaving: boolean
  setVtTargetSavedFlash: import("react").Dispatch<import("react").SetStateAction<boolean>>
  vtTargetSavedFlash: boolean
  vtTargetDirty: boolean
  targetLvtPct: number | null
  commitVtTarget: (nextVal: number | null) => Promise<void>
  vtFilterMode: VtFilterMode
  setVtFilterMode: import("react").Dispatch<import("react").SetStateAction<VtFilterMode>>
  vtSplitLlp: boolean
  setVtSplitLlp: (next: boolean) => void
  vtFocusClass: VtFocusClass
  setVtFocusClass: import("react").Dispatch<import("react").SetStateAction<VtFocusClass>>
  setDriveFocusBucket: import("react").Dispatch<import("react").SetStateAction<DriveFocusBucket>>
  driveMinPct: number
  setDriveMinPct: import("react").Dispatch<import("react").SetStateAction<number>>
  driveRelativeScale: boolean
  setDriveRelativeScale: import("react").Dispatch<import("react").SetStateAction<boolean>>
  driveExcludeClock: boolean
  setDriveExcludeClock: import("react").Dispatch<import("react").SetStateAction<boolean>>
  driveShowHotspots: boolean
  setDriveShowHotspots: import("react").Dispatch<import("react").SetStateAction<boolean>>
  onFocusDriveHotspot?: (hs: import("../densityMap").DriveHotspotCluster) => void
  onFocusDriveModule?: (mod: import("../densityMap").DriveModuleRanking) => void
  hoveredDrive?: import("../densityMap").DriveHoverDetail | null
  vtLegendSpec: import("../densityMap").VtLegendSpec | null
  densityDeltaResult: import("../densityMap").ComputedDensityDeltaMap | null
  onDensityDeltaChange: ((on: boolean) => void) | undefined
  netRouteMode: NetRouteOverlayMode
  setNetRouteMode: import("react").Dispatch<import("react").SetStateAction<NetRouteOverlayMode>>
  setNetRouteError: import("react").Dispatch<import("react").SetStateAction<string | null>>
  setNetRouteForceViewport: import("react").Dispatch<import("react").SetStateAction<boolean>>
  netRouteFetchedBoxRef: import("react").RefObject<[number, number, number, number] | null>
  netRouteFetchedViasRef: import("react").RefObject<boolean>
  setNetRouteEnabled: import("react").Dispatch<import("react").SetStateAction<boolean>>
  netRouteBuffer: NetRouteRenderBuffer | null
  netRouteLoading: boolean
  netRouteError: string | null
  netRouteZoomedOutForAutoLod: boolean
  netRouteLodMaxWidthUm: number
  hasRoutingPack: boolean
  routingPackSummary: RoutingPackSummary | null
  onRequestRoutingPack: (() => void) | undefined
  netRouteSearchQuery: string
  setNetRouteSearchQuery: import("react").Dispatch<import("react").SetStateAction<string>>
  netRouteSearchKind: "prefix" | "exact"
  setNetRouteSearchKind: import("react").Dispatch<import("react").SetStateAction<"prefix" | "exact">>
  runNetRouteSearch: (overrideQuery?: string, overrideKind?: "prefix" | "exact") => void
  netRouteCanRunDiff: boolean
  setNetRouteDiffTick: import("react").Dispatch<import("react").SetStateAction<number>>
  netRouteShowDiffContext: boolean
  setNetRouteShowDiffContext: import("react").Dispatch<import("react").SetStateAction<boolean>>
  netRouteLayerMask: number
  setNetRouteLayerMask: import("react").Dispatch<import("react").SetStateAction<number>>
  netRouteShowVias: boolean
  setNetRouteShowVias: import("react").Dispatch<import("react").SetStateAction<boolean>>
  netRouteOpacity: number
  setNetRouteOpacity: import("react").Dispatch<import("react").SetStateAction<number>>
  focusNetRouteBbox: (bbox: [number, number, number, number]) => void
  netRouteGpuDrawMs: number
  netRouteRendererRef: import("react").RefObject<NetRouteOverlayRenderer | null>
  focusedMatchedPinId: string | null
  focusMatchedPin: (mp: MatchedNetPin) => void
  scaleUm: number
  zoomAt: (factor: number, rx?: number, ry?: number) => void
  setView: import("react").Dispatch<import("react").SetStateAction<{ zoom: number; panX: number; panY: number; }>>
  fitLongestPaths: (targets: readonly CtsClockLongestPath[]) => void
  hoveredLongestInfo: CtsLongestPathHoverInfo | null
  popoverRef: import("react").RefObject<HTMLDivElement | null>
  hoveredSinkRec: import("../ctsPack").CtsSinkRecord | null
  sinkTipPos: { x: number; y: number; } | null
  hovered: EffectiveMacroBox | undefined
  hoveredIsAhb: boolean
  bistControllerMacroMap: Map<string, { bistGroup: string; color: string; controller: string; }>
  hoveredPin: VisiblePinEntry | undefined
  hoveredPtPath: ResolvedPtTimingPath | undefined
  pinPackRev: number
  schedulePinPackRev: () => void
  placePopover: () => void
  hoveredMacroPins: ResolvedInstancePins | null
  highlightedCell: ResolvedCellNameEntry | null
  stageLoading: boolean
  stageLoadingMode: "blocking" | "background"
  stageLoadingLabel: string
  captureContinuous: boolean
  setCaptureContinuous: import("react").Dispatch<import("react").SetStateAction<boolean>>
  onCaptureFullViewport: () => void
  onCancelCaptureTool: () => void
  captureToast: CaptureFeedbackToast | null
  onDismissCaptureToast: () => void
  onCaptureToastHoverChange: (hovered: boolean) => void
  captureFlashRect: CaptureFlashRect | null
}

export function FloorplanStageOverlays({
  cellPackStore,
  cellNamePackStore = null,
  glHibernated,
  glCanvasEpoch,
  cellGlCanvasRef,
  routingCanvasRef,
  detailCanvasRef,
  cellPaintCanvasRef,
  pmkCanvasRef,
  pmkPackSummary,
  pmkPackLoading,
  pmkView,
  onPmkViewChange,
  pinGlCanvasRef,
  pinPackStore,
  showPhysicalPins,
  netRouteEnabled,
  matchedNetPinsSummary,
  ctsGlCanvasRef,
  ctsPackStore,
  ctsView,
  netRouteGlCanvasRef,
  netRoutePackSummary,
  connectivityPackSummary,
  flylineEnabled,
  setFlylineEnabled,
  flylineMode,
  setFlylineMode,
  flylineDirection,
  setFlylineDirection,
  flylineMaxFanout,
  setFlylineMaxFanout,
  flylineBundleByModule,
  setFlylineBundleByModule,
  flylinePinnedTargets,
  toggleFlylinePinTargets,
  flylineActiveTargets,
  flylineData,
  flylineLoading,
  flylineError,
  flylineHoverIndex,
  setFlylineHoverIndex,
  flylineOverlayRef,
  schematicTraceOverlay = null,
  onOpenSchematicSplit,
  stageWidth,
  stageHeight,
  ctsLongestPaths,
  focusedLongestClockId,
  setFocusedLongestClockId,
  setHoveredLongestInfo,
  tool,
  isOffscreenCapture,
  isDarkTheme,
  vbX,
  vbY,
  vbW,
  vbH,
  k,
  px,
  screen,
  layers,
  userBounds,
  boundDrawDraft,
  boundTransformDraft,
  showUserBoundViolations,
  sandbox,
  canWrite,
  boundDrawMode,
  boundDrawFfOnly,
  selectedUserBoundId,
  boundAnalyses,
  boundStdUtils,
  stdUtilContext = null,
  utilProbes = [],
  utilProbeResults,
  selectedUtilProbeId = null,
  onSelectUtilProbe,
  onUpdateUtilProbePoints,
  onDeleteUtilProbe,
  onClearUtilProbes,
  onFocusBbox,
  onInspectInstanceFromProbe,
  utilDraftStore,
  instanceUtilResult = null,
  instanceUtilColor,
  selectedInstanceClusterId = null,
  onSelectInstanceCluster,
  showInstanceTerritory = false,
  showInstanceOutliers = false,
  spaceRef,
  onSelectUserBound,
  clientToUm,
  stopArrowPan,
  setCanvasDrag,
  ctsActive,
  ctsLongestSinksActive,
  ctsLongestPathSinkScale,
  effectiveBlockagesRes,
  selectedBlockageId,
  blockageDrawKind,
  blockageDrawDraft,
  blockageTransformDraft,
  selectedBlockage,
  activeTargets,
  primaryTarget,
  haloResizeDraft,
  cellSelectMode,
  setSelectedBlockageId,
  clearSelection,
  setBlockageDrawKind,
  onUserBlockagesChange,
  userBlockages,
  subbarHeight,
  onCancelBoundDrawMode,
  hasStageSubbar,
  subbarRef,
  selectByFilter,
  scene,
  hasSram,
  hasNonSram,
  anySelectedUnlocked,
  transformSelected,
  allSelectedLocked,
  toggleLockSelected,
  alignEdges,
  stackSelected,
  unplaceSelected,
  autoPlaceMacros,
  channelGapUm,
  setChannelGapUm,
  sandboxNotice,
  onDismissSandboxNotice,
  sandboxHaloInput,
  setSandboxHaloInput,
  applyUniformHaloToSelected,
  histRef,
  undo,
  redo,
  overrides,
  onOverridesChange,
  snapEnabled,
  setSnapEnabled,
  snapUm,
  setSnapUm,
  hasWarnings,
  proposalTitle,
  setProposalTitle,
  savingProp,
  setSavingProp,
  onSaveProposal,
  downloadClientExport,
  onlyChangedTcl,
  onOnlyChangedTclChange,
  cleanSlateTcl = false,
  onCleanSlateTclChange,
  onOpenAutoPlacementDock,
  miniDrcBadge = null,
  rulerSubMode,
  setRulerSubMode,
  setChopBox,
  setChopHover,
  setRulerDraft,
  rulerAutoChop,
  setRulerAutoChop,
  rulerChannelsOnly,
  setRulerChannelsOnly,
  rulers,
  commitRulers,
  rulerSnapOn,
  setRulerSnapOn,
  rulerManhattan,
  setRulerManhattan,
  hasAutoChoppedRuler,
  rulerObstacles,
  makeRulerId,
  rulerUndoCount,
  undoRulers,
  rulerDraft,
  selectedModules,
  onSelectModules,
  onClickModule,
  onSelectModulesDistinct,
  selectedMacros,
  setCellSelectMode,
  selectedCells,
  selectionTruncated,
  paintedCells,
  paintSelectedCells,
  onPaintSelectedDistinct,
  onSetSelectedFillStyle,
  previewPaintSelectedCells,
  unpaintSelectedCells,
  focusSelectedCells,
  clearCellSelection,
  selectPaintedColorGroup,
  clearPaintedColorGroup,
  clearAllPaintedCells,
  clearHoveredCell,
  cellLabelLayout,
  groupFlowOverlay,
  groupOrderByKey,
  flowStepMode = 'all',
  onFlowStepChange,
  onFlowStepModeChange,
  cellLegendItems,
  draggingFlowId,
  selectedModule,
  selectedBistGroup,
  stageSize,
  hoveredCellStore,
  hoveredNetRoute,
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
  hoveredFlowSegId,
  openFlowUnit,
  setHoveredFlowSegId,
  onSelectBistGroup,
  onFocusModule,
  stageRef,
  marqueeRef,
  hasCtsLegend,
  onCtsViewChange,
  ctsDefaultRight,
  ctsLegendZIndex,
  ctsLegendOpen,
  toggleCtsLegend,
  resolvedPtPaths,
  visiblePtPaths,
  ptResolvedCount,
  ptViolatedCount,
  staCtrl,
  ptDefaultRight,
  ptLegendZIndex,
  ptPanelOpen,
  togglePtPanel,
  setPtImportOpen,
  ptShowWaypoints,
  setPtShowWaypoints,
  fitPtPaths,
  clearAllPtPaths,
  selectedPtPathId,
  setSelectedPtPathId,
  hiddenPtPathIds,
  expandedPtStagesId,
  setExpandedPtStagesId,
  setHoveredPtOnCanvas,
  setHoveredPtPathId,
  togglePtPathVisibility,
  removePtPath,
  focusPtCoord,
  moduleLayers,
  onToggleModuleLayer,
  moduleShapes,
  colorBy,
  bistVisualGroups,
  baseRightEdge,
  modLegendZIndex,
  modLegendOpen,
  toggleModLegend,
  setModLegendRightSpan,
  cellLabelMode,
  setCellLabelMode,
  hasCustomFlowOffsets,
  resetAllFlowOffsets,
  hoveredModule,
  hoveredBistGroup,
  focusLegend,
  handleLegendInteracting,
  routingHeatmapResult,
  routingPackStore,
  setDensityMap,
  setRoutingLayerId,
  routingMinPct,
  setRoutingMinPct,
  densityMapResult,
  densityMap,
  vtCellsActive,
  gpuHeatmapKind = 'none',
  routingRenderInfo = null,
  selectDensityMap,
  hasKindRatioData = false,
  heatmapCellScope = 'all',
  setHeatmapCellScope,
  hasVtData,
  hasDriveData,
  canPersistTargetLvt,
  vtTargetDraftPct,
  setVtTargetDraftPct,
  effectiveTargetLvtPct,
  vtTargetSaving,
  setVtTargetSavedFlash,
  vtTargetSavedFlash,
  vtTargetDirty,
  targetLvtPct,
  commitVtTarget,
  vtFilterMode,
  setVtFilterMode,
  vtSplitLlp,
  setVtSplitLlp,
  vtFocusClass,
  setVtFocusClass,
  setDriveFocusBucket,
  driveMinPct,
  setDriveMinPct,
  driveRelativeScale,
  setDriveRelativeScale,
  driveExcludeClock,
  setDriveExcludeClock,
  driveShowHotspots,
  setDriveShowHotspots,
  onFocusDriveHotspot,
  onFocusDriveModule,
  hoveredDrive,
  vtLegendSpec,
  densityDeltaResult,
  onDensityDeltaChange,
  netRouteMode,
  setNetRouteMode,
  setNetRouteError,
  setNetRouteForceViewport,
  netRouteFetchedBoxRef,
  netRouteFetchedViasRef,
  setNetRouteEnabled,
  netRouteBuffer,
  netRouteLoading,
  netRouteError,
  netRouteZoomedOutForAutoLod,
  netRouteLodMaxWidthUm,
  hasRoutingPack,
  routingPackSummary,
  onRequestRoutingPack,
  netRouteSearchQuery,
  setNetRouteSearchQuery,
  netRouteSearchKind,
  setNetRouteSearchKind,
  runNetRouteSearch,
  netRouteCanRunDiff,
  setNetRouteDiffTick,
  netRouteShowDiffContext,
  setNetRouteShowDiffContext,
  netRouteLayerMask,
  setNetRouteLayerMask,
  netRouteShowVias,
  setNetRouteShowVias,
  netRouteOpacity,
  setNetRouteOpacity,
  focusNetRouteBbox,
  netRouteGpuDrawMs,
  netRouteRendererRef,
  focusedMatchedPinId,
  focusMatchedPin,
  scaleUm,
  zoomAt,
  setView,
  fitLongestPaths,
  hoveredLongestInfo,
  popoverRef,
  hoveredSinkRec,
  sinkTipPos,
  hovered,
  hoveredIsAhb,
  bistControllerMacroMap,
  hoveredPin,
  hoveredPtPath,
  pinPackRev,
  schedulePinPackRev,
  placePopover,
  hoveredMacroPins,
  highlightedCell,
  stageLoading,
  stageLoadingMode,
  stageLoadingLabel,
  captureContinuous,
  setCaptureContinuous,
  onCaptureFullViewport,
  onCancelCaptureTool,
  captureToast,
  onDismissCaptureToast,
  onCaptureToastHoverChange,
  captureFlashRect,
}: FloorplanStageOverlaysProps) {
  const { t } = useTranslation()
  const handleNetRouteModeChange = useCallback((nextMode: NetRouteOverlayMode) => {
    setNetRouteMode(nextMode)
    setNetRouteError(null)
    setNetRouteForceViewport(false)
    netRouteFetchedBoxRef.current = null
    netRouteFetchedViasRef.current = false
  }, [setNetRouteMode, setNetRouteError, setNetRouteForceViewport, netRouteFetchedBoxRef, netRouteFetchedViasRef])

  const handleCloseNetRoute = useCallback(() => {
    setNetRouteEnabled(false)
  }, [setNetRouteEnabled])

  const handleForceLoadNetRouteViewport = useCallback(() => {
    netRouteFetchedBoxRef.current = null
    netRouteFetchedViasRef.current = false
    setNetRouteForceViewport(true)
  }, [netRouteFetchedBoxRef, netRouteFetchedViasRef, setNetRouteForceViewport])

  const handleSwitchToRoutingHeatmap = useCallback(() => {
    setNetRouteEnabled(false)
    if (!routingPackStore && routingPackSummary) onRequestRoutingPack?.()
    setDensityMap('routing_density')
  }, [setNetRouteEnabled, routingPackStore, routingPackSummary, onRequestRoutingPack, setDensityMap])

  const handleReloadNetRouteDiff = useCallback(() => {
    setNetRouteDiffTick(t => t + 1)
  }, [setNetRouteDiffTick])

  // The schematic overlay hides its straight pin-to-pin lines once the real route of that net is on screen.
  const schematicNet = schematicTraceOverlay?.selectedNetName
  const schematicNetRouteState = !schematicNet
    || !netRouteEnabled || netRouteMode !== 'search' || netRouteSearchKind !== 'exact' || netRouteSearchQuery !== schematicNet
    ? 'none'
    : netRouteLoading ? 'loading' : (!netRouteError && (netRouteBuffer?.segCount ?? 0) > 0 ? 'shown' : 'none')

  return (
    <>
      {routingCanvasRef && routingPackStore && densityMap === 'routing_density' && !ctsActive && !densityDeltaResult && (
        <canvas ref={routingCanvasRef} className="fp-detail-canvas fp-routing-canvas" aria-hidden="true" />
      )}
      {cellPackStore ? (
          !glHibernated ? (
            <canvas key={`cell-gl-${glCanvasEpoch}`} ref={cellGlCanvasRef} className="fp-detail-canvas fp-cell-gl-canvas" aria-hidden="true" />
          ) : null
        ) : (
          <canvas key="legacy-2d" ref={detailCanvasRef} className="fp-detail-canvas" aria-hidden="true" />
        )}

        {!glHibernated && cellPackStore && (
          <canvas
            key={`cell-paint-${glCanvasEpoch}`}
            ref={cellPaintCanvasRef}
            className="fp-detail-canvas fp-cell-paint-canvas"
            aria-hidden="true"
          />
        )}
        {pmkView?.enabled && (
          <canvas ref={pmkCanvasRef} className="fp-detail-canvas fp-pmk-canvas" aria-hidden="true" />
        )}

        {!glHibernated && (
          <>
            {pinPackStore && (showPhysicalPins || netRouteEnabled) && (
              <canvas
                key={`pin-gl-${glCanvasEpoch}`}
                ref={pinGlCanvasRef}
                className="fp-detail-canvas fp-pin-gl-canvas"
                aria-hidden="true"
              />
            )}

            {ctsPackStore && (ctsView?.enabled || ctsLongestSinksActive) && (
              <canvas
                key={`cts-gl-${glCanvasEpoch}`}
                ref={ctsGlCanvasRef}
                className="fp-detail-canvas fp-cts-gl-canvas"
                aria-hidden="true"
              />
            )}

            {netRouteEnabled && netRoutePackSummary && (
              <canvas
                key={`netroute-gl-${glCanvasEpoch}`}
                ref={netRouteGlCanvasRef}
                className="fp-detail-canvas fp-netroute-gl-canvas"
                aria-hidden="true"
              />
            )}
          </>
        )}

        {flylineEnabled && connectivityPackSummary && (
          <FlylineOverlay
            enabled={flylineEnabled}
            data={flylineData}
            bundleByModule={flylineBundleByModule}
            hoverIndex={flylineHoverIndex}
            origMacros={scene.macros}
            effectiveMacros={sandbox.effectiveMacros}
            width={stageWidth}
            height={stageHeight}
            vbX={vbX}
            vbY={vbY}
            k={k}
            isDarkTheme={isDarkTheme}
            overlayRef={flylineOverlayRef}
          />
        )}

        {schematicTraceOverlay && schematicTraceOverlay.enabled && (
          <SchematicTraceOverlay
            overlay={schematicTraceOverlay}
            origMacros={scene.macros}
            effectiveMacros={sandbox.effectiveMacros}
            cellPackStore={cellPackStore}
            pinPackStore={pinPackStore}
            pinPackRev={pinPackRev}
            netRouteState={schematicNetRouteState}
            width={stageWidth}
            height={stageHeight}
            vbX={vbX}
            vbY={vbY}
            k={k}
            isDarkTheme={isDarkTheme}
          />
        )}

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
          boundStdUtils={boundStdUtils}
          isDarkTheme={isDarkTheme}
          spaceRef={spaceRef}
          onSelectUserBound={onSelectUserBound}
          clientToUm={clientToUm}
          stopArrowPan={stopArrowPan}
          setCanvasDrag={setCanvasDrag}
        />

        <UtilProbeOverlay
          stdUtilContext={stdUtilContext}
          utilProbes={utilProbes}
          utilProbeResults={utilProbeResults ?? new Map()}
          selectedUtilProbeId={selectedUtilProbeId}
          onSelectUtilProbe={id => onSelectUtilProbe?.(id)}
          onUpdateUtilProbePoints={(id, pts) => onUpdateUtilProbePoints?.(id, pts)}
          onDeleteUtilProbe={id => onDeleteUtilProbe?.(id)}
          onClearUtilProbes={() => onClearUtilProbes?.()}
          onFocusBbox={bbox => onFocusBbox?.(bbox)}
          onInspectInstanceFromProbe={onInspectInstanceFromProbe}
          utilDraftStore={utilDraftStore}
          instanceUtilResult={instanceUtilResult}
          instanceUtilColor={instanceUtilColor}
          selectedInstanceClusterId={selectedInstanceClusterId}
          onSelectInstanceCluster={onSelectInstanceCluster}
          showInstanceTerritory={showInstanceTerritory}
          showInstanceOutliers={showInstanceOutliers}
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
          spaceRef={spaceRef}
          clientToUm={clientToUm}
          stopArrowPan={stopArrowPan}
          setCanvasDrag={setCanvasDrag}
          topInset={subbarHeight}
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
            <span>{t('{{label}} 그리기 모드 — 도면에서 드래그하여 영역을 지정하세요 (Esc 취소)', { label: BLOCKAGE_KIND_META[blockageDrawKind].label })}</span>
            <div className="fp-seg is-small" role="group" aria-label={t('Blockage 종류 전환')}>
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
              <X size={12} />{t('취소')}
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
            <span>{t('{{boundDrawFfOnly}} — 도면에서 드래그하여 영역을 지정하세요 (Esc 취소)', { boundDrawFfOnly: boundDrawFfOnly ? t('Bound 그리기 모드 (FF only · FF+LAT)') : t('Bound 그리기 모드') })}</span>
            <button type="button" onClick={() => onCancelBoundDrawMode?.()}>
              <X size={12} />{t('취소')}
            </button>
          </div>
        )}

        {!isOffscreenCapture && (
          <>
        {hasStageSubbar && (
          <div ref={subbarRef} className="fp-stage-subbar">
            {tool === 'sandbox' && (
              <div className="fp-sandbox" aria-label={t('Hard Macro 배치 툴바')}>
                <div className="fp-sandbox-row">
                  <span className="fp-sb-count"><Trans t={t} i18nKey="<b>{{activeTargetCount}}</b>개 선택" values={{ activeTargetCount: activeTargets.length }} components={{ b: <b /> }} /></span>
                  <div className="fp-seg is-small" role="group" aria-label={t('빠른 선택')}>
                    <button type="button" title="Ctrl+A" onClick={() => selectByFilter('all')}>{t('전체')} <span className="fp-num">{scene.macros.length}</span></button>
                    {hasSram && <button type="button" onClick={() => selectByFilter('sram')}>SRAM</button>}
                    {hasNonSram && <button type="button" onClick={() => selectByFilter('non_sram')}>{t('SRAM 외')}</button>}
                    <button type="button" disabled={!primaryTarget} title={t('선택한 Hard Macro와 같은 Master 전체 선택')} onClick={() => selectByFilter('master')}>{t('같은 Master')}</button>
                    {scene.bist_summary.length > 0 && (
                      <button type="button" disabled={!primaryTarget?.bist_group} title={t('선택한 Hard Macro와 같은 BIST 그룹 전체 선택')} onClick={() => selectByFilter('bist')}>{t('같은 BIST')}</button>
                    )}
                  </div>
                  <IconButton label={t('선택 해제 (Esc)')} disabled={!activeTargets.length} onClick={clearSelection}><X size={15} /></IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className="fp-sb-label">{t('방향')}</span>
                  <IconButton label={t('좌우 미러링 (MY)')} disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: flipOrientX(m.orient) }))}><FlipHorizontal2 size={15} /></IconButton>
                  <IconButton label={t('상하 미러링 (MX)')} disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: flipOrientY(m.orient) }))}><FlipVertical2 size={15} /></IconButton>
                  <IconButton label={t('시계 방향 90° 회전 (R)')} disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: rotateOrientCw90(m.orient) }))}><RotateCw size={15} /></IconButton>
                  <IconButton label={t('반시계 방향 90° 회전 (Shift+R)')} disabled={!canWrite || !anySelectedUnlocked} onClick={() => transformSelected(m => ({ orient: rotateOrient90(m.orient) }))}><RotateCcw size={15} /></IconButton>
                  <IconButton label={allSelectedLocked ? t('잠금 해제') : t('위치 잠금 (정렬·배열 기준점)')} pressed={allSelectedLocked} disabled={!canWrite || !activeTargets.length} onClick={toggleLockSelected}>
                    {allSelectedLocked ? <Unlock size={15} /> : <Lock size={15} />}
                  </IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className="fp-sb-label">{t('정렬')}</span>
                  <IconButton label={t('왼쪽 맞춤')} disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('left')}><AlignStartVertical size={15} /></IconButton>
                  <IconButton label={t('가로 가운데 맞춤')} disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('hcenter')}><AlignCenterVertical size={15} /></IconButton>
                  <IconButton label={t('오른쪽 맞춤')} disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('right')}><AlignEndVertical size={15} /></IconButton>
                  <IconButton label={t('위쪽 맞춤')} disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('top')}><AlignStartHorizontal size={15} /></IconButton>
                  <IconButton label={t('세로 가운데 맞춤')} disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('vcenter')}><AlignCenterHorizontal size={15} /></IconButton>
                  <IconButton label={t('아래쪽 맞춤')} disabled={!canWrite || activeTargets.length < 2} onClick={() => alignEdges('bottom')}><AlignEndHorizontal size={15} /></IconButton>
                  <IconButton label={t('가로 배열 (채널 간격)')} disabled={!canWrite || activeTargets.length < 2} onClick={() => stackSelected('x')}><AlignHorizontalDistributeStart size={15} /></IconButton>
                  <IconButton label={t('세로 배열 (채널 간격)')} disabled={!canWrite || activeTargets.length < 2} onClick={() => stackSelected('y')}><AlignVerticalDistributeStart size={15} /></IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <button
                    type="button"
                    className="fp-sb-mini-btn"
                    disabled={!canWrite || !scene.macros.length}
                    title={activeTargets.length > 0 ? t('선택한 매크로를 블록 윤곽선 아래로 Unplace 정리합니다') : t('잠금되지 않은 전체 매크로를 블록 윤곽선 아래로 Unplace 정리합니다')}
                    onClick={unplaceSelected}
                  >
                    <ArrowDownToLine size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 3 }} />
                    Unplace
                  </button>
                  <button
                    type="button"
                    className="fp-sb-mini-btn"
                    disabled={!canWrite || !scene.macros.length}
                    title={(sandbox.unplacedCount ?? 0) > 0 ? t('미배치(Unplaced) 매크로를 외곽에 DRC=0으로 자동 배치합니다') : t('잠금되지 않은 매크로를 4변 외곽에 DRC=0으로 자동 배치합니다')}
                    onClick={autoPlaceMacros}
                  >
                    <LayoutGrid size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 3 }} />
                    {t('자동 배치')}
                  </button>
                  <label className="fp-field" title={t('배열 시 Hard Macro 사이 채널 간격')}>
                    <span>{t('채널')}</span>
                    <input type="number" min={0} max={500} value={channelGapUm} onChange={e => setChannelGapUm(e.target.value)} />
                    <em>µm</em>
                  </label>
                  {canWrite && (
                    <>
                      <i className="fp-divider" aria-hidden="true" />
                      <label className="fp-field" title={t('선택된 Hard Macro에 일괄 적용할 Halo 마진 (µm)')}>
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
                        title={t('선택한 Hard Macro에 Halo 일괄 적용')}
                        onClick={() => applyUniformHaloToSelected(Number(sandboxHaloInput) || 0)}
                      >
                        {t('적용')}
                      </button>
                      <IconButton
                        label={t('선택한 Hard Macro Halo 삭제 (0 µm)')}
                        disabled={!activeTargets.length}
                        onClick={() => applyUniformHaloToSelected(0)}
                      >
                        <Trash2 size={14} />
                      </IconButton>
                    </>
                  )}
                </div>

                <div className="fp-sandbox-row is-foot">
                  <IconButton label={t('실행 취소 ({{shortcutLabel}})', { shortcutLabel: shortcutLabel('mod+Z') })} disabled={!canWrite || !histRef.current.undo.length} onClick={undo}><Undo2 size={15} /></IconButton>
                  <IconButton label={t('다시 실행 ({{shortcutLabel}})', { shortcutLabel: shortcutLabel('mod+shift+Z') })} disabled={!canWrite || !histRef.current.redo.length} onClick={redo}><Redo2 size={15} /></IconButton>
                  <IconButton label={t('전체 초기화')} disabled={!overrides.size} onClick={() => onOverridesChange(new Map())}><RotateCcw size={14} /></IconButton>
                  <i className="fp-divider" aria-hidden="true" />
                  <IconButton label={t('자석 스냅 {{snapEnabled}} — 다른 Hard Macro의 Halo 경계·모서리·중심, Die 경계에 붙음 (드래그 중 Alt로 일시 해제)', { snapEnabled: snapEnabled ? t('켜짐') : t('꺼짐') })} pressed={snapEnabled} onClick={() => setSnapEnabled(v => !v)}><Magnet size={15} /></IconButton>
                  <label className="fp-field is-tight">
                    <span>{t('그리드')}</span>
                    <select value={snapUm} onChange={e => setSnapUm(Number(e.target.value))}>
                      <option value={0}>{t('자유')}</option>
                      <option value={1}>1 µm</option>
                      <option value={5}>5 µm</option>
                      <option value={10}>10 µm</option>
                    </select>
                  </label>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className={`fp-sb-status${hasWarnings ? ' is-warn' : ''}`}>
                    <i aria-hidden="true" />
                    {hasWarnings ? t('경계 이탈 {{outOfBoundCount}} · 충돌 {{overlappingCount}}', { outOfBoundCount: sandbox.outOfBounds.size, overlappingCount: sandbox.overlapping.size }) : t('충돌 없음')}
                  </span>
                  <span className="fp-sb-meta">
                    {t('변경')} <b>{sandbox.changedCount}</b>
                    {(sandbox.unplacedCount ?? 0) > 0 ? <> {t('· 미배치')} <b>{sandbox.unplacedCount}</b></> : null}
                    {t('{{value}}잠금', { value: ' · ' })} <b>{sandbox.lockedCount}</b>
                  </span>
                  <Toast tone="error" message={sandboxNotice} onDismiss={() => onDismissSandboxNotice?.()} />
                  <span className="fp-push-right" />
                  {canWrite && (
                    <>
                      <input
                        type="text"
                        className="fp-proposal-input"
                        placeholder={t('제안안 이름')}
                        value={proposalTitle}
                        onChange={e => setProposalTitle(e.target.value)}
                      />
                      <Button
                        size="sm"
                        disabled={savingProp || !sandbox.changedCount}
                        onClick={async () => {
                          setSavingProp(true)
                          try {
                            await onSaveProposal(proposalTitle.trim() || t('Hard Macro 배치안 ({{value}})', { value: new Date().toLocaleTimeString(i18n.language) }), '')
                            setProposalTitle('')
                          } finally {
                            setSavingProp(false)
                          }
                        }}
                      >
                        <Save size={13} />{t('제안안 저장')}
                      </Button>
                      <i className="fp-divider" aria-hidden="true" />
                    </>
                  )}
                  <span className="fp-sb-label" title={t('Tcl/CSV 내보내기')}><Download size={14} aria-hidden="true" /></span>
                  <div className="fp-seg is-small" role="group" aria-label={t('내보내기 형식')}>
                    <button type="button" title={t('Innovus Tcl 내려받기')} onClick={() => downloadClientExport('innovus')}>Innovus</button>
                    <button type="button" title={t('ICC2 Tcl 내려받기')} onClick={() => downloadClientExport('icc2')}>ICC2</button>
                    <button type="button" title={t('CSV 내려받기')} onClick={() => downloadClientExport('csv')}>CSV</button>
                  </div>
                  <label className="fp-check" title={t('위치·방향·Halo가 수정된 Hard Macro만 Tcl/CSV로 내보냅니다')}>
                    <input type="checkbox" checked={onlyChangedTcl} onChange={e => onOnlyChangedTclChange(e.target.checked)} />
                    <span>{t('변경분만')}</span>
                  </label>
                  {onCleanSlateTclChange && (
                    <label className="fp-check" title={t('기존 표준 셀 배치를 해제(unplace)하고 place_design부터 재시작하는 Clean-Slate Tcl 시퀀스 포함')}>
                      <input type="checkbox" checked={cleanSlateTcl} onChange={e => onCleanSlateTclChange(e.target.checked)} />
                      <span>Clean-Slate</span>
                    </label>
                  )}
                  {onOpenAutoPlacementDock && (
                    <>
                      <i className="fp-divider" aria-hidden="true" />
                      <Button
                        size="sm"
                        variant="outline"
                        title={t('다중 후보안 자동 배치 · 브라우저 간이 DRC · 확정 코퍼스 패널 열기')}
                        onClick={() => onOpenAutoPlacementDock('candidates')}
                      >
                        <Sparkles size={13} />
                        {t('자동 배치 · DRC{{errors}}', { errors: miniDrcBadge ? ` (${miniDrcBadge.errors}/${miniDrcBadge.warnings})` : '' })}
                      </Button>
                    </>
                  )}
                </div>
              </div>
            )}

            {tool === 'ruler' && (
              <div className="fp-sandbox fp-ruler-bar" aria-label={t('자 · Chop 측정 도구바')}>
                <div className="fp-sandbox-row">
                  <div className="fp-seg is-small" role="group" aria-label={t('자 동작 모드')}>
                    <button
                      type="button"
                      aria-pressed={rulerSubMode === 'measure'}
                      title={t('드래그하거나 시작·끝점을 클릭해 거리를 측정합니다 (빈 공간 더블클릭: 양쪽 경계까지 자동 측정)')}
                      onClick={() => { setRulerSubMode('measure'); setChopBox(null); setChopHover(null) }}
                    >
                      <Ruler size={13} aria-hidden="true" />{t('측정')}
                    </button>
                    <button
                      type="button"
                      aria-pressed={rulerSubMode === 'chop'}
                      title={t('Chop 자르기 (단축키 C) — 자 위 클릭: 2개로 분할 / 드래그 영역: 해당 구간 잘라내기')}
                      onClick={() => { setRulerSubMode('chop'); setRulerDraft(null) }}
                    >
                      <Scissors size={13} aria-hidden="true" />{t('Chop 자르기')}
                    </button>
                  </div>

                  <i className="fp-divider" aria-hidden="true" />

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerAutoChop ? ' is-on' : ''}`}
                    aria-pressed={rulerAutoChop}
                    title={t('Hard Macro·다각형 매크로·Blockage·Die 경계를 지날 때 구간별로 자동 분할(Chop)해 각 채널 간격과 매크로 폭을 표시합니다')}
                    onClick={() => setRulerAutoChop(v => !v)}
                  >
                    <Scissors size={12} aria-hidden="true" />{t('경계 자동 Chop')}
                  </button>

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerChannelsOnly ? ' is-on' : ''}`}
                    aria-pressed={rulerChannelsOnly}
                    disabled={!rulerAutoChop}
                    title={t('자동 Chop 시 매크로·Blockage 내부 구간을 잘라내고 빈 채널 간격만 표시합니다')}
                    onClick={() => {
                      const nextVal = !rulerChannelsOnly
                      setRulerChannelsOnly(nextVal)
                      if (rulers.some(r => r.autoChop)) {
                        commitRulers(prev => prev.map(r => (r.autoChop ? { ...r, channelsOnly: nextVal } : r)))
                      }
                    }}
                  >
                    {t('채널만 표시')}
                  </button>

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerSnapOn ? ' is-on' : ''}`}
                    aria-pressed={rulerSnapOn}
                    title={t('Hard Macro 모서리·변·Halo·Blockage·Die 경계와, 확대했을 때 표준 셀 외곽·(물리 핀 레이어 ON 시) 물리 핀에 자동 스냅합니다 (Alt 키로 일시 해제)')}
                    onClick={() => setRulerSnapOn(v => !v)}
                  >
                    <Magnet size={12} aria-hidden="true" />{t('경계 스냅')}
                  </button>

                  <button
                    type="button"
                    className={`fp-ruler-chip${rulerManhattan ? ' is-on' : ''}`}
                    aria-pressed={rulerManhattan}
                    title={t('가로·세로 L자 맨하탄 거리 측정 모드 (기본은 자유 대각선 · Shift+드래그로 즉시 전환)')}
                    onClick={() => setRulerManhattan(v => !v)}
                  >
                    <StableLabel reserve={t('자유 (Shift: 맨하탄)')}>{rulerManhattan ? t('맨하탄 L자') : t('자유 (Shift: 맨하탄)')}</StableLabel>
                  </button>

                  <i className="fp-divider" aria-hidden="true" />

                  <button
                    type="button"
                    className="fp-ruler-action-btn"
                    disabled={!hasAutoChoppedRuler}
                    title={t('자동 Chop되거나 L자로 펼쳐진 구간을 개별 자(Ruler)로 분리 확정해 개별 삭제·재분할할 수 있게 합니다')}
                    onClick={() => {
                      commitRulers(prev => prev.flatMap(r => (r.autoChop || r.manhattan ? explodeRulerSegments(r, rulerObstacles, makeRulerId) : [r])))
                    }}
                  >
                    <SplitSquareHorizontal size={13} aria-hidden="true" />{t('구간 개별화')}
                  </button>

                  <span className="fp-sb-count"><Trans t={t} i18nKey="측정 <b>{{rulerCount}}</b>개" values={{ rulerCount: rulers.length }} components={{ b: <b /> }} /></span>
                  <IconButton label={t('자 실행 취소 ({{shortcutLabel}})', { shortcutLabel: shortcutLabel('mod+Z') })} disabled={rulerUndoCount === 0} onClick={undoRulers}><Undo2 size={14} /></IconButton>
                  <button
                    type="button"
                    className="fp-ruler-action-btn is-danger"
                    disabled={rulers.length === 0 && !rulerDraft}
                    title={t('모든 자 지우기 (Shift+K)')}
                    onClick={() => {
                      if (rulers.length) commitRulers(() => [])
                      setRulerDraft(null)
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />{t('모두 지우기')}
                  </button>
                </div>
              </div>
            )}

            {tool === 'util' && (
              <div className="fp-sandbox fp-ruler-bar fp-util-bar" aria-label={t('영역 STD Utilization 측정 도구바')}>
                <div className="fp-sandbox-row">
                  <span className="fp-util-bar-hint">
                    {t('드래그로 사각형 생성 · 변 우클릭: 꼭짓점 추가 / L자 깎기 · 꼭짓점 우클릭: 제거')}
                  </span>
                  <i className="fp-divider" aria-hidden="true" />
                  <span className="fp-sb-count"><Trans t={t} i18nKey="영역 <b>{{utilProbeCount}}</b>개" values={{ utilProbeCount: utilProbes.length }} components={{ b: <b /> }} /></span>
                  <button
                    type="button"
                    className="fp-ruler-action-btn is-danger"
                    disabled={utilProbes.length === 0}
                    title={t('모든 측정 영역 지우기 (Shift+U)')}
                    onClick={() => onClearUtilProbes?.()}
                  >
                    <Trash2 size={12} aria-hidden="true" />{t('모두 지우기')}
                  </button>
                </div>
              </div>
            )}

            {tool === 'capture' && (
              <div className="fp-sandbox fp-ruler-bar fp-capture-bar" aria-label={t('영역 캡처 도구바')}>
                <div className="fp-sandbox-row">
                  <span className="fp-util-bar-hint">
                    <Camera size={13} aria-hidden="true" />
                    {t('사각형을 드래그하면 해당 영역이 PNG 이미지로 클립보드에 자동 복사됩니다')}
                  </span>
                  <i className="fp-divider" aria-hidden="true" />
                  <button
                    type="button"
                    className="fp-ruler-action-btn"
                    title={t('현재 보이는 도면 화면 전체를 클립보드로 복사 (Shift+S)')}
                    onClick={onCaptureFullViewport}
                  >
                    <Scan size={12} aria-hidden="true" />{t('현재 화면 전체 복사')}
                  </button>
                  <button
                    type="button"
                    className={`fp-ruler-chip${captureContinuous ? ' is-on' : ''}`}
                    aria-pressed={captureContinuous}
                    title={t('켜두면 캡처 후에도 캡처 모드를 유지해 여러 영역을 연속으로 복사할 수 있습니다')}
                    onClick={() => setCaptureContinuous(v => !v)}
                  >
                    {t('연속 캡처')}
                  </button>
                  <button
                    type="button"
                    className="fp-ruler-action-btn"
                    title={t('캡처 모드 종료 (Esc)')}
                    onClick={onCancelCaptureTool}
                  >
                    <X size={12} aria-hidden="true" />{t('취소')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {!isOffscreenCapture && tool === 'inspect' && !ctsActive && !boundDrawMode && !blockageDrawKind && !selectedBlockage && (cellPackStore || scene.module_regions.length > 0 || scene.macros.length > 0) && (
          <CellSelectionBar
            cellPackStore={cellPackStore}
            cellNamePackStore={cellNamePackStore}
            moduleRegions={scene.module_regions}
            moduleLayers={moduleLayers}
            selectedModules={selectedModules}
            onSelectModules={onSelectModules}
            onClickModule={onClickModule}
            onSelectModulesDistinct={onSelectModulesDistinct}
            selectedMacros={selectedMacros}
            cellSelectMode={cellSelectMode}
            onToggleCellSelectMode={() => setCellSelectMode(v => !v)}
            selectedCells={selectedCells}
            selectionTruncated={selectionTruncated}
            paintedCells={paintedCells}
            onPaintSelected={paintSelectedCells}
            onPaintSelectedDistinct={onPaintSelectedDistinct}
            onSetSelectedFillStyle={onSetSelectedFillStyle}
            onPreviewPaintSelected={previewPaintSelectedCells}
            onUnpaintSelected={unpaintSelectedCells}
            onFocusSelected={focusSelectedCells}
            onClearSelection={clearCellSelection}
            onSelectPaintedColor={selectPaintedColorGroup}
            onClearPaintedColor={clearPaintedColorGroup}
            onClearAllPainted={clearAllPaintedCells}
            onMouseEnterBar={clearHoveredCell}
            topOffset={subbarHeight}
          />
        )}

        <CellPillOverlay
          openFlowUnit={openFlowUnit}
          hoveredFlowSegId={hoveredFlowSegId}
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
          hoveredCellStore={hoveredCellStore}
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
          onSelectFlowStep={onFlowStepChange ? (stepIdx => {
            if (flowStepMode === 'all') onFlowStepModeChange?.('step')
            onFlowStepChange(stepIdx)
          }) : undefined}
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
          staCtrl={staCtrl}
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
          selectedModules={selectedModules}
          onSelectModules={onSelectModules}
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
          vtCellsActive={vtCellsActive}
          gpuHeatmapKind={gpuHeatmapKind}
          routingRenderInfo={routingRenderInfo}
          selectDensityMap={selectDensityMap}
          hasKindRatioData={hasKindRatioData}
          heatmapCellScope={heatmapCellScope}
          setHeatmapCellScope={setHeatmapCellScope}
          hasCellScopeSplit={Boolean(cellPackStore?.hasCellKinds || cellPackStore?.hasKindRaster)}
          hasClockScopeSplit={Boolean(cellPackStore?.hasCellAttrs || cellPackStore?.hasKindRaster)}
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
          setDriveFocusBucket={setDriveFocusBucket}
          driveMinPct={driveMinPct}
          setDriveMinPct={setDriveMinPct}
          driveRelativeScale={driveRelativeScale}
          setDriveRelativeScale={setDriveRelativeScale}
          driveExcludeClock={driveExcludeClock}
          setDriveExcludeClock={setDriveExcludeClock}
          driveShowHotspots={driveShowHotspots}
          setDriveShowHotspots={setDriveShowHotspots}
          onFocusDriveHotspot={onFocusDriveHotspot}
          onFocusDriveModule={onFocusDriveModule}
          vtLegendSpec={vtLegendSpec}
          densityDeltaResult={densityDeltaResult}
          onDensityDeltaChange={onDensityDeltaChange}
        />

        {flylineEnabled && connectivityPackSummary && (
          <FlylineControlPanel
            summary={connectivityPackSummary}
            mode={flylineMode}
            onModeChange={setFlylineMode}
            direction={flylineDirection}
            onDirectionChange={setFlylineDirection}
            maxFanout={flylineMaxFanout}
            onMaxFanoutChange={setFlylineMaxFanout}
            bundleByModule={flylineBundleByModule}
            onBundleByModuleChange={setFlylineBundleByModule}
            pinnedTargets={flylinePinnedTargets}
            onTogglePinTargets={toggleFlylinePinTargets}
            activeTargets={flylineActiveTargets}
            data={flylineData}
            loading={flylineLoading}
            error={flylineError}
            hoverIndex={flylineHoverIndex}
            onHoverIndexChange={setFlylineHoverIndex}
            onOpenSchematicSplit={onOpenSchematicSplit}
            onClose={() => setFlylineEnabled(false)}
          />
        )}

        {netRouteEnabled && netRoutePackSummary && (
          <NetRouteOverlayPanel
            summary={netRoutePackSummary}
            mode={netRouteMode}
            onModeChange={handleNetRouteModeChange}
            onClose={handleCloseNetRoute}
            buffer={netRouteBuffer}
            loading={netRouteLoading}
            error={netRouteError}
            zoomedOutForAutoLod={netRouteZoomedOutForAutoLod}
            viewportWidthUm={Math.round(vbW)}
            viewportHeightUm={Math.round(vbH)}
            lodMaxWidthUm={netRouteLodMaxWidthUm}
            onForceLoadViewport={handleForceLoadNetRouteViewport}
            hasRoutingPack={hasRoutingPack}
            onSwitchToRoutingHeatmap={handleSwitchToRoutingHeatmap}
            searchQuery={netRouteSearchQuery}
            onSearchQueryChange={setNetRouteSearchQuery}
            searchKind={netRouteSearchKind}
            onSearchKindChange={setNetRouteSearchKind}
            onRunSearch={runNetRouteSearch}
            canRunDiff={netRouteCanRunDiff}
            onReloadDiff={handleReloadNetRouteDiff}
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

        <div className="fp-zoom-stack" role="group" aria-label={t('확대/축소')}>
          <button type="button" title={t('확대')} aria-label={t('확대')} onClick={() => zoomAt(1.4)}><Plus size={15} /></button>
          <button type="button" title={t('축소')} aria-label={t('축소')} onClick={() => zoomAt(1 / 1.4)}><Minus size={15} /></button>
          <button type="button" title={t('화면 맞춤')} aria-label={t('화면 맞춤')} onClick={() => setView({ zoom: 1, panX: 0, panY: 0 })}><Scan size={14} /></button>
        </div>

        {ctsLongestPaths.length > 0 && ctsView && onCtsViewChange && (
          <CtsLongestPathBar
            paths={ctsLongestPaths}
            showGenPoints={ctsView.showLongestPathGenPoints !== false}
            showPathSinks={ctsView.showLongestPathSinks !== false}
            sinkScale={ctsLongestSinksActive ? ctsLongestPathSinkScale : null}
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
                ...(!ctsView.enabled && ctsView.selectedSinkIdx !== null ? { selectedSinkIdx: null } : {}),
              })
            }}
            onToggleGenPoints={() => onCtsViewChange({
              ...ctsView,
              showLongestPathGenPoints: ctsView.showLongestPathGenPoints === false,
            })}
            onTogglePathSinks={() => {
              const nextShow = ctsView.showLongestPathSinks === false
              onCtsViewChange({
                ...ctsView,
                showLongestPathSinks: nextShow,
                ...(!nextShow && !ctsView.enabled && ctsView.selectedSinkIdx !== null ? { selectedSinkIdx: null } : {}),
              })
            }}
            onFitAll={() => fitLongestPaths(ctsLongestPaths)}
            onClearAll={() => {
              setFocusedLongestClockId(null)
              onCtsViewChange({
                ...ctsView,
                longestPathClockIds: [],
                longestPathClockNames: [],
                ...(!ctsView.enabled && ctsView.selectedSinkIdx !== null ? { selectedSinkIdx: null } : {}),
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
                    {gp.rootPin && <div><span>{t('생성 핀')}</span><code>{gp.rootPin}</code></div>}
                    {gp.parentClockName && <div><span>{t('상위 Clock')}</span><b>{gp.parentClockName}</b></div>}
                    <div><span>{t('역할 · Depth')}</span><b>{gp.roleLabel} · L{gp.depth}</b></div>
                    {gp.arrivalPs !== null && <div><span>Arrival</span><b>{gp.arrivalPs.toFixed(1)} ps</b></div>}
                    <div><span>{t('좌표')}</span><code>({gp.xUm.toFixed(1)}, {gp.yUm.toFixed(1)}) µm</code></div>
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
                      <span>{t('Routing 길이')}</span>
                      <b>
                        {lp.totalManhattanUm.toLocaleString()} µm
                        {lp.actualRouteHopCount > 0 ? ` ${t('· 실배선 {{actualRouteHopCount}}/{{hopCount}}', { actualRouteHopCount: lp.actualRouteHopCount, hopCount: lp.hops.length })}` : ` ${t('· 직교 배선')}`}
                      </b>
                    </div>
                    <div>
                      <span>Generated Point</span>
                      <b>{lp.generatedPoints.length > 0 ? lp.generatedPoints.map(g => g.clockName).join(', ') : t('없음 (Master)')}</b>
                    </div>
                  </div>
                </>
              )}
            </div>
          )
        })()}

        {!isOffscreenCapture && pmkView?.enabled && pmkPackSummary && (() => {
          const presentKinds = PMK_KIND_ORDER.filter(knd => (pmkPackSummary.type_counts?.[knd] ?? 0) > 0)
          const activeSet = new Set<PmkKind>(pmkView.types.length > 0 ? pmkView.types : presentKinds)
          const toggleKind = (kind: PmkKind) => {
            if (!onPmkViewChange) return
            if (pmkView.types.length === 0) {
              // All currently active -> focus solely on clicked kind
              onPmkViewChange({ ...pmkView, types: [kind] })
              return
            }
            const next = pmkView.types.includes(kind)
              ? pmkView.types.filter(t => t !== kind)
              : [...pmkView.types, kind]
            onPmkViewChange({
              ...pmkView,
              types: next.length === 0 || next.length >= presentKinds.length ? [] : next,
            })
          }
          return (
            <div
              className="fp-pmk-hud"
              role="region"
              aria-label={t('PMK Low-Power 오버레이 범례')}
              style={{
                position: 'absolute',
                left: 12,
                bottom: 42,
                zIndex: 18,
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
                padding: '6px 10px',
                borderRadius: 8,
                background: isDarkTheme ? 'rgba(15, 23, 42, 0.9)' : 'rgba(255, 255, 255, 0.94)',
                border: isDarkTheme ? '1px solid rgba(148, 163, 184, 0.28)' : '1px solid rgba(15, 23, 42, 0.14)',
                boxShadow: '0 4px 14px rgba(15, 23, 42, 0.18)',
                fontSize: 11,
                maxWidth: 'calc(100% - 24px)',
              }}
            >
              <strong style={{ fontWeight: 700, marginRight: 2 }}>
                PMK ({pmkPackSummary.cell_count.toLocaleString()})
              </strong>
              {pmkPackLoading && <span style={{ opacity: 0.7 }}>{t('로딩 중…')}</span>}
              {presentKinds.map(kind => {
                const meta = PMK_KIND_META[kind]
                const cnt = pmkPackSummary.type_counts?.[kind] ?? 0
                const on = activeSet.has(kind)
                return (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => toggleKind(kind)}
                    title={t('{{label}} ({{count}}개) — 클릭해 필터 전환', { label: meta.label, count: cnt.toLocaleString() })}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '2px 7px',
                      borderRadius: 999,
                      border: `1px solid ${on ? meta.color : 'rgba(148,163,184,0.35)'}`,
                      background: on ? `${meta.color}22` : 'transparent',
                      opacity: on ? 1 : 0.45,
                      cursor: 'pointer',
                      fontSize: 11,
                      color: 'inherit',
                    }}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 2,
                        background: meta.color,
                        display: 'inline-block',
                      }}
                    />
                    <span>{meta.shortLabel}</span>
                    <b>{cnt.toLocaleString()}</b>
                  </button>
                )
              })}
              {pmkView.types.length > 0 && onPmkViewChange && (
                <button
                  type="button"
                  className="fp-link-btn"
                  onClick={() => onPmkViewChange({ ...pmkView, types: [] })}
                  style={{ fontSize: 11 }}
                >
                  {t('전체')}
                </button>
              )}
              {onPmkViewChange && (
                <button
                  type="button"
                  onClick={() => onPmkViewChange({ ...pmkView, enabled: false })}
                  aria-label={t('PMK 오버레이 닫기')}
                  style={{
                    marginLeft: 2,
                    border: 'none',
                    background: 'transparent',
                    cursor: 'pointer',
                    color: 'inherit',
                    opacity: 0.7,
                    fontSize: 13,
                    lineHeight: 1,
                    padding: '0 2px',
                  }}
                >
                  ×
                </button>
              )}
            </div>
          )
        })()}

        <CanvasHoverPopover
          popoverRef={popoverRef}
          stageSize={stageSize}
          isDarkTheme={isDarkTheme}
          ctsActive={ctsActive}
          ctsLongestSinksActive={ctsLongestSinksActive}
          ctsPackStore={ctsPackStore}
          ctsView={ctsView}
          hoveredSinkRec={hoveredSinkRec}
          sinkTipPos={sinkTipPos}
          hovered={hovered}
          hoveredIsAhb={hoveredIsAhb}
          bistControllerMacroMap={bistControllerMacroMap}
          hoveredPin={hoveredPin}
          hoveredPtPath={hoveredPtPath}
          hoveredCellStore={hoveredCellStore}
          pinPackStore={pinPackStore}
          pinPackRev={pinPackRev}
          schedulePinPackRev={schedulePinPackRev}
          selectedCells={selectedCells}
          paintedCells={paintedCells}
          placePopover={placePopover}
          hoveredMacroPins={hoveredMacroPins}
          highlightedCell={highlightedCell}
          cellSelectMode={cellSelectMode}
          canSelectCell={Boolean(cellPackStore)}
          hoveredDrive={hoveredDrive}
          hoveredNetRoute={hoveredNetRoute}
        />

        {captureFlashRect && (
          <div
            key={captureFlashRect.key}
            className="fp-capture-flash"
            style={{
              left: `${captureFlashRect.x}px`,
              top: `${captureFlashRect.y}px`,
              width: `${captureFlashRect.w}px`,
              height: `${captureFlashRect.h}px`,
            }}
            aria-hidden="true"
          />
        )}

        {captureToast && (
          <div
            key={captureToast.id}
            className={`fp-capture-toast is-${captureToast.status}`}
            role="status"
            aria-live="polite"
            onMouseEnter={() => onCaptureToastHoverChange(true)}
            onMouseLeave={() => onCaptureToastHoverChange(false)}
          >
            {captureToast.snapshot && (
              <div className="fp-capture-toast-thumb">
                <img src={captureToast.snapshot.data_url} alt={t('캡처된 도면 영역 미리보기')} />
              </div>
            )}
            <div className="fp-capture-toast-body">
              <div className="fp-capture-toast-title">
                {captureToast.status === 'copied' ? (
                  <ClipboardCheck size={15} className="fp-capture-toast-ico" aria-hidden="true" />
                ) : (
                  <AlertCircle size={15} className="fp-capture-toast-ico" aria-hidden="true" />
                )}
                <span>{captureToast.title}</span>
              </div>
              {captureToast.detail && (
                <div className="fp-capture-toast-detail">{captureToast.detail}</div>
              )}
            </div>
            <div className="fp-capture-toast-actions">
              {captureToast.snapshot && (
                <button
                  type="button"
                  className="fp-capture-toast-btn"
                  title={t('캡처된 이미지를 PNG 파일로 저장')}
                  onClick={() => downloadCapturedSnapshot(captureToast.snapshot!)}
                >
                  <Download size={13} aria-hidden="true" />
                  <span>{t('PNG 저장')}</span>
                </button>
              )}
              <button
                type="button"
                className="fp-capture-toast-close"
                aria-label={t('알림 닫기')}
                title={t('닫기')}
                onClick={onDismissCaptureToast}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {stageLoading && (
          <div
            className={stageLoadingMode === 'blocking' ? 'fp-stage-loading-overlay' : 'fp-stage-loading-toast'}
            style={stageLoadingMode !== 'blocking' && subbarHeight > 0 ? { top: 12 + subbarHeight } : undefined}
            role="status"
            aria-live="polite"
          >
            <div className="fp-stage-loading-chip">
              <LoaderCircle size={stageLoadingMode === 'blocking' ? 18 : 14} className="spin" aria-hidden="true" />
              <span>{stageLoadingLabel || t('Floorplan DB 불러오는 중…')}</span>
            </div>
          </div>
        )}
          </>
        )}
    </>
  )
}
