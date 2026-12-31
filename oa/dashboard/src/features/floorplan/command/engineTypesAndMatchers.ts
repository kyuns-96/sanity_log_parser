/** Host interfaces & target/macro/module/clock/version/pane matchers for Floorplan Command Engine. */
import type { CanvasHandle, CanvasTool, CanvasViewState } from '../FloorplanCanvas'
import type { InspectorTab } from '../FloorplanInspector'
import type { CtsPanelTab, CtsTreeGraphMode } from '../CtsAnalyzerDock'
import type { CellPackStore } from '../cellPack'
import { type CellKindFilter, type CellNamePackStore, type ResolvedCellNameEntry } from '../cellNamePack'
import type { PinPackStore } from '../pinPack'
import type { PmkPackStore, PmkPackSummary, PmkViewState } from '../pmkPack'
import type { PinColorMode } from '../pinGl'
import { type CtsPackStore, type CtsViewState } from '../ctsPack'
import { type ScanPackStore, type ScanPanelTab, type ScanViewState } from '../scanPack'
import type { RoutingPackStore } from '../routingPack'
import { normalizeDensityMapMode, type DensityMapMode, type DriveFocusBucket, type HeatmapCellScope, type VtFilterMode, type VtFocusClass } from '../densityMap'
import { evaluateSandboxState, orientedSize, type AhbSramEntry, type BlockageKind, type ChecklistTemplateItem, type ChecklistVerdict, type ChecklistViewConfig, type ColorBy, type DatapathFlow, type EditableBlockage, type EffectiveMacroBox, type FloorplanCellCompositionData, type FloorplanMetricsData, type FloorplanPpaContext, type FloorplanScene, type FloorplanVersionDetail, type FloorplanVersionSummary, type MacroOverride, type ReviewPin } from '../floorplanApi'
import { type ModuleLayer } from '../moduleContours'
import { type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from '../mermaidDataPath'
import { type BoundContainmentSummary, type BoundSourceTool, type UserFloorplanBound } from '../boundCommands'
import {
  type InstanceStdUtilResult,
  type InstanceUtilOptions,
  type RegionStdUtilResult,
  type StdUtilRasterContext,
  type UtilProbeRegion,
} from '../stdUtilization'
import type { RulerItem } from '../rulerGeometry'
import { type SplitAxis } from '../splitLayout'
import type { PaneDbSource, PaneInitialViewConfig, SplitPaneViewMode } from '../FloorplanSplitPane'
import type { SchematicTraceCommandPatch, SchematicTraceStateSummary } from '../schematicTraceApi'
import type { ReuseDialogTab } from '../ChecklistReuseDialog'
import type { ViewerPreset, ViewerPresetApplyMode, ViewerPresetKind } from '../viewerPresets'
import { formatVersionLabel as formatCatalogVersionLabel } from '@/lib/versionUtils'
import { resolveVersionStage } from '../designSteps'
import { type CompareLayoutMode, type ComparePaneSpec, type FloorplanAction, type FloorplanQuery, type MacroHighlightKind, type PaneTarget, type SpatialSide } from '../floorplanCommandSchema'
import i18n from '@/lib/i18n'

/* -------------------------------------------------------------------------- */
/* Host Adapter Interfaces                                                    */
/* -------------------------------------------------------------------------- */

export interface PaneCommandAccessor {
  paneId: string
  paneNumber: number
  isPrimary: boolean
  fpId?: string
  contextText: string
  scene: FloorplanScene | null
  metrics: FloorplanMetricsData | null
  cellComposition?: FloorplanCellCompositionData | null
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  pinPackStore?: PinPackStore | null
  pmkPackStore?: PmkPackStore | null
  pmkPackSummary?: PmkPackSummary | null
  hasPmkPack?: boolean
  pmkView?: PmkViewState
  requestPmkPack?: () => void
  setPmkView?: (next: PmkViewState) => void
  hasNetRoutePack?: boolean
  hasConnectivityPack?: boolean
  hasRoutingPack?: boolean
  requestRoutingPack?: () => void
  ctsPackStore: CtsPackStore | null
  scanPackStore?: ScanPackStore | null
  hasScanPack?: boolean
  scanView?: ScanViewState
  scanPanelTab?: ScanPanelTab
  setScanView?: (patch: Partial<ScanViewState> | ((prev: ScanViewState) => ScanViewState)) => void
  setScanPanelTab?: (tab: ScanPanelTab) => void
  routingPackStore: RoutingPackStore | null
  canvasHandle: CanvasHandle | null
  activeDensityMap: DensityMapMode
  colorBy: ColorBy
  moduleLayers: ModuleLayer[]
  selectedInst: string
  selectedModule: string
  selectedModules?: string[]
  cellKindFilter?: CellKindFilter
  paneViewMode?: SplitPaneViewMode
  ctsView: CtsViewState
  inspectorTab: InspectorTab
  ctsPanelTab: CtsPanelTab
  setDensityMap: (mode: DensityMapMode) => void
  setColorBy: (mode: ColorBy) => void
  setModuleLayers: (next: ModuleLayer[]) => void
  setSelectedInst: (inst: string) => void
  setSelectedModule: (path: string) => void
  setSelectedModules?: (next: string[]) => void
  setCellKindFilter?: (filter: CellKindFilter) => void
  setPaneViewMode?: (mode: SplitPaneViewMode) => void
  setHighlightedCell?: (cell: ResolvedCellNameEntry | null) => void
  setCtsView: (next: CtsViewState) => void
  setInspectorTab: (tab: InspectorTab) => void
  setCtsPanelTab: (tab: CtsPanelTab) => void
  switchFpId?: (fpId: string) => void
}

export interface ViewerTabSummary {
  id: string
  kind: 'window' | 'checklist' | 'custom'
  title: string
  active: boolean
}

export interface CatalogProjectSummary {
  id: string
  name: string
  top_block_id?: string | null
  blocks: { id: string; nativeId?: string; name: string }[]
}

export interface ChecklistItemViewSummary {
  id: string
  caption: string
  densityMap: DensityMapMode
  ctsEnabled: boolean
  moduleCount: number
}

export interface ChecklistItemSummary {
  id: string
  number: number
  title: string
  views: ChecklistItemViewSummary[]
}

export interface ActiveChecklistViewRef {
  itemId: string
  viewId: string
  itemNumber: number
  itemTitle: string
}

export interface FloorplanCommandHost {
  projectId: string
  selectedBlockId: string
  projects: CatalogProjectSummary[]
  projectName: string
  blockName: string
  isTop: boolean
  canWrite: boolean
  unsavedChanges?: { review: boolean; movedMacros: number }
  authRequest?: <T>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<T>
  detail: FloorplanVersionDetail | null
  versions: FloorplanVersionSummary[]
  selectedFpId: string
  compareFpId: string
  compareCellPackStore: CellPackStore | null
  densityDeltaOn: boolean
  isFullscreen: boolean
  isSplit: boolean
  cameraSync: boolean
  focusedPaneId: string
  panes: PaneCommandAccessor[]
  tabs: ViewerTabSummary[]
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
  checklistItems: ChecklistItemSummary[]
  checklistViews: Record<string, ChecklistViewConfig[]>
  activeChecklistView: ActiveChecklistViewRef | null
  customViews: ChecklistViewConfig[]
  activeCustomViewId: string | null
  overallVerdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  summaryNote: string
  wizardStep: number | 'summary'
  viewerPresets: ViewerPreset[]
  floatingNavCollapsed: boolean
  userBlockages?: EditableBlockage[]
  selectedBlockageId?: string | null
  blockageDrawKind?: BlockageKind | null
  ahbSramList?: AhbSramEntry[]
  datapaths?: DatapathFlow[]
  mermaidSource?: string
  flowEdges?: DataFlowEdge[]
  flowView?: FlowView | null
  flowStepMode?: FlowStepMode
  flowStepUnit?: FlowStepUnit
  flowStep?: number
  boundDrawMode?: boolean
  boundDrawFfOnly?: boolean
  boundPreferredTool?: BoundSourceTool
  onlyChangedTcl?: boolean
  cleanSlateTcl?: boolean
  autoPlacementJob?: import('../autoPlacementApi').AutoPlacementJobRecord | null
  selectedAutoPlacementCandidateId?: string | null
  goldenPoolSummary?: import('../autoPlacementApi').GoldenPoolSummaryResponse | null
  miniDrcReport?: import('../drc/miniDrcEngine').MiniDrcReport | null
  showMiniDrcOverlay?: boolean
  showStepProgression?: boolean
  inspectorWidthOverride?: 'auto' | 'narrow' | 'wide'
  topReviewMode?: 'planner' | 'viewer'
  selectedUploadId?: string
  availableUploads?: {
    id: string
    block_id: string
    version_id: string
    original_filename: string
    process_label: string
    design_stage?: string | null
    step?: string | null
    created_at?: string
  }[]
  versionGroups?: { key: string; label: string; items: FloorplanVersionSummary[] }[]
  canManageSharedViewerPresets?: boolean
  checklistTemplateItems?: ChecklistTemplateItem[]
  splitDividers?: { branchId: string; axis: SplitAxis; ratio: number }[]
  ppaContext?: FloorplanPpaContext | null

  // Workspace mutations
  highlightPpaFindings?: (verdicts?: string[]) => void
  openPpaSplitCompare?: () => void
  setDensityDeltaOn: (on: boolean) => void
  setCompareFpId: (fpId: string) => void
  /** The four switches return false when the user is being asked about unsaved changes first. */
  switchPrimaryStep: (fpId: string) => boolean
  setFullscreen: (on: boolean) => void
  setFloatingNavCollapsed: (collapsed: boolean) => void
  setTool: (tool: CanvasTool) => void
  setSelectedBistGroup: (group: string) => void
  setSelectedSet: (next: Set<string>) => void
  setHighlightAhbOnCanvas: (on: boolean) => void
  setOverrides: (next: Map<string, MacroOverride>) => void
  setUserBounds: (next: UserFloorplanBound[]) => void
  setUtilProbes?: (next: UtilProbeRegion[]) => void
  setSelectedUtilProbeId?: (id: string | null) => void
  setInstanceUtilPath?: (path: string | null) => void
  setInstanceUtilOptions?: (patch: Partial<InstanceUtilOptions>) => void
  setSelectedInstanceClusterId?: (clusterId: number | null) => void
  setShowInstanceTerritory?: (show: boolean) => void
  setShowInstanceOutliers?: (show: boolean) => void
  setSelectedUserBoundId: (id: string | null) => void
  setShowUserBoundViolations: (on: boolean) => void
  highlightBoundTargets: (nodePaths: string[], boundName: string, color?: string, ffOnly?: boolean) => void
  setUserBlockages?: (next: EditableBlockage[]) => void
  setSelectedBlockageId?: (id: string | null) => void
  setBlockageDrawKind?: (kind: BlockageKind | null) => void
  setAhbSramList?: (next: AhbSramEntry[]) => void
  setDatapaths?: (next: DatapathFlow[]) => void
  applyMermaidDataPath?: (payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowView?: FlowView | null
    flowStepMode?: FlowStepMode
    flowStepUnit?: FlowStepUnit
    flowStep?: number
    enableDatapathsLayer?: boolean
  }) => void
  clearMermaidDataPath?: (opts?: { clearLayers?: boolean }) => void
  setFlowView?: (view: FlowView | null) => void
  setFlowStepMode?: (mode: FlowStepMode) => void
  setFlowStepUnit?: (unit: FlowStepUnit) => void
  setFlowStep?: (step: number) => void
  setBoundDrawMode?: (on: boolean) => void
  setBoundDrawFfOnly?: (on: boolean) => void
  setBoundPreferredTool?: (tool: BoundSourceTool) => void
  setOnlyChangedTcl?: (on: boolean) => void
  setCleanSlateTcl?: (on: boolean) => void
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
  setShowMiniDrcOverlay?: (on: boolean, openDock?: boolean) => void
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
  setShowStepProgression?: (on: boolean) => void
  setInspectorWidthOverride?: (mode: 'auto' | 'narrow' | 'wide') => void
  setTopReviewMode?: (mode: 'planner' | 'viewer') => boolean
  setSelectedUploadId?: (uploadId: string) => void
  openReuseDialog?: (tab?: ReuseDialogTab) => void
  closeReuseDialog?: () => void
  openHome?: () => boolean
  selectWorkspaceScope?: (opts: { projectId?: string; blockId?: string; versionGroupKey?: string }) => boolean
  setProjectTopBlock?: (topBlockId: string | null) => Promise<void>
  setFavorite?: (projectId: string, blockId: string | null, favorite: boolean) => Promise<void>
  isFavoriteProject?: boolean
  isFavoriteBlock?: boolean
  reorderViewerTabs?: (fromTabId: string, toIndex: number) => void
  setSplitRatio?: (branchId: string, ratio: number) => void
  openCtsTreeSplit?: (sourcePaneId: string, axis: SplitAxis, graphMode?: CtsTreeGraphMode) => void
  openSchematicSplit?: (sourcePaneId: string, axis?: SplitAxis, opts?: { target?: string; direction?: 'fanin' | 'fanout' | 'both'; depth?: number }) => void
  controlSchematicTrace?: (patch: SchematicTraceCommandPatch, paneId?: string) => Promise<{ ok: boolean; detail: string }> | { ok: boolean; detail: string }
  getSchematicStateSummary?: () => SchematicTraceStateSummary | null
  setPaneViewMode?: (paneId: string, mode: SplitPaneViewMode) => void
  saveBlockTargetLvt?: (nextPct: number | null) => Promise<void>
  saveViewerPreset?: (input: { name: string; description?: string; scope: ViewerPreset['scope']; presetKind: ViewerPresetKind }) => Promise<ViewerPreset>
  deleteViewerPreset?: (preset: ViewerPreset) => Promise<void>
  saveChecklistTemplate?: (items: ChecklistTemplateItem[]) => Promise<void>
  setReviewPins: (next: ReviewPin[]) => void
  setChecklistVerdicts: (next: ChecklistVerdict[]) => void
  setOverallVerdict: (verdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION') => void
  setSummaryNote: (note: string) => void
  setWizardStep: (step: number | 'summary') => void
  selectChecklistView: (itemId: string, viewId: string, itemNumber: number, itemTitle: string) => void
  addChecklistView: (itemId: string, itemNumber: number, itemTitle: string, caption?: string) => ChecklistViewConfig | null
  removeChecklistView: (itemId: string, viewId: string) => void
  updateChecklistViewCaption: (itemId: string, viewId: string, caption: string) => void
  resetChecklistView: (itemId: string, viewId: string, itemNumber: number, itemTitle: string) => void
  addCustomView: (caption?: string) => ChecklistViewConfig | null
  selectCustomView: (viewId: string) => void
  removeCustomView: (viewId: string) => void
  updateCustomViewCaption: (viewId: string, caption: string) => void
  restoreChecklistViewsState: (
    prevChecklistViews: Record<string, ChecklistViewConfig[]>,
    prevCustomViews: ChecklistViewConfig[],
  ) => void
  createWindowTab: (title?: string) => void
  selectViewerTab: (tabId: string) => void
  renameViewerTab: (tabId: string, title: string) => void
  closeViewerTab: (tabId: string) => void
  splitPane: (sourcePaneId: string, axis: SplitAxis, targetFpId?: string) => void
  applyCompareLayout: (cfg: { layout: CompareLayoutMode; cameraSync: boolean; panes: PaneDbSource[] }) => void
  focusPane: (paneId: string) => void
  closeSplitPane: (paneId: string) => void
  unsplitAll: () => void
  swapTwoPanes: () => void
  setCameraSync: (on: boolean) => void
  applyViewerPreset: (preset: ViewerPreset, mode: ViewerPresetApplyMode, preserveCamera: boolean) => void
  openConfluenceDialog: () => void
  copyShareLink?: (override?: { title?: string }) => Promise<{ ok: boolean; url?: string; copied?: boolean; hasUnsaved?: boolean; error?: string }>
  saveReview: () => Promise<void>
  saveProposal: (title: string, note: string) => Promise<void>
  setNotice: (msg: string) => void
}

/* -------------------------------------------------------------------------- */
/* Execution Report & Undo Snapshot                                           */
/* -------------------------------------------------------------------------- */

export interface ActionTraceItem {
  actionType: FloorplanAction['type']
  label: string
  status: 'applied' | 'skipped' | 'confirm'
  detail: string
  riskTier: 0 | 1 | 2
}

export interface QueryResultEntry {
  queryType: FloorplanQuery['type']
  title: string
  summary: string
  rows: Record<string, unknown>[]
  focusTargets?: {
    label: string
    bbox?: [number, number, number, number]
    point?: [number, number]
    paneId?: string
    cell?: ResolvedCellNameEntry
  }[]
  rawData?: unknown
}

export interface PaneUndoSnapshot {
  paneId: string
  viewState: CanvasViewState | null
  auxState: {
    vtMinLvtPct: number
    vtSplitLlp: boolean
    vtFocusClass: VtFocusClass
    vtFilterMode: VtFilterMode
    targetLvtPct?: number | null
    heatmapCellScope?: HeatmapCellScope
    driveFocusBucket: DriveFocusBucket
    driveMinPct: number
    driveRelativeScale: boolean
    driveExcludeClock: boolean
    driveShowHotspots: boolean
    routingLayerId: number
    routingMinPct: number
    modLegendOpen: boolean
    ctsLegendOpen: boolean
    ptPanelOpen: boolean
    showPhysicalPins: boolean
    pinColorMode: PinColorMode
    netRouteEnabled: boolean
    flylineEnabled: boolean
    flylineMode: 'through_combi' | 'direct_1hop' | 'multi_hop'
    flylineDirection: 'both' | 'fanin' | 'fanout'
    flylineMaxFanout: number
    flylineMaxDepth: number
    flylineBundleByModule: boolean
    flylineMinDistanceUm: number
    flylinePinnedTargets: string[] | null
    snapEnabled: boolean
    snapUm: number
  } | null
  rulers: RulerItem[]
  densityMap: DensityMapMode
  colorBy: ColorBy
  moduleLayers: ModuleLayer[]
  selectedInst: string
  selectedModule: string
  selectedModules?: string[]
  cellKindFilter?: CellKindFilter
  paneViewMode?: SplitPaneViewMode
  ctsView: CtsViewState
  pmkView?: PmkViewState
  scanView?: ScanViewState
  scanPanelTab?: ScanPanelTab
  inspectorTab: InspectorTab
  ctsPanelTab: CtsPanelTab
}

export interface FloorplanUndoSnapshot {
  capturedAt: string
  label: string
  panes: PaneUndoSnapshot[]
  densityDeltaOn: boolean
  compareFpId: string
  isFullscreen: boolean
  floatingNavCollapsed: boolean
  cameraSync: boolean
  tool: CanvasTool
  selectedBistGroup: string
  selectedSet: string[]
  highlightAhbOnCanvas: boolean
  overrides: [string, MacroOverride][]
  userBounds: UserFloorplanBound[]
  selectedUserBoundId: string | null
  showUserBoundViolations: boolean
  userBlockages: EditableBlockage[]
  selectedBlockageId: string | null
  utilProbes?: UtilProbeRegion[]
  selectedUtilProbeId?: string | null
  instanceUtilPath?: string | null
  instanceUtilOptions?: InstanceUtilOptions
  showInstanceTerritory?: boolean
  showInstanceOutliers?: boolean
  ahbSramList: AhbSramEntry[]
  datapaths: DatapathFlow[]
  mermaidSource?: string
  flowEdges?: DataFlowEdge[]
  flowView?: FlowView | null
  flowStepMode?: FlowStepMode
  flowStepUnit?: FlowStepUnit
  flowStep?: number
  showStepProgression: boolean
  reviewPins: ReviewPin[]
  checklistVerdicts: ChecklistVerdict[]
  checklistViews: Record<string, ChecklistViewConfig[]>
  customViews: ChecklistViewConfig[]
  overallVerdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  summaryNote: string
  wizardStep: number | 'summary'
}

export interface ActionExecutionReport {
  applied: ActionTraceItem[]
  skipped: ActionTraceItem[]
  pendingConfirmations: FloorplanAction[]
  undoSnapshot: FloorplanUndoSnapshot | null
  capturedSnapshotDataUrl?: string
}

/* -------------------------------------------------------------------------- */
/* Pattern Matching & Resolution Utilities                                    */
/* -------------------------------------------------------------------------- */

export function compileWildcardMatcher(pattern: string): (value: string) => boolean {
  const trimmed = pattern.trim()
  if (!trimmed || trimmed === '*') return () => true
  const hasWildcard = trimmed.includes('*') || trimmed.includes('?')
  if (!hasWildcard) {
    const needle = trimmed.toLowerCase()
    return (v: string) => v.toLowerCase().includes(needle)
  }
  const escaped = trimmed.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  const re = new RegExp(`^${escaped}$`, 'i')
  const rePartial = new RegExp(escaped, 'i')
  return (v: string) => re.test(v) || rePartial.test(v)
}

export function resolveTargetPanes(host: FloorplanCommandHost, target?: PaneTarget): PaneCommandAccessor[] {
  if (!host.panes.length) return []
  if (target === 'all') return host.panes
  if (target === 'primary') {
    const p = host.panes.find(x => x.isPrimary)
    return p ? [p] : [host.panes[0]]
  }
  if (target === undefined || target === 'focused') {
    const p = host.panes.find(x => x.paneId === host.focusedPaneId)
    return p ? [p] : [host.panes[0]]
  }
  if (typeof target === 'number') {
    const p = host.panes.find(x => x.paneNumber === target)
    return p ? [p] : []
  }
  const norm = String(target).trim().toLowerCase()
  const numMatch = norm.match(/^(?:pane[-_\s]?|창\s*)?([1-4])$/)
  if (numMatch) {
    const n = Number(numMatch[1])
    const p = host.panes.find(x => x.paneNumber === n || x.paneId === `pane-${n}`)
    return p ? [p] : []
  }
  const exact = host.panes.find(x => x.paneId.toLowerCase() === norm)
  return exact ? [exact] : []
}

export function getEffectiveMacrosForPane(host: FloorplanCommandHost, pane: PaneCommandAccessor): EffectiveMacroBox[] {
  if (!pane.scene) return []
  const ovMap = pane.isPrimary ? host.overrides : new Map<string, MacroOverride>()
  return evaluateSandboxState(pane.scene, ovMap).effectiveMacros
}

export function macroBoundsOf(m: EffectiveMacroBox): [number, number, number, number] {
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  return [m.llx, m.lly, m.llx + ow, m.lly + oh]
}

export function resolveSpatialSideBbox(
  dieBbox: [number, number, number, number],
  side: SpatialSide,
): [number, number, number, number] {
  const [x0, y0, x1, y1] = dieBbox
  const mx = (x0 + x1) * 0.5
  const my = (y0 + y1) * 0.5
  switch (side) {
    case 'left': return [x0, y0, mx, y1]
    case 'right': return [mx, y0, x1, y1]
    case 'top': return [x0, my, x1, y1]
    case 'bottom': return [x0, y0, x1, my]
    case 'top_left': return [x0, my, mx, y1]
    case 'top_right': return [mx, my, x1, y1]
    case 'bottom_left': return [x0, y0, mx, my]
    case 'bottom_right': return [mx, y0, x1, my]
  }
}

export function pointMatchesSpatialSide(
  cx: number,
  cy: number,
  dieBbox: [number, number, number, number],
  side: SpatialSide,
): boolean {
  const [x0, y0, x1, y1] = dieBbox
  const mx = (x0 + x1) * 0.5
  const my = (y0 + y1) * 0.5
  switch (side) {
    case 'left': return cx < mx
    case 'right': return cx >= mx
    case 'top': return cy >= my
    case 'bottom': return cy < my
    case 'top_left': return cx < mx && cy >= my
    case 'top_right': return cx >= mx && cy >= my
    case 'bottom_left': return cx < mx && cy < my
    case 'bottom_right': return cx >= mx && cy < my
  }
}

export const SPATIAL_SIDE_KO_LABEL: Record<SpatialSide, string> = {
  get left() { return i18n.t('왼쪽') },
  get right() { return i18n.t('오른쪽') },
  get top() { return i18n.t('위쪽') },
  get bottom() { return i18n.t('아래쪽') },
  get top_left() { return i18n.t('좌상단') },
  get top_right() { return i18n.t('우상단') },
  get bottom_left() { return i18n.t('좌하단') },
  get bottom_right() { return i18n.t('우하단') },
}

export interface MacroFilterCriteria {
  patterns?: string[]
  kind?: MacroHighlightKind
  side?: SpatialSide
  bbox?: [number, number, number, number]
  master?: string
  bistGroup?: string
  module?: string
}

export function normalizePathPattern(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, '')
}

export function macroMatchesPattern(m: EffectiveMacroBox, pattern: string, matcher: (v: string) => boolean): boolean {
  const norm = normalizePathPattern(pattern)
  if (!norm || norm === '*') return true
  const normLower = norm.toLowerCase()
  const instNorm = normalizePathPattern(m.inst_name).toLowerCase()
  if (instNorm === normLower) return true
  if (matcher(m.inst_name) || matcher(m.master)) return true
  if (m.hier_prefix && matcher(m.hier_prefix)) return true
  if (m.bist_group && matcher(m.bist_group)) return true
  return false
}

export function filterMacrosByCriteria(
  macros: EffectiveMacroBox[],
  dieBbox: [number, number, number, number] | null | undefined,
  criteria: MacroFilterCriteria,
): EffectiveMacroBox[] {
  let list = macros
  const kind = criteria.kind
  if (kind === 'sram') list = list.filter(m => m.kind === 'sram')
  else if (kind === 'macro') list = list.filter(m => m.kind === 'macro')
  else if (kind === 'non_sram') list = list.filter(m => m.kind !== 'sram')

  if (criteria.master) {
    const mm = compileWildcardMatcher(criteria.master)
    list = list.filter(m => mm(m.master))
  }
  if (criteria.bistGroup) {
    const bm = compileWildcardMatcher(criteria.bistGroup)
    list = list.filter(m => Boolean(m.bist_group) && bm(m.bist_group!))
  }
  if (criteria.module) {
    const modNorm = normalizePathPattern(criteria.module)
    const modLower = modNorm.toLowerCase()
    const modMatcher = compileWildcardMatcher(modNorm)
    list = list.filter(m => {
      const instL = normalizePathPattern(m.inst_name).toLowerCase()
      const prefL = normalizePathPattern(m.hier_prefix || '').toLowerCase()
      return instL === modLower
        || instL.startsWith(`${modLower}/`)
        || prefL === modLower
        || prefL.startsWith(`${modLower}/`)
        || modMatcher(m.inst_name)
        || (Boolean(m.hier_prefix) && modMatcher(m.hier_prefix!))
    })
  }
  if (criteria.patterns && criteria.patterns.length > 0) {
    const compiled = criteria.patterns.map(p => ({ raw: p, fn: compileWildcardMatcher(normalizePathPattern(p) || p) }))
    list = list.filter(m => compiled.some(c => macroMatchesPattern(m, c.raw, c.fn)))
  }
  if (criteria.side && dieBbox) {
    list = list.filter(m => {
      const b = macroBoundsOf(m)
      return pointMatchesSpatialSide((b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5, dieBbox, criteria.side!)
    })
  }
  if (criteria.bbox) {
    const box = criteria.bbox
    const byCenter = list.filter(m => {
      const b = macroBoundsOf(m)
      return pointInBbox((b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5, box)
    })
    list = byCenter.length > 0 ? byCenter : list.filter(m => bboxIntersects(macroBoundsOf(m), box))
  }
  return list
}

export function findMatchingMacros(
  macros: EffectiveMacroBox[],
  query: string,
): EffectiveMacroBox[] {
  const trimmed = normalizePathPattern(query)
  if (!trimmed) return []
  const lower = trimmed.toLowerCase()
  const exact = macros.filter(m => normalizePathPattern(m.inst_name).toLowerCase() === lower)
  if (exact.length) return exact
  const match = compileWildcardMatcher(trimmed)
  return macros.filter(m => match(m.inst_name) || match(m.master) || (Boolean(m.hier_prefix) && match(m.hier_prefix!)))
}

export function deduplicateAncestorPaths<T extends { path: string }>(items: T[]): T[] {
  if (items.length <= 1) return items
  const sorted = [...items].sort((a, b) => a.path.length - b.path.length)
  const kept: T[] = []
  const keptLowers: string[] = []
  for (const item of sorted) {
    const low = item.path.toLowerCase()
    const coveredByAncestor = keptLowers.some(anc => low === anc || low.startsWith(`${anc}/`))
    if (coveredByAncestor) continue
    kept.push(item)
    keptLowers.push(low)
  }
  return kept
}

export function findMatchingModulePaths(
  pane: PaneCommandAccessor,
  patterns: string[],
): { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }[] {
  const results = new Map<string, { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }>()
  const cleaned = patterns.map(p => normalizePathPattern(p) || p.trim()).filter(Boolean)
  if (!cleaned.length) return []
  const matchers = cleaned.map(p => compileWildcardMatcher(p))
  const exactLowers = new Set(cleaned.map(p => p.toLowerCase()))

  if (pane.cellPackStore) {
    for (const [path, entry] of pane.cellPackStore.treeByPath.entries()) {
      const pNorm = normalizePathPattern(path)
      const pLower = pNorm.toLowerCase()
      const nameLower = entry.node.name.toLowerCase()
      const hit = exactLowers.has(pLower)
        || exactLowers.has(nameLower)
        || matchers.some(fn => fn(pNorm) || fn(path) || fn(entry.node.name))
      if (!hit) continue
      const anchor = pane.cellPackStore.anchorForPath(path)
      results.set(path, {
        path,
        bbox: anchor?.bbox,
        areaUm2: entry.subtreeAreaUm2,
        cellCount: entry.subtreeCellCount,
      })
    }
  }
  const ht = pane.cellNamePackStore?.hierTree
  if (ht) {
    for (const pat of cleaned) {
      const res = ht.searchNodes(pat, { limit: 64 })
      for (const hit of res.items) {
        if (results.has(hit.path)) continue
        const cp = pane.cellPackStore?.treeByPath.get(hit.path)
        results.set(hit.path, {
          path: hit.path,
          bbox: cp ? (pane.cellPackStore?.anchorForPath(hit.path)?.bbox ?? hit.bbox) : hit.bbox,
          areaUm2: cp ? cp.subtreeAreaUm2 : 0,
          cellCount: hit.cellCount,
        })
      }
    }
  } else if (!pane.cellPackStore && pane.scene?.module_regions?.length) {
    for (const mr of pane.scene.module_regions) {
      const pNorm = normalizePathPattern(mr.hier_path)
      const pLower = pNorm.toLowerCase()
      const hit = exactLowers.has(pLower) || matchers.some(fn => fn(pNorm) || fn(mr.hier_path))
      if (!hit) continue
      results.set(mr.hier_path, {
        path: mr.hier_path,
        bbox: [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y],
        areaUm2: mr.area_um2,
        cellCount: mr.cell_count,
      })
    }
  }

  return deduplicateAncestorPaths(Array.from(results.values()))
    .sort((a, b) => b.areaUm2 - a.areaUm2 || b.cellCount - a.cellCount)
}

export function resolveRoutingLayerId(store: RoutingPackStore | null, spec?: string | number): number | null {
  if (!store) return null
  if (spec === undefined) return store.getDefaultLayerId()
  if (typeof spec === 'number') {
    return store.layerById.has(spec) ? spec : store.getDefaultLayerId()
  }
  const s = spec.trim().toLowerCase()
  if (!s || s === 'all' || s === '전체') {
    return store.index.layers.find(l => l.kind === 'all')?.id ?? store.getDefaultLayerId()
  }
  if (s === 'h' || s === 'horizontal' || s === '가로' || s === '수평') {
    return store.index.layers.find(l => l.kind === 'horizontal')?.id ?? store.getDefaultLayerId()
  }
  if (s === 'v' || s === 'vertical' || s === '세로' || s === '수직') {
    return store.index.layers.find(l => l.kind === 'vertical')?.id ?? store.getDefaultLayerId()
  }
  const exact = store.index.layers.find(l => l.name.toLowerCase() === s)
  if (exact) return exact.id
  // Support "m4" matching "M4" or "METAL4" or "met4"
  const mMatch = s.match(/^(?:m|met|metal)(\d+)$/i)
  if (mMatch) {
    const num = mMatch[1]
    const hit = store.index.layers.find(l => new RegExp(`^(?:m|met|metal)_?${num}$`, 'i').test(l.name))
    if (hit) return hit.id
  }
  const partial = store.index.layers.find(l => l.name.toLowerCase().includes(s))
  return partial ? partial.id : null
}

export function resolveClockId(store: CtsPackStore | null, query?: string | null): number | null {
  if (!store || !query) return null
  const q = query.trim().toLowerCase()
  if (!q || q === 'all' || q === '전체') return null
  for (const clk of store.index.clocks) {
    if (clk.name.toLowerCase() === q) return clk.id
  }
  const matcher = compileWildcardMatcher(query)
  const hit = store.index.clocks.find(clk => matcher(clk.name))
  return hit ? hit.id : null
}

export function parseEcoNumber(raw?: string | null): number | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase().replace(/번$/, '').replace(/[\s_-]+/g, '')
  const m = s.match(/^eco0*(\d+)$/)
  if (m) return Number(m[1])
  if (/^\d+$/.test(s)) return Number(s)
  return null
}

export function normalizeStepQuery(raw: string): { norm: string; ecoNum: number | null; alias: string } {
  const cleaned = raw.trim().toLowerCase().replace(/번$/, '').replace(/\s+/g, '')
  const ecoMatch = cleaned.match(/eco[_-]?0*(\d+)/)
  const ecoNum = ecoMatch ? Number(ecoMatch[1]) : null
  const compact = cleaned.replace(/[-_]/g, '')
  let alias = cleaned
  if (compact === 'fp' || compact === 'floorplan') alias = 'floorplan'
  else if (compact === 'init' || compact === 'initfp' || compact === 'initfloorplan') alias = 'init_floorplan'
  else if (compact === 'routeopt' || compact === 'postroute') alias = 'route_opt'
  else if (compact === 'finish' || compact === 'chipfinish') alias = 'chip_finish'
  else if (ecoNum !== null && /^eco[_-]?0*\d+$/.test(cleaned)) alias = `eco${String(ecoNum).padStart(2, '0')}`
  return { norm: cleaned, ecoNum, alias }
}

export function formatVersionLabel(v: FloorplanVersionSummary): string {
  const stage = (resolveVersionStage(v) || v.design_stage || v.step || '').trim()
  const eco = (v.eco_num || v.linked_eco_num || '').trim()
  if (stage) return stage.toUpperCase()
  if (eco) return /^eco/i.test(eco) ? eco.toUpperCase() : `ECO${eco}`
  return v.fp_ver || formatCatalogVersionLabel(v) || v.id
}

export function scoreVersionMatch(v: FloorplanVersionSummary, rawQuery: string): number {
  const { norm, ecoNum, alias } = normalizeStepQuery(rawQuery)
  if (!norm) return 0
  const stage = (resolveVersionStage(v) || '').toLowerCase()
  const fpVer = (v.fp_ver || '').toLowerCase()
  const designStage = (v.design_stage || v.step || '').toLowerCase()
  const ecoField = (v.eco_num || v.linked_eco_num || '').toLowerCase()
  const rev = (v.revision || v.linked_revision || '').toLowerCase()
  const title = (v.title || '').toLowerCase()

  if (fpVer === norm || stage === norm || designStage === norm) return 100
  if (stage === alias || designStage === alias || fpVer === alias) return 95

  if (ecoNum !== null) {
    const stageEco = parseEcoNumber(stage)
    const dsEco = parseEcoNumber(designStage)
    const fieldEco = parseEcoNumber(ecoField)
    const fpVerEcoMatch = fpVer.match(/(?:^|[^0-9])eco[_-]?0*(\d+)(?:$|[^0-9])/i)
    const fpVerEco = fpVerEcoMatch ? Number(fpVerEcoMatch[1]) : null
    if (stageEco === ecoNum || dsEco === ecoNum || fieldEco === ecoNum || fpVerEco === ecoNum) {
      return 90
    }
    const boundaryRe = new RegExp(`(?:^|[^0-9])eco[_-]?0*${ecoNum}(?:$|[^0-9])`, 'i')
    if (boundaryRe.test(title) || boundaryRe.test(rev)) return 80
    return 0
  }

  if (fpVer.includes(norm) || stage.includes(norm) || designStage.includes(norm)) return 70
  if (rev && rev.includes(norm)) return 60
  if (title && title.includes(norm)) return 50
  return 0
}

export function resolveVersionByStepOrId(
  host: FloorplanCommandHost,
  step?: string | null,
  fpId?: string | null,
  versionFilter?: string | null,
): { id: string; label: string } | null {
  if (fpId) {
    const row = host.versions.find(v => v.id === fpId)
    if (row) return { id: row.id, label: formatVersionLabel(row) }
    const sib = host.detail?.sibling_steps?.find(s => s.id === fpId)
    if (sib) return { id: sib.id, label: (sib.step || sib.fp_ver).toUpperCase() }
    return null
  }
  const queryText = (step || versionFilter || '').trim()
  if (!queryText) return null
  const s = queryText.toLowerCase().replace(/번$/, '').trim()

  if (s === 'current' || s === '현재' || s === '지금') {
    if (!host.selectedFpId) return null
    const cur = host.versions.find(v => v.id === host.selectedFpId)
    return { id: host.selectedFpId, label: cur ? formatVersionLabel(cur) : (host.detail?.fp_version?.fp_ver || host.selectedFpId) }
  }

  // Handle relative "prev" / "이전" step
  if (s === 'prev' || s === 'previous' || s === '이전' || s === '직전') {
    const siblings = host.detail?.sibling_steps || []
    const idx = siblings.findIndex(st => st.id === host.selectedFpId)
    if (idx > 0) {
      const prev = siblings[idx - 1]
      return { id: prev.id, label: (prev.step || prev.fp_ver).toUpperCase() }
    }
    const other = host.versions.find(v => v.id !== host.selectedFpId)
    return other ? { id: other.id, label: formatVersionLabel(other) } : null
  }

  const siblingIds = new Set((host.detail?.sibling_steps || []).map(st => st.id))
  const { norm, ecoNum, alias } = normalizeStepQuery(queryText)

  // Score all workspace versions (prefer sibling steps via small tie-break bonus)
  let best: { id: string; label: string; score: number } | null = null
  const pool = versionFilter && step
    ? host.versions.filter(v => scoreVersionMatch(v, versionFilter) > 0)
    : host.versions
  const effectivePool = pool.length ? pool : host.versions

  for (const v of effectivePool) {
    let sc = scoreVersionMatch(v, queryText)
    if (sc <= 0) continue
    if (siblingIds.has(v.id)) sc += 5
    if (!best || sc > best.score) {
      best = { id: v.id, label: formatVersionLabel(v), score: sc }
    }
  }
  if (best) return { id: best.id, label: best.label }

  // Fallback: sibling_steps that might not be in host.versions (e.g. synthetic payloads)
  const siblings = host.detail?.sibling_steps || []
  for (const st of siblings) {
    const stage = (st.step || '').toLowerCase()
    const ver = (st.fp_ver || '').toLowerCase()
    if (ecoNum !== null) {
      const boundaryRe = new RegExp(`(?:^|[^0-9])eco[_-]?0*${ecoNum}(?:$|[^0-9])`, 'i')
      if (parseEcoNumber(stage) === ecoNum || boundaryRe.test(stage) || boundaryRe.test(ver)) {
        return { id: st.id, label: (st.step || st.fp_ver).toUpperCase() }
      }
      continue
    }
    if (stage === norm || stage === alias || ver === norm || stage.includes(norm) || ver.includes(norm)) {
      return { id: st.id, label: (st.step || st.fp_ver).toUpperCase() }
    }
  }
  return null
}

export function buildInitialViewFromCompareSpec(spec: ComparePaneSpec): PaneInitialViewConfig | undefined {
  const out: PaneInitialViewConfig = {}
  let hasAny = false
  if (spec.densityMap !== undefined) {
    out.densityMap = normalizeDensityMapMode(spec.densityMap)
    hasAny = true
  }
  if (spec.vtMinLvtPct !== undefined) {
    out.vtMinLvtPct = spec.vtMinLvtPct
    hasAny = true
  }
  if (spec.routingLayer !== undefined) {
    out.routingLayer = spec.routingLayer
    hasAny = true
  }
  if (spec.routingMinPct !== undefined) {
    out.routingMinPct = spec.routingMinPct
    hasAny = true
  }
  if (spec.ctsEnabled !== undefined) {
    out.ctsEnabled = spec.ctsEnabled
    hasAny = true
  }
  if (spec.ctsColorBy !== undefined) {
    out.ctsColorBy = spec.ctsColorBy
    hasAny = true
  }
  if (spec.colorBy !== undefined) {
    out.colorBy = spec.colorBy
    hasAny = true
  }
  return hasAny ? out : undefined
}

export function resolveComparePaneDbSource(
  host: FloorplanCommandHost,
  spec: ComparePaneSpec,
): { ok: true; source: PaneDbSource; label: string } | { ok: false; error: string } {
  let targetProjectId = host.projectId
  let targetProject = host.projects.find(p => p.id === host.projectId) || null
  if (spec.project) {
    const pq = spec.project.trim().toLowerCase()
    const pm = compileWildcardMatcher(spec.project)
    const foundProj = host.projects.find(p => p.id.toLowerCase() === pq || p.name.toLowerCase() === pq)
      || host.projects.find(p => pm(p.name))
    if (!foundProj) {
      return { ok: false, error: i18n.t('프로젝트 \'{{project}}\'을 찾지 못했습니다.', { project: spec.project }) }
    }
    targetProject = foundProj
    targetProjectId = foundProj.id
  }

  let targetBlockId = targetProjectId === host.projectId ? host.selectedBlockId : (targetProject?.blocks[0]?.id || '')
  let targetBlockName = targetProjectId === host.projectId ? host.blockName : (targetProject?.blocks[0]?.name || '')
  if (spec.block) {
    const bq = spec.block.trim().toLowerCase()
    const bm = compileWildcardMatcher(spec.block)
    const blocks = targetProject?.blocks || []
    const foundBlock = blocks.find(b => b.id.toLowerCase() === bq || b.name.toLowerCase() === bq)
      || blocks.find(b => bm(b.name))
    if (!foundBlock) {
      return { ok: false, error: i18n.t('블록 \'{{block}}\'을 찾지 못했습니다.', { block: spec.block }) }
    }
    targetBlockId = foundBlock.id
    targetBlockName = foundBlock.name
  }

  const initialView = buildInitialViewFromCompareSpec(spec)
  const sameScope = targetProjectId === host.projectId && targetBlockId === host.selectedBlockId
  if (sameScope) {
    if (spec.fpId || spec.step || spec.version) {
      const hit = resolveVersionByStepOrId(host, spec.step, spec.fpId, spec.version)
      if (!hit) {
        const reqName = spec.step || spec.version || spec.fpId || ''
        return { ok: false, error: i18n.t('현재 블록에서 \'{{reqName}}\' 버전을 찾지 못했습니다.', { reqName }) }
      }
      return {
        ok: true,
        source: {
          projectId: targetProjectId,
          blockId: targetBlockId,
          fpId: hit.id,
          ...(initialView ? { initialView } : {}),
        },
        label: hit.label,
      }
    }
    const curHit = resolveVersionByStepOrId(host, 'current')
    return {
      ok: true,
      source: {
        projectId: targetProjectId,
        blockId: targetBlockId,
        fpId: host.selectedFpId,
        ...(initialView ? { initialView } : {}),
      },
      label: curHit?.label || host.detail?.fp_version?.fp_ver || i18n.t('현재 DB'),
    }
  }

  // Cross-project or cross-block pane: SecondarySplitPane / page fetches its workspace and resolves preferredStep
  const preferredStep = (spec.step || spec.version || '').trim() || undefined
  const scopeLabel = [targetProject?.name, targetBlockName, preferredStep?.toUpperCase()].filter(Boolean).join('/')
  return {
    ok: true,
    source: {
      projectId: targetProjectId,
      blockId: targetBlockId,
      fpId: spec.fpId || '',
      ...(preferredStep ? { preferredStep } : {}),
      ...(initialView ? { initialView } : {}),
    },
    label: scopeLabel || i18n.t('다른 DB'),
  }
}

export function bboxIntersects(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  return !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3])
}
export function pointInBbox(x: number, y: number, b: [number, number, number, number]): boolean {
  return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]
}
