import { useRef } from 'react'
import { type CanvasHandle, type CanvasTool } from '../FloorplanCanvas'
import type { FloorplanCommandHost, PaneCommandAccessor } from '../floorplanCommandEngine'
import { type InspectorTab } from '../FloorplanInspector'
import { type PaneDbSource, type SecondaryPaneController, type SplitPaneViewMode } from '../FloorplanSplitPane'
import { PRIMARY_PANE_ID, updateBranchRatio, type SplitAxis, type SplitNode } from '../splitLayout'
import { type ReuseDialogTab, type SaveViewerPresetDialogInput } from '../ChecklistReuseDialog'
import { type ViewerPreset, type ViewerPresetApplyMode, type ViewerPresetKind, type ViewerPresetViewEntry } from '../viewerPresets'
import { type CtsPanelTab, type CtsTreeGraphMode } from '../CtsAnalyzerDock'
import type { SchematicTraceHandle } from '../schematicTraceApi'
import { normalizeDensityMapMode, type DensityMapMode } from '../densityMap'
import { pickLatestStageVersion, resolveVersionStage, type DesignStep } from '../designSteps'
import { type RebindReport } from '../checklistReuse'
import { type ModuleLayer } from '../moduleContours'
import { type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from '../mermaidDataPath'
import { type CellPackStore } from '../cellPack'
import { type CellKindFilter, type CellNamePackStore, type ResolvedCellNameEntry } from '../cellNamePack'
import { type PinPackStore } from '../pinPack'
import { type PmkPackStore, type PmkViewState } from '../pmkPack'
import { type RoutingPackStore } from '../routingPack'
import { type CtsPackStore, type CtsViewState } from '../ctsPack'
import { type ScanPackStore, type ScanPanelTab, type ScanViewState } from '../scanPack'
import { type AhbSramEntry, type BlockageKind, type ChecklistTemplateItem, type ChecklistVerdict, type ChecklistViewConfig, type ColorBy, type DatapathFlow, type EditableBlockage, type FloorplanCellCompositionData, type FloorplanVersionDetail, type FloorplanWorkspaceData, type MacroOverride, type ReviewPin } from '../floorplanApi'
import { type BoundContainmentSummary, type BoundSourceTool, type UserFloorplanBound } from '../boundCommands'
import type {
  InstanceStdUtilResult,
  InstanceUtilOptions,
  RegionStdUtilResult,
  StdUtilRasterContext,
  UtilProbeRegion,
} from '../stdUtilization'
import { type ViewerTabRecord } from './pageHelpers'
import { useTranslation } from 'react-i18next'

export interface UseFloorplanCommandHostParams {
  paneOrderById: Map<string, number>
  selectedFpId: string
  primaryContextText: string
  detail: FloorplanVersionDetail | null
  cellComposition?: FloorplanCellCompositionData | null
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  pinPackStore: PinPackStore | null
  pmkPackStore: PmkPackStore | null
  pmkView: PmkViewState
  setPmkView: import("react").Dispatch<import("react").SetStateAction<PmkViewState>>
  setPmkPackRequested: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setRoutingPackRequested: import("react").Dispatch<import("react").SetStateAction<boolean>>
  ctsPackStore: CtsPackStore | null
  scanPackStore: ScanPackStore | null
  scanView: ScanViewState
  scanPanelTab: ScanPanelTab
  setScanView: import("react").Dispatch<import("react").SetStateAction<ScanViewState>>
  setScanPanelTab: import("react").Dispatch<import("react").SetStateAction<ScanPanelTab>>
  routingPackStore: RoutingPackStore | null
  canvasHandleRef: import("react").RefObject<CanvasHandle | null>
  activeDensityMap: DensityMapMode
  colorBy: ColorBy
  moduleLayers: ModuleLayer[]
  selectedInst: string
  selectedModule: string
  selectedModules: string[]
  cellKindFilter: CellKindFilter
  primaryPaneMode: SplitPaneViewMode
  ctsView: CtsViewState
  inspectorTab: InspectorTab
  ctsPanelTab: CtsPanelTab
  setActiveDensityMap: import("react").Dispatch<import("react").SetStateAction<DensityMapMode>>
  setColorBy: import("react").Dispatch<import("react").SetStateAction<ColorBy>>
  setModuleLayers: import("react").Dispatch<import("react").SetStateAction<ModuleLayer[]>>
  setSelectedInst: import("react").Dispatch<import("react").SetStateAction<string>>
  setSelectedModule: import("react").Dispatch<import("react").SetStateAction<string>>
  setSelectedModules: import("react").Dispatch<import("react").SetStateAction<string[]>>
  setCellKindFilter: import("react").Dispatch<import("react").SetStateAction<CellKindFilter>>
  setPrimaryPaneMode: import("react").Dispatch<import("react").SetStateAction<SplitPaneViewMode>>
  setHighlightedCell: import("react").Dispatch<import("react").SetStateAction<ResolvedCellNameEntry | null>>
  handleCtsViewChange: (next: CtsViewState) => void
  handleInspectorTabChange: (nextTab: InspectorTab) => void
  handleCtsPanelTabChange: (next: CtsPanelTab) => void
  splitLayout: { leaves: import("../splitLayout").SplitLeafRect[]; dividers: import("../splitLayout").SplitDividerRect[]; }
  secondaryControllersRef: import("react").RefObject<Map<string, SecondaryPaneController>>
  projectId: string
  selectedBlockId: string
  projects: import("@/features/atlas/atlasContext").AtlasProject[]
  project: import("@/features/atlas/atlasContext").AtlasProject | undefined
  selectedBlock: import("@/features/atlas/atlasContext").AtlasBlock | undefined
  activeIsTop: boolean
  canWrite: boolean
  auth: import("@/features/auth/useDashboardAuth").DashboardAuth
  workspace: FloorplanWorkspaceData | null
  compareFpId: string
  compareCellPackStore: CellPackStore | null
  densityDeltaOn: boolean
  isFullscreen: boolean
  isSplit: boolean
  cameraSync: boolean
  focusedPaneId: string
  viewerTabs: ViewerTabRecord[]
  activeViewerTabId: string
  tool: CanvasTool
  selectedBistGroup: string
  selectedSet: Set<string>
  highlightAhbOnCanvas: boolean
  overrides: Map<string, MacroOverride>
  userBounds: UserFloorplanBound[]
  boundAnalyses: Map<string, BoundContainmentSummary>
  boundStdUtils?: Map<string, RegionStdUtilResult>
  stdUtilContext?: StdUtilRasterContext | null
  utilProbes?: UtilProbeRegion[]
  utilProbeResults?: Map<string, RegionStdUtilResult>
  selectedUtilProbeId?: string | null
  instanceUtilPath?: string | null
  instanceUtilOptions?: InstanceUtilOptions
  instanceUtilResult?: InstanceStdUtilResult | null
  showInstanceTerritory?: boolean
  showInstanceOutliers?: boolean
  showUserBoundViolations: boolean
  selectedUserBoundId: string | null
  reviewPins: ReviewPin[]
  checklistVerdicts: ChecklistVerdict[]
  activeChecklistItems: ChecklistTemplateItem[]
  resolvedChecklistViews: Record<string, ChecklistViewConfig[]>
  checklistViews: Record<string, ChecklistViewConfig[]>
  activeChecklistView: { itemId: string; viewId: string; itemNumber: number; itemTitle: string; } | null
  customViews: ChecklistViewConfig[]
  activeCustomViewId: string | null
  overallVerdict: "PENDING" | "PASS" | "WARN" | "ACTION"
  summaryNote: string
  wizardStep: number | "summary"
  personalViewerPresets: ViewerPreset[]
  sharedViewerPresets: ViewerPreset[]
  floatingNavCollapsed: boolean
  userBlockages: EditableBlockage[]
  selectedBlockageId: string | null
  blockageDrawKind: BlockageKind | null
  ahbSramList: AhbSramEntry[]
  datapaths: DatapathFlow[]
  mermaidSource: string
  flowEdges: DataFlowEdge[]
  flowView: FlowView | null
  flowStepMode: FlowStepMode
  flowStepUnit: FlowStepUnit
  flowStep: number
  boundDrawMode: boolean
  boundDrawFfOnly: boolean
  boundPreferredTool: BoundSourceTool
  onlyChangedTcl: boolean
  cleanSlateTcl?: boolean
  setCleanSlateTcl?: import("react").Dispatch<import("react").SetStateAction<boolean>>
  autoPlacementJob?: import("../autoPlacementApi").AutoPlacementJobRecord | null
  selectedAutoPlacementCandidateId?: string | null
  goldenPoolSummary?: import("../autoPlacementApi").GoldenPoolSummaryResponse | null
  miniDrcReport?: import("../drc/miniDrcEngine").MiniDrcReport | null
  showMiniDrcOverlay?: boolean
  setShowMiniDrcOverlay?: (on: boolean, openDock?: boolean) => void
  runAutoPlacement?: (opts: {
    mode?: 'top_partition' | 'macro_place' | 'clean_slate_re_floorplan'
    ignoreExistingCells?: boolean
    targetUtil?: number
    haloUm?: number
    channelUm?: number
    pdnSnap?: boolean
    respectBlockages?: boolean
    enableGwtw?: boolean
    applyBest?: boolean
    vlmConnectionId?: string
    vlmModelId?: string
    imagePackingMode?: 'auto' | 'multi' | 'composite'
    llmRounds?: number
    forbidSramRot90?: boolean
    forbidAnalogOrientChange?: boolean
    useGoldenPool?: boolean
    goldenProjectFilter?: string
  }) => Promise<{ ok: boolean; detail: string }>
  selectAutoPlacementCandidate?: (opts: { candidateId?: string; index?: number; apply?: boolean }) => { ok: boolean; detail: string }
  saveAutoPlacementDecision?: (opts: {
    title: string
    approvalReason?: string
    applicabilityConditions?: string
    isCorpusEnabled?: boolean
  }) => Promise<{ ok: boolean; detail: string }>
  registerGoldenFp?: (opts: {
    registered?: boolean
    note?: string
  }) => Promise<{ ok: boolean; detail: string }>
  buildGoldenPlaybookLoo?: (opts: {
    projectFilter?: string
    vlmConnectionId?: string
    vlmModelId?: string
    imagePackingMode?: 'auto' | 'multi' | 'composite'
    llmRounds?: number
    forbidSramRot90?: boolean
  }) => Promise<{ ok: boolean; detail: string }>
  showStepProgression: boolean
  inspectorWidthOverride: "auto" | "narrow" | "wide"
  topReviewMode: "planner" | "viewer"
  selectedUploadId: string
  versionGroups: import("../designSteps").CatalogVersionGroup<import("../floorplanApi").FloorplanVersionSummary>[]
  canManageSharedViewerPresets: boolean
  activeChecklistTpl: ChecklistTemplateItem[]
  setDensityDeltaOn: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setCompareFpId: import("react").Dispatch<import("react").SetStateAction<string>>
  selectSnapshot: (nextId: string, nextStep: DesignStep | null, nativeVerId?: string | null) => boolean
  setIsFullscreen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  bringFloatingPanelToFront: (panel: "cts" | "pt" | "mod" | "nav" | "ai") => void
  setFloatingNavCollapsed: import("react").Dispatch<import("react").SetStateAction<boolean>>
  handleToolChange: (nextTool: CanvasTool) => void
  handleSelectBistGroup: (group: string) => void
  setSelectedSet: import("react").Dispatch<import("react").SetStateAction<Set<string>>>
  setHighlightAhbOnCanvas: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setOverrides: import("react").Dispatch<import("react").SetStateAction<Map<string, MacroOverride>>>
  setUserBounds: import("react").Dispatch<import("react").SetStateAction<UserFloorplanBound[]>>
  setUtilProbes?: (next: UtilProbeRegion[]) => void
  setSelectedUtilProbeId?: (id: string | null) => void
  onInspectInstanceUtil?: (path: string | null) => void
  onInstanceUtilOptionsChange?: (patch: Partial<InstanceUtilOptions>) => void
  setSelectedInstanceClusterId?: (clusterId: number | null) => void
  setShowInstanceTerritory?: (show: boolean) => void
  setShowInstanceOutliers?: (show: boolean) => void
  setSelectedUserBoundId: import("react").Dispatch<import("react").SetStateAction<string | null>>
  setShowUserBoundViolations: import("react").Dispatch<import("react").SetStateAction<boolean>>
  handleHighlightBoundTargets: (nodePaths: string[], _boundName: string, color?: string, ffOnly?: boolean) => void
  setUserBlockages: import("react").Dispatch<import("react").SetStateAction<EditableBlockage[]>>
  setSelectedBlockageId: import("react").Dispatch<import("react").SetStateAction<string | null>>
  setBlockageDrawKind: import("react").Dispatch<import("react").SetStateAction<BlockageKind | null>>
  setAhbSramList: import("react").Dispatch<import("react").SetStateAction<AhbSramEntry[]>>
  setDatapaths: import("react").Dispatch<import("react").SetStateAction<DatapathFlow[]>>
  handleApplyMermaidDataPath: (payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowView?: FlowView | null
    flowStepMode?: FlowStepMode
    flowStepUnit?: FlowStepUnit
    flowStep?: number
    enableDatapathsLayer?: boolean
  }) => void
  handleClearMermaidDataPath: (opts?: { clearLayers?: boolean }) => void
  setFlowView: (view: FlowView | null) => void
  setFlowStepMode: (mode: FlowStepMode) => void
  setFlowStepUnit: (unit: FlowStepUnit) => void
  setFlowStep: (step: number) => void
  setBoundDrawMode: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setBoundDrawFfOnly: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setBoundPreferredTool: import("react").Dispatch<import("react").SetStateAction<BoundSourceTool>>
  setOnlyChangedTcl: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setShowStepProgression: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setInspectorWidthOverride: import("react").Dispatch<import("react").SetStateAction<"auto" | "narrow" | "wide">>
  setTopReviewMode: (mode: 'planner' | 'viewer') => boolean
  unsavedChanges: { review: boolean; movedMacros: number }
  setSelectedUploadId: import("react").Dispatch<import("react").SetStateAction<string>>
  openReuseDialog: (initial?: ReuseDialogTab) => void
  setReuseOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  openScope: (projectId: string, blockId?: string) => boolean
  openHome: () => boolean
  handleReorderViewerTabs: (fromTabId: string, toIndex: number) => void
  setSplitRoot: import("react").Dispatch<import("react").SetStateAction<SplitNode>>
  handleOpenCtsTreeSplit: (sourcePaneId: string, axis: SplitAxis, graphMode?: CtsTreeGraphMode) => void
  handleOpenSchematicSplit: (sourcePaneId: string, axis?: SplitAxis, opts?: { target?: string; direction?: 'fanin' | 'fanout' | 'both'; depth?: number }) => void
  primarySchematicHandleRef: import("react").RefObject<SchematicTraceHandle | null>
  handleTogglePaneViewMode: (paneId: string, nextMode: SplitPaneViewMode) => void
  handleSavePrimaryTargetLvt: (nextVal: number | null) => Promise<void>
  handleSetProjectTopBlock: (topBlockId: string | null) => Promise<void>
  setFavorite: (projectId: string, blockId: string | null, favorite: boolean) => Promise<void>
  isFavoriteProject: boolean
  isFavoriteBlock: boolean
  handleSaveViewerPreset: (input: SaveViewerPresetDialogInput) => Promise<ViewerPreset>
  handleDeleteViewerPreset: (preset: ViewerPreset) => Promise<void>
  handleSaveChecklistTemplate: (items: ChecklistTemplateItem[]) => Promise<void>
  setReviewPins: import("react").Dispatch<import("react").SetStateAction<ReviewPin[]>>
  setChecklistVerdicts: import("react").Dispatch<import("react").SetStateAction<ChecklistVerdict[]>>
  setOverallVerdict: import("react").Dispatch<import("react").SetStateAction<"PENDING" | "PASS" | "WARN" | "ACTION">>
  setSummaryNote: import("react").Dispatch<import("react").SetStateAction<string>>
  setWizardStep: import("react").Dispatch<import("react").SetStateAction<number | "summary">>
  checklistActionsRef: import("react").RefObject<{ selectChecklistView: (itemId: string, viewId: string, itemNumber: number, itemTitle: string, opts?: { skipHardMacroSnapshot?: boolean; matchAnyItemTab?: boolean; }) => void; addChecklistView: (itemId: string, itemNumber: number, itemTitle: string, explicitCaption?: string) => ChecklistViewConfig | null; removeChecklistView: (itemId: string, viewId: string) => void; updateChecklistViewCaption: (itemId: string, viewId: string, caption: string) => void; resetChecklistView: (itemId: string, viewId: string, itemNumber: number, itemTitle: string) => void; addCustomView: (explicitCaption?: string) => ChecklistViewConfig | null; selectCustomView: (viewId: string) => void; removeCustomView: (viewId: string) => void; updateCustomViewCaption: (viewId: string, caption: string) => void; restoreChecklistViewsState: (prevChecklistViews: Record<string, ChecklistViewConfig[]>, prevCustomViews: ChecklistViewConfig[]) => void; }>
  handleAddWindowTab: (customTitle?: string) => void
  handleSelectViewerTab: (tabId: string) => void
  handleRenameViewerTab: (tabId: string, rawTitle: string) => void
  handleCloseViewerTab: (tabId: string) => void
  handleSplitPane: (sourcePaneId: string, axis: SplitAxis, targetFpId?: string) => void
  handleApplyCompareLayout: (cfg: { layout: "row" | "col" | "grid"; cameraSync: boolean; panes: PaneDbSource[]; }) => void
  focusPane: (paneId: string) => void
  handleCloseSplitPane: (targetPaneId: string) => void
  handleUnsplitAll: () => void
  handleSwapTwoPanes: () => void
  setCameraSync: import("react").Dispatch<import("react").SetStateAction<boolean>>
  handleApplyViewerPreset: (source: { name: string; preset_kind: ViewerPresetKind; views: ViewerPresetViewEntry[]; active_view_index: number; }, mode: ViewerPresetApplyMode, preserveCamera: boolean) => RebindReport | null
  openPublishDialog: () => void
  copyShareLink?: (override?: { title?: string }) => Promise<{ ok: boolean; url?: string; copied?: boolean; hasUnsaved?: boolean; error?: string }>
  handleSaveReview: () => Promise<void>
  handleSaveProposal: (title: string, note: string) => Promise<void>
  setNotice: import("react").Dispatch<import("react").SetStateAction<string>>
  ppaContext?: import("../floorplanApi").FloorplanPpaContext | null
  handleHighlightPpaFindings?: (verdicts?: string[]) => void
  handleOpenPpaSplitCompare?: () => void
}

export function useFloorplanCommandHost({
  paneOrderById,
  selectedFpId,
  primaryContextText,
  detail,
  cellComposition = null,
  cellPackStore,
  cellNamePackStore,
  pinPackStore,
  pmkPackStore,
  pmkView,
  setPmkView,
  setPmkPackRequested,
  setRoutingPackRequested,
  ctsPackStore,
  scanPackStore,
  scanView,
  scanPanelTab,
  setScanView,
  setScanPanelTab,
  routingPackStore,
  canvasHandleRef,
  activeDensityMap,
  colorBy,
  moduleLayers,
  selectedInst,
  selectedModule,
  selectedModules,
  cellKindFilter,
  primaryPaneMode,
  ctsView,
  inspectorTab,
  ctsPanelTab,
  setActiveDensityMap,
  setColorBy,
  setModuleLayers,
  setSelectedInst,
  setSelectedModule,
  setSelectedModules,
  setCellKindFilter,
  setPrimaryPaneMode,
  setHighlightedCell,
  handleCtsViewChange,
  handleInspectorTabChange,
  handleCtsPanelTabChange,
  splitLayout,
  secondaryControllersRef,
  projectId,
  selectedBlockId,
  projects,
  project,
  selectedBlock,
  activeIsTop,
  canWrite,
  unsavedChanges,
  auth,
  workspace,
  compareFpId,
  compareCellPackStore,
  densityDeltaOn,
  isFullscreen,
  isSplit,
  cameraSync,
  focusedPaneId,
  viewerTabs,
  activeViewerTabId,
  tool,
  selectedBistGroup,
  selectedSet,
  highlightAhbOnCanvas,
  overrides,
  userBounds,
  boundAnalyses,
  boundStdUtils,
  stdUtilContext,
  utilProbes,
  utilProbeResults,
  selectedUtilProbeId,
  instanceUtilPath,
  instanceUtilOptions,
  instanceUtilResult,
  showInstanceTerritory,
  showInstanceOutliers,
  showUserBoundViolations,
  selectedUserBoundId,
  reviewPins,
  checklistVerdicts,
  activeChecklistItems,
  resolvedChecklistViews,
  checklistViews,
  activeChecklistView,
  customViews,
  activeCustomViewId,
  overallVerdict,
  summaryNote,
  wizardStep,
  personalViewerPresets,
  sharedViewerPresets,
  floatingNavCollapsed,
  userBlockages,
  selectedBlockageId,
  blockageDrawKind,
  ahbSramList,
  datapaths,
  mermaidSource,
  flowEdges,
  flowView,
  flowStepMode,
  flowStepUnit,
  flowStep,
  boundDrawMode,
  boundDrawFfOnly,
  boundPreferredTool,
  onlyChangedTcl,
  cleanSlateTcl,
  setCleanSlateTcl,
  autoPlacementJob,
  selectedAutoPlacementCandidateId,
  goldenPoolSummary,
  miniDrcReport,
  showMiniDrcOverlay,
  setShowMiniDrcOverlay,
  runAutoPlacement,
  selectAutoPlacementCandidate,
  saveAutoPlacementDecision,
  registerGoldenFp,
  buildGoldenPlaybookLoo,
  showStepProgression,
  inspectorWidthOverride,
  topReviewMode,
  selectedUploadId,
  versionGroups,
  canManageSharedViewerPresets,
  activeChecklistTpl,
  setDensityDeltaOn,
  setCompareFpId,
  selectSnapshot,
  setIsFullscreen,
  bringFloatingPanelToFront,
  setFloatingNavCollapsed,
  handleToolChange,
  handleSelectBistGroup,
  setSelectedSet,
  setHighlightAhbOnCanvas,
  setOverrides,
  setUserBounds,
  setUtilProbes,
  setSelectedUtilProbeId,
  onInspectInstanceUtil,
  onInstanceUtilOptionsChange,
  setSelectedInstanceClusterId,
  setShowInstanceTerritory,
  setShowInstanceOutliers,
  setSelectedUserBoundId,
  setShowUserBoundViolations,
  handleHighlightBoundTargets,
  setUserBlockages,
  setSelectedBlockageId,
  setBlockageDrawKind,
  setAhbSramList,
  setDatapaths,
  handleApplyMermaidDataPath,
  handleClearMermaidDataPath,
  setFlowView,
  setFlowStepMode,
  setFlowStepUnit,
  setFlowStep,
  setBoundDrawMode,
  setBoundDrawFfOnly,
  setBoundPreferredTool,
  setOnlyChangedTcl,
  setShowStepProgression,
  setInspectorWidthOverride,
  setTopReviewMode,
  setSelectedUploadId,
  openReuseDialog,
  setReuseOpen,
  openScope,
  openHome,
  handleReorderViewerTabs,
  setSplitRoot,
  handleOpenCtsTreeSplit,
  handleOpenSchematicSplit,
  primarySchematicHandleRef,
  handleTogglePaneViewMode,
  handleSavePrimaryTargetLvt,
  handleSetProjectTopBlock,
  setFavorite,
  isFavoriteProject,
  isFavoriteBlock,
  handleSaveViewerPreset,
  handleDeleteViewerPreset,
  handleSaveChecklistTemplate,
  setReviewPins,
  setChecklistVerdicts,
  setOverallVerdict,
  setSummaryNote,
  setWizardStep,
  checklistActionsRef,
  handleAddWindowTab,
  handleSelectViewerTab,
  handleRenameViewerTab,
  handleCloseViewerTab,
  handleSplitPane,
  handleApplyCompareLayout,
  focusPane,
  handleCloseSplitPane,
  handleUnsplitAll,
  handleSwapTwoPanes,
  setCameraSync,
  handleApplyViewerPreset,
  openPublishDialog,
  copyShareLink,
  handleSaveReview,
  handleSaveProposal,
  setNotice,
  ppaContext = null,
  handleHighlightPpaFindings,
  handleOpenPpaSplitCompare,
}: UseFloorplanCommandHostParams) {
  const { t } = useTranslation()
  const aiCommandHostRef = useRef<FloorplanCommandHost | null>(null)
  const primaryPaneAccessor: PaneCommandAccessor = {
    paneId: PRIMARY_PANE_ID,
    paneNumber: paneOrderById.get(PRIMARY_PANE_ID) || 1,
    isPrimary: true,
    fpId: selectedFpId,
    contextText: primaryContextText,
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
    requestPmkPack: () => setPmkPackRequested(true),
    setPmkView: next => setPmkView(next),
    hasNetRoutePack: Boolean(detail?.net_route_pack),
    hasConnectivityPack: Boolean(detail?.connectivity_pack),
    hasRoutingPack: Boolean(detail?.routing_pack),
    requestRoutingPack: () => setRoutingPackRequested(true),
    ctsPackStore,
    scanPackStore,
    hasScanPack: Boolean(detail?.scan_pack || scanPackStore),
    scanView,
    scanPanelTab,
    setScanView: patch => setScanView(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch })),
    setScanPanelTab: next => setScanPanelTab(next),
    routingPackStore,
    canvasHandle: canvasHandleRef.current,
    activeDensityMap,
    colorBy,
    moduleLayers,
    selectedInst,
    selectedModule,
    selectedModules,
    cellKindFilter,
    paneViewMode: primaryPaneMode,
    ctsView,
    inspectorTab,
    ctsPanelTab,
    setDensityMap: next => setActiveDensityMap(next),
    setColorBy: next => setColorBy(next),
    setModuleLayers: next => setModuleLayers(next),
    setSelectedInst: next => setSelectedInst(next),
    setSelectedModule: next => setSelectedModule(next),
    setSelectedModules: next => setSelectedModules(next),
    setCellKindFilter: next => setCellKindFilter(next),
    setPaneViewMode: next => setPrimaryPaneMode(next),
    setHighlightedCell: next => setHighlightedCell(next),
    setCtsView: next => handleCtsViewChange(next),
    setInspectorTab: next => handleInspectorTabChange(next),
    setCtsPanelTab: next => handleCtsPanelTabChange(next),
  }
  const allPaneAccessors: PaneCommandAccessor[] = [primaryPaneAccessor]
  for (const leaf of splitLayout.leaves) {
    if (leaf.paneId === PRIMARY_PANE_ID) continue
    const acc = secondaryControllersRef.current.get(leaf.paneId)?.getCommandAccessor()
    if (acc) allPaneAccessors.push(acc)
  }
  allPaneAccessors.sort((a, b) => a.paneNumber - b.paneNumber)

  aiCommandHostRef.current = {
    projectId,
    selectedBlockId,
    projects: projects.map(p => ({
      id: p.id,
      name: p.name,
      top_block_id: p.top_block_id ?? null,
      blocks: (p.blocks || []).map(b => ({ id: b.area_id || b.id, nativeId: b.id, name: b.name })),
    })),
    projectName: project?.name || '',
    blockName: selectedBlock?.name || '',
    isTop: activeIsTop,
    canWrite,
    unsavedChanges,
    authRequest: auth.request,
    detail,
    versions: workspace?.versions || [],
    selectedFpId,
    compareFpId,
    compareCellPackStore,
    densityDeltaOn,
    isFullscreen,
    isSplit,
    cameraSync,
    focusedPaneId,
    panes: allPaneAccessors,
    tabs: viewerTabs.map(t => ({
      id: t.id,
      kind: t.kind,
      title: t.title,
      active: t.id === activeViewerTabId,
    })),
    tool,
    selectedBistGroup,
    selectedSet,
    highlightAhbOnCanvas,
    overrides,
    userBounds,
    boundAnalyses,
    boundStdUtils,
    stdUtilContext,
    utilProbes,
    utilProbeResults,
    selectedUtilProbeId,
    instanceUtilPath,
    instanceUtilOptions,
    instanceUtilResult,
    showInstanceTerritory,
    showInstanceOutliers,
    showUserBoundViolations,
    selectedUserBoundId,
    reviewPins,
    checklistVerdicts,
    checklistItems: activeChecklistItems.map((it, idx) => ({
      id: it.id,
      number: idx + 1,
      title: it.title,
      views: (resolvedChecklistViews[it.id] || []).map(v => ({
        id: v.id,
        caption: v.caption || it.title,
        densityMap: normalizeDensityMapMode(v.densityMap),
        ctsEnabled: Boolean(v.cts?.enabled),
        moduleCount: v.moduleLayers?.length || 0,
      })),
    })),
    checklistViews,
    activeChecklistView,
    customViews,
    activeCustomViewId,
    overallVerdict,
    summaryNote,
    wizardStep,
    viewerPresets: [...personalViewerPresets, ...sharedViewerPresets],
    floatingNavCollapsed,
    userBlockages,
    selectedBlockageId,
    blockageDrawKind,
    ahbSramList,
    datapaths,
    mermaidSource,
    flowEdges,
    flowView,
    flowStepMode,
    flowStepUnit,
    flowStep,
    boundDrawMode,
    boundDrawFfOnly,
    boundPreferredTool,
    onlyChangedTcl,
    cleanSlateTcl,
    autoPlacementJob,
    selectedAutoPlacementCandidateId,
    goldenPoolSummary,
    miniDrcReport,
    showMiniDrcOverlay,
    showStepProgression,
    inspectorWidthOverride,
    topReviewMode,
    selectedUploadId,
    availableUploads: (workspace?.available_area_uploads || [])
      .filter(u => !selectedBlockId || u.block_id === selectedBlockId)
      .map(u => ({
        id: u.id,
        block_id: u.block_id,
        version_id: u.version_id,
        original_filename: u.original_filename,
        process_label: u.process_label,
        design_stage: u.design_stage ?? null,
        step: u.step ?? null,
        created_at: u.created_at,
      })),
    versionGroups: versionGroups.map(g => ({
      key: g.key,
      label: g.label,
      items: g.items,
    })),
    canManageSharedViewerPresets,
    checklistTemplateItems: activeChecklistTpl,
    splitDividers: splitLayout.dividers.map(d => ({
      branchId: d.branchId,
      axis: d.axis,
      ratio: d.ratio,
    })),
    setDensityDeltaOn,
    setCompareFpId,
    switchPrimaryStep: fpId => {
      const row = (workspace?.versions || []).find(v => v.id === fpId)
      return selectSnapshot(fpId, resolveVersionStage(row), row?.native_version_id || null)
    },
    setFullscreen: on => {
      setIsFullscreen(on)
      if (on) bringFloatingPanelToFront('nav')
    },
    setFloatingNavCollapsed,
    setTool: handleToolChange,
    setSelectedBistGroup: handleSelectBistGroup,
    setSelectedSet,
    setHighlightAhbOnCanvas,
    setOverrides,
    setUserBounds,
    setUtilProbes,
    setSelectedUtilProbeId,
    setInstanceUtilPath: onInspectInstanceUtil,
    setInstanceUtilOptions: onInstanceUtilOptionsChange,
    setSelectedInstanceClusterId,
    setShowInstanceTerritory,
    setShowInstanceOutliers,
    setSelectedUserBoundId,
    setShowUserBoundViolations,
    highlightBoundTargets: handleHighlightBoundTargets,
    setUserBlockages,
    setSelectedBlockageId,
    setBlockageDrawKind,
    setAhbSramList,
    setDatapaths,
    applyMermaidDataPath: handleApplyMermaidDataPath,
    clearMermaidDataPath: handleClearMermaidDataPath,
    setFlowView,
    setFlowStepMode,
    setFlowStepUnit,
    setFlowStep,
    setBoundDrawMode,
    setBoundDrawFfOnly,
    setBoundPreferredTool,
    setOnlyChangedTcl,
    setShowStepProgression,
    setInspectorWidthOverride,
    setTopReviewMode,
    setSelectedUploadId,
    openReuseDialog: tab => openReuseDialog(tab || 'project'),
    closeReuseDialog: () => setReuseOpen(false),
    openHome,
    selectWorkspaceScope: opts => {
      const nextProjectId = opts.projectId || projectId
      if (nextProjectId !== projectId || (opts.blockId && opts.blockId !== selectedBlockId)) {
        return openScope(nextProjectId, opts.blockId)
      }
      if (opts.versionGroupKey) {
        const grp = versionGroups.find(
          g => g.key.toLowerCase() === opts.versionGroupKey!.toLowerCase()
            || g.label.toLowerCase() === opts.versionGroupKey!.toLowerCase(),
        )
        const targetVer = grp ? pickLatestStageVersion(grp.items) : null
        if (targetVer) {
          return selectSnapshot(targetVer.id, resolveVersionStage(targetVer), targetVer.native_version_id || null)
        }
      }
      return true
    },
    reorderViewerTabs: handleReorderViewerTabs,
    setSplitRatio: (branchId, ratio) => setSplitRoot(prev => updateBranchRatio(prev, branchId, ratio)),
    openCtsTreeSplit: (srcPaneId, axis, graphMode) => handleOpenCtsTreeSplit(srcPaneId, axis, graphMode || 'latency'),
    openSchematicSplit: (srcPaneId, axis, opts) => handleOpenSchematicSplit(srcPaneId, axis || 'row', opts),
    controlSchematicTrace: async (patch, paneId) => {
      const findHandle = (): SchematicTraceHandle | null => {
        if (paneId === PRIMARY_PANE_ID && primarySchematicHandleRef.current) return primarySchematicHandleRef.current
        if (paneId && paneId !== PRIMARY_PANE_ID) {
          const h = secondaryControllersRef.current.get(paneId)?.getSchematicHandle()
          if (h) return h
        }
        for (const ctrl of secondaryControllersRef.current.values()) {
          const h = ctrl.getSchematicHandle()
          if (h) return h
        }
        return primarySchematicHandleRef.current
      }
      const handle = findHandle()
      if (!handle) {
        if (patch.clear) return { ok: true, detail: t('활성 Schematic Trace 창이 없습니다.') }
        handleOpenSchematicSplit(paneId || PRIMARY_PANE_ID, 'row', {
          target: patch.target,
          direction: patch.direction,
          depth: patch.depth,
        })
        return {
          ok: true,
          detail: t('Schematic Trace 분할 창을 열고 추적을 시작합니다{{target}}.', { target: patch.target ? ` (${patch.target})` : '' }),
        }
      }
      return handle.applyCommand(patch)
    },
    getSchematicStateSummary: () => {
      for (const ctrl of secondaryControllersRef.current.values()) {
        const h = ctrl.getSchematicHandle()
        if (h) return h.getStateSummary()
      }
      return primarySchematicHandleRef.current?.getStateSummary() ?? null
    },
    setPaneViewMode: handleTogglePaneViewMode,
    saveBlockTargetLvt: handleSavePrimaryTargetLvt,
    setProjectTopBlock: handleSetProjectTopBlock,
    setFavorite,
    isFavoriteProject,
    isFavoriteBlock,
    saveViewerPreset: async input => handleSaveViewerPreset({
      name: input.name,
      description: input.description || '',
      scope: input.scope,
      presetKind: input.presetKind,
    }),
    deleteViewerPreset: handleDeleteViewerPreset,
    saveChecklistTemplate: handleSaveChecklistTemplate,
    setReviewPins,
    setChecklistVerdicts,
    setOverallVerdict,
    setSummaryNote,
    setWizardStep,
    selectChecklistView: (itemId, viewId, itemNumber, itemTitle) =>
      checklistActionsRef.current.selectChecklistView(itemId, viewId, itemNumber, itemTitle, { matchAnyItemTab: false }),
    addChecklistView: (itemId, itemNumber, itemTitle, caption) =>
      checklistActionsRef.current.addChecklistView(itemId, itemNumber, itemTitle, caption),
    removeChecklistView: (itemId, viewId) =>
      checklistActionsRef.current.removeChecklistView(itemId, viewId),
    updateChecklistViewCaption: (itemId, viewId, caption) =>
      checklistActionsRef.current.updateChecklistViewCaption(itemId, viewId, caption),
    resetChecklistView: (itemId, viewId, itemNumber, itemTitle) =>
      checklistActionsRef.current.resetChecklistView(itemId, viewId, itemNumber, itemTitle),
    addCustomView: caption =>
      checklistActionsRef.current.addCustomView(caption),
    selectCustomView: viewId =>
      checklistActionsRef.current.selectCustomView(viewId),
    removeCustomView: viewId =>
      checklistActionsRef.current.removeCustomView(viewId),
    updateCustomViewCaption: (viewId, caption) =>
      checklistActionsRef.current.updateCustomViewCaption(viewId, caption),
    restoreChecklistViewsState: (prevChk, prevCustom) =>
      checklistActionsRef.current.restoreChecklistViewsState(prevChk, prevCustom),
    createWindowTab: title => handleAddWindowTab(title),
    selectViewerTab: handleSelectViewerTab,
    renameViewerTab: handleRenameViewerTab,
    closeViewerTab: handleCloseViewerTab,
    splitPane: (srcId, axis, targetFpId) => handleSplitPane(srcId, axis, targetFpId),
    applyCompareLayout: handleApplyCompareLayout,
    focusPane,
    closeSplitPane: handleCloseSplitPane,
    unsplitAll: handleUnsplitAll,
    swapTwoPanes: handleSwapTwoPanes,
    setCameraSync,
    applyViewerPreset: handleApplyViewerPreset,
    openConfluenceDialog: openPublishDialog,
    copyShareLink,
    saveReview: handleSaveReview,
    saveProposal: handleSaveProposal,
    setCleanSlateTcl,
    runAutoPlacement,
    selectAutoPlacementCandidate,
    setShowMiniDrcOverlay,
    saveAutoPlacementDecision,
    registerGoldenFp,
    buildGoldenPlaybookLoo,
    setNotice,
    ppaContext,
    highlightPpaFindings: handleHighlightPpaFindings,
    openPpaSplitCompare: handleOpenPpaSplitCompare,
  }

  return {
    aiCommandHostRef,
  }
}
