import type { CtsPanelTab, CtsTreeGraphMode } from '../CtsAnalyzerDock'
import type { ScanPackStore, ScanPanelTab, ScanViewState } from '../scanPack'
import type { useVtTargetEditor } from '../VtTargetEditor'
import type {
  AhbSramEntry,
  BlockageKind,
  ChecklistTemplateItem,
  ChecklistVerdict,
  ChecklistViewConfig,
  EditableBlockage,
  evaluateSandboxState,
  FloorplanMetricsData,
  FloorplanPpaContext,
  FloorplanScene,
  MacroBox,
  MacroOverride,
  MetricSlice,
  ReviewPin,
} from '../floorplanApi'
import type { DataFlowEdge, FlowStepMode, FlowStepUnit, FlowView } from '../mermaidDataPath'
import type { useInstanceCopyMenu } from '../InstanceCopyContextMenu'
import type { BoundContainmentSummary, BoundSourceTool, UserFloorplanBound } from '../boundCommands'
import type {
  InstanceStdUtilResult,
  InstanceUtilCluster,
  InstanceUtilOptions,
  RegionStdUtilResult,
} from '../stdUtilization'
import type { ChecklistCopiedFrom } from '../checklistReuse'
import type { ModuleLayer } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import type {
  CellKindFilter,
  CellNamePackStore,
  ResolvedCellNameEntry,
} from '../cellNamePack'
import type { DensityMapMode } from '../densityMap'
import type { CtsPackStore, CtsViewState } from '../ctsPack'
import type { PmkPackStore, PmkPackSummary, PmkViewState } from '../pmkPack'

export type InspectorTab = 'layout' | 'cts' | 'scan' | 'metrics' | 'review'

export type MacroKindFilter = 'all' | MacroBox['kind'] | 'changed'

export type SandboxEvaluation = ReturnType<typeof evaluateSandboxState>

export type OpenCopyMenuFn = ReturnType<typeof useInstanceCopyMenu>['openMenu']

export type VtTargetEditorState = ReturnType<typeof useVtTargetEditor>

export interface LinkedPaneBannerInfo {
  paneNumber: number
  contextText: string
  isSecondary: boolean
  onFocusPrimary?: () => void
}

export interface ActiveChecklistViewInfo {
  itemId: string
  viewId: string
  itemNumber: number
  itemTitle: string
}

export interface AvailableUploadOption {
  id: string
  original_filename: string
  process_label: string
  design_stage?: string | null
  step?: string | null
}

export interface ActiveMetricSliceInfo {
  label: string
  slice: MetricSlice | null
  matchedPath: string
}

export interface FloorplanInspectorProps {
  scene: FloorplanScene | null
  cellPackStore?: CellPackStore | null
  cellPackLoading?: boolean
  cellNamePackStore?: CellNamePackStore | null
  cellKindFilter?: CellKindFilter
  onCellKindFilterChange?: (next: CellKindFilter) => void
  highlightedCell?: ResolvedCellNameEntry | null
  onFocusCell?: (cell: ResolvedCellNameEntry | null) => void
  ctsPackStore?: CtsPackStore | null
  ctsPackLoading?: boolean
  ctsView?: CtsViewState
  onCtsViewChange?: (next: CtsViewState) => void
  scanPackStore?: ScanPackStore | null
  scanPackLoading?: boolean
  scanView?: ScanViewState
  onScanViewChange?: (patch: Partial<ScanViewState> | ((prev: ScanViewState) => ScanViewState)) => void
  scanPanelTab?: ScanPanelTab
  onScanPanelTabChange?: (next: ScanPanelTab) => void
  onFocusScanBbox?: (bbox: [number, number, number, number], padFactor?: number) => void
  onFocusScanPoint?: (xUm: number, yUm: number, minZoom?: number) => void
  pmkPackStore?: PmkPackStore | null
  pmkPackSummary?: PmkPackSummary | null
  pmkPackLoading?: boolean
  pmkView?: PmkViewState
  onPmkViewChange?: (next: PmkViewState) => void
  inspectorTab?: InspectorTab
  onInspectorTabChange?: (next: InspectorTab) => void
  wizardStep?: number | 'summary'
  onWizardStepChange?: (next: number | 'summary') => void
  onEnterHardMacroTab?: () => void
  onEnterCtsTab?: () => void
  viewTransitionActive?: boolean
  onScheduleViewTransition?: (label: string, apply: () => void) => void
  onCancelViewTransition?: () => void
  ctsPanelTab?: CtsPanelTab
  onCtsPanelTabChange?: (next: CtsPanelTab) => void
  ctsHoveredNodeId?: number | null
  onCtsHoverNode?: (nodeId: number | null) => void
  ctsHoveredSinkIdx?: number | null
  onCtsHoverSink?: (sinkIdx: number | null) => void
  inspectorWide?: boolean
  onToggleInspectorWide?: () => void
  onFocusCtsPoint?: (xUm: number, yUm: number) => void
  onOpenCtsTreeInSplit?: (axis: 'row' | 'col', mode?: CtsTreeGraphMode) => void
  onToggleAllInstances?: () => void
  isTop: boolean
  selectedInst: string
  onSelectInst: (inst: string) => void
  selectedModule: string
  selectedModules?: string[]
  onSelectedModulesChange?: (next: string[]) => void
  onSelectModule: (mod: string) => void
  onFocusModule?: (key: string) => void
  moduleLayers: ModuleLayer[]
  onModuleLayersChange?: (next: ModuleLayer[]) => void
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
  onFlowStepUnitChange?: (unit: FlowStepUnit) => void
  onFlowStepChange?: (step: number) => void
  onToggleModuleLayer: (path: string) => void
  onClearModuleLayers: () => void
  selectedSet: Set<string>
  onSelectedSetChange?: (next: Set<string>) => void
  overrides: Map<string, MacroOverride>
  onOverridesChange?: (next: Map<string, MacroOverride>) => void
  userBlockages?: EditableBlockage[]
  onUserBlockagesChange?: (next: EditableBlockage[]) => void
  selectedBlockageId?: string | null
  onSelectBlockage?: (id: string | null) => void
  onFocusBlockage?: (blk: EditableBlockage) => void
  blockageDrawKind?: BlockageKind | null
  onBlockageDrawKindChange?: (kind: BlockageKind | null) => void
  onEnsureHaloLayerOn?: () => void
  metrics: FloorplanMetricsData | null
  ppaContext?: FloorplanPpaContext | null
  onHighlightPpaFindings?: (verdicts?: string[]) => void
  onOpenPpaSplitCompare?: () => void
  onFocusPpaHier?: (path: string) => void
  activeDensityMap?: DensityMapMode
  onToggleDensityMap?: (mode: DensityMapMode) => void
  targetLvtPct?: number | null
  canEditTargetLvt?: boolean
  onSaveTargetLvtPct?: (next: number | null) => Promise<void> | void
  vtTargetDraft?: number | null
  onVtTargetDraftChange?: (next: number | null) => void
  vtSplitLlp?: boolean
  onVtSplitLlpChange?: (split: boolean) => void
  availableUploads: AvailableUploadOption[]
  selectedUploadId: string
  onSelectUploadId: (id: string) => void
  overallVerdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  onOverallVerdictChange: (v: 'PENDING' | 'PASS' | 'WARN' | 'ACTION') => void
  summaryNote: string
  onSummaryNoteChange: (note: string) => void
  checklistTemplate: ChecklistTemplateItem[]
  checklistCopiedFrom?: ChecklistCopiedFrom | null
  onSaveChecklistTemplate: (items: ChecklistTemplateItem[]) => Promise<void>
  onOpenChecklistReuse?: () => void
  checklistVerdicts: ChecklistVerdict[]
  onChecklistVerdictsChange: (items: ChecklistVerdict[]) => void
  reviewPins: ReviewPin[]
  onReviewPinsChange: (pins: ReviewPin[]) => void
  ahbSramList?: AhbSramEntry[]
  onAhbSramListChange?: (list: AhbSramEntry[]) => void
  highlightAhbOnCanvas?: boolean
  onHighlightAhbOnCanvasChange?: (on: boolean) => void
  blockName?: string
  userBounds?: UserFloorplanBound[]
  onUserBoundsChange?: (next: UserFloorplanBound[]) => void
  boundAnalyses?: Map<string, BoundContainmentSummary>
  boundStdUtils?: Map<string, RegionStdUtilResult>
  instanceUtilPath?: string | null
  instanceUtilResult?: InstanceStdUtilResult | null
  instanceUtilOptions?: InstanceUtilOptions
  onInspectInstanceUtil?: (path: string | null) => void
  onInstanceUtilOptionsChange?: (patch: Partial<InstanceUtilOptions>) => void
  selectedInstanceClusterId?: number | null
  onSelectInstanceCluster?: (clusterId: number | null) => void
  showInstanceTerritory?: boolean
  onShowInstanceTerritoryChange?: (show: boolean) => void
  showInstanceOutliers?: boolean
  onShowInstanceOutliersChange?: (show: boolean) => void
  onFocusUtilBbox?: (bbox: [number, number, number, number]) => void
  onFocusUtilPoint?: (x: number, y: number) => void
  onPinClusterAsUtilProbe?: (cluster: InstanceUtilCluster, instanceName: string) => void
  selectedUserBoundId?: string | null
  onSelectUserBound?: (id: string | null) => void
  onFocusUserBound?: (bound: UserFloorplanBound) => void
  showUserBoundViolations?: boolean
  onShowUserBoundViolationsChange?: (show: boolean) => void
  boundDrawMode?: boolean
  onBoundDrawModeChange?: (active: boolean) => void
  boundDrawFfOnly?: boolean
  onBoundDrawFfOnlyChange?: (ffOnly: boolean) => void
  boundPreferredTool?: BoundSourceTool
  onBoundPreferredToolChange?: (tool: BoundSourceTool) => void
  onEnsureBoundsLayerOn?: () => void
  onHighlightBoundTargets?: (nodePaths: string[], boundName: string, color?: string, ffOnly?: boolean) => void
  checklistViews?: Record<string, ChecklistViewConfig[]>
  activeChecklistView?: ActiveChecklistViewInfo | null
  onSelectChecklistView?: (
    itemId: string,
    viewId: string,
    itemNumber: number,
    itemTitle: string,
    opts?: { skipHardMacroSnapshot?: boolean; matchAnyItemTab?: boolean },
  ) => void
  onAddChecklistView?: (itemId: string, itemNumber: number, itemTitle: string) => void
  onRemoveChecklistView?: (itemId: string, viewId: string) => void
  onUpdateChecklistViewCaption?: (itemId: string, viewId: string, caption: string) => void
  onResetChecklistView?: (itemId: string, viewId: string, itemNumber: number, itemTitle: string) => void
  customViews?: ChecklistViewConfig[]
  activeCustomViewId?: string | null
  onSelectCustomView?: (viewId: string) => void
  onAddCustomView?: () => void
  onRemoveCustomView?: (viewId: string) => void
  onUpdateCustomViewCaption?: (viewId: string, caption: string) => void
  onSaveReview: () => Promise<void>
  onOpenConfluence?: () => void
  detailLoadSeq?: number
  canWrite: boolean
  linkedPaneBanner?: LinkedPaneBannerInfo | null
  hideReviewTab?: boolean
}
