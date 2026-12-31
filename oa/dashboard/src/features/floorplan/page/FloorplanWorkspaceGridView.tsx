import { type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { DropdownMenu } from 'radix-ui'
import { ArrowLeftRight, ChevronDown, Columns2, GitBranch, Link2, LoaderCircle, Maximize2, Minimize2, Rows2, Scan, Terminal, Unlink2, X } from 'lucide-react'
import { FloorplanCanvas, type CanvasCameraSnapshot, type CanvasHandle, type CanvasTool, type CanvasViewState, type StageContextMenuTarget, type ViewerTabItem } from '../FloorplanCanvas'
import type { FloorplanStaScope } from '../canvas/useFloorplanStaDb'
import { FloatingLegendPanel } from '../FloatingLegendPanel'
import { FloorplanAiCommandBar } from '../FloorplanAiCommandBar'
import type { FloorplanCommandHost } from '../floorplanCommandEngine'
import { FloorplanInspector, type InspectorTab } from '../FloorplanInspector'
import { SecondarySplitPane, SplitDividerHandle, SplitPaneHeader, type PaneDbSource, type PrimaryCtsLink, type SecondaryPaneController, type SplitPaneInspectorBinding, type SplitPaneViewMode } from '../FloorplanSplitPane'
import { PRIMARY_PANE_ID, leafRectToStyle, type SplitAxis } from '../splitLayout'
import { type ReuseDialogTab, type SaveViewerPresetDialogInput } from '../ChecklistReuseDialog'
import { ViewerPresetMenu } from '../ViewerPresetMenu'
import { type ViewerPreset, type ViewerPresetApplyMode, type ViewerPresetKind, type ViewerPresetViewEntry } from '../viewerPresets'
import { CtsAnalyzerDock, type CtsPanelTab, type CtsTreeGraphMode } from '../CtsAnalyzerDock'
import { TopBusPaneView } from '../TopBusPaneView'
import { FloorplanSchematicPaneView } from '../FloorplanSchematicPaneView'
import type { PrimarySchematicLink, SchematicPhysicalOverlayState, SchematicTraceHandle } from '../schematicTraceApi'
import { type DensityMapMode } from '../densityMap'
import { resolveVersionStage, type DesignStep } from '../designSteps'
import { type RebindReport } from '../checklistReuse'
import { type ModuleLayer } from '../moduleContours'
import { DEFAULT_FLOW_STEP_MODE, type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from '../mermaidDataPath'
import { type CellPackStore } from '../cellPack'
import { computeCellFocusMinZoom, type CellKindFilter, type CellNamePackStore, type ResolvedCellNameEntry } from '../cellNamePack'
import { type PinPackStore } from '../pinPack'
import { type PmkPackStore, type PmkViewState } from '../pmkPack'
import { type RoutingPackStore } from '../routingPack'
import { type CtsPackStore, type CtsViewState } from '../ctsPack'
import { type ScanPackStore, type ScanPanelTab, type ScanViewState } from '../scanPack'
import { BIST_CHECKLIST_ITEM_ID, type AhbSramEntry, type BlockageKind, type ChecklistTemplateItem, type ChecklistVerdict, type ChecklistViewConfig, type ColorBy, type DatapathFlow, type EditableBlockage, type FloorplanCellCompositionData, type FloorplanPpaContext, type FloorplanVersionDetail, type FloorplanWorkspaceData, type MacroOverride, type ReviewPin } from '../floorplanApi'
import { type BoundContainmentSummary, type BoundSourceTool, type UserFloorplanBound } from '../boundCommands'
import type {
  InstanceStdUtilResult,
  InstanceUtilCluster,
  InstanceUtilOptions,
  RegionStdUtilResult,
  StdUtilRasterContext,
  UtilProbeRegion,
} from '../stdUtilization'
import { EMPTY_OVERRIDES_MAP, INSPECTOR_MIN_WIDTH, writeStoredInspectorWidth } from './pageHelpers'
import { useTranslation } from 'react-i18next'

export interface FloorplanWorkspaceGridViewProps {
  workspaceGridRef: import("react").RefObject<HTMLDivElement | null>
  setWorkspaceGridEl: import("react").Dispatch<import("react").SetStateAction<HTMLDivElement | null>>
  isSplit: boolean
  isInspectorWide: boolean
  isCtsPanelActive: boolean
  inspectorResizing: boolean
  splitResizing: boolean
  isFullscreen: boolean
  floatingNavInteracting: boolean
  aiInteracting: boolean
  effectiveInspectorWidth: number
  splitWorkspaceRef: import("react").RefObject<HTMLDivElement | null>
  splitWorkspaceHeight: number
  paneCount: number
  focusedContextText: string
  focusedPaneNumber: number
  cameraSync: boolean
  handleToggleCameraSync: () => void
  handleFitAllPanes: () => void
  handleSwapTwoPanes: () => void
  handleToggleFullscreen: () => void
  handleUnsplitAll: () => void
  splitHostRef: import("react").RefObject<HTMLDivElement | null>
  focusedPaneId: string
  primaryRect: import("../splitLayout").SplitLeafRect
  focusPane: (paneId: string) => void
  primaryPaneNumber: number
  projects: import("@/features/atlas/atlasContext").AtlasProject[]
  projectId: string
  selectedBlockId: string
  workspace: FloorplanWorkspaceData | null
  selectedFpId: string
  isDbLoading: boolean
  primaryPaneMode: SplitPaneViewMode
  ctsPackStore: CtsPackStore | null
  scanPackStore: ScanPackStore | null
  scanPackLoading: boolean
  scanView: ScanViewState
  onScanViewChange: (patch: Partial<ScanViewState> | ((prev: ScanViewState) => ScanViewState)) => void
  scanPanelTab: ScanPanelTab
  onScanPanelTabChange: (next: ScanPanelTab) => void
  detail: FloorplanVersionDetail | null
  setPrimaryPaneMode: import("react").Dispatch<import("react").SetStateAction<SplitPaneViewMode>>
  setSelectedUploadId: import("react").Dispatch<import("react").SetStateAction<string>>
  openScope: (projectId: string, blockId?: string) => void
  blocks: import("@/features/atlas/atlasContext").AtlasBlock[]
  project: import("@/features/atlas/atlasContext").AtlasProject | undefined
  selectSnapshot: (nextId: string, nextStep: DesignStep | null, nativeVerId?: string | null) => void
  handleSplitPane: (sourcePaneId: string, axis: SplitAxis, targetFpId?: string) => void
  handleCloseSplitPane: (targetPaneId: string) => void
  openPaneContextMenu: (paneId: string, pos: StageContextMenuTarget, source: "canvas" | "tab" | "header") => void
  ctsView: CtsViewState
  handleCtsViewChange: (next: CtsViewState) => void
  openCtsPanelSubTab: (target: "sinks" | "tree", opts?: { toggleToOverview?: boolean; }) => void
  ctsHoveredNodeId: number | null
  setCtsHoveredNodeId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  ctsHoveredSinkIdx: number | null
  setCtsHoveredSinkIdx: import("react").Dispatch<import("react").SetStateAction<number | null>>
  secondaryControllersRef: import("react").RefObject<Map<string, SecondaryPaneController>>
  canvasHandleRef: import("react").RefObject<CanvasHandle | null>
  ctsBusy: boolean
  detailPending: boolean
  workspacePending: boolean
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  pinPackStore: PinPackStore | null
  pmkPackStore: PmkPackStore | null
  pmkPackLoading: boolean
  pmkView: PmkViewState
  setPmkView: import("react").Dispatch<import("react").SetStateAction<PmkViewState>>
  cellKindFilter: CellKindFilter
  highlightedCell: ResolvedCellNameEntry | null
  setHighlightedCell: import("react").Dispatch<import("react").SetStateAction<ResolvedCellNameEntry | null>>
  compareCellPackStore: CellPackStore | null
  densityDeltaOn: boolean
  setDensityDeltaOn: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setActiveDensityMap: import("react").Dispatch<import("react").SetStateAction<DensityMapMode>>
  primaryTargetLvtPct: number | null
  primaryVtTargetDraft: number | null
  setPrimaryVtTargetDraft: import("react").Dispatch<import("react").SetStateAction<number | null>>
  canWrite: boolean
  handleSavePrimaryTargetLvt: (nextVal: number | null) => Promise<void>
  vtSplitLlp: boolean
  setVtSplitLlp: import("react").Dispatch<import("react").SetStateAction<boolean>>
  routingPackStore: RoutingPackStore | null
  setRoutingPackRequested: import("react").Dispatch<import("react").SetStateAction<boolean>>
  compareFpId: string
  auth: import("@/features/auth/useDashboardAuth").DashboardAuth
  isSecondaryFocused: boolean
  ctsPanelTab: CtsPanelTab
  floatingNavCollapsed: boolean
  personalViewerPresets: ViewerPreset[]
  sharedViewerPresets: ViewerPreset[]
  viewerPresetsLoading: boolean
  canManageSharedViewerPresets: boolean
  openWindowTabCount: number
  isWindowTabActive: boolean
  handleSaveViewerPreset: (input: SaveViewerPresetDialogInput) => Promise<ViewerPreset>
  handleApplyViewerPreset: (source: { name: string; preset_kind: ViewerPresetKind; views: ViewerPresetViewEntry[]; active_view_index: number; }, mode: ViewerPresetApplyMode, preserveCamera: boolean) => RebindReport | null
  handleDeleteViewerPreset: (preset: ViewerPreset) => Promise<void>
  openReuseDialog: (initial?: ReuseDialogTab) => void
  isStageBlockingLoading: boolean
  isStageBackgroundLoading: boolean
  dbLoadingLabel: string
  handlePaneCameraChange: (sourcePaneId: string, cam: CanvasCameraSnapshot) => void
  handleCanvasViewStateChange: (st: CanvasViewState) => void
  initialLayers: Partial<Record<import('../canvas/types').CanvasLayerKey, boolean>>
  viewerTabItems: ViewerTabItem[]
  activeViewerTabId: string
  pendingViewerTabId: string | null
  handleSelectViewerTab: (tabId: string) => void
  handleCloseViewerTab: (tabId: string) => void
  handleAddWindowTab: (customTitle?: string) => void
  handleRenameViewerTab: (tabId: string, rawTitle: string) => void
  handleReorderViewerTabs: (fromTabId: string, toIndex: number) => void
  activeChecklistBanner: { badgeLabel: string; itemTitle: string; viewIndex: number; viewCount: number; viewCaption: string; } | null
  activeChecklistView: { itemId: string; viewId: string; itemNumber: number; itemTitle: string; } | null
  handleAddChecklistView: (itemId: string, itemNumber: number, itemTitle: string, explicitCaption?: string) => ChecklistViewConfig | null
  activeCustomViewId: string | null
  handleAddCustomView: (explicitCaption?: string) => ChecklistViewConfig | null
  activeViewerTabIdRef: import("react").RefObject<string>
  customViews: ChecklistViewConfig[]
  tool: CanvasTool
  boundDrawMode: boolean
  setBoundDrawMode: import("react").Dispatch<import("react").SetStateAction<boolean>>
  handleToolChange: (nextTool: CanvasTool) => void
  selectedInst: string
  setSelectedInst: import("react").Dispatch<import("react").SetStateAction<string>>
  selectedModule: string
  selectedModules: string[]
  setSelectedModules: import("react").Dispatch<import("react").SetStateAction<string[]>>
  moduleLayers: ModuleLayer[]
  mermaidSource?: string
  flowEdges?: DataFlowEdge[]
  flowView?: FlowView | null
  flowStepMode?: FlowStepMode
  flowStepUnit?: FlowStepUnit
  flowStep?: number
  onApplyMermaidDataPath?: (payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowView?: FlowView | null
    flowStepMode?: FlowStepMode
    flowStepUnit?: FlowStepUnit
    flowStep?: number
    enableDatapathsLayer?: boolean
  }) => void
  onClearMermaidDataPath?: (opts?: { clearLayers?: boolean }) => void
  onFlowViewChange?: (view: FlowView | null) => void
  onFlowStepModeChange?: (mode: FlowStepMode) => void
  onFlowStepChange?: (step: number) => void
  toggleModuleLayer: (path: string) => void
  setSelectedModule: import("react").Dispatch<import("react").SetStateAction<string>>
  selectedBistGroup: string
  handleSelectBistGroup: (group: string) => void
  selectedSet: Set<string>
  setSelectedSet: import("react").Dispatch<import("react").SetStateAction<Set<string>>>
  colorBy: ColorBy
  setColorBy: import("react").Dispatch<import("react").SetStateAction<ColorBy>>
  ahbHighlightInsts: Set<string> | undefined
  userBounds: UserFloorplanBound[]
  boundAnalyses: Map<string, BoundContainmentSummary>
  boundStdUtils: Map<string, RegionStdUtilResult>
  stdUtilContext: StdUtilRasterContext | null
  utilProbes: UtilProbeRegion[]
  utilProbeResults: Map<string, RegionStdUtilResult>
  setUtilProbes: (next: UtilProbeRegion[]) => void
  selectedUtilProbeId: string | null
  setSelectedUtilProbeId: (id: string | null) => void
  instanceUtilPath: string | null
  instanceUtilResult: InstanceStdUtilResult | null
  instanceUtilColor?: string
  instanceUtilOptions: InstanceUtilOptions
  onInspectInstanceUtil: (path: string | null) => void
  onInstanceUtilOptionsChange: (patch: Partial<InstanceUtilOptions>) => void
  selectedInstanceClusterId: number | null
  setSelectedInstanceClusterId: (clusterId: number | null) => void
  showInstanceTerritory: boolean
  setShowInstanceTerritory: (show: boolean) => void
  showInstanceOutliers: boolean
  setShowInstanceOutliers: (show: boolean) => void
  onFocusUtilBbox: (bbox: [number, number, number, number]) => void
  onFocusUtilPoint: (x: number, y: number) => void
  onPinClusterAsUtilProbe: (cluster: InstanceUtilCluster, instanceName: string) => void
  selectedUserBoundId: string | null
  setSelectedUserBoundId: import("react").Dispatch<import("react").SetStateAction<string | null>>
  showUserBoundViolations: boolean
  boundDrawFfOnly: boolean
  handleFinishDrawBound: (bbox: [number, number, number, number]) => void
  handleUpdateUserBoundGeometry: (id: string, nextPoints: [number, number][], nextExtraPolygons?: [number, number][][]) => void
  userBlockages: EditableBlockage[]
  setUserBlockages: import("react").Dispatch<import("react").SetStateAction<EditableBlockage[]>>
  selectedBlockageId: string | null
  setSelectedBlockageId: import("react").Dispatch<import("react").SetStateAction<string | null>>
  blockageDrawKind: BlockageKind | null
  setBlockageDrawKind: import("react").Dispatch<import("react").SetStateAction<BlockageKind | null>>
  overrides: Map<string, MacroOverride>
  setOverrides: import("react").Dispatch<import("react").SetStateAction<Map<string, MacroOverride>>>
  datapaths: DatapathFlow[]
  reviewPins: ReviewPin[]
  handleAddPinAt: (xUm: number, yUm: number) => void
  onlyChangedTcl: boolean
  setOnlyChangedTcl: import("react").Dispatch<import("react").SetStateAction<boolean>>
  cleanSlateTcl?: boolean
  setCleanSlateTcl?: import("react").Dispatch<import("react").SetStateAction<boolean>>
  miniDrcViolations?: readonly import("../drc/miniDrcEngine").MiniDrcViolation[] | null
  showMiniDrcOverlay?: boolean
  miniDrcBadge?: { errors: number; warnings: number } | null
  onOpenAutoPlacementDock?: (tab?: 'candidates' | 'golden' | 'drc' | 'corpus') => void
  handleSaveProposal: (title: string, note: string) => Promise<void>
  fullscreenContextLabel: string
  floatingNavRightSpan: number
  floatingPanelZIndex: { mod: number; cts: number; pt: number; nav: number; ai: number; }
  bringFloatingPanelToFront: (panel: "cts" | "pt" | "mod" | "nav" | "ai") => void
  secondaryLeaves: import("../splitLayout").SplitLeafRect[]
  secondaryPaneConfigs: Record<string, PaneDbSource>
  handleRegisterSecondaryController: (paneId: string, ctrl: SecondaryPaneController | null) => void
  handleSecondaryInspectorBinding: (paneId: string, binding: SplitPaneInspectorBinding | null) => void
  setFloatingNavCollapsed: import("react").Dispatch<import("react").SetStateAction<boolean>>
  blockTargetOverrides: Record<string, number | null>
  handleSaveBlockTargetLvt: (targetProjId: string, targetBlkId: string, nextVal: number | null) => Promise<void>
  primaryCtsLink: PrimaryCtsLink | null
  primarySchematicLink: PrimarySchematicLink | null
  primarySchematicHandleRef: import("react").RefObject<SchematicTraceHandle | null>
  schematicTraceOverlay: SchematicPhysicalOverlayState | null
  handleOpenSchematicSplit: (sourcePaneId: string, axis?: SplitAxis, opts?: { target?: string; direction?: 'fanin' | 'fanout' | 'both'; depth?: number }) => void
  staScope?: FloorplanStaScope | null
  onOpenTimingPage?: () => void
  splitLayout: { leaves: import("../splitLayout").SplitLeafRect[]; dividers: import("../splitLayout").SplitDividerRect[]; }
  handleSplitRatioChange: (branchId: string, nextRatio: number) => void
  setSplitResizing: import("react").Dispatch<import("react").SetStateAction<boolean>>
  aiCommandHostRef: import("react").RefObject<FloorplanCommandHost | null>
  aiStageBounds: { w: number; h: number; topInset: number; bottomInset: number; }
  aiCommandCollapsed: boolean
  handleToggleAiCommandBar: () => void
  aiFocusSignal: number
  floatingZOrder: readonly ("cts" | "pt" | "mod" | "nav" | "ai")[]
  setAiInteracting: import("react").Dispatch<import("react").SetStateAction<boolean>>
  areaProjectId: string
  focusedSecondaryBinding: SplitPaneInspectorBinding | null
  maxInspectorWidth: number
  handleInspectorResizePointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  handleInspectorResizePointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void
  handleInspectorResizePointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void
  handleInspectorResizePointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void
  handleInspectorResizeLostCapture: (event: ReactPointerEvent<HTMLDivElement>) => void
  handleInspectorResizeKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void
  handleInspectorResizeDoubleClick: () => void
  activeInspectorTabLabel: string
  fullscreenBounds: { w: number; h: number; topInset: number; bottomInset: number; }
  floatingNavDefaultWidth: number
  floatingNavDefaultHeight: number
  handleToggleFloatingNav: () => void
  setFloatingNavInteracting: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setFloatingNavRightSpan: import("react").Dispatch<import("react").SetStateAction<number>>
  cellPackLoading: boolean
  setCellKindFilter: import("react").Dispatch<import("react").SetStateAction<CellKindFilter>>
  inspectorTab: InspectorTab
  handleInspectorTabChange: (nextTab: InspectorTab) => void
  wizardStep: number | "summary"
  setWizardStep: import("react").Dispatch<import("react").SetStateAction<number | "summary">>
  handleEnterHardMacroTab: () => void
  handleEnterCtsTab: () => void
  viewTransitionBusy: boolean
  scheduleViewTransition: (label: string, apply: () => void) => void
  cancelPendingViewTransition: () => void
  handleCtsPanelTabChange: (next: CtsPanelTab) => void
  setCustomInspectorWidth: import("react").Dispatch<import("react").SetStateAction<number | null>>
  setInspectorWidthOverride: import("react").Dispatch<import("react").SetStateAction<"auto" | "narrow" | "wide">>
  handleOpenCtsTreeSplit: (sourcePaneId: string, axis: SplitAxis, graphMode?: CtsTreeGraphMode) => void
  handleToggleAllInstances: () => void
  activeIsTop: boolean
  handleSelectModule: (path: string) => void
  pendingCellPackDefaultRef: import("react").RefObject<{ itemId: string; viewId: string; itemTitle: string; } | null>
  setModuleLayers: import("react").Dispatch<import("react").SetStateAction<ModuleLayer[]>>
  handleFocusBlockage: (blk: EditableBlockage) => void
  handleEnsureHaloLayerOn: () => void
  activeDensityMap: DensityMapMode
  handleToggleDensityMap: (mode: DensityMapMode) => void
  blockUploads: { id: string; block_id: string; version_id: string; original_filename: string; process_label: string; design_stage?: string | null; step?: DesignStep | null; created_at?: string; }[]
  selectedUploadId: string
  overallVerdict: "PENDING" | "PASS" | "WARN" | "ACTION"
  setOverallVerdict: import("react").Dispatch<import("react").SetStateAction<"PENDING" | "PASS" | "WARN" | "ACTION">>
  summaryNote: string
  setSummaryNote: import("react").Dispatch<import("react").SetStateAction<string>>
  activeChecklistTpl: ChecklistTemplateItem[]
  handleSaveChecklistTemplate: (items: ChecklistTemplateItem[]) => Promise<void>
  checklistVerdicts: ChecklistVerdict[]
  setChecklistVerdicts: import("react").Dispatch<import("react").SetStateAction<ChecklistVerdict[]>>
  setReviewPins: import("react").Dispatch<import("react").SetStateAction<ReviewPin[]>>
  ahbSramList: AhbSramEntry[]
  setAhbSramList: import("react").Dispatch<import("react").SetStateAction<AhbSramEntry[]>>
  highlightAhbOnCanvas: boolean
  setHighlightAhbOnCanvas: import("react").Dispatch<import("react").SetStateAction<boolean>>
  selectedBlock: import("@/features/atlas/atlasContext").AtlasBlock | undefined
  setUserBounds: import("react").Dispatch<import("react").SetStateAction<UserFloorplanBound[]>>
  handleFocusUserBound: (bound: UserFloorplanBound) => void
  setShowUserBoundViolations: import("react").Dispatch<import("react").SetStateAction<boolean>>
  handleBoundDrawModeChange: (active: boolean) => void
  setBoundDrawFfOnly: import("react").Dispatch<import("react").SetStateAction<boolean>>
  boundPreferredTool: BoundSourceTool
  setBoundPreferredTool: import("react").Dispatch<import("react").SetStateAction<BoundSourceTool>>
  handleEnsureBoundsLayerOn: () => void
  handleHighlightBoundTargets: (nodePaths: string[], _boundName: string, color?: string, ffOnly?: boolean) => void
  resolvedChecklistViews: Record<string, ChecklistViewConfig[]>
  handleSelectChecklistView: (itemId: string, viewId: string, itemNumber: number, itemTitle: string, opts?: { skipHardMacroSnapshot?: boolean; matchAnyItemTab?: boolean; }) => void
  handleRemoveChecklistView: (itemId: string, viewId: string) => void
  handleUpdateChecklistViewCaption: (itemId: string, viewId: string, caption: string) => void
  handleResetChecklistView: (itemId: string, viewId: string, itemNumber: number, itemTitle: string) => void
  handleSelectCustomView: (viewId: string) => void
  handleRemoveCustomView: (viewId: string) => void
  handleUpdateCustomViewCaption: (viewId: string, caption: string) => void
  handleSaveReview: () => Promise<void>
  reviewDirty: boolean
  openPublishDialog: () => void
  detailLoadSeq: number
  onTopBusResolvedColors?: (colorByBusName: Record<string, string>) => void
  cellComposition?: FloorplanCellCompositionData | null
  ppaContext?: FloorplanPpaContext | null
  onHighlightPpaFindings?: (verdicts?: string[]) => void
  onOpenPpaSplitCompare?: () => void
  onFocusPpaHier?: (path: string) => void
}

export function FloorplanWorkspaceGridView({
  workspaceGridRef,
  setWorkspaceGridEl,
  isSplit,
  isInspectorWide,
  isCtsPanelActive,
  inspectorResizing,
  splitResizing,
  isFullscreen,
  floatingNavInteracting,
  aiInteracting,
  effectiveInspectorWidth,
  splitWorkspaceRef,
  splitWorkspaceHeight,
  paneCount,
  focusedContextText,
  focusedPaneNumber,
  cameraSync,
  handleToggleCameraSync,
  handleFitAllPanes,
  handleSwapTwoPanes,
  handleToggleFullscreen,
  handleUnsplitAll,
  splitHostRef,
  focusedPaneId,
  primaryRect,
  focusPane,
  primaryPaneNumber,
  projects,
  projectId,
  selectedBlockId,
  workspace,
  selectedFpId,
  isDbLoading,
  primaryPaneMode,
  ctsPackStore,
  scanPackStore,
  scanPackLoading,
  scanView,
  onScanViewChange,
  scanPanelTab,
  onScanPanelTabChange,
  detail,
  setPrimaryPaneMode,
  setSelectedUploadId,
  openScope,
  blocks,
  project,
  selectSnapshot,
  handleSplitPane,
  handleCloseSplitPane,
  openPaneContextMenu,
  ctsView,
  handleCtsViewChange,
  openCtsPanelSubTab,
  ctsHoveredNodeId,
  setCtsHoveredNodeId,
  ctsHoveredSinkIdx,
  setCtsHoveredSinkIdx,
  secondaryControllersRef,
  canvasHandleRef,
  ctsBusy,
  detailPending,
  workspacePending,
  cellPackStore,
  cellNamePackStore,
  pinPackStore,
  pmkPackStore,
  pmkPackLoading,
  pmkView,
  setPmkView,
  cellKindFilter,
  highlightedCell,
  setHighlightedCell,
  compareCellPackStore,
  densityDeltaOn,
  setDensityDeltaOn,
  setActiveDensityMap,
  primaryTargetLvtPct,
  primaryVtTargetDraft,
  setPrimaryVtTargetDraft,
  canWrite,
  handleSavePrimaryTargetLvt,
  vtSplitLlp,
  setVtSplitLlp,
  routingPackStore,
  setRoutingPackRequested,
  compareFpId,
  auth,
  isSecondaryFocused,
  ctsPanelTab,
  floatingNavCollapsed,
  personalViewerPresets,
  sharedViewerPresets,
  viewerPresetsLoading,
  canManageSharedViewerPresets,
  openWindowTabCount,
  isWindowTabActive,
  handleSaveViewerPreset,
  handleApplyViewerPreset,
  handleDeleteViewerPreset,
  openReuseDialog,
  isStageBlockingLoading,
  isStageBackgroundLoading,
  dbLoadingLabel,
  handlePaneCameraChange,
  handleCanvasViewStateChange,
  initialLayers,
  viewerTabItems,
  activeViewerTabId,
  pendingViewerTabId,
  handleSelectViewerTab,
  handleCloseViewerTab,
  handleAddWindowTab,
  handleRenameViewerTab,
  handleReorderViewerTabs,
  activeChecklistBanner,
  activeChecklistView,
  handleAddChecklistView,
  activeCustomViewId,
  handleAddCustomView,
  activeViewerTabIdRef,
  customViews,
  tool,
  boundDrawMode,
  setBoundDrawMode,
  handleToolChange,
  selectedInst,
  setSelectedInst,
  selectedModule,
  selectedModules,
  setSelectedModules,
  moduleLayers,
  mermaidSource = '',
  flowEdges = [],
  flowView = null,
  flowStepMode = DEFAULT_FLOW_STEP_MODE,
  flowStepUnit = 'stage',
  flowStep = 1,
  onApplyMermaidDataPath,
  onClearMermaidDataPath,
  onFlowViewChange,
  onFlowStepModeChange,
  onFlowStepChange,
  toggleModuleLayer,
  setSelectedModule,
  selectedBistGroup,
  handleSelectBistGroup,
  selectedSet,
  setSelectedSet,
  colorBy,
  setColorBy,
  ahbHighlightInsts,
  userBounds,
  boundAnalyses,
  boundStdUtils,
  stdUtilContext,
  utilProbes,
  utilProbeResults,
  setUtilProbes,
  selectedUtilProbeId,
  setSelectedUtilProbeId,
  instanceUtilPath,
  instanceUtilResult,
  instanceUtilColor,
  instanceUtilOptions,
  onInspectInstanceUtil,
  onInstanceUtilOptionsChange,
  selectedInstanceClusterId,
  setSelectedInstanceClusterId,
  showInstanceTerritory,
  setShowInstanceTerritory,
  showInstanceOutliers,
  setShowInstanceOutliers,
  onFocusUtilBbox,
  onFocusUtilPoint,
  onPinClusterAsUtilProbe,
  selectedUserBoundId,
  setSelectedUserBoundId,
  showUserBoundViolations,
  boundDrawFfOnly,
  handleFinishDrawBound,
  handleUpdateUserBoundGeometry,
  userBlockages,
  setUserBlockages,
  selectedBlockageId,
  setSelectedBlockageId,
  blockageDrawKind,
  setBlockageDrawKind,
  overrides,
  setOverrides,
  datapaths,
  reviewPins,
  handleAddPinAt,
  onlyChangedTcl,
  setOnlyChangedTcl,
  cleanSlateTcl,
  setCleanSlateTcl,
  miniDrcViolations,
  showMiniDrcOverlay,
  miniDrcBadge,
  onOpenAutoPlacementDock,
  handleSaveProposal,
  fullscreenContextLabel,
  floatingNavRightSpan,
  floatingPanelZIndex,
  bringFloatingPanelToFront,
  secondaryLeaves,
  secondaryPaneConfigs,
  handleRegisterSecondaryController,
  handleSecondaryInspectorBinding,
  setFloatingNavCollapsed,
  blockTargetOverrides,
  handleSaveBlockTargetLvt,
  primaryCtsLink,
  primarySchematicLink,
  primarySchematicHandleRef,
  schematicTraceOverlay,
  handleOpenSchematicSplit,
  staScope,
  onOpenTimingPage,
  splitLayout,
  handleSplitRatioChange,
  setSplitResizing,
  aiCommandHostRef,
  aiStageBounds,
  aiCommandCollapsed,
  handleToggleAiCommandBar,
  aiFocusSignal,
  floatingZOrder,
  setAiInteracting,
  areaProjectId,
  focusedSecondaryBinding,
  maxInspectorWidth,
  handleInspectorResizePointerDown,
  handleInspectorResizePointerMove,
  handleInspectorResizePointerUp,
  handleInspectorResizePointerCancel,
  handleInspectorResizeLostCapture,
  handleInspectorResizeKeyDown,
  handleInspectorResizeDoubleClick,
  activeInspectorTabLabel,
  fullscreenBounds,
  floatingNavDefaultWidth,
  floatingNavDefaultHeight,
  handleToggleFloatingNav,
  setFloatingNavInteracting,
  setFloatingNavRightSpan,
  cellPackLoading,
  setCellKindFilter,
  inspectorTab,
  handleInspectorTabChange,
  wizardStep,
  setWizardStep,
  handleEnterHardMacroTab,
  handleEnterCtsTab,
  viewTransitionBusy,
  scheduleViewTransition,
  cancelPendingViewTransition,
  handleCtsPanelTabChange,
  setCustomInspectorWidth,
  setInspectorWidthOverride,
  handleOpenCtsTreeSplit,
  handleToggleAllInstances,
  activeIsTop,
  handleSelectModule,
  pendingCellPackDefaultRef,
  setModuleLayers,
  handleFocusBlockage,
  handleEnsureHaloLayerOn,
  activeDensityMap,
  handleToggleDensityMap,
  blockUploads,
  selectedUploadId,
  overallVerdict,
  setOverallVerdict,
  summaryNote,
  setSummaryNote,
  activeChecklistTpl,
  handleSaveChecklistTemplate,
  checklistVerdicts,
  setChecklistVerdicts,
  setReviewPins,
  ahbSramList,
  setAhbSramList,
  highlightAhbOnCanvas,
  setHighlightAhbOnCanvas,
  selectedBlock,
  setUserBounds,
  handleFocusUserBound,
  setShowUserBoundViolations,
  handleBoundDrawModeChange,
  setBoundDrawFfOnly,
  boundPreferredTool,
  setBoundPreferredTool,
  handleEnsureBoundsLayerOn,
  handleHighlightBoundTargets,
  resolvedChecklistViews,
  handleSelectChecklistView,
  handleRemoveChecklistView,
  handleUpdateChecklistViewCaption,
  handleResetChecklistView,
  handleSelectCustomView,
  handleRemoveCustomView,
  handleUpdateCustomViewCaption,
  handleSaveReview,
  reviewDirty,
  openPublishDialog,
  detailLoadSeq,
  onTopBusResolvedColors,
  cellComposition = null,
  ppaContext = null,
  onHighlightPpaFindings,
  onOpenPpaSplitCompare,
  onFocusPpaHier,
}: FloorplanWorkspaceGridViewProps) {
  const { t } = useTranslation()
  return (
    <div
          ref={el => {
            workspaceGridRef.current = el
            setWorkspaceGridEl(el)
          }}
          className={`fp-workspace-grid${isSplit ? ' is-split' : ''}${isInspectorWide ? ' is-wide-inspector' : ''}${isCtsPanelActive ? ' is-cts-active' : ''}${inspectorResizing ? ' is-resizing-inspector' : ''}${splitResizing ? ' is-split-resizing' : ''}${isFullscreen ? ' is-fullscreen' : ''}${floatingNavInteracting || aiInteracting ? ' is-floating-nav-interacting' : ''}`}
          style={isFullscreen ? undefined : ({ '--fp-inspector-width': `${effectiveInspectorWidth}px` } as CSSProperties)}
        >
          <div
            ref={splitWorkspaceRef}
            className={`fp-split-workspace${isSplit ? ' is-split' : ''}`}
            style={isSplit && !isFullscreen ? { height: `${splitWorkspaceHeight}px` } : undefined}
          >
            {isSplit && (
              <div className="fp-split-bar" role="toolbar" aria-label={t('분할 창 제어')}>
                <div className="fp-split-bar-left">
                  <span className="fp-split-count-pill">{t('{{count}}분할 비교', { count: paneCount })}</span>
                  <span className="fp-split-focus-label" title={focusedContextText}>
                    {t('포커스:')} <strong>{t('창 {{focusedPaneNumber}}', { focusedPaneNumber })}</strong>
                    {focusedContextText ? ` · ${focusedContextText}` : ''}
                  </span>
                </div>
                <div className="fp-split-bar-actions">
                  <button
                    type="button"
                    className={`fp-split-bar-btn${cameraSync ? ' is-active' : ''}`}
                    aria-pressed={cameraSync}
                    title={cameraSync ? t('줌·팬 동기화 끄기') : t('모든 분할 창의 줌·팬 동기화 켜기')}
                    onClick={handleToggleCameraSync}
                  >
                    {cameraSync ? <Unlink2 size={13} aria-hidden="true" /> : <Link2 size={13} aria-hidden="true" />}
                    <span>{t('줌·팬 동기화')}</span>
                  </button>
                  <button
                    type="button"
                    className="fp-split-bar-btn"
                    title={t('모든 분할 창 화면 맞춤')}
                    onClick={handleFitAllPanes}
                  >
                    <Scan size={13} aria-hidden="true" />
                    <span>{t('모두 맞춤')}</span>
                  </button>
                  {paneCount === 2 && (
                    <button
                      type="button"
                      className="fp-split-bar-btn"
                      title={t('분할 창 위치 바꾸기')}
                      onClick={handleSwapTwoPanes}
                    >
                      <ArrowLeftRight size={13} aria-hidden="true" />
                      <span>{t('위치 바꾸기')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`fp-split-bar-btn${isFullscreen ? ' is-active' : ''}`}
                    aria-pressed={isFullscreen}
                    title={isFullscreen ? t('전체화면 종료 (Esc)') : t('전체화면으로 비교하기')}
                    onClick={handleToggleFullscreen}
                  >
                    {isFullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                    <span>{isFullscreen ? t('전체화면 종료') : t('전체화면')}</span>
                  </button>
                  <button
                    type="button"
                    className="fp-split-bar-btn is-danger"
                    title={t('모든 분할 창 닫고 단일 창으로 돌아가기')}
                    onClick={handleUnsplitAll}
                  >
                    <X size={13} aria-hidden="true" />
                    <span>{t('분할 해제')}</span>
                  </button>
                </div>
              </div>
            )}

            <div ref={splitHostRef} className={`fp-split-host${isSplit ? ' is-split' : ''}`}>
              <div
                key={PRIMARY_PANE_ID}
                data-pane-id={PRIMARY_PANE_ID}
                className={`fp-split-pane${isSplit ? ' is-split' : ''}${isSplit && focusedPaneId === PRIMARY_PANE_ID ? ' is-focused' : ''}`}
                style={isSplit && primaryRect ? leafRectToStyle(primaryRect) : undefined}
                onPointerDown={() => {
                  if (isSplit) focusPane(PRIMARY_PANE_ID)
                }}
              >
                {isSplit && (
                  <SplitPaneHeader
                    paneNumber={primaryPaneNumber}
                    isPrimary
                    isFocused={focusedPaneId === PRIMARY_PANE_ID}
                    paneCount={paneCount}
                    projects={projects}
                    projectId={projectId}
                    selectedBlockId={selectedBlockId}
                    workspace={workspace}
                    selectedFpId={selectedFpId}
                    loading={isDbLoading}
                    viewMode={primaryPaneMode}
                    hasCtsPack={Boolean(ctsPackStore || detail?.cts_pack)}
                    hasConnectivityPack={Boolean(detail?.connectivity_pack)}
                    topBusTargetLabel={blocks.find(b => (b.area_id || b.id) === selectedBlockId)?.name || detail?.fp_version.design_name || ''}
                    onChangeViewMode={setPrimaryPaneMode}
                    onFocus={() => focusPane(PRIMARY_PANE_ID)}
                    onChangeProject={nextPid => {
                      if (nextPid && nextPid !== projectId) openScope(nextPid)
                    }}
                    onChangeBlock={nextBid => {
                      if (project && nextBid !== selectedBlockId) openScope(project.id, nextBid)
                    }}
                    onChangeFpId={nextFpId => {
                      const row = (workspace?.versions || []).find(v => v.id === nextFpId)
                      selectSnapshot(
                        nextFpId,
                        resolveVersionStage(row),
                        row?.native_version_id || null,
                      )
                    }}
                    onSplit={axis => handleSplitPane(PRIMARY_PANE_ID, axis)}
                    onClose={() => handleCloseSplitPane(PRIMARY_PANE_ID)}
                    onContextMenu={pos => openPaneContextMenu(PRIMARY_PANE_ID, pos, 'header')}
                  />
                )}
                {isSplit && primaryPaneMode === 'top_bus' ? (
                  <TopBusPaneView
                    areaProjectId={areaProjectId || project?.id || ''}
                    projectName={project?.name || ''}
                    processName={project?.process}
                    targetBlockId={selectedBlockId}
                    targetBlockName={blocks.find(b => (b.area_id || b.id) === selectedBlockId)?.name || ''}
                    targetDesignName={detail?.fp_version.design_name || ''}
                    authRequest={auth.request}
                    onSwitchToLayout={() => setPrimaryPaneMode('layout')}
                    onResolvedBusColors={onTopBusResolvedColors}
                  />
                ) : isSplit && primaryPaneMode === 'schematic' ? (
                  <FloorplanSchematicPaneView
                    ref={primarySchematicHandleRef}
                    fpVersionId={selectedFpId || detail?.fp_version.id || ''}
                    authRequest={auth.request}
                    hasConnectivityPack={Boolean(detail?.connectivity_pack)}
                    hasNetRoutePack={Boolean(detail?.net_route_pack)}
                    initialTarget={highlightedCell?.fullPath || selectedInst || ''}
                    onSwitchToLayout={() => setPrimaryPaneMode('layout')}
                    onContextMenu={pos => {
                      focusPane(PRIMARY_PANE_ID)
                      openPaneContextMenu(PRIMARY_PANE_ID, pos, 'canvas')
                    }}
                  />
                ) : isSplit && primaryPaneMode === 'cts_tree' ? (
                  ctsPackStore ? (
                    <div
                      className="fp-pane-cts-host"
                      onContextMenu={e => {
                        e.preventDefault()
                        e.stopPropagation()
                        focusPane(PRIMARY_PANE_ID)
                        openPaneContextMenu(PRIMARY_PANE_ID, { clientX: e.clientX, clientY: e.clientY }, 'canvas')
                      }}
                    >
                      <CtsAnalyzerDock
                        store={ctsPackStore}
                        view={ctsView}
                        onViewChange={handleCtsViewChange}
                        dockTab="tree"
                        onDockTabChange={next => {
                          if (next === 'sinks') {
                            focusPane(PRIMARY_PANE_ID)
                            openCtsPanelSubTab('sinks')
                          }
                        }}
                        hoveredNodeId={ctsHoveredNodeId}
                        onHoverNode={setCtsHoveredNodeId}
                        hoveredSinkIdx={ctsHoveredSinkIdx}
                        onHoverSink={setCtsHoveredSinkIdx}
                        onFocusNodeInLayout={(xUm, yUm) => {
                          // If a secondary layout pane shares the same version, focus it; else fall back to primary canvas.
                          for (const ctrl of secondaryControllersRef.current.values()) {
                            if (ctrl.getViewMode() === 'layout' && ctrl.getSource().fpId === selectedFpId) {
                              ctrl.getCanvasHandle()?.focusPoint(xUm, yUm, 1.8)
                              return
                            }
                          }
                          canvasHandleRef.current?.focusPoint(xUm, yUm, 1.8)
                        }}
                        layoutMode="pane"
                        initialGraphMode="latency"
                      />
                    </div>
                  ) : ctsBusy || detailPending || workspacePending ? (
                    <div className="fp-pane-empty" role="status" aria-live="polite">
                      <LoaderCircle size={22} className="spin" aria-hidden="true" />
                      <strong>{t('CTS Tree 데이터를 불러오는 중…')}</strong>
                    </div>
                  ) : (
                    <div className="fp-pane-empty">
                      <GitBranch size={20} aria-hidden="true" />
                      <strong>{t('선택한 버전에 CTS 데이터가 없습니다')}</strong>
                      <p>{t('CTS 팩이 포함된 버전을 선택하거나 도면 뷰로 전환하세요.')}</p>
                      <button type="button" className="fp-cts-mini-btn" onClick={() => setPrimaryPaneMode('layout')}>
                        {t('도면으로 전환')}
                      </button>
                    </div>
                  )
                ) : !detail?.scene ? (
                  <div className="fp-pane-empty">
                    {workspacePending || detailPending ? (
                      <>
                        <LoaderCircle size={22} className="spin" aria-hidden="true" />
                        <strong>{detailPending ? t('Floorplan DB를 불러오는 중…') : t('버전 목록을 불러오는 중…')}</strong>
                      </>
                    ) : (
                      <>
                        <Terminal size={20} aria-hidden="true" />
                        <strong>{t('수집된 Floorplan 데이터가 없습니다')}</strong>
                        <p>{t('상단 선택바에서 다른 프로젝트 · 블록 · 버전을 선택하세요.')}</p>
                      </>
                    )}
                  </div>
                ) : (
                  <FloorplanCanvas
                    scene={detail.scene}
                    compareScene={detail.compare_scene}
                    metrics={detail.metrics}
                    ppaContext={ppaContext}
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
                    compareCellPackStore={compareCellPackStore}
                    densityDeltaOn={densityDeltaOn}
                    onDensityDeltaChange={setDensityDeltaOn}
                    onDensityMapChange={setActiveDensityMap}
                    targetLvtPct={primaryTargetLvtPct}
                    canEditTargetLvt={Boolean(canWrite && selectedBlockId)}
                    onSaveTargetLvtPct={handleSavePrimaryTargetLvt}
                    vtTargetDraft={primaryVtTargetDraft}
                    onVtTargetDraftChange={setPrimaryVtTargetDraft}
                    vtSplitLlp={vtSplitLlp}
                    onVtSplitLlpChange={setVtSplitLlp}
                    ctsPackStore={ctsPackStore}
                    scanPackStore={scanPackStore}
                    scanView={scanView}
                    hasScanPack={Boolean(detail.scan_pack || scanPackStore)}
                    scanDockOpen={!isSecondaryFocused && inspectorTab === 'scan' && !(isFullscreen && floatingNavCollapsed)}
                    onToggleScanDock={() => {
                      focusPane(PRIMARY_PANE_ID)
                      if (inspectorTab === 'scan' && scanView.enabled) {
                        handleInspectorTabChange('layout')
                      } else {
                        handleInspectorTabChange('scan')
                        if (scanPackStore) onScanViewChange({ enabled: true })
                      }
                    }}
                    onSelectScanCluster={cl => {
                      focusPane(PRIMARY_PANE_ID)
                      onScanViewChange({ enabled: true, showOcc: true, showOccClusters: true, selectedClusterId: cl.cluster_id })
                      canvasHandleRef.current?.focusBbox(cl.bbox_um, 0.32)
                    }}
                    onSelectScanElement={el => {
                      focusPane(PRIMARY_PANE_ID)
                      const [x0, y0, x1, y1] = el.bbox_um
                      if (x1 - x0 > 4 || y1 - y0 > 4) canvasHandleRef.current?.focusBbox(el.bbox_um, 0.35)
                      else canvasHandleRef.current?.focusPoint(el.cx_um, el.cy_um, 6)
                    }}
                    onSelectScanHop={hop => {
                      focusPane(PRIMARY_PANE_ID)
                      onScanViewChange({ enabled: true, highlightedHop: { chainId: hop.chain_id, hopIndex: hop.hop_index } })
                      canvasHandleRef.current?.focusBbox([Math.min(hop.x0_um, hop.x1_um), Math.min(hop.y0_um, hop.y1_um), Math.max(hop.x0_um, hop.x1_um), Math.max(hop.y0_um, hop.y1_um)], 0.32)
                    }}
                    routingPackStore={routingPackStore}
                    routingPackSummary={detail.routing_pack ?? null}
                    onRequestRoutingPack={() => setRoutingPackRequested(true)}
                    fpVersionId={detail.fp_version.id}
                    compareFpVersionId={compareFpId && compareFpId !== detail.fp_version.id ? compareFpId : null}
                    netRoutePackSummary={detail.net_route_pack ?? null}
                    connectivityPackSummary={detail.connectivity_pack ?? null}
                    schematicTraceOverlay={schematicTraceOverlay?.fpId === detail.fp_version.id ? schematicTraceOverlay : null}
                    onOpenSchematicSplit={target => handleOpenSchematicSplit(PRIMARY_PANE_ID, 'row', target ? { target } : undefined)}
                    staScope={staScope}
                    onOpenTimingPage={onOpenTimingPage}
                    compareHasNetRoutePack={Boolean(detail.compare_fp_version?.net_route_pack || detail.compare_fp_version?.has_net_route_pack)}
                    authRequest={auth.request}
                    ctsView={ctsView}
                    onCtsViewChange={handleCtsViewChange}
                    ctsDockOpen={!isSecondaryFocused && isCtsPanelActive && (ctsPanelTab === 'sinks' || ctsPanelTab === 'tree') && !(isFullscreen && floatingNavCollapsed)}
                    ctsDockTab={ctsPanelTab === 'tree' ? 'tree' : 'sinks'}
                    onToggleCtsDock={tab => {
                      focusPane(PRIMARY_PANE_ID)
                      const target = tab || (ctsPanelTab === 'tree' ? 'tree' : 'sinks')
                      openCtsPanelSubTab(target, { toggleToOverview: true })
                    }}
                    onOpenCtsDockTab={tab => {
                      focusPane(PRIMARY_PANE_ID)
                      openCtsPanelSubTab(tab)
                    }}
                    ctsHoveredNodeId={ctsHoveredNodeId}
                    ctsHoveredSinkIdx={ctsHoveredSinkIdx}
                    onCtsHoverSink={setCtsHoveredSinkIdx}
                    viewerPresetCount={personalViewerPresets.length + sharedViewerPresets.length}
                    renderViewerPresetPanel={closeMenu => (
                      <ViewerPresetMenu
                        variant="panel"
                        onClose={closeMenu}
                        personalPresets={personalViewerPresets}
                        sharedPresets={sharedViewerPresets}
                        loading={viewerPresetsLoading}
                        canManageShared={canManageSharedViewerPresets}
                        openWindowTabCount={openWindowTabCount}
                        isWindowTabActive={isWindowTabActive}
                        onSavePreset={handleSaveViewerPreset}
                        onApplyPreset={(preset, mode, preserveCamera) => {
                          handleApplyViewerPreset(preset, mode, preserveCamera)
                        }}
                        onDeletePreset={handleDeleteViewerPreset}
                        onOpenManager={() => openReuseDialog('viewer-presets')}
                      />
                    )}
                    stageLoading={isStageBlockingLoading || isStageBackgroundLoading}
                    stageLoadingMode={isStageBlockingLoading ? 'blocking' : 'background'}
                    stageLoadingLabel={dbLoadingLabel}
                    canvasHandleRef={canvasHandleRef}
                    fillContainer={isSplit}
                    isPaneActive={!isSplit || focusedPaneId === PRIMARY_PANE_ID}
                    onCameraChange={cam => handlePaneCameraChange(PRIMARY_PANE_ID, cam)}
                    onStageContextMenu={pos => openPaneContextMenu(PRIMARY_PANE_ID, pos, 'canvas')}
                    onViewerTabContextMenu={(_tabId, pos) => openPaneContextMenu(PRIMARY_PANE_ID, pos, 'tab')}
                    tabbarExtraActions={!isSplit ? (
                      <DropdownMenu.Root modal={false}>
                        <DropdownMenu.Trigger asChild>
                          <button
                            type="button"
                            className="fp-vtab-action-btn"
                            title={t('창 분할 (또는 캔버스·탭 우클릭)')}
                            aria-label={t('창 분할')}
                          >
                            <Columns2 size={13} aria-hidden="true" />
                            <span>{t('분할')}</span>
                            <ChevronDown size={12} aria-hidden="true" />
                          </button>
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                          <DropdownMenu.Content className="fp-layer-menu" align="end" sideOffset={6} collisionPadding={12}>
                            <DropdownMenu.Item className="fp-layer-option" onSelect={() => handleSplitPane(PRIMARY_PANE_ID, 'row')}>
                              <Columns2 size={14} aria-hidden="true" />
                              <span>{t('좌우 분할')}</span>
                            </DropdownMenu.Item>
                            <DropdownMenu.Item className="fp-layer-option" onSelect={() => handleSplitPane(PRIMARY_PANE_ID, 'col')}>
                              <Rows2 size={14} aria-hidden="true" />
                              <span>{t('상하 분할')}</span>
                            </DropdownMenu.Item>
                          </DropdownMenu.Content>
                        </DropdownMenu.Portal>
                      </DropdownMenu.Root>
                    ) : undefined}
                    onViewStateChange={handleCanvasViewStateChange}
                    initialLayers={initialLayers}
                    viewerTabs={viewerTabItems}
                    activeViewerTabId={activeViewerTabId}
                    pendingViewerTabId={pendingViewerTabId}
                    onSelectViewerTab={handleSelectViewerTab}
                    onCloseViewerTab={handleCloseViewerTab}
                    onAddWindowTab={() => handleAddWindowTab()}
                    onRenameViewerTab={handleRenameViewerTab}
                    onReorderViewerTabs={handleReorderViewerTabs}
                    activeChecklistBanner={activeChecklistBanner}
                    onAddActiveChecklistView={
                      activeChecklistView
                        ? (activeChecklistView.itemId === BIST_CHECKLIST_ITEM_ID
                            ? undefined
                            : () => handleAddChecklistView(activeChecklistView.itemId, activeChecklistView.itemNumber, activeChecklistView.itemTitle))
                        : activeCustomViewId
                          ? () => { handleAddCustomView() }
                          : undefined
                    }
                    onClearChecklistView={() => {
                      handleCloseViewerTab(activeViewerTabIdRef.current)
                    }}
                    onAddCustomView={isWindowTabActive ? undefined : () => { handleAddCustomView() }}
                    customViewCount={customViews.length}
                    tool={tool}
                    onToolChange={nextTool => {
                      if (nextTool !== 'inspect' && boundDrawMode) setBoundDrawMode(false)
                      handleToolChange(nextTool)
                    }}
                    selectedInst={selectedInst}
                    onSelectInst={setSelectedInst}
                    selectedModule={selectedModule}
                    selectedModules={selectedModules}
                    onSelectedModulesChange={setSelectedModules}
                    moduleLayers={moduleLayers}
                    onModuleLayersChange={next => { pendingCellPackDefaultRef.current = null; setModuleLayers(next) }}
                    onToggleModuleLayer={toggleModuleLayer}
                    onFocusModule={setSelectedModule}
                    selectedBistGroup={selectedBistGroup}
                    onSelectBistGroup={handleSelectBistGroup}
                    selectedSet={selectedSet}
                    onSelectedSetChange={setSelectedSet}
                    colorBy={colorBy}
                    onColorByChange={setColorBy}
                    ahbHighlightInsts={ahbHighlightInsts}
                    userBounds={userBounds}
                    onUserBoundsChange={setUserBounds}
                    versionKey={detail.fp_version.id}
                    boundAnalyses={boundAnalyses}
                    boundStdUtils={boundStdUtils}
                    stdUtilContext={stdUtilContext}
                    utilProbes={utilProbes}
                    utilProbeResults={utilProbeResults}
                    onUtilProbesChange={setUtilProbes}
                    selectedUtilProbeId={selectedUtilProbeId}
                    onSelectUtilProbe={setSelectedUtilProbeId}
                    onInspectInstanceFromProbe={path => onInspectInstanceUtil(path)}
                    instanceUtilResult={instanceUtilResult}
                    instanceUtilColor={instanceUtilColor}
                    selectedInstanceClusterId={selectedInstanceClusterId}
                    onSelectInstanceCluster={setSelectedInstanceClusterId}
                    showInstanceTerritory={showInstanceTerritory}
                    showInstanceOutliers={showInstanceOutliers}
                    selectedUserBoundId={selectedUserBoundId}
                    onSelectUserBound={setSelectedUserBoundId}
                    showUserBoundViolations={showUserBoundViolations}
                    boundDrawMode={boundDrawMode}
                    boundDrawFfOnly={boundDrawFfOnly}
                    onCancelBoundDrawMode={() => setBoundDrawMode(false)}
                    onFinishDrawBound={handleFinishDrawBound}
                    onUpdateUserBoundGeometry={handleUpdateUserBoundGeometry}
                    userBlockages={userBlockages}
                    onUserBlockagesChange={setUserBlockages}
                    selectedBlockageId={selectedBlockageId}
                    onSelectBlockage={setSelectedBlockageId}
                    blockageDrawKind={blockageDrawKind}
                    onBlockageDrawKindChange={setBlockageDrawKind}
                    overrides={overrides}
                    onOverridesChange={setOverrides}
                    datapaths={datapaths}
                    mermaidSource={mermaidSource}
                    flowEdges={flowEdges}
                    flowView={flowView}
                    flowStepMode={flowStepMode}
                    flowStepUnit={flowStepUnit}
                    flowStep={flowStep}
                    onFlowStepModeChange={onFlowStepModeChange}
                    onFlowViewChange={onFlowViewChange}
                    onFlowStepChange={onFlowStepChange}
                    reviewPins={reviewPins}
                    onAddPinAt={handleAddPinAt}
                    allowReviewTools={!isWindowTabActive}
                    canWrite={canWrite}
                    onlyChangedTcl={onlyChangedTcl}
                    onOnlyChangedTclChange={setOnlyChangedTcl}
                    cleanSlateTcl={cleanSlateTcl}
                    onCleanSlateTclChange={setCleanSlateTcl}
                    miniDrcViolations={miniDrcViolations}
                    showMiniDrcOverlay={showMiniDrcOverlay}
                    miniDrcBadge={miniDrcBadge}
                    onOpenAutoPlacementDock={onOpenAutoPlacementDock}
                    onSaveProposal={handleSaveProposal}
                    isFullscreen={isFullscreen}
                    onToggleFullscreen={isSplit ? undefined : handleToggleFullscreen}
                    fullscreenContextLabel={isSplit ? undefined : fullscreenContextLabel}
                    floatingNavRightSpan={isFullscreen && !isSplit ? floatingNavRightSpan : 0}
                    floatingPanelZIndex={{ mod: floatingPanelZIndex.mod, cts: floatingPanelZIndex.cts, pt: floatingPanelZIndex.pt }}
                    onFocusFloatingPanel={bringFloatingPanelToFront}
                  />
                )}
              </div>

              {secondaryLeaves.map(leaf => {
                const initSrc = secondaryPaneConfigs[leaf.paneId] || {
                  projectId,
                  blockId: selectedBlockId,
                  fpId: selectedFpId,
                }
                const paneNum = leaf.orderIndex + 1
                const isFocused = focusedPaneId === leaf.paneId
                return (
                  <div
                    key={leaf.paneId}
                    data-pane-id={leaf.paneId}
                    className={`fp-split-pane is-split is-secondary${isFocused ? ' is-focused' : ''}`}
                    style={leafRectToStyle(leaf)}
                  >
                    <SecondarySplitPane
                      paneId={leaf.paneId}
                      paneNumber={paneNum}
                      paneCount={paneCount}
                      isFocused={isFocused}
                      isFullscreen={isFullscreen}
                      floatingNavCollapsed={floatingNavCollapsed}
                      projects={projects}
                      authRequest={auth.request}
                      initialSource={initSrc}
                      onFocus={() => focusPane(leaf.paneId)}
                      onSplit={axis => handleSplitPane(leaf.paneId, axis)}
                      onClose={() => handleCloseSplitPane(leaf.paneId)}
                      onOpenContextMenu={(pos, src) => openPaneContextMenu(leaf.paneId, pos, src)}
                      onCameraChange={cam => handlePaneCameraChange(leaf.paneId, cam)}
                      onRegisterController={handleRegisterSecondaryController}
                      onInspectorBindingChange={handleSecondaryInspectorBinding}
                      onOpenFloatingNav={() => {
                        setFloatingNavCollapsed(false)
                        bringFloatingPanelToFront('nav')
                      }}
                      blockTargetOverrides={blockTargetOverrides}
                      onSaveBlockTargetLvt={handleSaveBlockTargetLvt}
                      primaryCtsLink={primaryCtsLink}
                      primarySchematicLink={primarySchematicLink}
                      topBusTarget={initSrc.initialViewMode === 'top_bus' ? {
                        blockId: selectedBlockId,
                        blockName: blocks.find(b => (b.area_id || b.id) === selectedBlockId)?.name || initSrc.targetBlockName || '',
                        designName: detail?.fp_version.design_name || initSrc.targetDesignName || '',
                      } : null}
                      onTopBusResolvedColors={initSrc.initialViewMode === 'top_bus' ? onTopBusResolvedColors : undefined}
                    />
                  </div>
                )
              })}

              {isSplit && splitLayout.dividers.map(div => (
                <SplitDividerHandle
                  key={div.branchId}
                  divider={div}
                  hostRef={splitHostRef}
                  onRatioChange={handleSplitRatioChange}
                  onDraggingChange={setSplitResizing}
                />
              ))}
            </div>

            {detail?.scene && (
              <FloorplanAiCommandBar
                hostRef={aiCommandHostRef}
                stageRef={splitWorkspaceRef}
                stageBounds={aiStageBounds}
                collapsed={aiCommandCollapsed}
                onToggleCollapse={handleToggleAiCommandBar}
                focusSignal={aiFocusSignal}
                zIndex={isSplit ? 24 + floatingZOrder.indexOf('ai') : floatingPanelZIndex.ai}
                onFocus={() => bringFloatingPanelToFront('ai')}
                onInteractingChange={setAiInteracting}
                authRequest={auth.request}
                areaProjectId={areaProjectId || undefined}
                hasCtsPack={Boolean(isSecondaryFocused ? focusedSecondaryBinding!.ctsPackStore : ctsPackStore)}
                hasRoutingPack={Boolean(detail?.routing_pack || routingPackStore)}
                hasCompareScene={Boolean(detail?.compare_scene)}
                isSplit={isSplit}
                focusedPaneNumber={focusedPaneNumber}
                canWrite={canWrite}
              />
            )}
          </div>
          {!isFullscreen && (
            <div
              className="fp-inspector-resizer"
              role="separator"
              tabIndex={0}
              aria-label={t('오른쪽 패널 너비 조절')}
              aria-orientation="vertical"
              aria-valuemin={INSPECTOR_MIN_WIDTH}
              aria-valuemax={maxInspectorWidth}
              aria-valuenow={effectiveInspectorWidth}
              aria-valuetext={t('{{width}}픽셀', { width: effectiveInspectorWidth })}
              title={t('드래그로 오른쪽 패널 크기 조절 · 더블클릭하면 기본 너비로 복원')}
              onPointerDown={handleInspectorResizePointerDown}
              onPointerMove={handleInspectorResizePointerMove}
              onPointerUp={handleInspectorResizePointerUp}
              onPointerCancel={handleInspectorResizePointerCancel}
              onLostPointerCapture={handleInspectorResizeLostCapture}
              onKeyDown={handleInspectorResizeKeyDown}
              onDoubleClick={handleInspectorResizeDoubleClick}
            />
          )}
          <FloatingLegendPanel
            floating={isFullscreen}
            storageKey="design_atlas.fp.floating_nav.v1"
            className="fp-floating-nav"
            ariaLabel={t('Floorplan 플로팅 검토 패널')}
            title={<span>{t('검토 패널')}</span>}
            headerExtra={<span className="fp-fl-nav-tab-badge">{activeInspectorTabLabel}</span>}
            stageSize={{ w: fullscreenBounds.w, h: fullscreenBounds.h }}
            stageRef={workspaceGridRef}
            topInset={fullscreenBounds.topInset}
            bottomInset={fullscreenBounds.bottomInset}
            defaultTop={isSplit ? 82 : 12}
            defaultRight={12}
            defaultWidth={floatingNavDefaultWidth}
            defaultHeight={floatingNavDefaultHeight}
            defaultMaxWidth={760}
            defaultMaxHeightRatio={0.85}
            collapsedMaxWidth={320}
            minWidth={320}
            minHeight={220}
            zIndex={isSplit ? 24 + floatingZOrder.indexOf('nav') : floatingPanelZIndex.nav}
            onFocus={() => bringFloatingPanelToFront('nav')}
            collapsed={floatingNavCollapsed}
            onToggleCollapse={handleToggleFloatingNav}
            hideLabel={t('오른쪽 네비게이션바 숨기기 (한 줄로 접기)')}
            hideTitle={t('숨기기 (한 줄로 접기)')}
            expandLabel={t('오른쪽 네비게이션바 다시 보기')}
            expandTitle={t('다시 보기 (클릭하여 펼치기 · 드래그로 이동)')}
            resetLabel={t('검토 패널 위치·크기 초기화')}
            onInteractingChange={setFloatingNavInteracting}
            onAnchoredRightSpanChange={setFloatingNavRightSpan}
          >
            <FloorplanInspector
              scene={isSecondaryFocused ? focusedSecondaryBinding!.scene : (detail?.scene || null)}
              cellPackStore={isSecondaryFocused ? focusedSecondaryBinding!.cellPackStore : cellPackStore}
              cellPackLoading={isSecondaryFocused ? focusedSecondaryBinding!.cellPackLoading : cellPackLoading}
              cellNamePackStore={isSecondaryFocused ? focusedSecondaryBinding!.cellNamePackStore : cellNamePackStore}
              cellKindFilter={isSecondaryFocused ? focusedSecondaryBinding!.cellKindFilter : cellKindFilter}
              onCellKindFilterChange={isSecondaryFocused ? focusedSecondaryBinding!.onCellKindFilterChange : setCellKindFilter}
              highlightedCell={isSecondaryFocused ? focusedSecondaryBinding!.highlightedCell : highlightedCell}
              onFocusCell={
                isSecondaryFocused
                  ? focusedSecondaryBinding!.onFocusCell
                  : cell => {
                      setHighlightedCell(cell)
                      if (cell) {
                        const targetZoom = computeCellFocusMinZoom(detail?.scene?.die_bbox, cellPackStore?.avgCellHeightUm)
                        canvasHandleRef.current?.focusPoint(cell.x, cell.y, targetZoom)
                      }
                    }
              }
              ctsPackStore={isSecondaryFocused ? focusedSecondaryBinding!.ctsPackStore : ctsPackStore}
              ctsPackLoading={isSecondaryFocused ? focusedSecondaryBinding!.ctsPackLoading : ctsBusy}
              ctsView={isSecondaryFocused ? focusedSecondaryBinding!.ctsView : ctsView}
              onCtsViewChange={isSecondaryFocused ? focusedSecondaryBinding!.onCtsViewChange : handleCtsViewChange}
              scanPackStore={isSecondaryFocused ? focusedSecondaryBinding!.scanPackStore : scanPackStore}
              scanPackLoading={isSecondaryFocused ? focusedSecondaryBinding!.scanPackLoading : scanPackLoading}
              scanView={isSecondaryFocused ? focusedSecondaryBinding!.scanView : scanView}
              onScanViewChange={isSecondaryFocused ? focusedSecondaryBinding!.onScanViewChange : onScanViewChange}
              scanPanelTab={isSecondaryFocused ? focusedSecondaryBinding!.scanPanelTab : scanPanelTab}
              onScanPanelTabChange={isSecondaryFocused ? focusedSecondaryBinding!.onScanPanelTabChange : onScanPanelTabChange}
              onFocusScanBbox={
                isSecondaryFocused
                  ? focusedSecondaryBinding!.onFocusScanBbox
                  : (bbox, pad = 0.3) => canvasHandleRef.current?.focusBbox(bbox, pad)
              }
              onFocusScanPoint={
                isSecondaryFocused
                  ? focusedSecondaryBinding!.onFocusScanPoint
                  : (xUm, yUm, mz = 4) => canvasHandleRef.current?.focusPoint(xUm, yUm, mz)
              }
              pmkPackStore={isSecondaryFocused ? focusedSecondaryBinding!.pmkPackStore : pmkPackStore}
              pmkPackSummary={isSecondaryFocused ? focusedSecondaryBinding!.pmkPackSummary : (detail?.pmk_pack ?? null)}
              pmkPackLoading={isSecondaryFocused ? focusedSecondaryBinding!.pmkPackLoading : pmkPackLoading}
              pmkView={isSecondaryFocused ? focusedSecondaryBinding!.pmkView : pmkView}
              onPmkViewChange={isSecondaryFocused ? focusedSecondaryBinding!.onPmkViewChange : setPmkView}
              inspectorTab={isSecondaryFocused ? focusedSecondaryBinding!.inspectorTab : inspectorTab}
              onInspectorTabChange={isSecondaryFocused ? focusedSecondaryBinding!.onInspectorTabChange : handleInspectorTabChange}
              wizardStep={wizardStep}
              onWizardStepChange={setWizardStep}
              onEnterHardMacroTab={isSecondaryFocused ? focusedSecondaryBinding!.onEnterHardMacroTab : handleEnterHardMacroTab}
              onEnterCtsTab={isSecondaryFocused ? focusedSecondaryBinding!.onEnterCtsTab : handleEnterCtsTab}
              viewTransitionActive={isSecondaryFocused ? false : viewTransitionBusy}
              onScheduleViewTransition={isSecondaryFocused ? undefined : scheduleViewTransition}
              onCancelViewTransition={isSecondaryFocused ? undefined : cancelPendingViewTransition}
              ctsPanelTab={isSecondaryFocused ? focusedSecondaryBinding!.ctsPanelTab : ctsPanelTab}
              onCtsPanelTabChange={isSecondaryFocused ? focusedSecondaryBinding!.onCtsPanelTabChange : handleCtsPanelTabChange}
              ctsHoveredNodeId={isSecondaryFocused ? focusedSecondaryBinding!.ctsHoveredNodeId : ctsHoveredNodeId}
              onCtsHoverNode={isSecondaryFocused ? focusedSecondaryBinding!.onCtsHoverNode : setCtsHoveredNodeId}
              ctsHoveredSinkIdx={isSecondaryFocused ? focusedSecondaryBinding!.ctsHoveredSinkIdx : ctsHoveredSinkIdx}
              onCtsHoverSink={isSecondaryFocused ? focusedSecondaryBinding!.onCtsHoverSink : setCtsHoveredSinkIdx}
              inspectorWide={isInspectorWide}
              onToggleInspectorWide={isFullscreen ? undefined : () => {
                setCustomInspectorWidth(null)
                writeStoredInspectorWidth(null)
                setInspectorWidthOverride(isInspectorWide ? 'narrow' : 'wide')
              }}
              onFocusCtsPoint={
                isSecondaryFocused
                  ? focusedSecondaryBinding!.onFocusCtsPoint
                  : (xUm, yUm) => canvasHandleRef.current?.focusPoint(xUm, yUm, 1.8)
              }
              onOpenCtsTreeInSplit={(axis, mode) => handleOpenCtsTreeSplit(focusedPaneId, axis, mode)}
              onToggleAllInstances={isSecondaryFocused ? focusedSecondaryBinding!.onToggleAllInstances : handleToggleAllInstances}
              isTop={isSecondaryFocused ? focusedSecondaryBinding!.isTop : activeIsTop}
              selectedInst={isSecondaryFocused ? focusedSecondaryBinding!.selectedInst : selectedInst}
              onSelectInst={isSecondaryFocused ? focusedSecondaryBinding!.onSelectInst : setSelectedInst}
              selectedModule={isSecondaryFocused ? focusedSecondaryBinding!.selectedModule : selectedModule}
              selectedModules={isSecondaryFocused ? focusedSecondaryBinding!.selectedModules : selectedModules}
              onSelectedModulesChange={isSecondaryFocused ? focusedSecondaryBinding!.onSelectedModulesChange : setSelectedModules}
              onSelectModule={isSecondaryFocused ? focusedSecondaryBinding!.onSelectModule : handleSelectModule}
              onFocusModule={isSecondaryFocused ? focusedSecondaryBinding!.onFocusModule : setSelectedModule}
              moduleLayers={isSecondaryFocused ? focusedSecondaryBinding!.moduleLayers : moduleLayers}
              mermaidSource={isSecondaryFocused ? '' : mermaidSource}
              flowEdges={isSecondaryFocused ? [] : flowEdges}
              onApplyMermaidDataPath={isSecondaryFocused ? undefined : onApplyMermaidDataPath}
              onClearMermaidDataPath={isSecondaryFocused ? undefined : onClearMermaidDataPath}
              onModuleLayersChange={
                isSecondaryFocused
                  ? focusedSecondaryBinding!.onModuleLayersChange
                  : next => { pendingCellPackDefaultRef.current = null; setModuleLayers(next) }
              }
              onToggleModuleLayer={isSecondaryFocused ? focusedSecondaryBinding!.onToggleModuleLayer : toggleModuleLayer}
              onClearModuleLayers={
                isSecondaryFocused
                  ? focusedSecondaryBinding!.onClearModuleLayers
                  : () => { pendingCellPackDefaultRef.current = null; setModuleLayers([]); setSelectedModules([]); setSelectedModule('') }
              }
              selectedSet={isSecondaryFocused ? focusedSecondaryBinding!.selectedSet : selectedSet}
              onSelectedSetChange={isSecondaryFocused ? focusedSecondaryBinding!.onSelectedSetChange : setSelectedSet}
              overrides={isSecondaryFocused ? EMPTY_OVERRIDES_MAP : overrides}
              onOverridesChange={isSecondaryFocused ? undefined : setOverrides}
              userBlockages={isSecondaryFocused ? undefined : userBlockages}
              onUserBlockagesChange={isSecondaryFocused ? undefined : setUserBlockages}
              selectedBlockageId={isSecondaryFocused ? null : selectedBlockageId}
              onSelectBlockage={isSecondaryFocused ? undefined : setSelectedBlockageId}
              onFocusBlockage={isSecondaryFocused ? undefined : handleFocusBlockage}
              blockageDrawKind={isSecondaryFocused ? null : blockageDrawKind}
              onBlockageDrawKindChange={isSecondaryFocused ? undefined : setBlockageDrawKind}
              onEnsureHaloLayerOn={isSecondaryFocused ? undefined : handleEnsureHaloLayerOn}
              metrics={isSecondaryFocused ? focusedSecondaryBinding!.metrics : (detail?.metrics || null)}
              cellComposition={isSecondaryFocused ? (focusedSecondaryBinding!.cellComposition ?? null) : cellComposition}
              ppaContext={isSecondaryFocused ? null : ppaContext}
              onHighlightPpaFindings={isSecondaryFocused ? undefined : onHighlightPpaFindings}
              onOpenPpaSplitCompare={isSecondaryFocused ? undefined : onOpenPpaSplitCompare}
              onFocusPpaHier={isSecondaryFocused ? undefined : onFocusPpaHier}
              activeDensityMap={isSecondaryFocused ? focusedSecondaryBinding!.activeDensityMap : activeDensityMap}
              onToggleDensityMap={isSecondaryFocused ? focusedSecondaryBinding!.onToggleDensityMap : handleToggleDensityMap}
              targetLvtPct={isSecondaryFocused ? focusedSecondaryBinding!.targetLvtPct : primaryTargetLvtPct}
              canEditTargetLvt={isSecondaryFocused ? focusedSecondaryBinding!.canEditTargetLvt : Boolean(canWrite && selectedBlockId)}
              onSaveTargetLvtPct={isSecondaryFocused ? focusedSecondaryBinding!.onSaveTargetLvtPct : handleSavePrimaryTargetLvt}
              vtTargetDraft={isSecondaryFocused ? focusedSecondaryBinding!.vtTargetDraft : primaryVtTargetDraft}
              onVtTargetDraftChange={isSecondaryFocused ? focusedSecondaryBinding!.onVtTargetDraftChange : setPrimaryVtTargetDraft}
              vtSplitLlp={isSecondaryFocused ? focusedSecondaryBinding!.vtSplitLlp : vtSplitLlp}
              onVtSplitLlpChange={isSecondaryFocused ? focusedSecondaryBinding!.onVtSplitLlpChange : setVtSplitLlp}
              availableUploads={isSecondaryFocused ? focusedSecondaryBinding!.availableUploads : blockUploads}
              selectedUploadId={isSecondaryFocused ? focusedSecondaryBinding!.selectedUploadId : selectedUploadId}
              onSelectUploadId={isSecondaryFocused ? focusedSecondaryBinding!.onSelectUploadId : setSelectedUploadId}
              overallVerdict={overallVerdict}
              onOverallVerdictChange={setOverallVerdict}
              summaryNote={summaryNote}
              onSummaryNoteChange={setSummaryNote}
              checklistTemplate={activeChecklistTpl}
              checklistCopiedFrom={workspace?.checklist_template.copied_from}
              onSaveChecklistTemplate={handleSaveChecklistTemplate}
              onOpenChecklistReuse={() => openReuseDialog('project')}
              checklistVerdicts={checklistVerdicts}
              onChecklistVerdictsChange={setChecklistVerdicts}
              reviewPins={reviewPins}
              onReviewPinsChange={setReviewPins}
              ahbSramList={ahbSramList}
              onAhbSramListChange={setAhbSramList}
              highlightAhbOnCanvas={highlightAhbOnCanvas}
              onHighlightAhbOnCanvasChange={setHighlightAhbOnCanvas}
              blockName={selectedBlock?.name}
              userBounds={userBounds}
              onUserBoundsChange={setUserBounds}
              boundAnalyses={boundAnalyses}
              boundStdUtils={boundStdUtils}
              instanceUtilPath={instanceUtilPath}
              instanceUtilResult={instanceUtilResult}
              instanceUtilOptions={instanceUtilOptions}
              onInspectInstanceUtil={onInspectInstanceUtil}
              onInstanceUtilOptionsChange={onInstanceUtilOptionsChange}
              selectedInstanceClusterId={selectedInstanceClusterId}
              onSelectInstanceCluster={setSelectedInstanceClusterId}
              showInstanceTerritory={showInstanceTerritory}
              onShowInstanceTerritoryChange={setShowInstanceTerritory}
              showInstanceOutliers={showInstanceOutliers}
              onShowInstanceOutliersChange={setShowInstanceOutliers}
              onFocusUtilBbox={onFocusUtilBbox}
              onFocusUtilPoint={onFocusUtilPoint}
              onPinClusterAsUtilProbe={onPinClusterAsUtilProbe}
              selectedUserBoundId={selectedUserBoundId}
              onSelectUserBound={setSelectedUserBoundId}
              onFocusUserBound={handleFocusUserBound}
              showUserBoundViolations={showUserBoundViolations}
              onShowUserBoundViolationsChange={setShowUserBoundViolations}
              boundDrawMode={boundDrawMode}
              onBoundDrawModeChange={handleBoundDrawModeChange}
              boundDrawFfOnly={boundDrawFfOnly}
              onBoundDrawFfOnlyChange={setBoundDrawFfOnly}
              boundPreferredTool={boundPreferredTool}
              onBoundPreferredToolChange={setBoundPreferredTool}
              onEnsureBoundsLayerOn={handleEnsureBoundsLayerOn}
              onHighlightBoundTargets={handleHighlightBoundTargets}
              checklistViews={resolvedChecklistViews}
              activeChecklistView={activeChecklistView}
              onSelectChecklistView={handleSelectChecklistView}
              onAddChecklistView={handleAddChecklistView}
              onRemoveChecklistView={handleRemoveChecklistView}
              onUpdateChecklistViewCaption={handleUpdateChecklistViewCaption}
              onResetChecklistView={handleResetChecklistView}
              customViews={customViews}
              activeCustomViewId={activeCustomViewId}
              onSelectCustomView={handleSelectCustomView}
              onAddCustomView={() => { handleAddCustomView() }}
              onRemoveCustomView={handleRemoveCustomView}
              onUpdateCustomViewCaption={handleUpdateCustomViewCaption}
              onSaveReview={handleSaveReview}
              reviewDirty={reviewDirty}
              onOpenConfluence={openPublishDialog}
              detailLoadSeq={isSecondaryFocused ? focusedSecondaryBinding!.detailLoadSeq : detailLoadSeq}
              canWrite={isSecondaryFocused ? false : canWrite}
              linkedPaneBanner={isSplit ? {
                paneNumber: focusedPaneNumber,
                contextText: focusedContextText,
                isSecondary: isSecondaryFocused,
                onFocusPrimary: () => focusPane(PRIMARY_PANE_ID),
              } : null}
              hideReviewTab={isSecondaryFocused}
            />
          </FloatingLegendPanel>
        </div>
  )
}
