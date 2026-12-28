import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Crosshair, Diamond, Eraser, FolderInput, Gauge, GitBranch, ListFilter, LoaderCircle, Maximize2, Minimize2, Paintbrush, Palette, Plus, RotateCcw, Route, Save, Search, Send, ShieldBan, SlidersHorizontal, Sparkles, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import { CtsAnalyzerDock, type CtsPanelTab, type CtsTreeGraphMode } from './CtsAnalyzerDock'
import { ScanAnalyzerDock } from './ScanAnalyzerDock'
import { DEFAULT_SCAN_VIEW_STATE, type ScanPackStore, type ScanPanelTab, type ScanViewState } from './scanPack'
import { VtTargetControl, useVtTargetEditor } from './VtTargetEditor'
import { computeClockLongestPaths } from './canvas/ctsLongestPath'
import { CtsTargetClockPickerBody } from './canvas/CtsTargetClockMenu'
import {
  BLOCKAGE_KIND_META,
  blockageBbox,
  deleteUserBlockage,
  resolveEffectiveBlockages,
  restoreDefBlockage,
} from './canvas/blockageModel'
import {
  AHB_CHECKLIST_ITEM_ID,
  BIST_CHECKLIST_ITEM_ID,
  CMU_CHECKLIST_ITEM_ID,
  DEF_TO_ICC2,
  DEFAULT_SUBBLOCK_CHECKLIST_ITEMS,
  DEFAULT_TOP_CHECKLIST_ITEMS,
  detectAhbSramsFromScene,
  evaluateSandboxState,
  orientedSize,
  type AhbSramEntry,
  type BlockageKind,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type EditableBlockage,
  type EffectiveMacroBox,
  type FloorplanMetricsData,
  type FloorplanPpaContext,
  type FloorplanScene,
  type MacroBox,
  type MacroOverride,
  type MetricSlice,
  type ReviewPin,
} from './floorplanApi'
import { DataChainStepWorkbench } from './DataChainStepWorkbench'
import type { DataFlowEdge, FlowView } from './mermaidDataPath'
import { CmuBoundWorkbench } from './CmuBoundWorkbench'
import { InstanceUtilPanel } from './InstanceUtilPanel'
import { useInstanceCopyMenu } from './InstanceCopyContextMenu'
import type { BoundContainmentSummary, BoundSourceTool, UserFloorplanBound } from './boundCommands'
import type {
  InstanceStdUtilResult,
  InstanceUtilCluster,
  InstanceUtilOptions,
  RegionStdUtilResult,
} from './stdUtilization'
import type { ChecklistCopiedFrom } from './checklistReuse'
import { MODULE_PALETTE, type ModuleLayer } from './moduleContours'
import { CELL_PAINT_PALETTE } from './canvas/cellPaintOverlay'
import { clickModuleWithAutoColor, paintModulePaths, selectModulesDistinctAutoColor, unpaintModulePaths } from './paintHelpers'
import type { CellPackStore, CellTreeNode } from './cellPack'
import type {
  CellKindFilter,
  CellNamePackStore,
  CellNameSearchProgress,
  CellNameSearchResult,
  ResolvedCellNameEntry,
} from './cellNamePack'
import {
  computeDriveModuleRankings,
  computeVtTargetThresholds,
  DENSITY_MAP_META,
  DRIVE_POWER_VERDICT_META,
  formatVtPct,
  hasDriveHeatmapData,
  hasVtHeatmapData,
  sortDriveModuleRankings,
  VT_DETAIL_CLASS_MAP,
  type DensityMapMode,
  type DriveModuleSortMode,
} from './densityMap'
import {
  CTS_SINK_FLAG_OUT_OF_BOUND,
  type CtsColorMode,
  type CtsPackStore,
  type CtsRouteColorMode,
  type CtsSinkRecord,
  type CtsViewState,
  clockColorHex,
  depthColorHex,
} from './ctsPack'
import { resolveLegacyCtsSinkNames, useCtsFallbackSinkNameVersion } from './ctsLegacySinkNames'
import {
  PMK_KIND_META,
  PMK_KIND_ORDER,
  type PmkKind,
  type PmkPackStore,
  type PmkPackSummary,
  type PmkViewState,
} from './pmkPack'

export type InspectorTab = 'layout' | 'cts' | 'scan' | 'metrics' | 'review'

interface FloorplanInspectorProps {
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
  onApplyMermaidDataPath?: (payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowView?: FlowView | null
    enableDatapathsLayer?: boolean
  }) => void
  onClearMermaidDataPath?: (opts?: { clearLayers?: boolean }) => void
  onFlowViewChange?: (view: FlowView | null) => void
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
  availableUploads: { id: string; original_filename: string; process_label: string; design_stage?: string | null; step?: string | null }[]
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
  activeChecklistView?: { itemId: string; viewId: string; itemNumber: number; itemTitle: string } | null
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
  linkedPaneBanner?: {
    paneNumber: number
    contextText: string
    isSecondary: boolean
    onFocusPrimary?: () => void
  } | null
  hideReviewTab?: boolean
}

function summarizeViewConfig(v: ChecklistViewConfig): string {
  const parts: string[] = []
  if (v.cts?.enabled) {
    const modeMap: Record<CtsColorMode, string> = {
      depth: 'Depth별',
      subtree: 'Branch별',
      icg: 'ICG별',
      latency: 'Latency',
      skew: 'Skew',
      slew: 'Slew',
      clock: 'Clock별',
      bound: 'Bound 이탈',
    }
    parts.push(`CTS ${modeMap[v.cts.colorBy] || v.cts.colorBy}`)
    if (v.cts.showTrunkRoutes || v.cts.showLeafRoutes) {
      parts.push(v.cts.routeColorBy === 'metal' ? 'Metal 배선' : 'Clock 배선')
    }
    if (v.cts.showBounds) parts.push('Bounds')
  } else {
    if (v.colorBy === 'bist') parts.push('BIST 그룹')
    else parts.push('Hard Macro')
  }
  if (v.cts?.longestPathClockIds?.length) {
    parts.push(`Longest Path ${v.cts.longestPathClockIds.length}`)
  }
  if (v.moduleLayers.length > 0) parts.push(`Instance ${v.moduleLayers.length}`)
  if (v.highlightAhb) parts.push('AHB 외곽선')
  if (v.layers.datapaths) parts.push('Data-path')
  parts.push(`${Math.round((v.zoom || 1) * 100)}%`)
  return parts.join(' · ')
}

const KIND_LABELS: Record<MacroBox['kind'], string> = {
  sram: 'SRAM',
  macro: 'Macro',
  subblock: 'Sub-block',
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function fmtMetric(v: unknown, suffix = ''): string {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  if (!Number.isFinite(n)) return `${String(v)}${suffix}`
  return `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}${suffix}`
}

/**
 * Renders a hierarchical instance path in a bounded single line:
 * when space is tight, the shared parent prefix truncates first so the leaf segment(s) stay readable.
 */
function HierPathText({
  path,
  className,
  tailSegments = 1,
}: {
  path: string
  className?: string
  tailSegments?: number
}) {
  let splitIdx = -1
  let cursor = path.length
  for (let i = 0; i < tailSegments; i++) {
    const idx = path.lastIndexOf('/', cursor - 1)
    if (idx <= 0) {
      splitIdx = -1
      break
    }
    splitIdx = idx
    cursor = idx
  }
  if (splitIdx <= 0 || splitIdx >= path.length - 1) {
    return (
      <span className={`fp-inst-path${className ? ` ${className}` : ''}`}>
        <strong className="fp-inst-leaf is-only">{path}</strong>
      </span>
    )
  }
  const prefix = path.slice(0, splitIdx)
  const leaf = path.slice(splitIdx + 1)
  return (
    <span className={`fp-inst-path${className ? ` ${className}` : ''}`}>
      <span className="fp-inst-prefix">{prefix}</span>
      <span className="fp-inst-sep" aria-hidden="true">/</span>
      <strong className="fp-inst-leaf">{leaf}</strong>
    </span>
  )
}

export function FloorplanInspector({
  scene,
  cellPackStore = null,
  cellPackLoading = false,
  cellNamePackStore = null,
  cellKindFilter = 'all',
  onCellKindFilterChange,
  highlightedCell = null,
  onFocusCell,
  ctsPackStore = null,
  ctsPackLoading = false,
  ctsView,
  onCtsViewChange,
  scanPackStore = null,
  scanPackLoading = false,
  scanView = DEFAULT_SCAN_VIEW_STATE,
  onScanViewChange,
  scanPanelTab: scanPanelTabProp = 'occ',
  onScanPanelTabChange,
  onFocusScanBbox,
  onFocusScanPoint,
  pmkPackStore = null,
  pmkPackSummary = null,
  pmkPackLoading = false,
  pmkView,
  onPmkViewChange,
  inspectorTab,
  onInspectorTabChange,
  wizardStep: wizardStepProp,
  onWizardStepChange,
  onEnterHardMacroTab,
  onEnterCtsTab,
  viewTransitionActive = false,
  onScheduleViewTransition,
  onCancelViewTransition,
  ctsPanelTab: ctsPanelTabProp,
  onCtsPanelTabChange,
  ctsHoveredNodeId = null,
  onCtsHoverNode,
  ctsHoveredSinkIdx = null,
  onCtsHoverSink,
  inspectorWide = false,
  onToggleInspectorWide,
  onFocusCtsPoint,
  onOpenCtsTreeInSplit,
  onToggleAllInstances,
  isTop,
  selectedInst,
  onSelectInst,
  selectedModule,
  selectedModules = [],
  onSelectedModulesChange,
  onSelectModule,
  onFocusModule,
  moduleLayers,
  onModuleLayersChange,
  mermaidSource = '',
  flowEdges = [],
  flowView = null,
  onApplyMermaidDataPath,
  onClearMermaidDataPath,
  onFlowViewChange,
  onToggleModuleLayer,
  onClearModuleLayers,
  selectedSet,
  onSelectedSetChange,
  overrides,
  onOverridesChange,
  userBlockages = [],
  onUserBlockagesChange,
  selectedBlockageId = null,
  onSelectBlockage,
  onFocusBlockage,
  blockageDrawKind = null,
  onBlockageDrawKindChange,
  onEnsureHaloLayerOn,
  metrics,
  ppaContext = null,
  onHighlightPpaFindings,
  onOpenPpaSplitCompare,
  onFocusPpaHier,
  activeDensityMap = 'off',
  onToggleDensityMap,
  targetLvtPct = null,
  canEditTargetLvt,
  onSaveTargetLvtPct,
  vtTargetDraft: vtTargetDraftProp,
  onVtTargetDraftChange,
  vtSplitLlp: vtSplitLlpProp,
  onVtSplitLlpChange,
  availableUploads,
  selectedUploadId,
  onSelectUploadId,
  overallVerdict,
  onOverallVerdictChange,
  summaryNote,
  onSummaryNoteChange,
  checklistTemplate,
  checklistCopiedFrom = null,
  onSaveChecklistTemplate,
  onOpenChecklistReuse,
  checklistVerdicts,
  onChecklistVerdictsChange,
  reviewPins,
  onReviewPinsChange,
  ahbSramList = [],
  onAhbSramListChange,
  highlightAhbOnCanvas = false,
  onHighlightAhbOnCanvasChange,
  blockName,
  userBounds = [],
  onUserBoundsChange,
  boundAnalyses,
  boundStdUtils,
  instanceUtilPath = null,
  instanceUtilResult = null,
  instanceUtilOptions,
  onInspectInstanceUtil,
  onInstanceUtilOptionsChange,
  selectedInstanceClusterId = null,
  onSelectInstanceCluster,
  showInstanceTerritory = false,
  onShowInstanceTerritoryChange,
  showInstanceOutliers = false,
  onShowInstanceOutliersChange,
  onFocusUtilBbox,
  onFocusUtilPoint,
  onPinClusterAsUtilProbe,
  selectedUserBoundId = null,
  onSelectUserBound,
  onFocusUserBound,
  showUserBoundViolations = false,
  onShowUserBoundViolationsChange,
  boundDrawMode = false,
  onBoundDrawModeChange,
  boundDrawFfOnly = false,
  onBoundDrawFfOnlyChange,
  boundPreferredTool = 'fusion_compiler',
  onBoundPreferredToolChange,
  onEnsureBoundsLayerOn,
  onHighlightBoundTargets,
  checklistViews = {},
  activeChecklistView = null,
  onSelectChecklistView,
  onAddChecklistView,
  onRemoveChecklistView,
  onUpdateChecklistViewCaption,
  onResetChecklistView,
  customViews = [],
  activeCustomViewId = null,
  onSelectCustomView,
  onAddCustomView,
  onRemoveCustomView,
  onUpdateCustomViewCaption,
  onSaveReview,
  onOpenConfluence,
  detailLoadSeq = 0,
  canWrite,
  linkedPaneBanner = null,
  hideReviewTab = false,
}: FloorplanInspectorProps) {
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDarkTheme = colorTheme === 'dark'
  const [localTab, setLocalTab] = useState<InspectorTab>('layout')
  const rawTab: InspectorTab = inspectorTab ?? localTab
  const tab: InspectorTab = hideReviewTab && rawTab === 'review' ? 'layout' : rawTab
  const setTab = (next: InspectorTab) => {
    setLocalTab(next)
    onInspectorTabChange?.(next)
  }
  const [pendingTab, setPendingTab] = useState<'layout' | 'cts' | 'review' | null>(null)
  useEffect(() => {
    if (!viewTransitionActive) setPendingTab(null)
  }, [viewTransitionActive])
  const [macroKindFilter, setMacroKindFilter] = useState<'all' | MacroBox['kind'] | 'changed'>('all')
  const [macroQuery, setMacroQuery] = useState('')
  const deferredMacroQuery = useDeferredValue(macroQuery)
  const [macroListLimit, setMacroListLimit] = useState(60)
  const [treeQuery, setTreeQuery] = useState('')
  const deferredTreeQuery = useDeferredValue(treeQuery)
  const [treeSearchLimit, setTreeSearchLimit] = useState(60)
  const [expandedChildLimits, setExpandedChildLimits] = useState<Record<string, number>>({})
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => new Set())
  const [cellNameQuery, setCellNameQuery] = useState('')
  const [cellSearchScopeOnly, setCellSearchScopeOnly] = useState(false)
  const [cellSearchBusy, setCellSearchBusy] = useState(false)
  const [cellSearchProgress, setCellSearchProgress] = useState<{ scannedBlocks: number; eligibleBlocks: number; totalBlocks: number } | null>(null)
  const [cellSearchResult, setCellSearchResult] = useState<CellNameSearchResult | null>(null)
  const [cellSearchError, setCellSearchError] = useState<string | null>(null)
  const [cellSearchNonce, setCellSearchNonce] = useState(0)
  const cellSearchInputRef = useRef<HTMLInputElement>(null)
  const [pmkQuery, setPmkQuery] = useState('')
  const deferredPmkQuery = useDeferredValue(pmkQuery)
  const [macroListOpen, setMacroListOpen] = useState(false)
  const [blkCardOpen, setBlkCardOpen] = useState(false)
  const copyMenu = useInstanceCopyMenu()
  const hierSep = cellPackStore?.index.hier_separator || cellNamePackStore?.index.hier_separator || '/'
  const cellNameSep = cellNamePackStore?.index.hier_separator || hierSep

  const focusBboxOnCanvas = (bbox: [number, number, number, number], pad = 0.25) => {
    if (onFocusScanBbox) onFocusScanBbox(bbox, pad)
    else onFocusUtilBbox?.(bbox)
  }

  const selectMacroFromInspector = (instName: string, toggle = false) => {
    if (toggle && onSelectedSetChange) {
      const next = new Set(selectedSet.size > 0 ? selectedSet : (selectedInst ? [selectedInst] : []))
      if (next.has(instName)) next.delete(instName)
      else next.add(instName)
      onSelectedSetChange(next)
      onSelectInst(next.has(instName) ? instName : ([...next][0] || ''))
      return
    }
    if (onSelectedSetChange) {
      onSelectedSetChange(instName ? new Set([instName]) : new Set())
    }
    onSelectInst(instName)
  }

  const focusMacroOnCanvas = (m: EffectiveMacroBox, toggle = false) => {
    selectMacroFromInspector(m.inst_name, toggle)
    if (!toggle) {
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      focusBboxOnCanvas([m.llx, m.lly, m.llx + ow, m.lly + oh], 0.35)
    }
  }

  const focusTreeModuleOnCanvas = (modPath: string) => {
    if (!moduleLayerByPath.has(modPath)) {
      onToggleModuleLayer(modPath)
    } else {
      onFocusModule?.(modPath)
    }
    const anchor = cellPackStore?.anchorForPath(modPath)
    if (anchor?.bbox) {
      focusBboxOnCanvas(anchor.bbox, 0.25)
      return
    }
    const ht = cellNamePackStore?.hierTree
    if (ht) {
      const hid = ht.findIdByPath(modPath)
      if (hid >= 0) {
        focusBboxOnCanvas(ht.getBboxUm(hid), 0.25)
        return
      }
    }
    const deep = cellNamePackStore?.getDeepModuleCells(modPath)
    if (deep && deep.count > 0) {
      focusBboxOnCanvas(deep.bboxUm, 0.25)
      return
    }
    const mr = scene?.module_regions.find(r => r.hier_path === modPath)
    if (mr) focusBboxOnCanvas([mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y], 0.25)
  }

  const handoffQueryToCellSearch = (rawQuery: string) => {
    const clean = rawQuery.trim()
    if (!clean) return
    setCellSearchScopeOnly(false)
    setCellNameQuery(clean)
    setCellSearchNonce(n => n + 1)
    window.setTimeout(() => {
      cellSearchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      cellSearchInputRef.current?.focus()
    }, 30)
  }

  useEffect(() => {
    setTreeSearchLimit(60)
  }, [deferredTreeQuery, cellPackStore])

  useEffect(() => {
    setExpandedChildLimits({})
  }, [cellPackStore])

  useEffect(() => {
    setMacroListLimit(60)
  }, [deferredMacroQuery, macroKindFilter, scene])

  useEffect(() => {
    if (!selectedModule && cellSearchScopeOnly) {
      setCellSearchScopeOnly(false)
    }
  }, [selectedModule, cellSearchScopeOnly])

  useEffect(() => {
    if (!cellNamePackStore) {
      setCellSearchResult(null)
      setCellSearchProgress(null)
      setCellSearchError(null)
      setCellSearchBusy(false)
      return
    }
    const q = cellNameQuery.trim()
    if (!q && cellKindFilter === 'all') {
      setCellSearchResult(null)
      setCellSearchProgress(null)
      setCellSearchError(null)
      setCellSearchBusy(false)
      return
    }
    if (!q && cellKindFilter !== 'all' && !selectedModule) {
      setCellSearchResult(null)
      setCellSearchProgress(null)
      setCellSearchError(null)
      setCellSearchBusy(false)
      return
    }
    const ctrl = new AbortController()
    const totalBlocks = cellNamePackStore.index.blocks.length
    const effectiveScope = selectedModule && (!q || cellSearchScopeOnly) ? selectedModule : undefined
    const debounceMs = cellNamePackStore.hasRemoteSearch ? 280 : 240
    const timer = window.setTimeout(() => {
      setCellSearchBusy(true)
      setCellSearchError(null)
      setCellSearchProgress(
        cellNamePackStore.hasRemoteSearch
          ? null
          : { scannedBlocks: 0, eligibleBlocks: totalBlocks, totalBlocks },
      )
      void cellNamePackStore
        .searchCells(
          q,
          {
            kindFilter: cellKindFilter,
            scopePrefix: effectiveScope,
            limit: 80,
            includeModules: true,
            onProgress: (prog: CellNameSearchProgress) => {
              if (ctrl.signal.aborted) return
              setCellSearchProgress({
                scannedBlocks: prog.scannedBlocks,
                eligibleBlocks: prog.eligibleBlocks,
                totalBlocks: prog.totalBlocks,
              })
              setCellSearchResult({
                items: prog.items,
                modules: prog.modules,
                totalMatches: prog.totalMatches,
                scannedBlocks: prog.scannedBlocks,
                eligibleBlocks: prog.eligibleBlocks,
                totalBlocks: prog.totalBlocks,
                failedBlocks: prog.failedBlocks,
                truncated: prog.truncated,
                engine: prog.engine,
              })
            },
          },
          ctrl.signal,
        )
        .then(res => {
          if (!ctrl.signal.aborted) {
            setCellSearchResult(res)
            if ((res.failedBlocks ?? 0) > 0 && res.items.length === 0 && !(res.modules?.length)) {
              setCellSearchError(`${res.failedBlocks}개 셀 이름 블록을 불러오지 못했습니다. 다시 시도해 주세요.`)
            }
          }
        })
        .catch(err => {
          if (ctrl.signal.aborted) return
          const msg = err instanceof Error && err.message ? err.message : '셀 검색 요청 중 오류가 발생했습니다.'
          setCellSearchError(msg)
        })
        .finally(() => {
          if (!ctrl.signal.aborted) {
            setCellSearchBusy(false)
            setCellSearchProgress(null)
          }
        })
    }, debounceMs)
    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [cellNamePackStore, cellNameQuery, cellKindFilter, selectedModule, cellSearchScopeOnly, cellSearchNonce])
  const [editingTpl, setEditingTpl] = useState(false)
  const [newItemTitle, setNewItemTitle] = useState('')
  const [newItemDesc, setNewItemDesc] = useState('')
  const [savingRev, setSavingRev] = useState(false)
  const [ahbPasteOpen, setAhbPasteOpen] = useState(false)
  const [ahbPasteText, setAhbPasteText] = useState('')
  const {
    vtTargetDraftPct,
    setVtTargetDraftPct,
    effectiveTargetLvtPct,
    vtTargetSaving,
    vtTargetSavedFlash,
    setVtTargetSavedFlash,
    canPersistTargetLvt,
    vtTargetDirty,
    commitVtTarget,
  } = useVtTargetEditor({
    targetLvtPct,
    resetKey: `${blockName ?? ''}\0${scene?.design_name ?? ''}`,
    canEditTargetLvt,
    canWrite,
    onSaveTargetLvtPct,
    liveTargetLvtPct: vtTargetDraftProp,
    onLiveTargetLvtPctChange: onVtTargetDraftChange,
  })
  const vtTargetThresholds = useMemo(
    () => computeVtTargetThresholds(effectiveTargetLvtPct),
    [effectiveTargetLvtPct],
  )
  const renderVtTargetAndHeatmapBlock = (actualLvtPct: number | null = null) => (
    <>
      <div className="fp-vth-target-block">
        <VtTargetControl
          label="블록 목표 LVT"
          labelTitle={
            vtTargetThresholds.isCustomTarget
              ? `이 블록의 목표 LVT 비율 ${formatVtPct(vtTargetThresholds.targetPct)}% (근접 ≥${formatVtPct(vtTargetThresholds.nearPct)}%, 초과 ≥${formatVtPct(vtTargetThresholds.targetPct)}%)`
              : `블록 목표 LVT 미설정 상태 — 슬라이더를 움직여 히트맵 기준을 실시간으로 조절하고 저장하세요`
          }
          targetLvtPct={targetLvtPct}
          effectiveTargetLvtPct={effectiveTargetLvtPct}
          canPersistTargetLvt={canPersistTargetLvt}
          vtTargetDraftPct={vtTargetDraftPct}
          setVtTargetDraftPct={setVtTargetDraftPct}
          vtTargetSaving={vtTargetSaving}
          vtTargetSavedFlash={vtTargetSavedFlash}
          setVtTargetSavedFlash={setVtTargetSavedFlash}
          vtTargetDirty={vtTargetDirty}
          commitVtTarget={commitVtTarget}
          actualLvtPct={actualLvtPct}
          onUserSlideStart={() => {
            if (onToggleDensityMap && canShowVtHeatmap && activeDensityMap === 'off' && !ctsView?.enabled) {
              onToggleDensityMap('vt_ratio')
            }
          }}
        />
        <small className="fp-vth-target-hint">
          히트맵 강조 기준: 근접 ≥{formatVtPct(vtTargetThresholds.nearPct)}% · 초과 ≥{formatVtPct(vtTargetThresholds.targetPct)}%
        </small>
      </div>
      {onToggleDensityMap && (
        <div className="fp-vth-heatmap-row" role="group" aria-label="Vth Std-cell 히트맵">
          <span className="fp-vth-heatmap-lbl">Std-cell 히트맵</span>
          <button
            type="button"
            className={`fp-vth-hm-btn${activeDensityMap === 'vt_ratio' ? ' is-active' : ''}`}
            aria-pressed={activeDensityMap === 'vt_ratio'}
            disabled={!canShowVtHeatmap}
            title={
              canShowVtHeatmap
                ? `LVT·RVT·HVT 통합 히트맵 (목표 ${formatVtPct(vtTargetThresholds.targetPct)}% 기준 근접·초과 강조) ${activeDensityMap === 'vt_ratio' ? '끄기' : '보기'}`
                : 'DEF VT 그리드 또는 Area CSV Vth 데이터가 필요합니다'
            }
            onClick={() => onToggleDensityMap('vt_ratio')}
          >
            <span className="fp-density-mini-grad" style={{ background: DENSITY_MAP_META.vt_ratio.gradientCss }} aria-hidden="true" />
            {activeDensityMap === 'vt_ratio' ? 'Vth 히트맵 켜짐' : 'Vth 히트맵 보기'}
          </button>
        </div>
      )}
    </>
  )
  const [localWizardStep, setLocalWizardStep] = useState<number | 'summary'>(0)
  const wizardStep: number | 'summary' = wizardStepProp ?? localWizardStep
  const setWizardStep = (next: number | 'summary') => {
    setLocalWizardStep(next)
    onWizardStepChange?.(next)
  }
  const [ctsClockQuery, setCtsClockQuery] = useState('')
  const [ctsExpandedClocks, setCtsExpandedClocks] = useState<Record<number, boolean>>({})
  const [localCtsSubTab, setLocalCtsSubTab] = useState<CtsPanelTab>('overview')
  const activeCtsSubTab: CtsPanelTab = ctsPanelTabProp ?? localCtsSubTab
  const setCtsSubTab = (next: CtsPanelTab) => {
    setLocalCtsSubTab(next)
    onCtsPanelTabChange?.(next)
  }
  const activeCtsSinkBadgeCount = useMemo(() => {
    if (!ctsPackStore) return 0
    if (!ctsView || ctsView.clockId === null) return ctsPackStore.uniqueSinkCount
    const ck = ctsPackStore.clockById.get(ctsView.clockId)
    if (!ck) return ctsPackStore.uniqueSinkCount
    const fam = ctsPackStore.clockFamilyTotalsById.get(ck.id)
    if (ctsView.includeDerivedClocks !== false) {
      return fam ? fam.familySinks : ck.sink_count
    }
    return fam ? fam.directSinks : ck.sink_count
  }, [ctsPackStore, ctsView])

  useEffect(() => {
    if (!ctsPackStore) return
    const init: Record<number, boolean> = {}
    const maxAutoDepth = ctsPackStore.index.clocks.length <= 12 ? 1 : 0
    for (const ck of ctsPackStore.index.clocks) {
      const dep = ctsPackStore.clockDepthById.get(ck.id) ?? 0
      if ((ctsPackStore.childClockIdsById.get(ck.id)?.length ?? 0) > 0 && dep <= maxAutoDepth) {
        init[ck.id] = true
      }
    }
    setCtsExpandedClocks(init)
  }, [ctsPackStore])

  useEffect(() => {
    if (!ctsPackStore || ctsView?.clockId === null || ctsView?.clockId === undefined) return
    const chain = ctsPackStore.getClockAncestorChain(ctsView.clockId)
    if (chain.length <= 1) return
    setCtsExpandedClocks(prev => {
      let changed = false
      const next = { ...prev }
      for (let i = 0; i < chain.length - 1; i++) {
        if (!next[chain[i].id]) {
          next[chain[i].id] = true
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [ctsPackStore, ctsView?.clockId])

  const liveSandbox = useMemo(() => scene ? evaluateSandboxState(scene, overrides) : null, [scene, overrides])
  const effectiveBlockagesRes = useMemo(
    () => resolveEffectiveBlockages(scene?.regions, userBlockages),
    [scene?.regions, userBlockages],
  )
  const modifiedHaloCount = useMemo(() => {
    if (!scene) return 0
    let cnt = 0
    for (const m of scene.macros) {
      const ov = overrides.get(m.inst_name)
      if (ov?.halo_um && ov.halo_um.some((v, idx) => Math.abs(v - m.halo_um[idx]) > 1e-3)) cnt++
    }
    return cnt
  }, [scene, overrides])

  function updateMacroHalo(macro: EffectiveMacroBox, nextHalo: [number, number, number, number]) {
    if (!canWrite || !onOverridesChange) return
    const clamped = nextHalo.map(v => Math.max(0, Math.min(500, Number((Number.isFinite(v) ? v : 0).toFixed(2))))) as [number, number, number, number]
    const next = new Map(overrides)
    next.set(macro.inst_name, {
      inst_name: macro.inst_name,
      llx: macro.llx,
      lly: macro.lly,
      orient: macro.orient,
      halo_um: clamped,
      locked: macro.locked,
    })
    onOverridesChange(next)
    if (clamped.some(v => v > 0)) onEnsureHaloLayerOn?.()
  }
  const selectedMacro: EffectiveMacroBox | null = useMemo(
    () => liveSandbox?.effectiveMacros.find(m => m.inst_name === selectedInst) || null,
    [liveSandbox, selectedInst],
  )

  const presentKinds = useMemo(() => {
    const s = new Set<MacroBox['kind']>()
    for (const m of scene?.macros || []) s.add(m.kind)
    return (['subblock', 'sram', 'macro'] as const).filter(k => s.has(k))
  }, [scene?.macros])

  const filteredMacros = useMemo(() => {
    const list = liveSandbox?.effectiveMacros || []
    const q = deferredMacroQuery.trim().toLowerCase()
    return list.filter(m => {
      if (macroKindFilter === 'changed' && !m.changed) return false
      if (macroKindFilter !== 'all' && macroKindFilter !== 'changed' && m.kind !== macroKindFilter) return false
      if (q && !m.inst_name.toLowerCase().includes(q) && !m.master.toLowerCase().includes(q)) return false
      return true
    })
  }, [liveSandbox?.effectiveMacros, macroKindFilter, deferredMacroQuery])

  const moduleLayerByPath = useMemo(() => {
    const map = new Map<string, ModuleLayer>()
    for (let i = 0; i < moduleLayers.length; i++) {
      map.set(moduleLayers[i].path, moduleLayers[i])
    }
    return map
  }, [moduleLayers])

  const selectedModuleSet = useMemo(() => new Set(selectedModules), [selectedModules])

  const selectedModPaintStats = useMemo(() => {
    let anyPainted = false
    let uniformColor: string | null = null
    let init = false
    for (const p of selectedModules) {
      const l = moduleLayerByPath.get(p)
      if (l) {
        anyPainted = true
        const c = l.color.toLowerCase()
        if (!init) {
          uniformColor = c
          init = true
        } else if (uniformColor !== c) {
          uniformColor = null
        }
      } else {
        uniformColor = null
        init = true
      }
    }
    return { anyPainted, uniformColor }
  }, [selectedModules, moduleLayerByPath])

  const topLevelModulePaths = useMemo(() => {
    if (cellPackStore) {
      const d1 = cellPackStore.treeRoots.filter(r => r.node.depth === 1)
      const roots = d1.length ? d1 : cellPackStore.treeRoots
      return roots.map(r => r.node.path)
    }
    return (scene?.module_regions || []).slice(0, 16).map(mr => mr.hier_path)
  }, [cellPackStore, scene?.module_regions])

  const handleToggleModuleSelection = (path: string, isolate = false) => {
    if (!onModuleLayersChange || !onSelectedModulesChange) {
      onToggleModuleLayer(path)
      return
    }
    const { nextLayers, nextSelected } = clickModuleWithAutoColor(moduleLayers, path, { isolate })
    onModuleLayersChange(nextLayers)
    onSelectedModulesChange(nextSelected)
  }

  const handleToggleModuleCheckbox = (path: string) => {
    if (onSelectedModulesChange && moduleLayerByPath.has(path) && !selectedModuleSet.has(path)) {
      onSelectedModulesChange([...selectedModules, path])
      return
    }
    handleToggleModuleSelection(path, false)
  }

  const flatCellTreeNodes = useMemo(() => {
    if (!cellPackStore) {
      return [] as {
        node: CellTreeNode['node']
        pathLower: string
        nameLower: string
        subtreeCellCount: number
        subtreeAreaUm2: number
      }[]
    }
    const out: {
      node: CellTreeNode['node']
      pathLower: string
      nameLower: string
      subtreeCellCount: number
      subtreeAreaUm2: number
    }[] = []
    const walk = (nodes: CellTreeNode[]) => {
      for (let i = 0; i < nodes.length; i++) {
        const t = nodes[i]
        out.push({
          node: t.node,
          pathLower: t.node.path.toLowerCase(),
          nameLower: t.node.name.toLowerCase(),
          subtreeCellCount: t.subtreeCellCount,
          subtreeAreaUm2: t.subtreeAreaUm2,
        })
        if (t.children.length > 0) walk(t.children)
      }
    }
    walk(cellPackStore.treeRoots)
    return out
  }, [cellPackStore])

  const fullHierTree = cellNamePackStore?.hierTree ?? null

  const matchedTreeSearch = useMemo(() => {
    const rawQ = deferredTreeQuery.trim()
    if (!rawQ) return null
    if (fullHierTree) {
      const res = fullHierTree.searchNodes(rawQ, { limit: Math.max(256, treeSearchLimit + 64) })
      return {
        isFullTree: true,
        totalMatches: res.totalMatches,
        items: res.items.map(hit => {
          const cp = cellPackStore?.treeByPath.get(hit.path)
          return {
            path: hit.path,
            name: hit.name,
            depth: hit.depth,
            subtreeCellCount: hit.cellCount,
            subtreeAreaUm2: cp ? cp.subtreeAreaUm2 : null,
            ffCount: hit.ffCount,
            inCellPack: Boolean(cp),
          }
        }),
      }
    }
    const q = rawQ.toLowerCase()
    const hasWildcard = q.includes('*') || q.includes('?')
    const fullRe = hasWildcard
      ? new RegExp(`^${rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
      : null
    const partRe = hasWildcard
      ? new RegExp(rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'), 'i')
      : null
    const hits: { entry: (typeof flatCellTreeNodes)[number]; score: number }[] = []
    for (let i = 0; i < flatCellTreeNodes.length; i++) {
      const entry = flatCellTreeNodes[i]
      let score = 0
      if (hasWildcard && fullRe && partRe) {
        if (fullRe.test(entry.node.name)) score = 300
        else if (partRe.test(entry.node.name)) score = 200
        else if (fullRe.test(entry.node.path) || partRe.test(entry.node.path)) score = 100
        else continue
      } else {
        if (entry.nameLower === q) score = 400
        else if (entry.nameLower.startsWith(q)) score = 300
        else if (entry.nameLower.includes(q)) score = 200
        else if (entry.pathLower.includes(q)) score = 100
        else continue
      }
      hits.push({ entry, score })
    }
    hits.sort(
      (a, b) =>
        (b.score - a.score)
        || (a.entry.node.path.length - b.entry.node.path.length)
        || (b.entry.subtreeCellCount - a.entry.subtreeCellCount),
    )
    return {
      isFullTree: false,
      totalMatches: hits.length,
      items: hits.map(({ entry }) => ({
        path: entry.node.path,
        name: entry.node.name,
        depth: entry.node.depth,
        subtreeCellCount: entry.subtreeCellCount,
        subtreeAreaUm2: entry.subtreeAreaUm2,
        ffCount: entry.node.ff_count ?? 0,
        inCellPack: true,
      })),
    }
  }, [fullHierTree, cellPackStore, flatCellTreeNodes, deferredTreeQuery, treeSearchLimit])

  const treeMatchedMacros = useMemo(() => {
    const rawQ = deferredTreeQuery.trim()
    if (!rawQ) return [] as EffectiveMacroBox[]
    const list = liveSandbox?.effectiveMacros || []
    if (!list.length) return [] as EffectiveMacroBox[]
    const q = rawQ.toLowerCase()
    const hasWildcard = q.includes('*') || q.includes('?')
    const partRe = hasWildcard
      ? new RegExp(rawQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.'), 'i')
      : null
    const matched: EffectiveMacroBox[] = []
    for (let i = 0; i < list.length; i++) {
      const m = list[i]
      const ok = hasWildcard && partRe
        ? (partRe.test(m.inst_name) || partRe.test(m.master))
        : (m.inst_name.toLowerCase().includes(q) || m.master.toLowerCase().includes(q))
      if (ok) {
        matched.push(m)
        if (matched.length >= 8) break
      }
    }
    return matched
  }, [liveSandbox?.effectiveMacros, deferredTreeQuery])

  const pmkSearchMatches = useMemo(() => {
    const q = deferredPmkQuery.trim()
    if (!scene || !pmkPackSummary || pmkPackSummary.cell_count <= 0 || !onPmkViewChange) return null
    if (!pmkView?.enabled || !pmkPackStore || !q) return null
    return pmkPackStore.queryCells({
      types: pmkView.types.length > 0 ? pmkView.types : undefined,
      pattern: q,
      limit: 40,
    })
  }, [scene, pmkPackSummary, onPmkViewChange, pmkView?.enabled, pmkView?.types, pmkPackStore, deferredPmkQuery])

  const activeMetricSlice: { label: string; slice: MetricSlice | null; matchedPath: string } = useMemo(() => {
    if (!metrics) return { label: '연결된 CSV 없음', slice: null, matchedPath: '' }
    if (selectedModule) {
      const cleanPath = (raw: string | null | undefined) => String(raw || '').replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
      const cleanSel = cleanPath(selectedModule)
      const rootPrefix = cleanPath(metrics.root_path)
      const stripRoot = (p: string) => (rootPrefix && p.startsWith(`${rootPrefix}/`) ? p.slice(rootPrefix.length + 1) : p)
      const byPath = new Map<string, (typeof metrics.instances)[number]>()
      for (const inst of metrics.instances) {
        const cp = cleanPath(inst.path)
        if (!cp) continue
        if (!byPath.has(cp)) byPath.set(cp, inst)
        const sp = stripRoot(cp)
        if (sp && !byPath.has(sp)) byPath.set(sp, inst)
      }
      const exact = byPath.get(cleanSel)
      if (exact) return { label: `Instance: ${exact.path}`, slice: exact, matchedPath: exact.path }
      let cur = cleanSel
      while (cur.includes('/')) {
        cur = cur.slice(0, cur.lastIndexOf('/'))
        const anc = byPath.get(cur)
        if (anc) return { label: `Instance: ${anc.path} (상위)`, slice: anc, matchedPath: anc.path }
      }
      if (cleanSel && !cleanSel.includes('/')) {
        const byName = metrics.instances.find(i => i.name === cleanSel)
        if (byName) return { label: `Instance: ${byName.path}`, slice: byName, matchedPath: byName.path }
      }
    }
    return { label: '블록 전체 (Root)', slice: metrics.root, matchedPath: '' }
  }, [metrics, selectedModule])

  const verdictMap = useMemo(() => new Map(checklistVerdicts.map(v => [v.item_id, v])), [checklistVerdicts])

  function updateChecklistItem(item: ChecklistTemplateItem, patch: Partial<ChecklistVerdict>) {
    const cur = verdictMap.get(item.id) || {
      item_id: item.id,
      title: item.title,
      description: item.description,
      verdict: 'PENDING' as const,
      comment: '',
      include_in_export: true,
    }
    const updated = { ...cur, title: item.title, description: item.description, ...patch }
    const rest = checklistVerdicts.filter(v => v.item_id !== item.id)
    onChecklistVerdictsChange([...rest, updated])
  }

  const ctsActiveClockIds = useMemo(
    () => (ctsPackStore && ctsView ? ctsPackStore.resolveActiveClockIds(ctsView) : null),
    [ctsPackStore, ctsView],
  )

  const ctsLongestPaths = useMemo(
    () => computeClockLongestPaths(ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme),
    [ctsPackStore, ctsView?.longestPathClockIds, isDarkTheme],
  )

  const ctsHasHierarchy = useMemo(
    () => Boolean(ctsPackStore && ctsPackStore.index.clocks.some(c => (ctsPackStore.parentClockIdById.get(c.id) ?? null) !== null)),
    [ctsPackStore],
  )

  const ctsVisibleClockTree = useMemo(() => {
    if (!ctsPackStore) return [] as { id: number; depth: number; hasKids: boolean }[]
    const ordered: { id: number; depth: number; hasKids: boolean }[] = []
    const seen = new Set<number>()
    const walk = (cid: number, dep: number) => {
      if (seen.has(cid)) return
      seen.add(cid)
      const kids = ctsPackStore.primaryChildClockIdsById.get(cid) || []
      ordered.push({ id: cid, depth: dep, hasKids: kids.length > 0 })
      for (const ch of kids) walk(ch, dep + 1)
    }
    for (const rid of ctsPackStore.rootClockIds) walk(rid, 0)
    for (const cid of ctsPackStore.orderedClockIds) {
      if (!seen.has(cid)) walk(cid, 0)
    }

    const q = ctsClockQuery.trim().toLowerCase()
    if (q) {
      const keep = new Set<number>()
      for (const row of ordered) {
        const ck = ctsPackStore.clockById.get(row.id)
        if (!ck) continue
        if (`${ck.name} ${ck.gen_rule || ''}`.toLowerCase().includes(q)) {
          keep.add(ck.id)
          for (const anc of ctsPackStore.getClockAncestorChain(ck.id)) keep.add(anc.id)
        }
      }
      return ordered.filter(r => keep.has(r.id))
    }

    return ordered.filter(row => {
      if (row.depth === 0) return true
      const anc = ctsPackStore.getClockAncestorChain(row.id)
      for (let i = 0; i < anc.length - 1; i++) {
        if (!ctsExpandedClocks[anc[i].id]) return false
      }
      return true
    })
  }, [ctsPackStore, ctsClockQuery, ctsExpandedClocks])

  const filteredCtsMacroSinks = useMemo(() => {
    if (!ctsPackStore) return []
    const src = ctsActiveClockIds === null
      ? ctsPackStore.index.macro_sinks
      : ctsPackStore.index.macro_sinks.filter(ms => ctsActiveClockIds.has(ms.clock_id))
    const byKey = new Map<string, (typeof src)[number]>()
    for (const ms of src) {
      const k = `${ms.macro_inst}\0${(ms.pin_name || 'CLK').toUpperCase()}`
      const prev = byKey.get(k)
      if (!prev) {
        byKey.set(k, ms)
        continue
      }
      const dCand = ctsPackStore.clockDepthById.get(ctsPackStore.getPrimaryClockId(ms.clock_id)) ?? 0
      const dPrev = ctsPackStore.clockDepthById.get(ctsPackStore.getPrimaryClockId(prev.clock_id)) ?? 0
      const better = dCand !== dPrev
        ? dCand > dPrev
        : (ms.out_of_bound !== prev.out_of_bound
            ? ms.out_of_bound
            : (ms.arrival_ps ?? -1e9) > (prev.arrival_ps ?? -1e9))
      if (better) byKey.set(k, ms)
    }
    return Array.from(byKey.values())
  }, [ctsPackStore, ctsActiveClockIds])

  const ctsFallbackNameVer = useCtsFallbackSinkNameVersion(ctsPackStore)

  const topCriticalSinks = useMemo<CtsSinkRecord[]>(() => {
    if (!ctsPackStore) return []
    const s = ctsPackStore.sinks
    const bestByPhys = new Map<number, number>()
    for (let i = 0; i < s.count; i++) {
      if (ctsActiveClockIds !== null && !ctsActiveClockIds.has(s.clockId[i])) continue
      const pid = ctsPackStore.sinkPhysicalId[i]
      const prev = bestByPhys.get(pid)
      if (prev === undefined || ctsPackStore.isBetterSinkRepresentative(i, prev)) {
        bestByPhys.set(pid, i)
      }
    }
    const idxs = Array.from(bestByPhys.values())
    idxs.sort((a, b) => {
      const oa = (s.flags[a] & CTS_SINK_FLAG_OUT_OF_BOUND) ? 1 : 0
      const ob = (s.flags[b] & CTS_SINK_FLAG_OUT_OF_BOUND) ? 1 : 0
      if (oa !== ob) return ob - oa
      const aa = Number.isFinite(s.arrivalPs[a]) ? s.arrivalPs[a] : -1e9
      const ab = Number.isFinite(s.arrivalPs[b]) ? s.arrivalPs[b] : -1e9
      return ab - aa
    })
    const out: CtsSinkRecord[] = []
    for (let k = 0; k < Math.min(8, idxs.length); k++) {
      const rec = ctsPackStore.getSinkRecord(idxs[k])
      if (rec) out.push(rec)
    }
    return out
  }, [ctsPackStore, ctsActiveClockIds, ctsFallbackNameVer])

  useEffect(() => {
    if (tab !== 'cts' || !ctsPackStore || ctsPackStore.hasSinkNames || !cellNamePackStore || topCriticalSinks.length === 0) return
    const ctrl = new AbortController()
    void resolveLegacyCtsSinkNames(
      ctsPackStore,
      cellNamePackStore,
      cellPackStore,
      topCriticalSinks.map(s => s.sinkIdx),
      { maxBatch: 8, signal: ctrl.signal },
    )
    return () => ctrl.abort()
  }, [tab, ctsPackStore, cellNamePackStore, cellPackStore, topCriticalSinks])

  const activeItems = checklistTemplate.filter(i => i.active)
  const completedCount = activeItems.filter(i => {
    const c = verdictMap.get(i.id)
    return Boolean(c && (c.verdict !== 'PENDING' || c.comment.trim()))
  }).length

  function goToChecklistStep(target: number | 'summary', opts?: { skipHardMacroSnapshot?: boolean; immediate?: boolean }) {
    if (target === 'summary') {
      onCancelViewTransition?.()
      setWizardStep('summary')
      return
    }
    const item = activeItems[target]
    if (!opts?.skipHardMacroSnapshot && item && safeWizardStep === target && activeChecklistView?.itemId === item.id) {
      return
    }
    const applyStep = () => {
      setWizardStep(target)
      const curItem = activeItems[target]
      if (!curItem || !onSelectChecklistView) return
      const views = checklistViews[curItem.id] || []
      const viewId = (activeChecklistView?.itemId === curItem.id ? activeChecklistView.viewId : views[0]?.id) || 'v1'
      onSelectChecklistView(curItem.id, viewId, target + 1, curItem.title, { ...opts, matchAnyItemTab: true })
    }
    if (!opts?.immediate && onScheduleViewTransition) {
      onScheduleViewTransition(`체크리스트 #${target + 1} 불러오는 중…`, applyStep)
    } else {
      applyStep()
    }
  }

  // Keep wizard step index valid if template changes
  const safeWizardStep: number | 'summary' =
    wizardStep === 'summary'
      ? 'summary'
      : activeItems.length === 0
        ? 'summary'
        : Math.min(wizardStep, activeItems.length - 1)

  const lastHandledDetailLoadSeqRef = useRef(detailLoadSeq)
  useEffect(() => {
    if (detailLoadSeq === lastHandledDetailLoadSeqRef.current) return
    lastHandledDetailLoadSeqRef.current = detailLoadSeq
    if (tab === 'review' && safeWizardStep !== 'summary' && activeItems[safeWizardStep]) {
      goToChecklistStep(safeWizardStep, { skipHardMacroSnapshot: true, immediate: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-apply active checklist view when a new version detail loads
  }, [detailLoadSeq])

  const [vtSplitLlpLocal, setVtSplitLlpLocal] = useState(false)
  const vtSplitLlp = vtSplitLlpProp ?? vtSplitLlpLocal
  const setVtSplitLlp = (next: boolean) => {
    setVtSplitLlpLocal(next)
    onVtSplitLlpChange?.(next)
  }
  const vth = activeMetricSlice.slice?.vth || {}
  const lvtReg = num(vth.vt_lvt_pct)
  const lvtLlp = num(vth.vt_lvt_llp_pct)
  const rvtReg = num(vth.vt_rvt_pct)
  const rvtLlp = num(vth.vt_rvt_llp_pct)
  const hvtReg = num(vth.vt_hvt_pct)
  const hvtLlp = num(vth.vt_hvt_llp_pct)
  const lvt = Math.round((lvtReg + lvtLlp) * 10) / 10
  const rvt = Math.round((rvtReg + rvtLlp) * 10) / 10
  const hvt = Math.round((hvtReg + hvtLlp) * 10) / 10
  const hasLvtValue = vth.vt_lvt_pct != null || vth.vt_lvt_llp_pct != null
  const hasRvtValue = vth.vt_rvt_pct != null || vth.vt_rvt_llp_pct != null
  const hasHvtValue = vth.vt_hvt_pct != null || vth.vt_hvt_llp_pct != null
  const hasSliceLlp = lvtLlp > 0 || rvtLlp > 0 || hvtLlp > 0
  const vthBarTotal = lvt + rvt + hvt
  const vthBarScale = vthBarTotal > 100 ? 100 / vthBarTotal : 1
  const canShowVtHeatmap = useMemo(() => hasVtHeatmapData(scene, metrics, cellPackStore), [scene, metrics, cellPackStore])
  const canShowDriveHeatmap = useMemo(() => hasDriveHeatmapData(scene, metrics, cellPackStore), [scene, metrics, cellPackStore])
  const drv = activeMetricSlice.slice?.drive || {}
  const sumDrvBins = (keys: readonly string[]): number | null => {
    const bins = drv.bins
    if (!bins) return null
    let total = 0
    let found = false
    for (const k of keys) {
      const raw = bins[k]
      if (raw == null || raw === '') continue
      const n = Number(raw)
      if (Number.isFinite(n)) {
        total += n
        found = true
      }
    }
    return found ? Math.round(Math.max(0, Math.min(100, total)) * 10) / 10 : null
  }
  const drvSub1xVal = drv.drv_sub1x_pct ?? sumDrvBins(['D0P5', 'D0P7']) ?? scene?.stats?.drive_sub1x_area_pct ?? null
  const drvD1d3Val = drv.drv_d1_d3_pct ?? sumDrvBins(['D1', 'D2', 'D3']) ?? scene?.stats?.drive_d1_d3_area_pct ?? null
  const drvD4PlusVal = drv.drv_d4_plus_pct ?? sumDrvBins(['D4', 'D5', 'D6', 'D7', 'D8', 'D10', 'D12', 'D14', 'D16']) ?? scene?.stats?.drive_d4_plus_area_pct ?? null
  const drvD8PlusVal = sumDrvBins(['D8', 'D10', 'D12', 'D14', 'D16']) ?? (scene?.stats?.drive_d8_plus_area_pct != null ? scene.stats.drive_d8_plus_area_pct : null)
  const drvSub1x = num(drvSub1xVal)
  const drvD1d3 = num(drvD1d3Val)
  const drvD4Plus = num(drvD4PlusVal)
  const drvD8Plus = Math.min(drvD4Plus, num(drvD8PlusVal))
  const drvD4ToD7 = Math.max(0, drvD4Plus - drvD8Plus)
  const drvBarTotal = drvSub1x + drvD1d3 + drvD4Plus
  const drvBarScale = drvBarTotal > 100 ? 100 / drvBarTotal : 1
  const drvMeanX: number | null = useMemo(() => {
    if (scene?.stats?.drive_mean_x != null && Number.isFinite(Number(scene.stats.drive_mean_x)) && Number(scene.stats.drive_mean_x) > 0) {
      return Math.round(Number(scene.stats.drive_mean_x) * 10) / 10
    }
    if (drvBarTotal <= 0) return null
    const est = drvD8PlusVal != null
      ? (drvSub1x * 0.65 + drvD1d3 * 1.75 + drvD4ToD7 * 4.8 + drvD8Plus * 10.6) / drvBarTotal
      : (drvSub1x * 0.65 + drvD1d3 * 1.75 + drvD4Plus * 5.2) / drvBarTotal
    return Math.round(est * 10) / 10
  }, [scene?.stats?.drive_mean_x, drvBarTotal, drvD8PlusVal, drvSub1x, drvD1d3, drvD4ToD7, drvD8Plus, drvD4Plus])
  const drvBins = Object.entries(drv.bins || {})
  const [driveModSort, setDriveModSort] = useState<DriveModuleSortMode>('impact')
  const drvClockSplit = useMemo(() => {
    if (!scene) return null
    const g = scene.density_grid_size
    const expected = g > 0 ? g * g : 0
    const dg = scene.drive_density_grids
    if (
      expected <= 0
      || !dg
      || !Array.isArray(dg.d4_plus) || dg.d4_plus.length !== expected
      || !Array.isArray(dg.logic_d4_plus) || dg.logic_d4_plus.length !== expected
      || !dg.logic_d4_plus.some(v => v > 0)
    ) {
      return null
    }
    const dens = scene.density_grid.length === expected ? scene.density_grid : null
    let allSum = 0
    let logicSum = 0
    let wSum = 0
    for (let i = 0; i < expected; i++) {
      const a = Number(dg.d4_plus[i]) || 0
      const l = Number(dg.logic_d4_plus[i]) || 0
      const d = dens ? (Number(dens[i]) || 0) : 100
      if (d <= 0 && a <= 0 && l <= 0) continue
      const w = Math.max(1, d)
      allSum += a * w
      logicSum += l * w
      wSum += w
    }
    if (wSum <= 0) return null
    const allPct = Math.round((allSum / wSum) * 10) / 10
    const logicPct = Math.round((logicSum / wSum) * 10) / 10
    const clockDiffPct = Math.max(0, Math.round((allPct - logicPct) * 10) / 10)
    return { allPct, logicPct, clockDiffPct }
  }, [scene])
  const driveModuleRankingsRaw = useMemo(() => {
    if (!scene || !canShowDriveHeatmap) return []
    const g = scene.density_grid_size
    const expected = g > 0 ? g * g : 0
    const dg = scene.drive_density_grids
    const hasDefGrid = Boolean(
      expected > 0
      && dg
      && Array.isArray(dg.d4_plus) && dg.d4_plus.length === expected
      && dg.d4_plus.some(v => v > 0),
    )
    let sub1xArr: Float32Array | null = null
    let d1d3Arr: Float32Array | null = null
    let d4Arr: Float32Array | null = null
    let d8Arr: Float32Array | null = null
    let meanXArr: Float32Array | null = null
    let lvtArr: Float32Array | null = null
    if (hasDefGrid && dg) {
      sub1xArr = new Float32Array(expected)
      d1d3Arr = new Float32Array(expected)
      d4Arr = new Float32Array(expected)
      meanXArr = new Float32Array(expected)
      const hasD8 = Array.isArray(dg.d8_plus) && dg.d8_plus.length === expected && dg.d8_plus.some(v => v > 0)
      const hasMx = Array.isArray(dg.mean_x10) && dg.mean_x10.length === expected && dg.mean_x10.some(v => v > 0)
      if (hasD8) d8Arr = new Float32Array(expected)
      const vtL = scene.vt_density_grids?.lvt
      const vtLL = scene.vt_density_grids?.lvt_llp
      const hasDefLvt = Boolean(
        (Array.isArray(vtL) && vtL.length === expected && vtL.some(v => v > 0))
        || (Array.isArray(vtLL) && vtLL.length === expected && vtLL.some(v => v > 0)),
      )
      if (hasDefLvt) lvtArr = new Float32Array(expected)
      for (let i = 0; i < expected; i++) {
        const s = (dg.sub1x?.[i] ?? 0) / 100
        const m = (dg.d1_d3?.[i] ?? 0) / 100
        const h = (dg.d4_plus?.[i] ?? 0) / 100
        const d8 = hasD8 ? Math.min(h, (dg.d8_plus?.[i] ?? 0) / 100) : 0
        sub1xArr[i] = s
        d1d3Arr[i] = m
        d4Arr[i] = h
        if (d8Arr) d8Arr[i] = d8
        if (lvtArr) lvtArr[i] = Math.min(1, ((vtL?.[i] ?? 0) + (vtLL?.[i] ?? 0)) / 100)
        const tot = s + m + h
        meanXArr[i] = hasMx && (dg.mean_x10?.[i] ?? 0) > 0
          ? (dg.mean_x10![i] / 10)
          : (tot > 0.01 ? (s * 0.65 + m * 1.75 + Math.max(0, h - d8) * 4.8 + d8 * 10.6) / tot : 0)
      }
    }
    return computeDriveModuleRankings(
      scene,
      metrics,
      'all',
      sub1xArr,
      d1d3Arr,
      d4Arr,
      d8Arr,
      meanXArr,
      hasDefGrid ? g : 0,
      hasDefGrid ? g : 0,
      raw => {
        if (raw === null || raw === undefined || raw === '') return null
        const n = Number(raw)
        return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null
      },
      {
        lvtBins: lvtArr,
        ppaContext,
        vtTargetLvtPct: vtTargetThresholds.targetPct,
      },
    )
  }, [scene, metrics, canShowDriveHeatmap, ppaContext, vtTargetThresholds.targetPct])
  const hasDriveModulePower = useMemo(
    () => driveModuleRankingsRaw.some(m => m.powerMw !== null),
    [driveModuleRankingsRaw],
  )
  const effectiveDriveModSort: DriveModuleSortMode =
    driveModSort === 'power' && !hasDriveModulePower ? 'impact' : driveModSort
  const driveModuleRankings = useMemo(
    () => sortDriveModuleRankings(driveModuleRankingsRaw, effectiveDriveModSort).slice(0, 6),
    [driveModuleRankingsRaw, effectiveDriveModSort],
  )
  const rootD4PlusPct = useMemo(() => {
    const rDrv = metrics?.root?.drive
    if (rDrv?.drv_d4_plus_pct != null && Number.isFinite(Number(rDrv.drv_d4_plus_pct))) {
      return Math.round(Number(rDrv.drv_d4_plus_pct) * 10) / 10
    }
    if (scene?.stats?.drive_d4_plus_area_pct != null && Number.isFinite(Number(scene.stats.drive_d4_plus_area_pct))) {
      return Math.round(Number(scene.stats.drive_d4_plus_area_pct) * 10) / 10
    }
    return null
  }, [metrics?.root?.drive, scene?.stats?.drive_d4_plus_area_pct])
  const selectedDriveModuleInfo = useMemo(() => {
    if (!activeMetricSlice.matchedPath) return null
    const clean = activeMetricSlice.matchedPath.replace(/^\/+|\/+$/g, '').toLowerCase()
    return driveModuleRankingsRaw.find(m => m.path.toLowerCase() === clean) ?? null
  }, [activeMetricSlice.matchedPath, driveModuleRankingsRaw])
  const renderDriveModuleRankingBlock = (sourceLabel: string) => {
    if (driveModuleRankings.length === 0) return null
    return (
      <div className="fp-drive-mod-list" aria-label="고구동 전력 기여 모듈 랭킹">
        <div className="fp-drive-mod-head">
          <span>고구동 전력 기여 Top {driveModuleRankings.length}</span>
          <div className="fp-drive-sort-mini" role="group" aria-label="모듈 정렬 기준">
            <button
              type="button"
              className={effectiveDriveModSort === 'impact' ? 'is-active' : undefined}
              title="전체 고구동(D4+) 실면적 기여도 순 (소형 wrapper 오탐 제외)"
              onClick={() => setDriveModSort('impact')}
            >
              기여도
            </button>
            {hasDriveModulePower && (
              <button
                type="button"
                className={effectiveDriveModSort === 'power' ? 'is-active' : undefined}
                title="실제 Power(mW) 순으로 정렬해 Drive·LVT와 교차 진단"
                onClick={() => setDriveModSort('power')}
              >
                Power
              </button>
            )}
            <button
              type="button"
              className={effectiveDriveModSort === 'ratio' ? 'is-active' : undefined}
              title="D4+ 비율(%) 순"
              onClick={() => setDriveModSort('ratio')}
            >
              D4+%
            </button>
          </div>
        </div>
        {driveModuleRankings.map((mod, idx) => {
          const vMeta = DRIVE_POWER_VERDICT_META[mod.verdict]
          const isSelected = Boolean(
            activeMetricSlice.matchedPath
            && activeMetricSlice.matchedPath.replace(/^\/+|\/+$/g, '').toLowerCase() === mod.path.toLowerCase(),
          )
          const metricPrimary = effectiveDriveModSort === 'power' && mod.powerMw !== null
            ? `${mod.powerMw}mW`
            : effectiveDriveModSort === 'ratio'
              ? `D4+ ${mod.d4PlusPct}%`
              : mod.d4SharePct > 0
                ? `기여 ${mod.d4SharePct}%`
                : `D4+ ${mod.d4PlusPct}%`
          const metricSecondary = effectiveDriveModSort === 'power'
            ? `D4+ ${mod.d4PlusPct}%`
            : mod.powerMw !== null
              ? `${mod.powerMw}mW`
              : `D4+ ${mod.d4PlusPct}%`
          const tip = `${mod.path} (${sourceLabel})\n• 전체 D4+ 실면적 기여 ${mod.d4SharePct}% (D4+ ${mod.d4PlusPct}%${mod.d8PlusPct !== null ? ` · D8+ ${mod.d8PlusPct}%` : ''} · 평균 ${mod.meanX.toFixed(1)}x)${mod.powerMw !== null ? `\n• Power ${mod.powerMw} mW${mod.powerSharePct !== null ? ` (전체의 ${mod.powerSharePct}%)` : ''}${mod.powerDeltaMw !== null ? ` · Δ ${mod.powerDeltaMw >= 0 ? '+' : ''}${mod.powerDeltaMw} mW` : ''}` : ''}${mod.lvtPct !== null ? `\n• LVT ${mod.lvtPct}%` : ''}\n• 진단: ${vMeta.label} — ${mod.actionHint}\n(클릭 시 도면 이동 · 상세 선택)`
          return (
            <button
              key={mod.path}
              type="button"
              className={`fp-drive-mod-row is-triage${isSelected ? ' is-selected' : ''}`}
              title={tip}
              onClick={() => {
                if (onFocusModule) onFocusModule(mod.path)
                else onSelectModule(mod.path)
                if (mod.cxUm !== null && mod.cyUm !== null && onFocusCtsPoint) {
                  onFocusCtsPoint(mod.cxUm, mod.cyUm)
                }
              }}
            >
              <span className="fp-drive-mod-rank">#{idx + 1}</span>
              <span className="fp-drive-mod-name">{mod.shortName}</span>
              <span className={`fp-drive-verdict-pill is-tone-${vMeta.tone}`}>{mod.verdictLabel}</span>
              <span className="fp-drive-mod-sub">{metricSecondary}</span>
              <strong className={vMeta.tone === 'hot' ? 'is-hot' : ''}>{metricPrimary}</strong>
            </button>
          )
        })}
      </div>
    )
  }

  return (
    <aside className="fp-inspector" aria-label="Floorplan 검토 패널">
      {linkedPaneBanner && (
        <div className={`fp-inspector-pane-banner${linkedPaneBanner.isSecondary ? ' is-secondary' : ''}`}>
          <span className="fp-inspector-pane-pill">
            <i className="fp-pane-badge-dot" aria-hidden="true" />
            창 {linkedPaneBanner.paneNumber} 연동
          </span>
          {linkedPaneBanner.contextText && (
            <span className="fp-inspector-pane-ctx" title={linkedPaneBanner.contextText}>
              {linkedPaneBanner.contextText}
            </span>
          )}
          {linkedPaneBanner.isSecondary && linkedPaneBanner.onFocusPrimary && (
            <button
              type="button"
              className="fp-inspector-pane-jump"
              onClick={linkedPaneBanner.onFocusPrimary}
              title="체크리스트·리뷰 편집을 위해 기준 창으로 이동"
            >
              기준 창
            </button>
          )}
        </div>
      )}
      <div className="fp-inspector-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'layout'}
          onClick={() => {
            const enterHardMacro = () => {
              setPendingTab(null)
              if (onEnterHardMacroTab) {
                setLocalTab('layout')
                onEnterHardMacroTab()
              } else {
                setTab('layout')
                if (ctsView?.enabled && onCtsViewChange) {
                  onCtsViewChange({ ...ctsView, enabled: false })
                }
              }
            }
            const needsRestore = Boolean(tab === 'review' || tab === 'cts' || ctsView?.enabled || activeChecklistView || activeCustomViewId)
            if (tab !== 'layout' && needsRestore && onScheduleViewTransition) {
              setPendingTab('layout')
              onScheduleViewTransition('Hard Macro 뷰 복원 중…', enterHardMacro)
            } else {
              onCancelViewTransition?.()
              enterHardMacro()
            }
          }}
        >
          <span className="fp-tab-label">
            {pendingTab === 'layout' && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
            Hard Macro
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'cts'}
          onClick={() => {
            const enterCts = () => {
              setPendingTab(null)
              if (onEnterCtsTab) {
                setLocalTab('cts')
                onEnterCtsTab()
              } else {
                setTab('cts')
                if (ctsPackStore && ctsView && !ctsView.enabled && onCtsViewChange) {
                  onCtsViewChange({ ...ctsView, enabled: true })
                }
              }
            }
            const needsCtsTransition = Boolean(ctsPackStore && (!ctsView?.enabled || Boolean(activeChecklistView && !activeChecklistView.itemId.startsWith('cts_'))))
            if (tab !== 'cts' && needsCtsTransition && onScheduleViewTransition) {
              setPendingTab('cts')
              onScheduleViewTransition('CTS 뷰 불러오는 중…', enterCts)
            } else {
              onCancelViewTransition?.()
              enterCts()
            }
          }}
        >
          <span className="fp-tab-label">
            {((ctsPackLoading && !ctsPackStore) || pendingTab === 'cts') && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
            CTS · Clock{ctsPackStore ? ` (${ctsPackStore.index.totals.clock_count})` : ''}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'scan'}
          onClick={() => {
            onCancelViewTransition?.()
            setPendingTab(null)
            setTab('scan')
            if (scanPackStore && !scanView.enabled && onScanViewChange) {
              onScanViewChange({ enabled: true })
            }
          }}
        >
          <span className="fp-tab-label">
            {scanPackLoading && !scanPackStore && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
            Scan{scanPackStore ? ` (${scanPackStore.index.totals.occ_count || scanPackStore.index.totals.chain_count})` : ''}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'metrics'}
          onClick={() => {
            onCancelViewTransition?.()
            setPendingTab(null)
            setTab('metrics')
          }}
        >
          Area · LVT
        </button>
        {!hideReviewTab && (
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'review'}
            onClick={() => {
              const targetItem = safeWizardStep !== 'summary' ? activeItems[safeWizardStep] : null
              const needsViewSwitch = Boolean(targetItem && activeChecklistView?.itemId !== targetItem.id)
              const enterReview = () => {
                setPendingTab(null)
                setTab('review')
                if (safeWizardStep !== 'summary' && activeItems[safeWizardStep]) {
                  const it = activeItems[safeWizardStep]
                  if (activeChecklistView?.itemId !== it.id) {
                    goToChecklistStep(safeWizardStep, { immediate: true })
                  }
                }
              }
              if (tab !== 'review' && needsViewSwitch && onScheduleViewTransition) {
                setPendingTab('review')
                onScheduleViewTransition('체크리스트 불러오는 중…', enterReview)
              } else {
                onCancelViewTransition?.()
                enterReview()
              }
            }}
          >
            <span className="fp-tab-label">
              {pendingTab === 'review' && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
              체크리스트 ({completedCount}/{activeItems.length})
            </span>
          </button>
        )}
      </div>

      {tab === 'layout' && (
        <div className="fp-tab-body">
          {selectedMacro && (
            <section className="fp-card fp-selected-macro" aria-label="선택 Hard Macro 정보">
              <div className="fp-selected-macro-head">
                <div className="fp-row-btns fp-selected-macro-badges">
                  <Badge variant="outline">{KIND_LABELS[selectedMacro.kind]} · {selectedMacro.orient} ({DEF_TO_ICC2[selectedMacro.orient]})</Badge>
                  {selectedMacro.locked && <Badge variant="outline">잠금</Badge>}
                  {selectedMacro.changed && <Badge variant="secondary">수정됨 Δ</Badge>}
                  {selectedMacro.polygon && selectedMacro.polygon.length >= 3 && (
                    <Badge variant="outline">다각형 {selectedMacro.polygon.length}꼭짓점</Badge>
                  )}
                  {selectedMacro.bist_group && <Badge variant="outline">BIST {selectedMacro.bist_group}</Badge>}
                </div>
                <strong className="fp-selected-macro-name" title={selectedMacro.inst_name}>{selectedMacro.inst_name}</strong>
              </div>
              <div className="fp-selected-macro-master">
                <span>Master</span>
                <code title={selectedMacro.master}>{selectedMacro.master}</code>
              </div>
              <div className="fp-selected-macro-kv">
                <span>
                  <em>좌표</em>
                  <code className="fp-coord-val">({selectedMacro.llx}, {selectedMacro.lly}) µm</code>
                </span>
                <span>
                  <em>크기</em>
                  <code className="fp-coord-val">{orientedSize(selectedMacro.width, selectedMacro.height, selectedMacro.orient).join(' × ')} µm</code>
                </span>
                <span>
                  <em>Halo</em>
                  <code className="fp-coord-val">{selectedMacro.halo_um.join('/')} µm</code>
                </span>
              </div>
              {canWrite && onOverridesChange && (() => {
                const origMacro = scene?.macros.find(m => m.inst_name === selectedMacro.inst_name)
                const hasHalo = selectedMacro.halo_um.some(v => v > 0)
                const haloChanged = Boolean(origMacro && selectedMacro.halo_um.some((v, idx) => Math.abs(v - origMacro.halo_um[idx]) > 1e-3))
                const sideLabels = ['L', 'B', 'R', 'T'] as const
                return (
                  <div className="fp-halo-editor" aria-label="선택 Macro Halo 편집">
                    <div className="fp-halo-editor-head">
                      <span>Halo 편집 (µm)</span>
                      <div className="fp-halo-editor-btns">
                        {!hasHalo ? (
                          <button
                            type="button"
                            className="fp-link-btn"
                            onClick={() => updateMacroHalo(selectedMacro, [10, 10, 10, 10])}
                          >
                            + Halo 추가 (10µm)
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="fp-link-btn is-danger"
                            onClick={() => updateMacroHalo(selectedMacro, [0, 0, 0, 0])}
                          >
                            삭제 (0)
                          </button>
                        )}
                        {haloChanged && origMacro && (
                          <button
                            type="button"
                            className="fp-link-btn"
                            onClick={() => updateMacroHalo(selectedMacro, [...origMacro.halo_um] as [number, number, number, number])}
                          >
                            원복
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="fp-halo-editor-grid">
                      {sideLabels.map((lbl, idx) => (
                        <label key={lbl} className="fp-halo-side-field">
                          <span>{lbl}</span>
                          <input
                            type="number"
                            min={0}
                            max={500}
                            step={1}
                            aria-label={`Halo ${lbl} (µm)`}
                            value={selectedMacro.halo_um[idx]}
                            onChange={e => {
                              const nextH: [number, number, number, number] = [...selectedMacro.halo_um]
                              nextH[idx] = Math.max(0, Number(e.target.value) || 0)
                              updateMacroHalo(selectedMacro, nextH)
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                )
              })()}
              {selectedMacro.attributes && Object.keys(selectedMacro.attributes).length > 0 && (
                <div className="fp-layer-chips">
                  {Object.entries(selectedMacro.attributes).map(([k, v]) => (
                    <Badge key={k} variant="outline">{k}: {String(v)}</Badge>
                  ))}
                </div>
              )}
            </section>
          )}

          {(() => {
            const hasPmk = Boolean(scene && pmkPackSummary && pmkPackSummary.cell_count > 0 && onPmkViewChange)
            if (isTop && !hasPmk) return null
            const pmkState: PmkViewState = pmkView ?? { enabled: false, types: [], opacity: 0.9 }
            const presentPmkKinds = hasPmk && pmkPackSummary
              ? PMK_KIND_ORDER.filter(knd => (pmkPackSummary.type_counts?.[knd] ?? 0) > 0)
              : []
            const activePmkSet = new Set<PmkKind>(pmkState.types.length > 0 ? pmkState.types : presentPmkKinds)
            const togglePmkKind = (kind: PmkKind) => {
              if (!onPmkViewChange) return
              if (!pmkState.enabled) {
                onPmkViewChange({ ...pmkState, enabled: true, types: [kind] })
                return
              }
              if (pmkState.types.length === 0) {
                onPmkViewChange({ ...pmkState, enabled: true, types: [kind] })
                return
              }
              const next = pmkState.types.includes(kind)
                ? pmkState.types.filter(t => t !== kind)
                : [...pmkState.types, kind]
              onPmkViewChange({
                ...pmkState,
                enabled: true,
                types: next.length === 0 || next.length >= presentPmkKinds.length ? [] : next,
              })
            }
            return (
              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>
                    {!isTop ? (
                      <>
                        Instance · Module 선택 및 색칠
                        {selectedModules.length > 0 && <span className="fp-mod-count is-sel">{selectedModules.length}개 선택</span>}
                        {moduleLayers.length > 0 && <span className="fp-mod-count">{moduleLayers.length}개 색칠</span>}
                      </>
                    ) : (
                      <>
                        Instance별 물리 위치 확인 (PMK · Low-Power)
                        {pmkPackSummary && <span className="fp-mod-count">{pmkPackSummary.cell_count.toLocaleString()}</span>}
                      </>
                    )}
                  </h4>
                  <div className="fp-row-btns">
                    {!isTop ? (
                      <>
                        {topLevelModulePaths.length > 0 && onModuleLayersChange && onSelectedModulesChange ? (
                          !topLevelModulePaths.every(p => moduleLayerByPath.has(p)) && (
                            <button
                              type="button"
                              className="fp-link-btn"
                              onClick={() => {
                                const res = selectModulesDistinctAutoColor(moduleLayers, topLevelModulePaths)
                                onModuleLayersChange(res.nextLayers)
                                onSelectedModulesChange(res.nextSelected)
                              }}
                              title="모든 1단계 Module을 서로 다른 색과 라벨로 한꺼번에 표시합니다"
                            >
                              최상위 전체 색칠
                            </button>
                          )
                        ) : cellPackStore && onToggleAllInstances ? (
                          <button type="button" className="fp-link-btn" onClick={onToggleAllInstances} title="모든 1단계 Instance를 서로 다른 색으로 한꺼번에 표시/해제">
                            전체 색칠
                          </button>
                        ) : null}
                        {moduleLayers.length > 0 && (
                          <button
                            type="button"
                            className="fp-link-btn"
                            onClick={() => {
                              onClearModuleLayers()
                              onInspectInstanceUtil?.(null)
                            }}
                          >
                            모두 해제
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        {pmkState.enabled && pmkState.types.length > 0 && onPmkViewChange && (
                          <button
                            type="button"
                            className="fp-link-btn"
                            onClick={() => onPmkViewChange({ ...pmkState, types: [] })}
                          >
                            전체 타입
                          </button>
                        )}
                        {onPmkViewChange && (
                          <button
                            type="button"
                            className={`fp-chip-toggle${pmkState.enabled ? ' is-on' : ''}`}
                            aria-pressed={pmkState.enabled}
                            onClick={() => onPmkViewChange({ ...pmkState, enabled: !pmkState.enabled })}
                          >
                            {pmkState.enabled ? '표시 중' : '표시'}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
                {!isTop && (cellPackStore ? (
                  <>
                    {(cellPackStore.hasCellKinds || cellNamePackStore) && onCellKindFilterChange && (() => {
                      const totals = cellNamePackStore?.index.totals
                      const totalCnt = totals?.cell_count ?? cellPackStore.index.totals.cell_count
                      const ffCnt = totals?.ff_count ?? (cellPackStore.index.totals.ff_count ?? 0)
                      const latCnt = totals?.lat_count ?? (cellPackStore.index.totals.lat_count ?? 0)
                      const stdCnt = totals?.std_count ?? Math.max(0, totalCnt - ffCnt - latCnt)
                      return (
                        <div className="fp-cell-kind-bar" role="group" aria-label="Cell 종류 필터">
                          <button
                            type="button"
                            className={`fp-cell-kind-chip${cellKindFilter === 'all' ? ' is-active' : ''}`}
                            aria-pressed={cellKindFilter === 'all'}
                            onClick={() => onCellKindFilterChange('all')}
                          >
                            전체 <b>{totalCnt.toLocaleString()}</b>
                          </button>
                          <button
                            type="button"
                            className={`fp-cell-kind-chip is-ff${cellKindFilter === 'ff' ? ' is-active' : ''}`}
                            aria-pressed={cellKindFilter === 'ff'}
                            onClick={() => onCellKindFilterChange('ff')}
                          >
                            FF <b>{ffCnt.toLocaleString()}</b>
                          </button>
                          <button
                            type="button"
                            className={`fp-cell-kind-chip is-lat${cellKindFilter === 'lat' ? ' is-active' : ''}`}
                            aria-pressed={cellKindFilter === 'lat'}
                            onClick={() => onCellKindFilterChange('lat')}
                          >
                            LAT <b>{latCnt.toLocaleString()}</b>
                          </button>
                          <button
                            type="button"
                            className={`fp-cell-kind-chip is-seq${cellKindFilter === 'seq' ? ' is-active' : ''}`}
                            aria-pressed={cellKindFilter === 'seq'}
                            title="Sequential 전체 (FF + Latch)"
                            onClick={() => onCellKindFilterChange('seq')}
                          >
                            FF+LAT <b>{(ffCnt + latCnt).toLocaleString()}</b>
                          </button>
                          <button
                            type="button"
                            className={`fp-cell-kind-chip is-std${cellKindFilter === 'std' ? ' is-active' : ''}`}
                            aria-pressed={cellKindFilter === 'std'}
                            onClick={() => onCellKindFilterChange('std')}
                          >
                            일반 <b>{stdCnt.toLocaleString()}</b>
                          </button>
                        </div>
                      )
                    })()}
                    <input
                      type="search"
                      className="fp-macro-search"
                      placeholder="Module · Instance 계층 검색… (* 와일드카드)"
                      value={treeQuery}
                      onChange={e => setTreeQuery(e.target.value)}
                    />
                    {selectedModules.length > 0 && onModuleLayersChange && (
                      <div className="fp-insp-paint-bar" role="group" aria-label="선택 모듈 색칠">
                        <span className="fp-insp-paint-lbl" title="선택한 모듈의 인스턴스를 원하는 색으로 칠합니다">
                          <Paintbrush size={11} aria-hidden="true" />
                          <b>{selectedModules.length}</b>개
                        </span>
                        <div className="fp-insp-paint-swatches">
                          {CELL_PAINT_PALETTE.map(sw => {
                            const active = selectedModPaintStats.uniformColor === sw.hex.toLowerCase()
                            return (
                              <button
                                key={sw.hex}
                                type="button"
                                className={`fp-cell-swatch${active ? ' is-active' : ''}`}
                                style={{ backgroundColor: sw.hex }}
                                aria-label={`${sw.label}으로 모듈 색칠`}
                                title={`${sw.label} 색칠 (${selectedModules.length}개 모듈)`}
                                onClick={() => onModuleLayersChange(paintModulePaths(moduleLayers, selectedModules, sw.hex))}
                              >
                                {active && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                              </button>
                            )
                          })}
                          <label
                            className="fp-cell-swatch is-custom"
                            title="직접 색상 선택"
                          >
                            <Palette size={10} aria-hidden="true" />
                            <input
                              type="color"
                              aria-label="직접 색상 선택하여 모듈 색칠"
                              value={selectedModPaintStats.uniformColor || '#ef4444'}
                              onChange={e => onModuleLayersChange(paintModulePaths(moduleLayers, selectedModules, e.target.value))}
                            />
                          </label>
                        </div>
                        <div className="fp-insp-paint-ops">
                          {selectedModules.length >= 2 && (
                            <button
                              type="button"
                              className="fp-cell-bar-btn"
                              title="선택한 모듈들을 서로 다른 고대비 색으로 한꺼번에 색칠"
                              onClick={() =>
                                onModuleLayersChange(
                                  paintModulePaths(moduleLayers, selectedModules, MODULE_PALETTE[0], { distinctColors: true }),
                                )
                              }
                            >
                              <Sparkles size={10} aria-hidden="true" />
                              <span>각각</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="fp-cell-bar-btn"
                            disabled={!selectedModPaintStats.anyPainted}
                            title="선택한 모듈 색칠 지우기"
                            onClick={() => {
                              onModuleLayersChange(unpaintModulePaths(moduleLayers, selectedModules))
                              onSelectedModulesChange?.([])
                            }}
                          >
                            <Eraser size={10} aria-hidden="true" />
                            <span>지우기</span>
                          </button>
                          {onSelectedModulesChange && (
                            <button
                              type="button"
                              className="fp-cell-bar-icon-btn"
                              title="모듈 선택 해제"
                              aria-label="모듈 선택 해제"
                              onClick={() => onSelectedModulesChange([])}
                            >
                              <X size={12} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                    <div className="fp-compact-list fp-tree-list">
                      {(() => {
                        const fmtArea = (a: number) => (a >= 1_000_000 ? `${(a / 1_000_000).toFixed(2)} mm²` : a >= 1000 ? `${(a / 1000).toFixed(1)}k µm²` : `${Math.round(a)} µm²`)
                        // Search mode: flat relevance-sorted list with strict DOM row cap (avoids expanding 10k+ nodes over the canvas)
                        if (matchedTreeSearch !== null) {
                          const trimmedTreeQ = deferredTreeQuery.trim()
                          const shown = matchedTreeSearch.items.slice(0, treeSearchLimit)
                          const totalHits = matchedTreeSearch.totalMatches
                          const depthCaption = matchedTreeSearch.isFullTree && fullHierTree
                            ? `전체 계층(최대 depth ${fullHierTree.maxDepth})`
                            : `상위 계층(depth ≤ ${cellPackStore.index.hier_depth})`
                          return (
                            <>
                              {totalHits > 0 ? (
                                <div className="fp-tree-search-bar">
                                  <small className="fp-muted-note">
                                    {depthCaption} {totalHits.toLocaleString()}건 일치
                                    {totalHits > shown.length ? ` · 상위 ${shown.length}건 표시` : ''}
                                  </small>
                                  {onModuleLayersChange && onSelectedModulesChange && (
                                    <button
                                      type="button"
                                      className="fp-link-btn"
                                      onClick={() => {
                                        const res = selectModulesDistinctAutoColor(moduleLayers, matchedTreeSearch.items.slice(0, 64).map(m => m.path))
                                        onModuleLayersChange(res.nextLayers)
                                        onSelectedModulesChange(res.nextSelected)
                                      }}
                                    >
                                      일치 {Math.min(64, matchedTreeSearch.items.length)}개 색칠
                                    </button>
                                  )}
                                </div>
                              ) : (
                                <small className="text-muted">
                                  {depthCaption}에 일치하는 모듈이 없습니다.
                                </small>
                              )}
                              {shown.map(item => {
                                const layer = moduleLayerByPath.get(item.path)
                                const isSel = selectedModuleSet.has(item.path)
                                const focused = Boolean(isSel || (layer && selectedModule === item.path))
                                const metaStr = item.subtreeAreaUm2 !== null
                                  ? `${item.subtreeCellCount.toLocaleString()} · ${fmtArea(item.subtreeAreaUm2)}`
                                  : (item.ffCount > 0
                                      ? `${item.subtreeCellCount.toLocaleString()} · FF ${item.ffCount.toLocaleString()}`
                                      : `${item.subtreeCellCount.toLocaleString()} cells`)
                                return (
                                  <div
                                    key={item.path}
                                    className={`fp-tree-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                                    style={layer ? { borderLeftColor: layer.color, borderLeftWidth: 3 } : undefined}
                                    onContextMenu={e =>
                                      copyMenu.openMenu(e, {
                                        fullPath: item.path,
                                        leafName: item.name,
                                        separator: cellNameSep,
                                        badge: 'MOD',
                                      })
                                    }
                                  >
                                    {onSelectedModulesChange && (
                                      <button
                                        type="button"
                                        role="checkbox"
                                        aria-checked={isSel}
                                        aria-label={`${item.name} 다중 선택`}
                                        className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
                                        onClick={e => {
                                          e.stopPropagation()
                                          handleToggleModuleCheckbox(item.path)
                                        }}
                                      >
                                        {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      aria-pressed={isSel}
                                      className="fp-tree-btn"
                                      onClick={e => handleToggleModuleSelection(item.path, e.altKey)}
                                      title={`${item.path} (${metaStr}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사`}
                                    >
                                      <span className="fp-mod-name">
                                        {layer && (
                                          <i className="fp-mod-swatch is-vivid" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
                                        )}
                                        <HierPathText path={item.path} />
                                      </span>
                                      <small className="fp-tree-meta">{metaStr}</small>
                                    </button>
                                    {layer && onModuleLayersChange && (
                                      <button
                                        type="button"
                                        className="fp-tree-unpaint-btn"
                                        aria-label={`${item.name} 색칠 지우기`}
                                        title="이 모듈 색칠 지우기"
                                        onClick={e => {
                                          e.stopPropagation()
                                          onModuleLayersChange(unpaintModulePaths(moduleLayers, [item.path]))
                                          if (selectedModuleSet.has(item.path)) {
                                            onSelectedModulesChange?.(selectedModules.filter(p => p !== item.path))
                                          }
                                        }}
                                      >
                                        <X size={11} aria-hidden="true" />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="fp-tree-util-btn"
                                      aria-label={`${item.name} 위치 확대`}
                                      title={`${item.path} 영역으로 도면 확대`}
                                      onClick={e => {
                                        e.stopPropagation()
                                        focusTreeModuleOnCanvas(item.path)
                                      }}
                                    >
                                      <Crosshair size={12} aria-hidden="true" />
                                    </button>
                                    {onInspectInstanceUtil && item.inCellPack && (
                                      <button
                                        type="button"
                                        className={`fp-tree-util-btn${instanceUtilPath === item.path ? ' is-active' : ''}`}
                                        aria-pressed={instanceUtilPath === item.path}
                                        aria-label={`${item.name} 영역 STD Utilization 분석`}
                                        title={`${item.path} 영역의 STD Utilization 분석 (구역 분리 · 떨어진 셀 자동 제외)`}
                                        onClick={e => {
                                          e.stopPropagation()
                                          onInspectInstanceUtil(instanceUtilPath === item.path ? null : item.path)
                                        }}
                                      >
                                        <Gauge size={12} aria-hidden="true" />
                                      </button>
                                    )}
                                  </div>
                                )
                              })}
                              {totalHits > shown.length && (
                                <button
                                  type="button"
                                  className="fp-link-btn"
                                  style={{ padding: '4px 6px', justifyContent: 'center' }}
                                  onClick={() => setTreeSearchLimit(n => n + 100)}
                                >
                                  + {Math.min(100, totalHits - shown.length)}개 더 보기 ({shown.length}/{totalHits.toLocaleString()})
                                </button>
                              )}
                              {treeMatchedMacros.length > 0 && (
                                <>
                                  <div className="fp-cell-search-subhead">
                                    <span>Hard Macro 일치 ({treeMatchedMacros.length}{treeMatchedMacros.length >= 8 ? '+' : ''})</span>
                                  </div>
                                  {treeMatchedMacros.map(m => (
                                    <button
                                      key={`tm-${m.inst_name}`}
                                      type="button"
                                      className={`fp-list-row fp-macro-list-row${(selectedInst === m.inst_name || selectedSet.has(m.inst_name)) ? ' is-selected' : ''}`}
                                      title={`${m.inst_name}\nMaster: ${m.master}\n클릭: 선택·확대 · Shift/Ctrl+클릭: 다중 선택 · 우클릭: 경로·이름 복사`}
                                      onClick={e => focusMacroOnCanvas(m, e.shiftKey || e.ctrlKey || e.metaKey)}
                                      onContextMenu={e =>
                                        copyMenu.openMenu(e, {
                                          fullPath: m.inst_name,
                                          separator: hierSep,
                                          badge: KIND_LABELS[m.kind],
                                        })
                                      }
                                    >
                                      <span className="fp-macro-row-top">
                                        <span className={`fp-kind-tag kind-${m.kind}`}>{KIND_LABELS[m.kind]}</span>
                                        <HierPathText path={m.inst_name} />
                                      </span>
                                      <span className="fp-macro-row-sub">
                                        <small className="fp-macro-row-master">{m.master}</small>
                                        <code className="fp-coord-val">({m.llx}, {m.lly})</code>
                                      </span>
                                    </button>
                                  ))}
                                </>
                              )}
                              {cellNamePackStore && trimmedTreeQ && (
                                <button
                                  type="button"
                                  className="fp-cell-search-handoff-btn"
                                  onClick={() => handoffQueryToCellSearch(trimmedTreeQ)}
                                >
                                  <span>
                                    <Search size={11} aria-hidden="true" style={{ display: 'inline', marginRight: 4, verticalAlign: '-1px' }} />
                                    개별 Cell · 깊은 계층에서 “{trimmedTreeQ}” 전체 검색
                                  </span>
                                  <ChevronRight size={13} aria-hidden="true" />
                                </button>
                              )}
                            </>
                          )
                        }

                        if (fullHierTree && fullHierTree.rootIds.length > 0) {
                          const renderHierChildren = (parentKey: string, kidIds: number[]): ReactNode => {
                            const cap = expandedChildLimits[parentKey] ?? 100
                            const visible = kidIds.length > cap ? kidIds.slice(0, cap) : kidIds
                            return (
                              <>
                                {visible.map(renderHierNode)}
                                {kidIds.length > visible.length && (
                                  <button
                                    type="button"
                                    className="fp-link-btn"
                                    style={{ padding: '3px 6px 3px 22px' }}
                                    onClick={() =>
                                      setExpandedChildLimits(prev => ({
                                        ...prev,
                                        [parentKey]: (prev[parentKey] ?? 100) + 100,
                                      }))
                                    }
                                  >
                                    + {Math.min(100, kidIds.length - visible.length)}개 하위 Instance 더 보기 ({visible.length}/{kidIds.length.toLocaleString()})
                                  </button>
                                )}
                              </>
                            )
                          }

                          const renderHierNode = (nid: number): ReactNode => {
                            const path = fullHierTree.getPath(nid)
                            const name = fullHierTree.names[nid]
                            const depth = fullHierTree.depths[nid]
                            const cellCount = fullHierTree.cellCounts[nid]
                            const ffCount = fullHierTree.ffCounts[nid]
                            const hasChildren = fullHierTree.hasChildren(nid)
                            const isExpanded = expandedNodes.has(path)
                            const layer = moduleLayerByPath.get(path)
                            const isSel = selectedModuleSet.has(path)
                            const focused = Boolean(isSel || (layer && selectedModule === path))
                            const cpEntry = cellPackStore.treeByPath.get(path)
                            const metaStr = cpEntry
                              ? `${cellCount.toLocaleString()} · ${fmtArea(cpEntry.subtreeAreaUm2)}`
                              : (ffCount > 0 ? `${cellCount.toLocaleString()} · FF ${ffCount.toLocaleString()}` : `${cellCount.toLocaleString()}`)
                            return (
                              <div key={path} className="fp-tree-node">
                                <div
                                  className={`fp-tree-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                                  style={{
                                    paddingLeft: `${Math.min(7, Math.max(0, depth - 1)) * 11 + 4}px`,
                                    ...(layer ? { borderLeftColor: layer.color, borderLeftWidth: 3 } : {}),
                                  }}
                                  onContextMenu={e =>
                                    copyMenu.openMenu(e, {
                                      fullPath: path,
                                      leafName: name,
                                      separator: cellNameSep,
                                      badge: 'MOD',
                                    })
                                  }
                                >
                                  {hasChildren ? (
                                    <button
                                      type="button"
                                      className="fp-tree-chevron"
                                      aria-label={isExpanded ? `${name} 접기` : `${name} 펼치기`}
                                      onClick={() => setExpandedNodes(prev => {
                                        const next = new Set(prev)
                                        if (next.has(path)) next.delete(path)
                                        else next.add(path)
                                        return next
                                      })}
                                    >
                                      {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                    </button>
                                  ) : (
                                    <span className="fp-tree-spacer" aria-hidden="true" />
                                  )}
                                  {onSelectedModulesChange && (
                                    <button
                                      type="button"
                                      role="checkbox"
                                      aria-checked={isSel}
                                      aria-label={`${name} 다중 선택`}
                                      className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
                                      onClick={e => {
                                        e.stopPropagation()
                                        handleToggleModuleCheckbox(path)
                                      }}
                                    >
                                      {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    aria-pressed={isSel}
                                    className="fp-tree-btn"
                                    onClick={e => handleToggleModuleSelection(path, e.altKey)}
                                    title={`${path} (${cellCount.toLocaleString()} cells${cpEntry ? ` · ${fmtArea(cpEntry.subtreeAreaUm2)}` : ''}${ffCount > 0 ? ` · FF ${ffCount.toLocaleString()}` : ''}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사`}
                                  >
                                    <span className="fp-mod-name">
                                      {layer && (
                                        <i className="fp-mod-swatch is-vivid" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
                                      )}
                                      <strong>{name}</strong>
                                    </span>
                                    <small className="fp-tree-meta">{metaStr}</small>
                                  </button>
                                  {layer && onModuleLayersChange && (
                                    <button
                                      type="button"
                                      className="fp-tree-unpaint-btn"
                                      aria-label={`${name} 색칠 지우기`}
                                      title="이 모듈 색칠 지우기"
                                      onClick={e => {
                                        e.stopPropagation()
                                        onModuleLayersChange(unpaintModulePaths(moduleLayers, [path]))
                                        if (selectedModuleSet.has(path)) {
                                          onSelectedModulesChange?.(selectedModules.filter(p => p !== path))
                                        }
                                      }}
                                    >
                                      <X size={11} aria-hidden="true" />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="fp-tree-util-btn"
                                    aria-label={`${name} 위치 확대`}
                                    title={`${path} 영역으로 도면 확대`}
                                    onClick={e => {
                                      e.stopPropagation()
                                      focusTreeModuleOnCanvas(path)
                                    }}
                                  >
                                    <Crosshair size={12} aria-hidden="true" />
                                  </button>
                                  {onInspectInstanceUtil && cpEntry && (
                                    <button
                                      type="button"
                                      className={`fp-tree-util-btn${instanceUtilPath === path ? ' is-active' : ''}`}
                                      aria-pressed={instanceUtilPath === path}
                                      aria-label={`${name} 영역 STD Utilization 분석`}
                                      title={`${path} 영역의 STD Utilization 분석 (구역 분리 · 떨어진 셀 자동 제외)`}
                                      onClick={e => {
                                        e.stopPropagation()
                                        onInspectInstanceUtil(instanceUtilPath === path ? null : path)
                                      }}
                                    >
                                      <Gauge size={12} aria-hidden="true" />
                                    </button>
                                  )}
                                </div>
                                {hasChildren && isExpanded && renderHierChildren(path, fullHierTree.getChildren(nid))}
                              </div>
                            )
                          }
                          return renderHierChildren('__root__', fullHierTree.rootIds)
                        }

                        const renderChildren = (parentKey: string, kids: CellTreeNode[]): ReactNode => {
                          const cap = expandedChildLimits[parentKey] ?? 100
                          const visible = kids.length > cap ? kids.slice(0, cap) : kids
                          return (
                            <>
                              {visible.map(renderNode)}
                              {kids.length > visible.length && (
                                <button
                                  type="button"
                                  className="fp-link-btn"
                                  style={{ padding: '3px 6px 3px 22px' }}
                                  onClick={() =>
                                    setExpandedChildLimits(prev => ({
                                      ...prev,
                                      [parentKey]: (prev[parentKey] ?? 100) + 100,
                                    }))
                                  }
                                >
                                  + {Math.min(100, kids.length - visible.length)}개 하위 Instance 더 보기 ({visible.length}/{kids.length.toLocaleString()})
                                </button>
                              )}
                            </>
                          )
                        }

                        const renderNode = (t: CellTreeNode): ReactNode => {
                          const hasChildren = t.children.length > 0
                          const isExpanded = expandedNodes.has(t.node.path)
                          const layer = moduleLayerByPath.get(t.node.path)
                          const isSel = selectedModuleSet.has(t.node.path)
                          const focused = Boolean(isSel || (layer && selectedModule === t.node.path))
                          return (
                            <div key={t.node.path} className="fp-tree-node">
                              <div
                                className={`fp-tree-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                                style={{
                                  paddingLeft: `${Math.min(4, Math.max(0, t.node.depth - 1)) * 12 + 4}px`,
                                  ...(layer ? { borderLeftColor: layer.color, borderLeftWidth: 3 } : {}),
                                }}
                                onContextMenu={e =>
                                  copyMenu.openMenu(e, {
                                    fullPath: t.node.path,
                                    leafName: t.node.name,
                                    separator: hierSep,
                                    badge: 'MOD',
                                  })
                                }
                              >
                                {hasChildren ? (
                                  <button
                                    type="button"
                                    className="fp-tree-chevron"
                                    aria-label={isExpanded ? `${t.node.name} 접기` : `${t.node.name} 펼치기`}
                                    onClick={() => setExpandedNodes(prev => {
                                      const next = new Set(prev)
                                      if (next.has(t.node.path)) next.delete(t.node.path)
                                      else next.add(t.node.path)
                                      return next
                                    })}
                                  >
                                    {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                  </button>
                                ) : (
                                  <span className="fp-tree-spacer" aria-hidden="true" />
                                )}
                                {onSelectedModulesChange && (
                                  <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={isSel}
                                    aria-label={`${t.node.name} 다중 선택`}
                                    className={`fp-mod-check${isSel ? ' is-checked' : ''}`}
                                    onClick={e => {
                                      e.stopPropagation()
                                      handleToggleModuleCheckbox(t.node.path)
                                    }}
                                  >
                                    {isSel && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  aria-pressed={isSel}
                                  className="fp-tree-btn"
                                  onClick={e => handleToggleModuleSelection(t.node.path, e.altKey)}
                                  title={`${t.node.path} (${t.subtreeCellCount.toLocaleString()} cells · ${fmtArea(t.subtreeAreaUm2)}) — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사`}
                                >
                                  <span className="fp-mod-name">
                                    {layer && (
                                      <i className="fp-mod-swatch is-vivid" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
                                    )}
                                    <strong>{t.node.name}</strong>
                                  </span>
                                  <small className="fp-tree-meta">{t.subtreeCellCount.toLocaleString()} · {fmtArea(t.subtreeAreaUm2)}</small>
                                </button>
                                {layer && onModuleLayersChange && (
                                  <button
                                    type="button"
                                    className="fp-tree-unpaint-btn"
                                    aria-label={`${t.node.name} 색칠 지우기`}
                                    title="이 모듈 색칠 지우기"
                                    onClick={e => {
                                      e.stopPropagation()
                                      onModuleLayersChange(unpaintModulePaths(moduleLayers, [t.node.path]))
                                      if (selectedModuleSet.has(t.node.path)) {
                                        onSelectedModulesChange?.(selectedModules.filter(p => p !== t.node.path))
                                      }
                                    }}
                                  >
                                    <X size={11} aria-hidden="true" />
                                  </button>
                                )}
                                {onInspectInstanceUtil && (
                                  <button
                                    type="button"
                                    className={`fp-tree-util-btn${instanceUtilPath === t.node.path ? ' is-active' : ''}`}
                                    aria-pressed={instanceUtilPath === t.node.path}
                                    aria-label={`${t.node.name} 영역 STD Utilization 분석`}
                                    title={`${t.node.path} 영역의 STD Utilization 분석 (구역 분리 · 떨어진 셀 자동 제외)`}
                                    onClick={e => {
                                      e.stopPropagation()
                                      onInspectInstanceUtil(instanceUtilPath === t.node.path ? null : t.node.path)
                                    }}
                                  >
                                    <Gauge size={12} aria-hidden="true" />
                                  </button>
                                )}
                              </div>
                              {hasChildren && isExpanded && renderChildren(t.node.path, t.children)}
                            </div>
                          )
                        }
                        return cellPackStore.treeRoots.length
                          ? renderChildren('__root__', cellPackStore.treeRoots)
                          : <small className="text-muted">일치하는 계층이 없습니다.</small>
                      })()}
                    </div>
                  </>
                ) : cellPackLoading ? (
                  <div className="fp-inline-loading" role="status">
                    <LoaderCircle size={14} className="spin" aria-hidden="true" />
                    <span>Std-Cell 계층 데이터를 DB에서 불러오는 중…</span>
                  </div>
                ) : (
                  <>
                    {selectedModules.length > 0 && onModuleLayersChange && (
                      <div className="fp-insp-paint-bar" role="group" aria-label="선택 모듈 색칠">
                        <span className="fp-insp-paint-lbl">
                          <Paintbrush size={11} aria-hidden="true" />
                          <b>{selectedModules.length}</b>개
                        </span>
                        <div className="fp-insp-paint-swatches">
                          {CELL_PAINT_PALETTE.map(sw => {
                            const active = selectedModPaintStats.uniformColor === sw.hex.toLowerCase()
                            return (
                              <button
                                key={sw.hex}
                                type="button"
                                className={`fp-cell-swatch${active ? ' is-active' : ''}`}
                                style={{ backgroundColor: sw.hex }}
                                aria-label={`${sw.label}으로 모듈 색칠`}
                                title={`${sw.label} 색칠`}
                                onClick={() => onModuleLayersChange(paintModulePaths(moduleLayers, selectedModules, sw.hex))}
                              >
                                {active && <Check size={9} strokeWidth={3} aria-hidden="true" />}
                              </button>
                            )
                          })}
                        </div>
                        <div className="fp-insp-paint-ops">
                          <button
                            type="button"
                            className="fp-cell-bar-btn"
                            disabled={!selectedModPaintStats.anyPainted}
                            onClick={() => {
                              onModuleLayersChange(unpaintModulePaths(moduleLayers, selectedModules))
                              onSelectedModulesChange?.([])
                            }}
                          >
                            <Eraser size={10} aria-hidden="true" />
                            <span>지우기</span>
                          </button>
                          {onSelectedModulesChange && (
                            <button
                              type="button"
                              className="fp-cell-bar-icon-btn"
                              aria-label="모듈 선택 해제"
                              onClick={() => onSelectedModulesChange([])}
                            >
                              <X size={12} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                    <div className="fp-compact-list">
                      {(scene?.module_regions || []).slice(0, treeSearchLimit).map(mr => {
                        const layer = moduleLayerByPath.get(mr.hier_path)
                        const isSel = selectedModuleSet.has(mr.hier_path)
                        const focused = Boolean(isSel || (layer && selectedModule === mr.hier_path))
                        const areaText = mr.area_um2 >= 1000 ? `${(mr.area_um2 / 1000).toFixed(1)}k` : `${Math.round(mr.area_um2)}`
                        return (
                          <div
                            key={mr.hier_path}
                            className="fp-mod-fallback-row"
                            onContextMenu={e =>
                              copyMenu.openMenu(e, {
                                fullPath: mr.hier_path,
                                separator: hierSep,
                                badge: 'MOD',
                              })
                            }
                          >
                            <button
                              type="button"
                              aria-pressed={isSel}
                              className={`fp-list-row fp-macro-list-row fp-mod-row${layer ? ' is-on' : ''}${focused ? ' is-selected' : ''}`}
                              style={layer ? { borderLeftColor: layer.color, borderLeftWidth: 3 } : undefined}
                              onClick={e => handleToggleModuleSelection(mr.hier_path, e.altKey)}
                              title={`${mr.hier_path}\n${mr.cell_count.toLocaleString()} cells · ${areaText} µm² · 중심 (${mr.cx}, ${mr.cy}) µm — 클릭: 색칠 추가/해제 (자동 색상 순환) · Alt+클릭: 이 모듈만 단독 표시 · 우클릭: 경로·이름 복사`}
                            >
                              <span className="fp-macro-row-top">
                                {layer && (
                                  <i className="fp-mod-swatch is-vivid" style={{ background: layer.color, borderColor: layer.color }} aria-hidden="true" />
                                )}
                                <HierPathText path={mr.hier_path} />
                              </span>
                              <span className="fp-macro-row-sub">
                                <small className="fp-macro-row-master">{mr.cell_count.toLocaleString()} cells · {areaText} µm²</small>
                                <code className="fp-coord-val">({mr.cx}, {mr.cy})</code>
                              </span>
                            </button>
                            {onInspectInstanceUtil && (
                              <button
                                type="button"
                                className={`fp-tree-util-btn${instanceUtilPath === mr.hier_path ? ' is-active' : ''}`}
                                aria-pressed={instanceUtilPath === mr.hier_path}
                                aria-label={`${mr.hier_path} 영역 STD Utilization 분석`}
                                title={`${mr.hier_path} 영역의 STD Utilization 분석`}
                                onClick={() => onInspectInstanceUtil(instanceUtilPath === mr.hier_path ? null : mr.hier_path)}
                              >
                                <Gauge size={12} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        )
                      })}
                      {(scene?.module_regions.length || 0) > treeSearchLimit && (
                        <button
                          type="button"
                          className="fp-link-btn"
                          style={{ padding: '4px 6px', justifyContent: 'center' }}
                          onClick={() => setTreeSearchLimit(n => n + 100)}
                        >
                          + {Math.min(100, (scene?.module_regions.length || 0) - treeSearchLimit)}개 더 보기 ({treeSearchLimit}/{(scene?.module_regions.length || 0).toLocaleString()})
                        </button>
                      )}
                      {!(scene?.module_regions.length) && <small className="text-muted">모듈 영역 요약이 없습니다.</small>}
                    </div>
                  </>
                ))}
                {!isTop && instanceUtilResult && instanceUtilOptions && onInstanceUtilOptionsChange && onInspectInstanceUtil && (
                  <InstanceUtilPanel
                    result={instanceUtilResult}
                    options={instanceUtilOptions}
                    onOptionsChange={onInstanceUtilOptionsChange}
                    selectedClusterId={selectedInstanceClusterId}
                    onSelectCluster={id => onSelectInstanceCluster?.(id)}
                    showTerritory={showInstanceTerritory}
                    onShowTerritoryChange={show => onShowInstanceTerritoryChange?.(show)}
                    showOutliers={showInstanceOutliers}
                    onShowOutliersChange={show => onShowInstanceOutliersChange?.(show)}
                    onFocusBbox={bbox => onFocusUtilBbox?.(bbox)}
                    onFocusPoint={(x, y) => onFocusUtilPoint?.(x, y)}
                    onPinClusterAsProbe={(cl, instName) => onPinClusterAsUtilProbe?.(cl, instName)}
                    onClose={() => onInspectInstanceUtil(null)}
                  />
                )}
                {hasPmk && pmkPackSummary && onPmkViewChange && (
                  <div className={`fp-pmk-subsection${!isTop ? ' has-divider' : ''}`} aria-label="PMK Low-Power 셀 오버레이">
                    {!isTop && (
                      <div className="fp-pmk-subhead">
                        <span className="fp-pmk-subtitle">
                          PMK · Low-Power
                          <span className="fp-mod-count">{pmkPackSummary.cell_count.toLocaleString()}</span>
                        </span>
                        <div className="fp-row-btns">
                          {pmkState.enabled && pmkState.types.length > 0 && (
                            <button
                              type="button"
                              className="fp-link-btn"
                              onClick={() => onPmkViewChange({ ...pmkState, types: [] })}
                            >
                              전체 타입
                            </button>
                          )}
                          <button
                            type="button"
                            className={`fp-chip-toggle${pmkState.enabled ? ' is-on' : ''}`}
                            aria-pressed={pmkState.enabled}
                            onClick={() => onPmkViewChange({ ...pmkState, enabled: !pmkState.enabled })}
                          >
                            {pmkState.enabled ? '표시 중' : '표시'}
                          </button>
                        </div>
                      </div>
                    )}
                    {pmkPackLoading && (
                      <div className="fp-inline-loading" role="status">
                        <LoaderCircle size={13} className="spin" aria-hidden="true" />
                        <span>PMK 셀 팩을 불러오는 중…</span>
                      </div>
                    )}
                    <div className="fp-cell-kind-bar" role="group" aria-label="PMK 타입별 필터">
                      {presentPmkKinds.map(kind => {
                        const meta = PMK_KIND_META[kind]
                        const cnt = pmkPackSummary.type_counts?.[kind] ?? 0
                        const area = pmkPackSummary.type_summaries?.find(s => s.kind === kind)?.area_um2 ?? 0
                        const active = pmkState.enabled && activePmkSet.has(kind)
                        return (
                          <button
                            key={kind}
                            type="button"
                            className={`fp-cell-kind-chip${active ? ' is-active' : ''}`}
                            aria-pressed={active}
                            title={`${meta.label} · ${cnt.toLocaleString()}개 (${area.toFixed(1)} µm²)`}
                            onClick={() => togglePmkKind(kind)}
                            style={{ borderColor: active ? meta.color : undefined }}
                          >
                            <span className="fp-pmk-swatch" style={{ background: meta.color }} aria-hidden="true" />
                            {meta.shortLabel} <b>{cnt.toLocaleString()}</b>
                          </button>
                        )
                      })}
                    </div>
                    {pmkState.enabled && pmkPackStore && (
                      <div className="fp-pmk-search">
                        <input
                          type="search"
                          className="fp-macro-search"
                          placeholder="PMK 인스턴스 검색 (예: iso, ls, psw)…"
                          value={pmkQuery}
                          onChange={e => setPmkQuery(e.target.value)}
                        />
                        {pmkSearchMatches && (
                          <div className="fp-compact-list fp-pmk-search-list">
                            {pmkSearchMatches.items.length === 0 ? (
                              <small className="text-muted">일치하는 PMK 셀이 없습니다.</small>
                            ) : (
                              pmkSearchMatches.items.map(cell => {
                                const meta = PMK_KIND_META[cell.kind]
                                return (
                                  <button
                                    key={`${cell.kind}:${cell.name}`}
                                    type="button"
                                    className="fp-list-row fp-macro-list-row"
                                    title={`${meta.label}\n${cell.name}\n(${cell.x.toFixed(1)}, ${cell.y.toFixed(1)}) µm\n우클릭: 경로·이름 복사`}
                                    onClick={() => {
                                      const pad = Math.max(8, Math.max(cell.w, cell.h) * 4)
                                      if (onFocusScanBbox || onFocusUtilBbox) {
                                        focusBboxOnCanvas([cell.x - pad, cell.y - pad, cell.x + cell.w + pad, cell.y + cell.h + pad], 0.3)
                                      } else {
                                        onFocusCtsPoint?.(cell.x + cell.w * 0.5, cell.y + cell.h * 0.5)
                                      }
                                    }}
                                    onContextMenu={e =>
                                      copyMenu.openMenu(e, {
                                        fullPath: cell.name,
                                        separator: hierSep,
                                        badge: meta.shortLabel,
                                      })
                                    }
                                  >
                                    <span className="fp-pmk-match-row">
                                      <span className="fp-pmk-swatch" style={{ background: meta.color }} aria-hidden="true" />
                                      <b className="fp-pmk-match-kind">{meta.shortLabel}</b>
                                      <span className="fp-pmk-match-name">{cell.name}</span>
                                    </span>
                                  </button>
                                )
                              })
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )
          })()}

          {/* Deep Hierarchy & Individual Std-Cell Search placed directly below Instance Hierarchy for instant access */}
          {!isTop && cellNamePackStore && (
            <section className="fp-card" aria-label="개별 Cell 및 깊은 계층 검색">
              <div className="fp-card-head">
                <h4>
                  <Search size={13} aria-hidden="true" /> 개별 Cell · 깊은 계층 검색
                  <span className="fp-mod-count">{cellNamePackStore.index.totals.cell_count.toLocaleString()}</span>
                </h4>
                {highlightedCell && onFocusCell && (
                  <button type="button" className="fp-link-btn" onClick={() => onFocusCell(null)}>선택 해제</button>
                )}
              </div>

              {highlightedCell && (
                <div
                  className="fp-selected-cell-card"
                  onContextMenu={e =>
                    copyMenu.openMenu(e, {
                      fullPath: highlightedCell.fullPath,
                      leafName: highlightedCell.leafName,
                      separator: cellNameSep,
                      badge: highlightedCell.kind === 'ff' ? 'FF' : highlightedCell.kind === 'lat' ? 'LAT' : '일반',
                    })
                  }
                >
                  <div className="fp-selected-cell-head">
                    <span className={`fp-cell-kind-tag is-${highlightedCell.kind}`}>
                      {highlightedCell.kind === 'ff' ? 'FF' : highlightedCell.kind === 'lat' ? 'LAT' : '일반'}
                    </span>
                    <code className="fp-coord-val">({highlightedCell.x}, {highlightedCell.y}) µm</code>
                    {onFocusCell && (
                      <button
                        type="button"
                        className="fp-link-btn"
                        style={{ marginLeft: 4 }}
                        title="선택된 Cell 위치로 다시 확대"
                        onClick={() => onFocusCell(highlightedCell)}
                      >
                        <Crosshair size={11} aria-hidden="true" /> 위치 이동
                      </button>
                    )}
                    {onFocusCell && (
                      <button
                        type="button"
                        className="fp-selected-cell-close"
                        aria-label="선택된 Cell 닫기"
                        onClick={() => onFocusCell(null)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <div className="fp-selected-cell-name" title={highlightedCell.fullPath}>
                    {highlightedCell.fullPath}
                  </div>
                </div>
              )}

              <div className="fp-cell-search-row">
                <input
                  ref={cellSearchInputRef}
                  type="search"
                  className="fp-macro-search"
                  placeholder="셀 이름, 깊은 계층, 공백 AND, * 와일드카드, 핀 경로…"
                  value={cellNameQuery}
                  onChange={e => setCellNameQuery(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') setCellSearchNonce(n => n + 1)
                  }}
                />
                {cellNameQuery && (
                  <button
                    type="button"
                    className="fp-cell-search-clear"
                    aria-label="검색어 지우기"
                    title="검색어 지우기"
                    onClick={() => setCellNameQuery('')}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </div>

              {(cellKindFilter !== 'all' || selectedModule) && (
                <div className="fp-cell-search-meta-bar">
                  {cellKindFilter !== 'all' && (
                    <button
                      type="button"
                      className="fp-cell-search-filter-pill"
                      title="현재 종류 필터가 검색 결과에 적용 중입니다. 클릭하면 전체 종류로 해제합니다."
                      onClick={() => onCellKindFilterChange?.('all')}
                    >
                      종류 필터: {cellKindFilter === 'ff' ? 'FF만' : cellKindFilter === 'lat' ? 'LAT만' : cellKindFilter === 'seq' ? 'FF+LAT만' : '일반만'}
                      <X size={10} aria-hidden="true" />
                    </button>
                  )}
                  {selectedModule && (
                    <button
                      type="button"
                      className={`fp-cell-search-filter-pill${cellSearchScopeOnly ? '' : ' is-muted'}`}
                      aria-pressed={cellSearchScopeOnly}
                      title={cellSearchScopeOnly ? `검색 범위를 '${selectedModule}' 내부로 제한 중 (클릭하면 전체 칩 검색)` : `클릭하면 '${selectedModule}' 내부로만 검색 범위 한정`}
                      onClick={() => setCellSearchScopeOnly(prev => !prev)}
                    >
                      {cellSearchScopeOnly ? '모듈 한정 ON' : '선택 모듈 내 검색'}: {selectedModule.split('/').pop() || selectedModule}
                    </button>
                  )}
                </div>
              )}

              {cellSearchBusy && (
                <div className="fp-inline-loading" role="status">
                  <LoaderCircle size={13} className="spin" aria-hidden="true" />
                  <span>
                    {cellSearchProgress && cellSearchProgress.eligibleBlocks > 0
                      ? `전체 셀 검색 중… ${cellSearchProgress.scannedBlocks}/${cellSearchProgress.eligibleBlocks} 블록${cellSearchResult?.items.length ? ` · ${cellSearchResult.items.length}건 발견` : ''}`
                      : `전체 ${cellNamePackStore.index.totals.cell_count.toLocaleString()}개 셀 고속 검색 중…`}
                  </span>
                </div>
              )}

              {cellSearchError && !cellSearchBusy && (
                <div className="fp-cell-search-error" role="alert">
                  <span>{cellSearchError}</span>
                  <button
                    type="button"
                    className="fp-link-btn"
                    onClick={() => setCellSearchNonce(n => n + 1)}
                  >
                    다시 시도
                  </button>
                </div>
              )}

              {cellSearchResult ? (
                <>
                  {cellSearchResult.strippedPinSuffix && (
                    <small className="fp-muted-note">
                      핀 접미사(<code>/{cellSearchResult.strippedPinSuffix}</code>)를 제외하고 일치하는 Cell을 찾았습니다.
                    </small>
                  )}
                  {(cellSearchResult.failedBlocks ?? 0) > 0 && !cellSearchBusy && (cellSearchResult.items.length > 0 || (cellSearchResult.modules?.length ?? 0) > 0) && (
                    <div className="fp-cell-search-error" role="status">
                      <span>일부 블록({cellSearchResult.failedBlocks}개) 조회에 실패했습니다.</span>
                      <button type="button" className="fp-link-btn" onClick={() => setCellSearchNonce(n => n + 1)}>재시도</button>
                    </div>
                  )}
                  {!cellSearchBusy && (cellSearchResult.modules?.length ?? 0) > 0 && (
                    <>
                      <div className="fp-cell-search-subhead">
                        <span>깊은 계층 모듈 ({cellSearchResult.modules!.length}개)</span>
                        <span>클릭 시 영역 확대</span>
                      </div>
                      <div className="fp-compact-list" style={{ maxHeight: 148 }}>
                        {cellSearchResult.modules!.map(mod => (
                          <button
                            key={`deep-mod-${mod.path}`}
                            type="button"
                            className="fp-list-row fp-macro-list-row"
                            onClick={() => {
                              focusBboxOnCanvas(mod.bbox, 0.25)
                              if (!moduleLayerByPath.has(mod.path)) {
                                onToggleModuleLayer(mod.path)
                              }
                            }}
                            onContextMenu={e =>
                              copyMenu.openMenu(e, {
                                fullPath: mod.path,
                                separator: cellNameSep,
                                badge: 'MOD',
                              })
                            }
                            title={`${mod.path}\n${mod.cellCount.toLocaleString()} cells · bbox [${mod.bbox.map(v => Math.round(v)).join(', ')}] µm\n우클릭: 경로·이름 복사`}
                          >
                            <span className="fp-macro-row-top">
                              <span className="fp-cell-kind-tag is-std">MOD</span>
                              <HierPathText path={mod.path} />
                            </span>
                            <span className="fp-macro-row-sub">
                              <small className="fp-macro-row-master">{mod.cellCount.toLocaleString()} cells</small>
                              <code className="fp-coord-val">
                                {Math.round(mod.bbox[2] - mod.bbox[0])}×{Math.round(mod.bbox[3] - mod.bbox[1])} µm
                              </code>
                            </span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  {(cellSearchResult.items.length > 0 || (!cellSearchBusy && !cellSearchError)) && (
                    <>
                      {cellSearchResult.items.length > 0 && (
                        <div className="fp-cell-search-subhead">
                          <span>
                            개별 Cell
                            {typeof cellSearchResult.totalMatches === 'number' && cellSearchResult.totalMatches > cellSearchResult.items.length
                              ? ` · 총 ${cellSearchResult.totalMatches.toLocaleString()}건 중 상위 ${cellSearchResult.items.length}건`
                              : ` (${cellSearchResult.items.length}건)`}
                          </span>
                          {typeof cellSearchResult.elapsedMs === 'number' && (
                            <span>{cellSearchResult.elapsedMs}ms</span>
                          )}
                        </div>
                      )}
                      <div className="fp-compact-list">
                        {cellSearchResult.items.map(cell => {
                          const active = highlightedCell?.fullPath === cell.fullPath
                          const kindBadge = cell.kind === 'ff' ? 'FF' : cell.kind === 'lat' ? 'LAT' : '일반'
                          return (
                            <button
                              key={cell.fullPath}
                              type="button"
                              className={`fp-list-row fp-macro-list-row${active ? ' is-selected' : ''}`}
                              onClick={() => onFocusCell?.(cell)}
                              onContextMenu={e =>
                                copyMenu.openMenu(e, {
                                  fullPath: cell.fullPath,
                                  leafName: cell.leafName,
                                  separator: cellNameSep,
                                  badge: kindBadge,
                                })
                              }
                              title={`${cell.fullPath}\n${cell.kind.toUpperCase()} · (${cell.x}, ${cell.y}) µm\n우클릭: 경로·이름 복사`}
                            >
                              <span className="fp-macro-row-top">
                                <span className={`fp-cell-kind-tag is-${cell.kind}`}>
                                  {cell.kind === 'ff' ? 'FF' : cell.kind === 'lat' ? 'LAT' : '일반'}
                                </span>
                                <HierPathText path={cell.fullPath} />
                              </span>
                              <span className="fp-macro-row-sub">
                                <small className="fp-macro-row-master">{cell.parentPath || '(top)'}</small>
                                <code className="fp-coord-val">({cell.x}, {cell.y})</code>
                              </span>
                            </button>
                          )
                        })}
                        {!cellSearchBusy && !cellSearchResult.items.length && !(cellSearchResult.modules?.length) && !cellSearchError && (
                          <small className="text-muted">
                            전체 {cellSearchResult.scannedBlocks.toLocaleString()}개 블록 조회 완료 — 일치하는 Cell이 없습니다.
                            {cellKindFilter !== 'all' ? ' (상단 종류 필터가 적용 중인지 확인하세요.)' : ''}
                          </small>
                        )}
                      </div>
                    </>
                  )}
                  {!cellSearchBusy && (cellSearchResult.truncated || cellSearchResult.partial) && (
                    <small className="fp-muted-note">
                      {cellSearchResult.partial
                        ? `시간 제한으로 ${cellSearchResult.scannedBlocks}/${cellSearchResult.eligibleBlocks ?? cellSearchResult.totalBlocks} 블록까지 우선 조회됨 — 경로·키워드를 더 구체화해 주세요.`
                        : `정확·리프 일치 우선 상위 ${cellSearchResult.items.length}건 표시${typeof cellSearchResult.totalMatches === 'number' ? ` (전체 ${cellSearchResult.totalMatches.toLocaleString()}건)` : ''} — 공백으로 키워드를 추가하면 바로 좁힐 수 있습니다.`}
                    </small>
                  )}
                </>
              ) : !cellSearchBusy && !cellSearchError ? (
                <small className="fp-muted-note">
                  셀 이름·깊은 계층·공백 구분 다중 키워드(예: <code>u_alu data_reg</code>)·<code>*</code> 와일드카드·STA 핀 경로(<code>.../Q</code>)를 전수 고속 검색합니다.
                </small>
              ) : null}
            </section>
          )}

          {/* Collapsible Hard Macro List placed below Cell Search (collapsed by default) */}
          <section className="fp-card fp-blk-card is-collapsible" aria-label="전체 Hard Macro 목록">
            <button
              type="button"
              className="fp-blk-collapse-toggle"
              aria-expanded={macroListOpen}
              onClick={() => setMacroListOpen(prev => !prev)}
            >
              <span className="fp-blk-collapse-title">
                {macroListOpen
                  ? <ChevronDown size={13} aria-hidden="true" />
                  : <ChevronRight size={13} aria-hidden="true" />}
                <span>전체 Hard Macro 목록 ({filteredMacros.length}/{liveSandbox?.effectiveMacros.length || 0})</span>
              </span>
              {liveSandbox && liveSandbox.changedCount > 0 && (
                <span className="fp-pill is-ok">변경 {liveSandbox.changedCount}개</span>
              )}
            </button>

            {macroListOpen && (
              <div className="fp-blk-collapse-body">
                <div className="fp-macro-filter-bar">
                  <div className="fp-layer-chips">
                    <button
                      type="button"
                      className={`fp-chip-toggle${macroKindFilter === 'all' ? ' is-on' : ''}`}
                      onClick={() => setMacroKindFilter('all')}
                    >
                      전체
                    </button>
                    {presentKinds.map(k => (
                      <button
                        key={k}
                        type="button"
                        className={`fp-chip-toggle${macroKindFilter === k ? ' is-on' : ''}`}
                        onClick={() => setMacroKindFilter(k)}
                      >
                        {KIND_LABELS[k]}
                      </button>
                    ))}
                    {(liveSandbox?.changedCount || 0) > 0 && (
                      <button
                        type="button"
                        className={`fp-chip-toggle${macroKindFilter === 'changed' ? ' is-on' : ''}`}
                        onClick={() => setMacroKindFilter('changed')}
                      >
                        변경됨 Δ
                      </button>
                    )}
                  </div>
                  <input
                    type="text"
                    className="fp-macro-search"
                    placeholder="Hard Macro 이름 / 마스터 검색…"
                    value={macroQuery}
                    onChange={e => setMacroQuery(e.target.value)}
                  />
                </div>

                <div className="fp-compact-list">
                  {filteredMacros.slice(0, macroListLimit).map(m => {
                    const macLayer = moduleLayerByPath.get(m.inst_name)
                    return (
                    <button
                      key={m.inst_name}
                      type="button"
                      className={`fp-list-row fp-macro-list-row${(selectedInst === m.inst_name || selectedSet.has(m.inst_name)) ? ' is-selected' : ''}`}
                      style={macLayer ? { borderLeftColor: macLayer.color, borderLeftWidth: 3 } : undefined}
                      title={`${m.inst_name}\nMaster: ${m.master}\n좌표: (${m.llx}, ${m.lly}) µm · ${m.orient}\n클릭: 선택·확대 · Shift/Ctrl+클릭: 다중 선택 · 우클릭: 경로·이름 복사`}
                      onClick={e => focusMacroOnCanvas(m, e.shiftKey || e.ctrlKey || e.metaKey)}
                      onContextMenu={e =>
                        copyMenu.openMenu(e, {
                          fullPath: m.inst_name,
                          separator: hierSep,
                          badge: KIND_LABELS[m.kind],
                        })
                      }
                    >
                      <span className="fp-macro-row-top">
                        {macLayer && (
                          <i className="fp-mod-swatch is-vivid" style={{ background: macLayer.color, borderColor: macLayer.color }} aria-hidden="true" />
                        )}
                        <span className={`fp-kind-tag kind-${m.kind}`}>{KIND_LABELS[m.kind]}</span>
                        <HierPathText path={m.inst_name} />
                        {(m.locked || m.changed) && (
                          <span className="fp-macro-row-flags">
                            {m.locked && <small title="잠금">🔒</small>}
                            {m.changed && <span className="fp-delta-mark">Δ</span>}
                          </span>
                        )}
                      </span>
                      <span className="fp-macro-row-sub">
                        <small className="fp-macro-row-master">{m.master}</small>
                        <code className="fp-coord-val">({m.llx}, {m.lly}) · {m.orient}</code>
                      </span>
                    </button>
                    )
                  })}
                  {filteredMacros.length > macroListLimit && (
                    <button
                      type="button"
                      className="fp-link-btn"
                      style={{ padding: '4px 6px', justifyContent: 'center' }}
                      onClick={() => setMacroListLimit(n => n + 100)}
                    >
                      + {Math.min(100, filteredMacros.length - macroListLimit)}개 더 보기 ({macroListLimit}/{filteredMacros.length.toLocaleString()})
                    </button>
                  )}
                  {!filteredMacros.length && <small className="text-muted">조건에 맞는 Hard Macro가 없습니다.</small>}
                </div>
              </div>
            )}
          </section>

          {/* Quiet Collapsible Halo & Blockage Editor at the very bottom */}
          {scene && (() => {
            const isBlkExpanded = blkCardOpen || Boolean(blockageDrawKind)
            return (
              <section className="fp-card fp-blk-card is-collapsible" aria-label="Halo 및 Blockage 편집">
                <button
                  type="button"
                  className="fp-blk-collapse-toggle"
                  aria-expanded={isBlkExpanded}
                  onClick={() => setBlkCardOpen(prev => !prev)}
                >
                  <span className="fp-blk-collapse-title">
                    {isBlkExpanded
                      ? <ChevronDown size={13} aria-hidden="true" />
                      : <ChevronRight size={13} aria-hidden="true" />}
                    <ShieldBan size={12} aria-hidden="true" />
                    <span>Halo · Blockage 편집 ({effectiveBlockagesRes.active.length})</span>
                  </span>
                  <span className="fp-row-btns">
                    {modifiedHaloCount > 0 && (
                      <span className="fp-pill is-ok">Halo Δ {modifiedHaloCount}</span>
                    )}
                    {effectiveBlockagesRes.modifiedCount > 0 && (
                      <span className="fp-pill is-ok">Δ {effectiveBlockagesRes.modifiedCount}</span>
                    )}
                  </span>
                </button>

                {isBlkExpanded && (
                  <div className="fp-blk-collapse-body">
                    {canWrite && onUserBlockagesChange && onBlockageDrawKindChange && (
                      <div className="fp-blk-add-bar" role="group" aria-label="Blockage 추가 그리기">
                        {(['soft_blockage', 'blockage', 'partial_blockage'] as const).map(bk => {
                          const active = blockageDrawKind === bk
                          return (
                            <button
                              key={bk}
                              type="button"
                              className={`fp-chip-toggle${active ? ' is-on' : ''}`}
                              aria-pressed={active}
                              title={BLOCKAGE_KIND_META[bk].description}
                              onClick={() => {
                                if (active) {
                                  onBlockageDrawKindChange(null)
                                } else {
                                  onEnsureHaloLayerOn?.()
                                  onSelectBlockage?.(null)
                                  onBlockageDrawKindChange(bk)
                                }
                              }}
                            >
                              <Plus size={11} aria-hidden="true" />
                              <span>{bk === 'soft_blockage' ? 'Soft' : bk === 'blockage' ? 'Hard' : 'Partial'}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}

                    {effectiveBlockagesRes.active.length === 0 ? (
                      <div className="fp-blk-empty">
                        등록된 Blockage가 없습니다. 위 버튼으로 도면에 드래그해 추가하거나, Hard Macro를 선택해 Halo를 편집하세요.
                      </div>
                    ) : (
                      <div className="fp-compact-list fp-blk-list">
                        {effectiveBlockagesRes.active.map(blk => {
                          const [x0, y0, x1, y1] = blockageBbox(blk.points)
                          const isSel = selectedBlockageId === blk.id
                          const kindTag = blk.kind === 'partial_blockage'
                            ? `PARTIAL ${Math.round(blk.max_density_pct ?? 50)}%`
                            : BLOCKAGE_KIND_META[blk.kind].shortLabel
                          return (
                            <div key={blk.id} className={`fp-blk-list-row${isSel ? ' is-selected' : ''}`}>
                              <button
                                type="button"
                                className="fp-blk-list-main"
                                title={`${blk.name} (${BLOCKAGE_KIND_META[blk.kind].label}) · (${x0}, ${y0})~(${x1}, ${y1}) µm`}
                                onClick={() => {
                                  onEnsureHaloLayerOn?.()
                                  onSelectBlockage?.(blk.id)
                                  onFocusBlockage?.(blk)
                                }}
                              >
                                <span className={`fp-blk-kind-pill is-${blk.kind}`}>{kindTag}</span>
                                <strong className="fp-blk-list-name">{blk.name}{blk.modified ? ' Δ' : ''}</strong>
                                <span className="fp-blk-list-dim">{Math.round(x1 - x0)}×{Math.round(y1 - y0)}µm</span>
                              </button>
                              {canWrite && onUserBlockagesChange && (
                                <button
                                  type="button"
                                  className="fp-blk-list-del"
                                  aria-label={`${blk.name} 삭제`}
                                  title="Blockage 삭제"
                                  onClick={() => {
                                    onUserBlockagesChange(deleteUserBlockage(userBlockages, blk))
                                    if (selectedBlockageId === blk.id) onSelectBlockage?.(null)
                                  }}
                                >
                                  <Trash2 size={11} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {effectiveBlockagesRes.deletedDef.length > 0 && canWrite && onUserBlockagesChange && (
                      <div className="fp-blk-deleted-strip">
                        <span>삭제된 DEF Blockage ({effectiveBlockagesRes.deletedDef.length})</span>
                        <div className="fp-blk-deleted-chips">
                          {effectiveBlockagesRes.deletedDef.map(del => (
                            <button
                              key={del.source_key || del.id}
                              type="button"
                              className="fp-link-btn"
                              title={`${del.name} 복원`}
                              onClick={() => onUserBlockagesChange(restoreDefBlockage(userBlockages, del.source_key || del.id))}
                            >
                              <RotateCcw size={10} aria-hidden="true" />
                              <span>{del.name} 복원</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )
          })()}
        </div>
      )}

      {tab === 'cts' && (
        !ctsPackStore || !ctsView || !onCtsViewChange ? (
          <div className="fp-tab-body">
            <section className="fp-card">
              <h4><GitBranch size={14} aria-hidden="true" /> CTS · Clock Tree Analyzer</h4>
              {ctsPackLoading ? (
                <div className="fp-inline-loading" role="status">
                  <LoaderCircle size={15} className="spin" aria-hidden="true" />
                  <span>CTS Clock Tree 데이터를 DB에서 불러오는 중…</span>
                </div>
              ) : (
                <small className="fp-muted-note">
                  이 버전에 적재된 CTS Clock Tree 팩(<code>DAFPCTS1</code>)이 없습니다. VWP에서 <code>--cts-dump</code>(ICC2/Fusion Compiler · Innovus) 또는 <code>+ USE CLOCK</code> 포함 DEF로 수집하면 Depth별 색칠 · Sink-Pin · Clock Routing · Floorplan Bound 이탈 분석이 자동으로 활성화됩니다.
                </small>
              )}
            </section>
          </div>
        ) : (
          <div className="fp-cts-tab-shell">
            <div className="fp-cts-subbar">
              <div className="fp-cts-subtabs" role="tablist" aria-label="CTS 분석 보기">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeCtsSubTab === 'overview'}
                  onClick={() => setCtsSubTab('overview')}
                >
                  <SlidersHorizontal size={12} aria-hidden="true" />
                  <span>개요·설정</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeCtsSubTab === 'sinks'}
                  onClick={() => setCtsSubTab('sinks')}
                >
                  <ListFilter size={12} aria-hidden="true" />
                  <span>Sink Pins</span>
                  <span className="fp-cts-subtab-cnt">{activeCtsSinkBadgeCount.toLocaleString()}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeCtsSubTab === 'tree'}
                  onClick={() => setCtsSubTab('tree')}
                >
                  <GitBranch size={12} aria-hidden="true" />
                  <span>Clock Tree</span>
                </button>
              </div>
              {onToggleInspectorWide && (
                <button
                  type="button"
                  className={`fp-cts-wide-toggle${inspectorWide ? ' is-wide' : ''}`}
                  aria-pressed={inspectorWide}
                  title={inspectorWide ? '패널 기본 폭으로 복원 (경계선 드래그로 자유 조절 가능)' : '패널 넓은 폭으로 확장 (경계선 드래그로 자유 조절 가능)'}
                  onClick={onToggleInspectorWide}
                >
                  {inspectorWide ? <Minimize2 size={12} aria-hidden="true" /> : <Maximize2 size={12} aria-hidden="true" />}
                  <span>{inspectorWide ? '기본' : '넓게'}</span>
                </button>
              )}
            </div>

            {activeCtsSubTab === 'overview' ? (
              <div className="fp-tab-body">
              <section className="fp-card">
                <div className="fp-card-head">
                  <div>
                    <h4><GitBranch size={14} aria-hidden="true" /> Clock Tree Analyzer</h4>
                    <small className="fp-card-sub">
                      {ctsPackStore.index.source_tool.toUpperCase()}
                      {ctsPackStore.index.corner ? ` · ${ctsPackStore.index.corner}` : ''}
                      {` · ${ctsPackStore.index.routing_mode.toUpperCase()} Routing`}
                    </small>
                  </div>
                  <div className="fp-row-btns">
                    <button
                      type="button"
                      className={`fp-chip-toggle${ctsView.enabled ? ' is-on' : ''}`}
                      aria-pressed={ctsView.enabled}
                      onClick={() => onCtsViewChange({ ...ctsView, enabled: !ctsView.enabled })}
                    >
                      {ctsView.enabled ? '오버레이 켜짐' : '오버레이 꺼짐'}
                    </button>
                  </div>
                </div>

                <div className="fp-cts-stat-grid">
                  <div><span>Clocks</span><strong>{ctsPackStore.index.totals.clock_count}</strong></div>
                  <div title={ctsPackStore.duplicateSinkCount > 0 ? `고유 Sink Pin 수 (중복 ${ctsPackStore.duplicateSinkCount.toLocaleString()}건 제외)` : '고유 Sink Pin 수'}>
                    <span>Sinks</span>
                    <strong>{ctsPackStore.uniqueSinkCount.toLocaleString()}</strong>
                  </div>
                  <div><span>Clock Cells</span><strong>{ctsPackStore.index.totals.node_count.toLocaleString()}</strong></div>
                  <div><span>배선 선분</span><strong>{ctsPackStore.index.totals.route_seg_count.toLocaleString()}</strong></div>
                  <div><span>Max Depth</span><strong>L{ctsPackStore.index.totals.max_depth}</strong></div>
                  <div>
                    <span>Bound 이탈</span>
                    <strong className={ctsPackStore.uniqueOobSinkCount > 0 ? 'is-danger' : ''}>
                      {ctsPackStore.uniqueOobSinkCount}
                    </strong>
                  </div>
                </div>
              </section>

              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>
                    Clock 계층 ({ctsPackStore.index.clocks.length}
                    {ctsHasHierarchy ? ` · M${ctsPackStore.rootClockIds.length}` : ''})
                  </h4>
                  {ctsHasHierarchy && (
                    <div className="fp-cts-tree-head-ctrl">
                      <button
                        type="button"
                        className="fp-link-btn"
                        onClick={() => {
                          const anyCollapsed = ctsPackStore.index.clocks.some(
                            c => (ctsPackStore.childClockIdsById.get(c.id)?.length ?? 0) > 0 && !ctsExpandedClocks[c.id],
                          )
                          if (anyCollapsed) {
                            const next: Record<number, boolean> = {}
                            for (const c of ctsPackStore.index.clocks) {
                              if ((ctsPackStore.childClockIdsById.get(c.id)?.length ?? 0) > 0) next[c.id] = true
                            }
                            setCtsExpandedClocks(next)
                          } else {
                            setCtsExpandedClocks({})
                          }
                        }}
                      >
                        {ctsPackStore.index.clocks.some(
                          c => (ctsPackStore.primaryChildClockIdsById.get(c.id)?.length ?? 0) > 0 && !ctsExpandedClocks[c.id],
                        ) ? '모두 펼침' : '모두 접기'}
                      </button>
                    </div>
                  )}
                </div>

                {ctsHasHierarchy && (
                  <label className="fp-tpl-check fp-cts-derived-chk">
                    <input
                      type="checkbox"
                      checked={ctsView.includeDerivedClocks !== false}
                      onChange={e => onCtsViewChange({ ...ctsView, enabled: true, includeDerivedClocks: e.target.checked })}
                    />
                    <span>하위 Generated 클럭 함께 표시 (M → G → G)</span>
                  </label>
                )}

                {ctsPackStore.index.clocks.length > 4 && (
                  <label className="fp-cts-tree-search">
                    <Search size={11} aria-hidden="true" />
                    <input
                      type="text"
                      placeholder="클럭 이름 검색…"
                      value={ctsClockQuery}
                      onChange={e => setCtsClockQuery(e.target.value)}
                    />
                  </label>
                )}

                <div className="fp-cts-tree-list" role="tree" aria-label="Clock 계층 목록">
                  <button
                    type="button"
                    className={`fp-cts-tree-row is-all${ctsView.clockId === null ? ' is-active' : ''}`}
                    onClick={() => onCtsViewChange({ ...ctsView, enabled: true, clockId: null, selectedNodeId: null, selectedSinkIdx: null, latencyRangePs: null, skewRangePs: null })}
                    title={ctsPackStore.duplicateSinkCount > 0 ? `전체 고유 Sink Pin (중복 ${ctsPackStore.duplicateSinkCount.toLocaleString()}건 제외)` : '전체 고유 Sink Pin'}
                  >
                    <span className="fp-cts-tree-row-left">
                      <strong>전체 Clock ({ctsPackStore.index.clocks.length})</strong>
                    </span>
                    <span className="fp-cts-tree-metrics">
                      {ctsPackStore.uniqueSinkCount.toLocaleString()} sinks
                    </span>
                  </button>
                  {ctsVisibleClockTree.map(row => {
                    const ck = ctsPackStore.clockById.get(row.id)
                    if (!ck) return null
                    const fam = ctsPackStore.clockFamilyTotalsById.get(ck.id)
                    const isGen = ctsPackStore.isClockGenerated(ck.id)
                    const isSel = ctsView.clockId === ck.id
                    const inFam = ctsActiveClockIds !== null && ctsActiveClockIds.has(ck.id) && !isSel
                    const isExp = Boolean(ctsExpandedClocks[ck.id])
                    const directNum = fam ? fam.directSinks : ck.sink_count
                    const hasDagKids = fam ? fam.descendantCount > 0 : row.hasKids
                    const sinksNum = hasDagKids && fam ? fam.familySinks : directNum
                    const skewVal = hasDagKids && fam ? fam.globalSkew : ck.global_skew_ps
                    const oobVal = hasDagKids && fam ? fam.familyOob : (fam ? fam.directOob : ck.out_of_bound_sinks)
                    const parentIds = ctsPackStore.parentClockIdsById.get(ck.id) || []
                    const multiParentLabel = parentIds.length > 1
                      ? ` · MUX 공유 부모(${parentIds.map(pid => ctsPackStore.clockNameById.get(pid) || `clk_${pid}`).join(', ')})`
                      : ''
                    return (
                      <div
                        key={ck.id}
                        role="treeitem"
                        aria-selected={isSel}
                        className={`fp-cts-tree-row${isSel ? ' is-active' : inFam ? ' is-in-family' : ''}`}
                        style={{ paddingLeft: `${6 + row.depth * 13}px` }}
                        onClick={() => onCtsViewChange({
                          ...ctsView,
                          enabled: true,
                          clockId: ck.id,
                          selectedNodeId: null,
                          selectedSinkIdx: null,
                          latencyRangePs: null,
                          skewRangePs: null,
                        })}
                        title={hasDagKids && fam
                          ? `${ck.name}${multiParentLabel} · 직접 ${directNum.toLocaleString()} / 하위 ${fam.descendantCount}개 포함 고유 ${fam.familySinks.toLocaleString()} sinks · L${fam.minDepth}~L${fam.maxDepth}`
                          : `${ck.name}${multiParentLabel} · 고유 ${directNum.toLocaleString()} sinks · L${ck.min_depth}~L${ck.max_depth}`}
                      >
                        <span className="fp-cts-tree-row-left">
                          {row.hasKids ? (
                            <button
                              type="button"
                              className="fp-cts-exp-btn"
                              aria-label={isExp ? '하위 접기' : '하위 펼치기'}
                              onClick={e => {
                                e.stopPropagation()
                                setCtsExpandedClocks(prev => ({ ...prev, [ck.id]: !prev[ck.id] }))
                              }}
                            >
                              {isExp ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                            </button>
                          ) : (
                            <span className="fp-cts-exp-spacer" aria-hidden="true" />
                          )}
                          <em className={`fp-cts-mg-badge ${ctsPackStore.isClockInferred(ck.id) ? 'is-g' : (isGen ? 'is-g' : 'is-m')}`}>
                            {ctsPackStore.isClockInferred(ck.id) ? 'I' : (isGen ? 'G' : 'M')}
                          </em>
                          <i className="fp-cts-dot" style={{ background: clockColorHex(ck.id, isDarkTheme) }} aria-hidden="true" />
                          <strong className="fp-cts-tree-name">{ck.name}</strong>
                          {ck.gen_rule && <span className="fp-cts-rule-tag">{ck.gen_rule}</span>}
                          {parentIds.length > 1 && <span className="fp-cts-rule-tag" title={multiParentLabel.slice(3)}>MUX×{parentIds.length}</span>}
                          {ctsPackStore.getSharedPeerClockIds(ck.id).length > 0 && (
                            <span
                              className="fp-cts-rule-tag"
                              title={`물리 배선 공유/합류 (clock_set · 계층 부모 아님): ${ctsPackStore.getSharedPeerClockIds(ck.id).map(pid => ctsPackStore.clockNameById.get(pid) || `clk_${pid}`).join(', ')}`}
                            >
                              JOIN×{ctsPackStore.getSharedPeerClockIds(ck.id).length}
                            </span>
                          )}
                          {row.hasKids && !isExp && fam && <span className="fp-cts-sub-cnt">+{fam.descendantCount}</span>}
                        </span>
                        <span className="fp-cts-tree-metrics">
                          <span>{sinksNum.toLocaleString()}</span>
                          {skewVal !== null && <b>{skewVal.toFixed(0)}ps</b>}
                          {oobVal > 0 && <em className="is-oob">!{oobVal}</em>}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </section>

              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>
                    <Route size={13} aria-hidden="true" /> Target Clock Longest Path
                  </h4>
                  {ctsLongestPaths.length > 0 && (
                    <span className="fp-pill is-ok">{ctsLongestPaths.length}개 선택</span>
                  )}
                </div>
                <CtsTargetClockPickerBody
                  store={ctsPackStore}
                  view={ctsView}
                  onViewChange={onCtsViewChange}
                  isDarkTheme={isDarkTheme}
                  longestPaths={ctsLongestPaths}
                  onFocusClockPath={cid => {
                    const target = ctsLongestPaths.find(p => p.clockId === cid)
                    if (target) {
                      const midX = (target.bbox[0] + target.bbox[2]) * 0.5
                      const midY = (target.bbox[1] + target.bbox[3]) * 0.5
                      onFocusCtsPoint?.(midX, midY)
                    }
                  }}
                  compact
                />
              </section>

              <section className="fp-card">
                <h4>Sink 셀 윤곽선 · 표시 설정</h4>
                <div className="fp-cts-ctrl-label">Sink 셀 컬러 기준</div>
                <div className="fp-cts-mode-grid is-4" role="group" aria-label="CTS 컬러링 기준">
                  {([
                    ['skew', 'Skew(ps)'],
                    ['latency', 'Latency(ps)'],
                    ['subtree', 'Branch별'],
                    ['icg', 'ICG별'],
                    ['depth', 'Depth별'],
                    ['slew', 'Slew(ps)'],
                    ['clock', 'Clock별'],
                    ['bound', 'Bound 이탈'],
                  ] as const).map(([mode, lbl]) => (
                    <button
                      key={mode}
                      type="button"
                      className={ctsView.colorBy === mode ? 'is-active' : undefined}
                      onClick={() => onCtsViewChange({ ...ctsView, enabled: true, colorBy: mode })}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>

                {ctsView.colorBy === 'subtree' && (
                  <>
                    <div className="fp-cts-ctrl-label">Subtree 분기 수</div>
                    <div className="fp-cts-depth-chips" role="group" aria-label="Subtree 분기 분할 수">
                      {([8, 12, 20] as const).map(cnt => {
                        const curBuckets = ctsView.subtreeBuckets ?? 12
                        return (
                          <button
                            key={cnt}
                            type="button"
                            className={curBuckets === cnt ? 'is-active' : undefined}
                            onClick={() => onCtsViewChange({ ...ctsView, enabled: true, colorBy: 'subtree', subtreeBuckets: cnt })}
                          >
                            {cnt}분기
                          </button>
                        )
                      })}
                    </div>
                  </>
                )}

                <div className="fp-cts-toggle-grid">
                  {([
                    ['showSinks', 'Sink 셀 윤곽선'],
                    ['showMacroSinks', 'SRAM · Hard Macro CLK'],
                    ['showBounds', 'Floorplan Bounds'],
                    ['showClockCells', 'Clock Cells (BUF/ICG)'],
                    ['showTrunkRoutes', 'Trunk/Branch 배선'],
                    ['showLeafRoutes', 'Leaf 배선 (FULL)'],
                    ['highlightNdrShield', 'NDR · Shield 강조'],
                  ] as const).map(([key, lbl]) => (
                    <label key={key} className="fp-tpl-check">
                      <input
                        type="checkbox"
                        checked={Boolean(ctsView[key])}
                        onChange={e => onCtsViewChange({ ...ctsView, enabled: true, [key]: e.target.checked })}
                      />
                      <span>{lbl}</span>
                    </label>
                  ))}
                </div>

                {(ctsView.showTrunkRoutes || ctsView.showLeafRoutes) && (
                  <>
                    <div className="fp-cts-ctrl-label">Clock Routing 배선 색칠 기준</div>
                    <div className="fp-cts-mode-grid is-4" role="group" aria-label="배선 색칠 기준">
                      {([
                        ['depth', 'Depth별'],
                        ['metal', 'Metal별'],
                        ['clock', 'Clock별'],
                        ['trunk_leaf', 'Trunk/Leaf'],
                      ] as const).map(([mode, lbl]) => (
                        <button
                          key={mode}
                          type="button"
                          className={ctsView.routeColorBy === mode ? 'is-active' : undefined}
                          onClick={() => onCtsViewChange({ ...ctsView, enabled: true, routeColorBy: mode as CtsRouteColorMode })}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {(() => {
                  const dScale = ctsPackStore.resolveDepthScale(ctsView)
                  const sinkDepthRange = { min: dScale.scaleMin, max: dScale.scaleMax }
                  const chips = ctsView.selectedDepth !== null && !dScale.chipDepths.includes(ctsView.selectedDepth)
                    ? [...dScale.chipDepths, ctsView.selectedDepth].sort((a, b) => a - b)
                    : dScale.chipDepths
                  const rangeNote = dScale.scaleMin !== dScale.scaleMax
                    ? `L${dScale.scaleMin}~L${dScale.scaleMax}`
                    : `L${dScale.scaleMin}`
                  const outlierNote = (dScale.absMin < dScale.scaleMin || dScale.absMax > dScale.scaleMax)
                    ? ` (전체 L${dScale.absMin}~L${dScale.absMax})`
                    : ''
                  return (
                    <>
                      <div className="fp-cts-ctrl-label" title={`실제 Sink 분포 기준 자동 스케일: ${rangeNote}${outlierNote}`}>
                        Depth (Level) 필터 · {rangeNote}
                      </div>
                      <div className="fp-cts-depth-chips">
                        <button
                          type="button"
                          className={ctsView.selectedDepth === null ? 'is-active' : undefined}
                          onClick={() => onCtsViewChange({ ...ctsView, enabled: true, selectedDepth: null })}
                        >
                          전체
                        </button>
                        {chips.map(d => (
                          <button
                            key={d}
                            type="button"
                            className={ctsView.selectedDepth === d ? 'is-active' : undefined}
                            title={`L${d}: ${dScale.depthCounts[d].toLocaleString()} sinks`}
                            onClick={() => onCtsViewChange({ ...ctsView, enabled: true, selectedDepth: ctsView.selectedDepth === d ? null : d })}
                          >
                            <i style={{ background: depthColorHex(d, isDarkTheme, sinkDepthRange) }} aria-hidden="true" />L{d}
                          </button>
                        ))}
                      </div>
                    </>
                  )
                })()}
              </section>

              {topCriticalSinks.length > 0 && (
                <section className="fp-card">
                  <div className="fp-card-head">
                    <h4>주요 Sink Pins (이탈 · 최대 지연)</h4>
                    <button type="button" className="fp-link-btn" onClick={() => setCtsSubTab('sinks')}>
                      전체 {activeCtsSinkBadgeCount.toLocaleString()}개 보기 →
                    </button>
                  </div>
                  <div className="fp-cts-macro-list">
                    {topCriticalSinks.map(sk => {
                      const isSel = ctsView.selectedSinkIdx === sk.sinkIdx
                      const metricText = `L${sk.depth}${sk.arrivalPs !== null ? ` · ${sk.arrivalPs}ps` : ''}${sk.skewPs !== null ? ` (${sk.skewPs >= 0 ? '+' : ''}${sk.skewPs})` : ''}`
                      return (
                        <button
                          key={sk.sinkIdx}
                          type="button"
                          className={`fp-cts-macro-row${isSel ? ' is-active' : ''}`}
                          title={`${sk.label} · ${metricText}${sk.outOfBound ? ' · Bound 이탈' : ''}`}
                          onClick={() => {
                            onCtsViewChange({ ...ctsView, enabled: true, showSinks: true, selectedSinkIdx: sk.sinkIdx })
                            onFocusCtsPoint?.(sk.xUm, sk.yUm)
                            setCtsSubTab('sinks')
                          }}
                        >
                          <span className="fp-cts-macro-left">
                            <HierPathText path={sk.label} className="is-compact" tailSegments={2} />
                            {sk.outOfBound && <span className="fp-cts-oob-tag">이탈</span>}
                          </span>
                          <span className="fp-cts-macro-metrics">{metricText}</span>
                        </button>
                      )
                    })}
                  </div>
                </section>
              )}

              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>Floorplan Bounds ({ctsPackStore.index.bounds.length})</h4>
                  {ctsView.selectedBoundId !== null && (
                    <button type="button" className="fp-link-btn" onClick={() => onCtsViewChange({ ...ctsView, selectedBoundId: null })}>
                      전체 Bound
                    </button>
                  )}
                </div>
                {ctsPackStore.index.bounds.length === 0 ? (
                  <small className="fp-muted-note">등록된 Floorplan Bound(REGIONS/GROUPS · movebound)가 없습니다.</small>
                ) : (
                  <div className="fp-cts-bound-list">
                    {ctsPackStore.index.bounds.map(b => {
                      const active = ctsView.selectedBoundId === b.id
                      return (
                        <button
                          key={b.id}
                          type="button"
                          className={`fp-cts-bound-row${active ? ' is-active' : ''}`}
                          title={`${b.name} [${b.bound_type.toUpperCase()}] · Sink ${b.sink_count.toLocaleString()} · Clock Cell ${b.clock_cell_count}${b.member_patterns.length > 0 ? ` · ${b.member_patterns.join(', ')}` : ''}`}
                          onClick={() => onCtsViewChange({
                            ...ctsView,
                            enabled: true,
                            showBounds: true,
                            colorBy: 'bound',
                            selectedBoundId: active ? null : b.id,
                          })}
                        >
                          <div className="fp-cts-clk-row-top">
                            <span><strong className="fp-cts-bound-name">{b.name}</strong> <Badge variant="outline">{b.bound_type.toUpperCase()}</Badge></span>
                            {b.violation_sink_count > 0 ? (
                              <span className="fp-pill is-danger">이탈 {b.violation_sink_count}</span>
                            ) : (
                              <span className="fp-pill is-ok">정상</span>
                            )}
                          </div>
                          <small>
                            Sink {b.sink_count.toLocaleString()} · Clock Cell {b.clock_cell_count}
                            {b.member_patterns.length > 0 ? ` · ${b.member_patterns.slice(0, 2).join(', ')}` : ''}
                          </small>
                        </button>
                      )
                    })}
                  </div>
                )}
              </section>

              {filteredCtsMacroSinks.length > 0 && (
                <section className="fp-card">
                  <h4>Hard Macro CLK Pins ({filteredCtsMacroSinks.length})</h4>
                  <div className="fp-cts-macro-list">
                    {filteredCtsMacroSinks.slice(0, 40).map((ms, idx) => {
                      const fullPin = `${ms.macro_inst}/${ms.pin_name}`
                      const metricText = `L${ms.depth}${ms.arrival_ps !== null ? ` · ${ms.arrival_ps}ps` : ''}${ms.skew_ps !== null ? ` (${ms.skew_ps >= 0 ? '+' : ''}${ms.skew_ps})` : ''}`
                      return (
                        <button
                          key={`${ms.macro_inst}-${ms.pin_name}-${idx}`}
                          type="button"
                          className="fp-cts-macro-row"
                          title={`${fullPin} · ${metricText}`}
                          onClick={e => selectMacroFromInspector(ms.macro_inst, e.shiftKey || e.ctrlKey || e.metaKey)}
                        >
                          <span className="fp-cts-macro-left">
                            <HierPathText path={fullPin} className="is-compact" tailSegments={2} />
                          </span>
                          <span className="fp-cts-macro-metrics">{metricText}</span>
                        </button>
                      )
                    })}
                  </div>
                </section>
              )}
              </div>
            ) : (
              <CtsAnalyzerDock
                store={ctsPackStore}
                view={ctsView}
                onViewChange={onCtsViewChange}
                dockTab={activeCtsSubTab}
                onDockTabChange={next => setCtsSubTab(next)}
                hoveredNodeId={ctsHoveredNodeId}
                onHoverNode={onCtsHoverNode || (() => {})}
                hoveredSinkIdx={ctsHoveredSinkIdx}
                onHoverSink={onCtsHoverSink || (() => {})}
                onFocusNodeInLayout={onFocusCtsPoint}
                onOpenInSplit={onOpenCtsTreeInSplit}
                cellPackStore={cellPackStore}
                cellNamePackStore={cellNamePackStore}
              />
            )}
          </div>
        )
      )}

      {tab === 'scan' && (
        <div className="fp-tab-body">
          <ScanAnalyzerDock
            scanPackStore={scanPackStore}
            loading={scanPackLoading}
            scanView={scanView}
            activeTab={scanPanelTabProp}
            onTabChange={next => onScanPanelTabChange?.(next)}
            onChangeScanView={patch => onScanViewChange?.(patch)}
            onFocusBbox={(bbox, pad) => onFocusScanBbox?.(bbox, pad)}
            onFocusPoint={(x, y, mz) => onFocusScanPoint?.(x, y, mz)}
          />
        </div>
      )}

      {tab === 'metrics' && (
        <div className="fp-tab-body">
          <section className="fp-card">
            <div className="fp-card-head fp-metric-head">
              <strong className="fp-metric-slice-label" title={activeMetricSlice.label}>{activeMetricSlice.label}</strong>
              {availableUploads.length > 0 && (
                <select className="fp-upload-select" value={selectedUploadId} onChange={e => onSelectUploadId(e.target.value)}>
                  {availableUploads.map(u => {
                    const stepTag = (u.step || u.design_stage) ? `[${String(u.step || u.design_stage).toUpperCase()}] ` : ''
                    return <option key={u.id} value={u.id}>{stepTag}{u.process_label} · {u.original_filename}</option>
                  })}
                </select>
              )}
            </div>
            {metrics && metrics.instances.length > 0 && (
              <select className="fp-inst-select" value={activeMetricSlice.matchedPath} onChange={e => onSelectModule(e.target.value)}>
                <option value="">블록 전체 (Root 요약)</option>
                {metrics.instances.map(inst => (
                  <option key={inst.path} value={inst.path}>{'  '.repeat(Math.max(0, inst.depth - 1))}{inst.path}</option>
                ))}
              </select>
            )}
          </section>

          {metrics?.stage_mismatch && (
            <section className="fp-card" style={{ borderColor: 'var(--warn, #d97706)', background: 'rgba(245, 158, 11, 0.08)' }}>
              <strong style={{ fontSize: '12px', color: 'var(--warn, #b45309)' }}>단계 불일치 주의</strong>
              <p className="text-muted" style={{ fontSize: '11px', marginTop: '4px' }}>
                {metrics.fallback_block_latest
                  ? '현재 버전과 일치하는 Area/Power CSV가 없어 같은 블록의 최신 CSV를 대체 표시 중입니다.'
                  : `연결된 CSV 단계(${String(metrics.area_design_stage || '?').toUpperCase()})와 도면 단계(${String(metrics.fp_design_stage || '?').toUpperCase()})가 다릅니다. 계층 구조가 일부 어긋날 수 있습니다.`}
              </p>
            </section>
          )}

          {activeMetricSlice.slice ? (
            <>
              <section className="fp-card">
                <h4>Area · Gate Count</h4>
                <div className="fp-metric-grid">
                  <div><span>Total Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.total_area, ' µm²')}</strong></div>
                  <div><span>Logic Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.logic_area, ' µm²')}</strong></div>
                  <div><span>SRAM Area</span><strong>{fmtMetric(activeMetricSlice.slice.area.sram_area, ' µm²')}</strong></div>
                  <div><span>CTS 비중</span><strong>{fmtMetric(activeMetricSlice.slice.area.cts_area_pct, '%')}</strong></div>
                  {activeMetricSlice.slice.area.gate_count != null && (
                    <div className="col-span-2"><span>환산 Gate Count</span><strong>{fmtMetric(activeMetricSlice.slice.area.gate_count, ' G')}</strong></div>
                  )}
                </div>
              </section>

              {activeMetricSlice.slice.power && (activeMetricSlice.slice.power.total_mw != null || activeMetricSlice.slice.power.internal_mw != null) && (
                <section className="fp-card">
                  <div className="fp-card-head">
                    <h4>Power (mW)</h4>
                    {onToggleDensityMap && (
                      <button
                        type="button"
                        className={`fp-vt-llp-toggle${activeDensityMap === 'power_density' ? ' is-active' : ''}`}
                        onClick={() => onToggleDensityMap(activeDensityMap === 'power_density' ? 'off' : 'power_density')}
                      >
                        {activeDensityMap === 'power_density' ? 'Power 히트맵 끄기' : 'Power 히트맵'}
                      </button>
                    )}
                  </div>
                  <div className="fp-metric-grid">
                    <div><span>Total</span><strong>{fmtMetric(activeMetricSlice.slice.power.total_mw, ' mW')}</strong></div>
                    <div><span>Internal</span><strong>{fmtMetric(activeMetricSlice.slice.power.internal_mw, ' mW')}</strong></div>
                    <div><span>Switching</span><strong>{fmtMetric(activeMetricSlice.slice.power.switching_mw, ' mW')}</strong></div>
                    <div><span>Leakage</span><strong>{fmtMetric(activeMetricSlice.slice.power.leakage_mw, ' mW')}</strong></div>
                    {activeMetricSlice.slice.power.logic_mw != null && <div><span>Logic</span><strong>{fmtMetric(activeMetricSlice.slice.power.logic_mw, ' mW')}</strong></div>}
                    {activeMetricSlice.slice.power.sram_mw != null && <div><span>SRAM</span><strong>{fmtMetric(activeMetricSlice.slice.power.sram_mw, ' mW')}</strong></div>}
                  </div>
                </section>
              )}

              <section className="fp-card">
                <div className="fp-card-head">
                  <div>
                    <h4>Vth (LVT Ratio) 분포</h4>
                    <small className="fp-card-sub">Std-cell 전용 면적 기준</small>
                  </div>
                  <div className="fp-vth-head-right">
                    <strong>LVT {hasLvtValue ? `${formatVtPct(lvt)}%` : '-'}</strong>
                    {hasLvtValue && (() => {
                      const delta = Math.round((lvt - vtTargetThresholds.targetPct) * 10) / 10
                      if (lvt >= vtTargetThresholds.targetPct) {
                        return (
                          <span
                            className="fp-vth-status-badge is-over"
                            title={`블록 목표 LVT(${formatVtPct(vtTargetThresholds.targetPct)}%) 대비 +${formatVtPct(delta)}%p 초과`}
                          >
                            초과 +{formatVtPct(delta)}%p
                          </span>
                        )
                      }
                      if (lvt >= vtTargetThresholds.nearPct) {
                        return (
                          <span
                            className="fp-vth-status-badge is-near"
                            title={`블록 목표 LVT(${formatVtPct(vtTargetThresholds.targetPct)}%) 근접 구간 (≥${formatVtPct(vtTargetThresholds.nearPct)}%)`}
                          >
                            목표 근접
                          </span>
                        )
                      }
                      return (
                        <span
                          className="fp-vth-status-badge is-safe"
                          title={`블록 목표 LVT(${formatVtPct(vtTargetThresholds.targetPct)}%) 이내`}
                        >
                          목표 이내
                        </span>
                      )
                    })()}
                  </div>
                </div>
                <div className="fp-vth-bar-wrap">
                  <div className="fp-vth-bar" aria-label={vtSplitLlp ? 'Vth 세부 비율 바 (LLP 구분)' : 'Vth 비율 바'}>
                    {vtSplitLlp ? (
                      <>
                        {lvtReg > 0 && <span style={{ width: `${lvtReg * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.lvt.color }} title={`LVT ${formatVtPct(lvtReg)}%`} />}
                        {lvtLlp > 0 && <span style={{ width: `${lvtLlp * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.lvt_llp.color }} title={`LVT_LLP ${formatVtPct(lvtLlp)}%`} />}
                        {rvtReg > 0 && <span style={{ width: `${rvtReg * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.rvt.color }} title={`RVT ${formatVtPct(rvtReg)}%`} />}
                        {rvtLlp > 0 && <span style={{ width: `${rvtLlp * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.rvt_llp.color }} title={`RVT_LLP ${formatVtPct(rvtLlp)}%`} />}
                        {hvtReg > 0 && <span style={{ width: `${hvtReg * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.hvt.color }} title={`HVT ${formatVtPct(hvtReg)}%`} />}
                        {hvtLlp > 0 && <span style={{ width: `${hvtLlp * vthBarScale}%`, background: VT_DETAIL_CLASS_MAP.hvt_llp.color }} title={`HVT_LLP ${formatVtPct(hvtLlp)}%`} />}
                      </>
                    ) : (
                      <>
                        {lvt > 0 && <span style={{ width: `${lvt * vthBarScale}%`, background: '#f59e0b' }} title={`LVT ${formatVtPct(lvt)}%`} />}
                        {rvt > 0 && <span style={{ width: `${rvt * vthBarScale}%`, background: '#2563eb' }} title={`RVT ${formatVtPct(rvt)}%`} />}
                        {hvt > 0 && <span style={{ width: `${hvt * vthBarScale}%`, background: '#16a34a' }} title={`HVT ${formatVtPct(hvt)}%`} />}
                      </>
                    )}
                  </div>
                  <span
                    className="fp-vth-target-mark"
                    style={{ left: `${Math.min(100, vtTargetThresholds.targetPct * vthBarScale)}%` }}
                    title={`블록 목표 LVT ${formatVtPct(vtTargetThresholds.targetPct)}%${vtTargetThresholds.isCustomTarget ? '' : ' (기본값)'}`}
                    aria-hidden="true"
                  />
                </div>
                <div className="fp-vth-legend-bar">
                  {!vtSplitLlp ? (
                    <div className="fp-vth-legend">
                      <span><i style={{ background: '#f59e0b' }} />LVT {hasLvtValue ? `${formatVtPct(lvt)}%` : '-'}</span>
                      <span><i style={{ background: '#2563eb' }} />RVT {hasRvtValue ? `${formatVtPct(rvt)}%` : '-'}</span>
                      <span><i style={{ background: '#16a34a' }} />HVT {hasHvtValue ? `${formatVtPct(hvt)}%` : '-'}</span>
                    </div>
                  ) : (
                    <span className="fp-vth-heatmap-lbl">세부 분포 (일반 · LLP)</span>
                  )}
                  <button
                    type="button"
                    className={`fp-vt-llp-toggle${vtSplitLlp ? ' is-active' : ''}`}
                    aria-pressed={vtSplitLlp}
                    title="LVT_LLP · RVT_LLP · HVT_LLP를 일반 Vth와 구분해 상세히 봅니다 (히트맵 연동)"
                    onClick={() => setVtSplitLlp(!vtSplitLlp)}
                  >
                    {vtSplitLlp ? 'LLP 구분 켜짐' : 'LLP 구분'}
                  </button>
                </div>
                {vtSplitLlp && (
                  <div className="fp-vth-llp-table" aria-label="Vth 세부 분포 (LLP 구분)">
                    <div className="fp-vth-llp-row">
                      <span><i style={{ background: VT_DETAIL_CLASS_MAP.lvt.color }} />LVT <b>{fmtMetric(vth.vt_lvt_pct, '%')}</b></span>
                      <span><i style={{ background: VT_DETAIL_CLASS_MAP.lvt_llp.color }} />LVT_LLP <b>{vth.vt_lvt_llp_pct != null ? fmtMetric(vth.vt_lvt_llp_pct, '%') : '0%'}</b></span>
                      <em className="fp-vth-llp-sum">합 {hasLvtValue ? `${formatVtPct(lvt)}%` : '-'}</em>
                    </div>
                    <div className="fp-vth-llp-row">
                      <span><i style={{ background: VT_DETAIL_CLASS_MAP.rvt.color }} />RVT <b>{fmtMetric(vth.vt_rvt_pct, '%')}</b></span>
                      <span><i style={{ background: VT_DETAIL_CLASS_MAP.rvt_llp.color }} />RVT_LLP <b>{vth.vt_rvt_llp_pct != null ? fmtMetric(vth.vt_rvt_llp_pct, '%') : '0%'}</b></span>
                      <em className="fp-vth-llp-sum">합 {hasRvtValue ? `${formatVtPct(rvt)}%` : '-'}</em>
                    </div>
                    <div className="fp-vth-llp-row">
                      <span><i style={{ background: VT_DETAIL_CLASS_MAP.hvt.color }} />HVT <b>{fmtMetric(vth.vt_hvt_pct, '%')}</b></span>
                      <span><i style={{ background: VT_DETAIL_CLASS_MAP.hvt_llp.color }} />HVT_LLP <b>{vth.vt_hvt_llp_pct != null ? fmtMetric(vth.vt_hvt_llp_pct, '%') : '0%'}</b></span>
                      <em className="fp-vth-llp-sum">합 {hasHvtValue ? `${formatVtPct(hvt)}%` : '-'}</em>
                    </div>
                    {!hasSliceLlp && (
                      <small className="fp-vth-target-hint">이 CSV에는 LLP 항목이 0%이거나 별도 기록되지 않았습니다.</small>
                    )}
                  </div>
                )}
                {renderVtTargetAndHeatmapBlock(hasLvtValue ? lvt : null)}
              </section>

              <section className="fp-card">
                <div className="fp-card-head">
                  <div>
                    <h4>Drive Strength · 전력 분석</h4>
                    <small className="fp-card-sub">
                      Std-cell 면적 기준{drvMeanX !== null ? ` · 평균 ${drvMeanX.toFixed(1)}x` : ''}
                    </small>
                  </div>
                  <strong>
                    D4+ {fmtMetric(drvD4PlusVal, '%')}
                    {drvD8PlusVal !== null && num(drvD8PlusVal) > 0 && (
                      <em className="fp-drive-d8-head"> (D8+ {fmtMetric(drvD8PlusVal, '%')})</em>
                    )}
                  </strong>
                </div>
                {drvBarTotal > 0 && (
                  <div className="fp-vth-bar" aria-label="Drive Strength 비율 바">
                    {drvSub1x > 0 && <span style={{ width: `${drvSub1x * drvBarScale}%`, background: '#94a3b8' }} title={`Sub-1x (<D1) ${drvSub1x}%`} />}
                    {drvD1d3 > 0 && <span style={{ width: `${drvD1d3 * drvBarScale}%`, background: '#64748b' }} title={`D1~D3 ${drvD1d3}%`} />}
                    {drvD4ToD7 > 0 && <span style={{ width: `${drvD4ToD7 * drvBarScale}%`, background: '#f97316' }} title={`D4~D7 ${Math.round(drvD4ToD7 * 10) / 10}%`} />}
                    {drvD8Plus > 0 && <span style={{ width: `${drvD8Plus * drvBarScale}%`, background: '#be123c' }} title={`D8+ (≥D8 초고구동) ${drvD8Plus}%`} />}
                  </div>
                )}
                <div className="fp-vth-legend">
                  <span><i style={{ background: '#94a3b8' }} />Sub-1x {fmtMetric(drvSub1xVal, '%')}</span>
                  <span><i style={{ background: '#64748b' }} />D1~D3 {fmtMetric(drvD1d3Val, '%')}</span>
                  <span><i style={{ background: '#f97316' }} />D4+ {fmtMetric(drvD4PlusVal, '%')}</span>
                  {drvD8PlusVal !== null && num(drvD8PlusVal) > 0 && (
                    <span><i style={{ background: '#be123c' }} />D8+ {fmtMetric(drvD8PlusVal, '%')}</span>
                  )}
                </div>
                {drvClockSplit && !activeMetricSlice.matchedPath && (
                  <div className="fp-drive-split-strip" title="DEF 공간 그리드에서 Clock 버퍼·ICG 제외 전후 D4+ 비중 비교">
                    <span>Clock vs Logic</span>
                    <b>전체 {drvClockSplit.allPct}% → Logic {drvClockSplit.logicPct}%</b>
                    <em>Clock ~{drvClockSplit.clockDiffPct}%p</em>
                  </div>
                )}
                {activeMetricSlice.matchedPath && rootD4PlusPct !== null && drvD4PlusVal !== null && (() => {
                  const diff = Math.round((num(drvD4PlusVal) - rootD4PlusPct) * 10) / 10
                  const vMeta = selectedDriveModuleInfo ? DRIVE_POWER_VERDICT_META[selectedDriveModuleInfo.verdict] : null
                  return (
                    <div className="fp-drive-split-strip">
                      <span>블록 평균({rootD4PlusPct}%) 대비</span>
                      <b className={diff >= 5 ? 'is-hot' : undefined}>{diff >= 0 ? `+${diff}` : diff}%p</b>
                      {selectedDriveModuleInfo && vMeta && (
                        <span className={`fp-drive-verdict-pill is-tone-${vMeta.tone}`} title={selectedDriveModuleInfo.actionHint}>
                          기여 {selectedDriveModuleInfo.d4SharePct}% · {vMeta.shortLabel}
                        </span>
                      )}
                    </div>
                  )
                })()}
                {onToggleDensityMap && (
                  <div className="fp-vth-heatmap-row" role="group" aria-label="고구동 전력밀도 히트맵">
                    <span className="fp-vth-heatmap-lbl">고구동 전력밀도 맵</span>
                    <button
                      type="button"
                      className={`fp-vth-hm-btn${activeDensityMap === 'drive_strength' ? ' is-active' : ''}`}
                      aria-pressed={activeDensityMap === 'drive_strength'}
                      disabled={!canShowDriveHeatmap}
                      title={
                        canShowDriveHeatmap
                          ? `고구동 전력밀도 맵 (셀밀도×D4+ 열화상 · Clock 분리 · LVT×Drive 이중병목 · 범인 모듈) ${activeDensityMap === 'drive_strength' ? '끄기' : '보기'}`
                          : 'DEF Drive 그리드 또는 Area CSV Drive 데이터가 필요합니다'
                      }
                      onClick={() => onToggleDensityMap('drive_strength')}
                    >
                      <span className="fp-density-mini-grad" style={{ background: DENSITY_MAP_META.drive_strength.gradientCss }} aria-hidden="true" />
                      {activeDensityMap === 'drive_strength' ? '전력밀도 맵 켜짐' : '전력밀도 맵 보기'}
                    </button>
                  </div>
                )}
                {renderDriveModuleRankingBlock(driveModuleRankings[0]?.source === 'csv' ? 'CSV 계층' : 'DEF 공간 추정')}
                {drvBins.length > 0 && (
                  <div className="fp-drive-bars">
                    {drvBins.map(([bin, pct]) => {
                      const val = num(pct)
                      const binKey = bin.toUpperCase()
                      const barColor =
                        binKey === 'D0P5' || binKey === 'D0P7'
                          ? '#94a3b8'
                          : binKey === 'D1' || binKey === 'D2' || binKey === 'D3'
                            ? '#64748b'
                            : binKey === 'OTHER'
                              ? 'var(--text-muted)'
                              : (binKey === 'D8' || binKey === 'D10' || binKey === 'D12' || binKey === 'D14' || binKey === 'D16')
                                ? '#be123c'
                                : '#f97316'
                      return (
                        <div key={bin} className="fp-drive-row">
                          <code>{bin}</code>
                          <div className="fp-drive-track"><span style={{ width: `${Math.min(100, val * 2)}%`, background: barColor }} /></div>
                          <span>{fmtMetric(pct, '%')}</span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            </>
          ) : (
            <>
              {(canShowVtHeatmap || canPersistTargetLvt) && (
                <section className="fp-card">
                  <div className="fp-card-head">
                    <div>
                      <h4>Vth 목표 · Std-cell 히트맵</h4>
                      <small className="fp-card-sub">Std-cell 전용 면적 기준</small>
                    </div>
                    <button
                      type="button"
                      className={`fp-vt-llp-toggle${vtSplitLlp ? ' is-active' : ''}`}
                      aria-pressed={vtSplitLlp}
                      title="LVT_LLP · RVT_LLP · HVT_LLP 구분 보기 켜기/끄기"
                      onClick={() => setVtSplitLlp(!vtSplitLlp)}
                    >
                      {vtSplitLlp ? 'LLP 구분 켜짐' : 'LLP 구분'}
                    </button>
                  </div>
                  {renderVtTargetAndHeatmapBlock()}
                </section>
              )}
              {canShowDriveHeatmap && (
                <section className="fp-card">
                  <div className="fp-card-head">
                    <div>
                      <h4>Drive Strength · 전력 분석</h4>
                      <small className="fp-card-sub">
                        DEF 공간 그리드 기준{drvMeanX !== null ? ` · 평균 ${drvMeanX.toFixed(1)}x` : ''}
                      </small>
                    </div>
                    {drvD4PlusVal !== null && <strong>D4+ {fmtMetric(drvD4PlusVal, '%')}</strong>}
                  </div>
                  {drvBarTotal > 0 && (
                    <>
                      <div className="fp-vth-bar" aria-label="Drive Strength 비율 바">
                        {drvSub1x > 0 && <span style={{ width: `${drvSub1x * drvBarScale}%`, background: '#94a3b8' }} />}
                        {drvD1d3 > 0 && <span style={{ width: `${drvD1d3 * drvBarScale}%`, background: '#64748b' }} />}
                        {drvD4ToD7 > 0 && <span style={{ width: `${drvD4ToD7 * drvBarScale}%`, background: '#f97316' }} />}
                        {drvD8Plus > 0 && <span style={{ width: `${drvD8Plus * drvBarScale}%`, background: '#be123c' }} />}
                      </div>
                      <div className="fp-vth-legend">
                        <span><i style={{ background: '#94a3b8' }} />Sub-1x {fmtMetric(drvSub1xVal, '%')}</span>
                        <span><i style={{ background: '#64748b' }} />D1~D3 {fmtMetric(drvD1d3Val, '%')}</span>
                        <span><i style={{ background: '#f97316' }} />D4+ {fmtMetric(drvD4PlusVal, '%')}</span>
                        {drvD8PlusVal !== null && num(drvD8PlusVal) > 0 && (
                          <span><i style={{ background: '#be123c' }} />D8+ {fmtMetric(drvD8PlusVal, '%')}</span>
                        )}
                      </div>
                    </>
                  )}
                  {drvClockSplit && (
                    <div className="fp-drive-split-strip" title="DEF 공간 그리드에서 Clock 버퍼·ICG 제외 전후 D4+ 비중 비교">
                      <span>Clock vs Logic</span>
                      <b>전체 {drvClockSplit.allPct}% → Logic {drvClockSplit.logicPct}%</b>
                      <em>Clock ~{drvClockSplit.clockDiffPct}%p</em>
                    </div>
                  )}
                  {onToggleDensityMap && (
                    <div className="fp-vth-heatmap-row" role="group" aria-label="고구동 전력밀도 히트맵">
                      <span className="fp-vth-heatmap-lbl">고구동 전력밀도 맵</span>
                      <button
                        type="button"
                        className={`fp-vth-hm-btn${activeDensityMap === 'drive_strength' ? ' is-active' : ''}`}
                        aria-pressed={activeDensityMap === 'drive_strength'}
                        onClick={() => onToggleDensityMap('drive_strength')}
                      >
                        <span className="fp-density-mini-grad" style={{ background: DENSITY_MAP_META.drive_strength.gradientCss }} aria-hidden="true" />
                        {activeDensityMap === 'drive_strength' ? '전력밀도 맵 켜짐' : '전력밀도 맵 보기'}
                      </button>
                    </div>
                  )}
                  {renderDriveModuleRankingBlock('DEF 공간 추정')}
                </section>
              )}
              <p className="text-muted">이 블록에 연결된 Area/Power CSV가 있으면 Area · LVT · Drive 분포가 자동 표시됩니다.</p>
            </>
          )}

          {ppaContext && (ppaContext.has_comparison || ppaContext.tracking) && (
            <section className="fp-card" aria-label="PPA 비교 및 AI 이상치 연동">
              <div className="fp-card-head">
                <h4>PPA 비교 · AI 이상치</h4>
                {ppaContext.tracking && (
                  <small className="fp-card-sub">
                    {ppaContext.tracking.net_ver || '추적'} · 완료 {ppaContext.tracking.completed_slots}/{ppaContext.tracking.slot_count}
                  </small>
                )}
              </div>
              {ppaContext.root_delta && (
                <div className="fp-metric-grid" style={{ marginBottom: '8px' }}>
                  <div>
                    <span>Logic Area Δ</span>
                    <strong>
                      {ppaContext.root_delta.logic_area_delta_pct != null
                        ? `${ppaContext.root_delta.logic_area_delta_pct >= 0 ? '+' : ''}${ppaContext.root_delta.logic_area_delta_pct}%`
                        : '-'}
                    </strong>
                  </div>
                  <div>
                    <span>Total Power Δ</span>
                    <strong>
                      {ppaContext.root_delta.power_delta_mw != null
                        ? `${ppaContext.root_delta.power_delta_mw >= 0 ? '+' : ''}${ppaContext.root_delta.power_delta_mw} mW`
                        : '-'}
                      {ppaContext.root_delta.power_delta_pct != null
                        ? ` (${ppaContext.root_delta.power_delta_pct >= 0 ? '+' : ''}${ppaContext.root_delta.power_delta_pct}%)`
                        : ''}
                    </strong>
                  </div>
                </div>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '8px' }}>
                {onToggleDensityMap && ppaContext.per_hier_deltas.some(d => d.power_delta_pct != null) && (
                  <button
                    type="button"
                    className={`fp-vt-llp-toggle${activeDensityMap === 'ppa_power_delta' ? ' is-active' : ''}`}
                    onClick={() => onToggleDensityMap(activeDensityMap === 'ppa_power_delta' ? 'off' : 'ppa_power_delta')}
                  >
                    Power Δ 히트맵
                  </button>
                )}
                {onToggleDensityMap && ppaContext.per_hier_deltas.some(d => d.area_delta_pct != null) && (
                  <button
                    type="button"
                    className={`fp-vt-llp-toggle${activeDensityMap === 'ppa_area_delta' ? ' is-active' : ''}`}
                    onClick={() => onToggleDensityMap(activeDensityMap === 'ppa_area_delta' ? 'off' : 'ppa_area_delta')}
                  >
                    Area Δ 히트맵
                  </button>
                )}
                {onHighlightPpaFindings && (ppaContext.triage?.findings?.length ?? 0) > 0 && (
                  <button
                    type="button"
                    className="fp-vt-llp-toggle"
                    onClick={() => onHighlightPpaFindings(['unexpected', 'needs_review'])}
                    title="이상·확인 필요 모듈을 도면에 색상으로 일괄 하이라이트"
                  >
                    이상치 하이라이트 ({(ppaContext.triage?.counts?.unexpected ?? 0) + (ppaContext.triage?.counts?.needs_review ?? 0)})
                  </button>
                )}
                {onOpenPpaSplitCompare && ppaContext.baseline_fp_version_id && (
                  <button
                    type="button"
                    className="fp-vt-llp-toggle"
                    onClick={onOpenPpaSplitCompare}
                    title="기준 프로젝트/버전 도면과 현재 도면을 Split View로 나란히 비교"
                  >
                    기준 도면 Split 비교
                  </button>
                )}
              </div>
              {ppaContext.triage && ppaContext.triage.findings.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '240px', overflowY: 'auto' }}>
                  {ppaContext.triage.findings
                    .filter(f => f.verdict === 'unexpected' || f.verdict === 'needs_review')
                    .slice(0, 20)
                    .map(f => {
                      const path = f.current_path || f.baseline_path || ''
                      return (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => {
                            if (path) {
                              if (onFocusPpaHier) onFocusPpaHier(path)
                              else onSelectModule(path)
                            }
                          }}
                          style={{
                            textAlign: 'left',
                            padding: '5px 7px',
                            borderRadius: '6px',
                            border: `1px solid ${f.verdict === 'unexpected' ? 'rgba(220,38,38,0.4)' : 'rgba(217,119,6,0.4)'}`,
                            background: f.verdict === 'unexpected' ? 'rgba(220,38,38,0.06)' : 'rgba(217,119,6,0.06)',
                            cursor: 'pointer',
                            fontSize: '11px',
                          }}
                          title={f.explanation}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '6px' }}>
                            <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              [{f.verdict === 'unexpected' ? '이상' : '확인'}] {path}
                            </strong>
                            <span style={{ flexShrink: 0, fontFamily: 'monospace' }}>
                              {f.power_delta_mw != null ? `${f.power_delta_mw >= 0 ? '+' : ''}${f.power_delta_mw}mW` : (f.area_delta_pct != null ? `${f.area_delta_pct >= 0 ? '+' : ''}${f.area_delta_pct}%` : '')}
                            </span>
                          </div>
                          {f.explanation && (
                            <div className="text-muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: '2px' }}>
                              {f.explanation}
                            </div>
                          )}
                        </button>
                      )
                    })}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {tab === 'review' && (
        <div className="fp-tab-body fp-wiz-body">
          {/* Compact Top Stepper */}
          <section className="fp-card fp-wiz-head-card">
            <div className="fp-wiz-top-row">
              <span className="fp-wiz-progress">
                <strong>체크리스트</strong>
                <span>{completedCount}/{activeItems.length}</span>
              </span>
              <div className="fp-row-btns">
                {canWrite && (
                  <button
                    type="button"
                    className="fp-wiz-tool-btn"
                    disabled={savingRev}
                    title="리뷰 저장"
                    onClick={async () => {
                      setSavingRev(true)
                      try { await onSaveReview() } finally { setSavingRev(false) }
                    }}
                  >
                    <Save size={12} aria-hidden="true" />저장
                  </button>
                )}
                {canWrite && (
                  <button
                    type="button"
                    className={`fp-wiz-tool-btn${editingTpl ? ' is-active' : ''}`}
                    title="체크리스트 항목 관리"
                    onClick={() => setEditingTpl(v => !v)}
                  >
                    <SlidersHorizontal size={12} aria-hidden="true" />설정
                  </button>
                )}
                {onOpenChecklistReuse && (
                  <button
                    type="button"
                    className="fp-wiz-tool-btn"
                    title="다른 프로젝트에서 불러오기 · 프리셋 저장/적용 · JSON"
                    onClick={onOpenChecklistReuse}
                  >
                    <FolderInput size={12} aria-hidden="true" />재활용
                  </button>
                )}
                {onOpenConfluence && (
                  <button
                    type="button"
                    className="fp-wiz-tool-btn is-accent"
                    title="Confluence 미리보기 · 내보내기"
                    onClick={onOpenConfluence}
                  >
                    <Send size={12} aria-hidden="true" />내보내기
                  </button>
                )}
              </div>
            </div>

            {/* 1 -> 2 -> 3 -> ... -> 요약 Stepper */}
            <div className="fp-wiz-stepper" role="tablist" aria-label="체크리스트 단계">
              {activeItems.map((item, idx) => {
                const v = verdictMap.get(item.id)?.verdict || 'PENDING'
                const isCur = safeWizardStep === idx
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={isCur}
                    title={`${idx + 1}. ${item.title}`}
                    className={`fp-wiz-step-pill is-v-${v.toLowerCase().replace('/', '')}${isCur ? ' is-current' : ''}`}
                    onClick={() => goToChecklistStep(idx)}
                  >
                    <i className="fp-wiz-vdot" aria-hidden="true" />
                    <span>{idx + 1}</span>
                  </button>
                )
              })}
              <button
                type="button"
                role="tab"
                aria-selected={safeWizardStep === 'summary'}
                title="종합 판정 · Confluence 내보내기"
                className={`fp-wiz-step-pill is-summary${safeWizardStep === 'summary' ? ' is-current' : ''}`}
                onClick={() => goToChecklistStep('summary')}
              >
                요약
              </button>
            </div>

            {/* Optional collapsible template settings drawer (hidden by default) */}
            {editingTpl && canWrite && (
              <div className="fp-tpl-editor">
                <div className="fp-dp-row">
                  <input type="text" placeholder="새 항목명" value={newItemTitle} onChange={e => setNewItemTitle(e.target.value)} />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!newItemTitle.trim()}
                    onClick={() => {
                      const next: ChecklistTemplateItem[] = [
                        ...checklistTemplate,
                        { id: `custom_${Date.now()}`, title: newItemTitle.trim(), description: newItemDesc.trim(), active: true },
                      ]
                      setNewItemTitle(''); setNewItemDesc('')
                      void onSaveChecklistTemplate(next)
                    }}
                  >
                    <Plus size={13} />추가
                  </Button>
                </div>
                <div className="fp-tpl-toggle-list">
                  {checklistTemplate.map(item => (
                    <label key={item.id} className="fp-tpl-check">
                      <input
                        type="checkbox"
                        checked={item.active}
                        onChange={e => {
                          const next = checklistTemplate.map(x => x.id === item.id ? { ...x, active: e.target.checked } : x)
                          void onSaveChecklistTemplate(next)
                        }}
                      />
                      <span>{item.title}</span>
                    </label>
                  ))}
                </div>
                <div className="fp-row-btns">
                  <button
                    type="button"
                    className="fp-link-btn"
                    onClick={() => void onSaveChecklistTemplate((isTop ? DEFAULT_TOP_CHECKLIST_ITEMS : DEFAULT_SUBBLOCK_CHECKLIST_ITEMS).map(x => ({ ...x })))}
                  >
                    <RotateCcw size={11} />기본 복원
                  </button>
                  {onOpenChecklistReuse && (
                    <button
                      type="button"
                      className="fp-link-btn"
                      onClick={onOpenChecklistReuse}
                    >
                      <FolderInput size={11} />타 프로젝트 · 프리셋
                    </button>
                  )}
                </div>
                {checklistCopiedFrom && (
                  <small className="fp-tpl-origin-note">
                    출처: <strong>{checklistCopiedFrom.source_label}</strong>
                  </small>
                )}
              </div>
            )}
          </section>

          {/* Active Single Step View */}
          {safeWizardStep !== 'summary' && activeItems[safeWizardStep] ? (() => {
            const idx = safeWizardStep
            const item = activeItems[idx]
            const cur = verdictMap.get(item.id)
            const v = cur?.verdict || 'PENDING'
            const included = cur?.include_in_export !== false
            const isDataChainItem = item.id === 'chk_data_chain_mem'
            const isBistItem = item.id === BIST_CHECKLIST_ITEM_ID
            const isCmuItem = item.id === CMU_CHECKLIST_ITEM_ID
            const isAhbItem = item.id === AHB_CHECKLIST_ITEM_ID
            const maxViewsForItem = isBistItem ? 1 : 6
            const rawItemViews = checklistViews[item.id] || []
            const itemViews = isBistItem ? rawItemViews.slice(0, 1) : rawItemViews
            const isActiveCard = activeChecklistView?.itemId === item.id
            const activeViewObj = (isActiveCard ? itemViews.find(vw => vw.id === activeChecklistView?.viewId) : null) || itemViews[0]
            const allMacros = liveSandbox?.effectiveMacros || []
            const macroByInst = new Map(allMacros.map(m => [m.inst_name, m]))
            const macroByShort = new Map(allMacros.map(m => [m.inst_name.split('/').pop() || m.inst_name, m]))
            const existingAhbSet = new Set(ahbSramList.map(e => e.inst_name))
            const candidateMacros = [
              ...allMacros.filter(m => m.kind === 'sram' && !existingAhbSet.has(m.inst_name)),
              ...allMacros.filter(m => m.kind !== 'sram' && !existingAhbSet.has(m.inst_name)),
            ]
            const attrDetectedAhb = isAhbItem ? detectAhbSramsFromScene(scene).filter(e => !existingAhbSet.has(e.inst_name)) : []
            const isLast = idx === activeItems.length - 1

            return (
              <section className="fp-card fp-wiz-step-card">
                <div className="fp-wiz-step-head">
                  <span className="fp-wiz-step-kicker">STEP {idx + 1} / {activeItems.length}</span>
                  <h4>{item.title}</h4>
                </div>

                {/* 1-click Segmented Verdict Bar */}
                <div className="fp-wiz-verdict-bar" role="group" aria-label="항목 판정">
                  {(['PASS', 'WARN', 'ACTION', 'N/A'] as const).map(opt => (
                    <button
                      key={opt}
                      type="button"
                      disabled={!canWrite}
                      className={`fp-verdict-btn is-${opt.toLowerCase().replace('/', '')}${v === opt ? ' is-active' : ''}`}
                      onClick={() => updateChecklistItem(item, { verdict: v === opt ? 'PENDING' : opt })}
                    >
                      {opt}
                    </button>
                  ))}
                </div>

                {/* Step 1 Dedicated Workbench: Data Chain Instance · Memory Grouping & Coloring */}
                {isDataChainItem && onModuleLayersChange && (
                  <DataChainStepWorkbench
                    scene={scene}
                    cellPackStore={cellPackStore}
                    cellNamePackStore={cellNamePackStore}
                    macros={allMacros}
                    moduleLayers={moduleLayers}
                    onModuleLayersChange={onModuleLayersChange}
                    onToggleAllInstances={onToggleAllInstances}
                    selectedModule={selectedModule}
                    onFocusModule={key => (onFocusModule ? onFocusModule(key) : onSelectModule(key))}
                    selectedInst={selectedInst}
                    selectedSet={selectedSet}
                    canWrite={canWrite}
                    isTop={isTop}
                    mermaidSource={mermaidSource}
                    flowEdges={flowEdges}
                    flowView={flowView}
                    onApplyMermaidDataPath={onApplyMermaidDataPath}
                    onClearMermaidDataPath={onClearMermaidDataPath}
                    onFlowViewChange={onFlowViewChange}
                  />
                )}

                {/* Step 3 Dedicated Workbench: CMU Bound Command Input & Containment */}
                {isCmuItem && onUserBoundsChange && (
                  <CmuBoundWorkbench
                    scene={scene}
                    cellPackStore={cellPackStore}
                    blockName={blockName}
                    userBounds={userBounds}
                    onUserBoundsChange={onUserBoundsChange}
                    boundAnalyses={boundAnalyses || new Map()}
                    boundStdUtils={boundStdUtils}
                    selectedBoundId={selectedUserBoundId}
                    onSelectBound={id => onSelectUserBound?.(id)}
                    onFocusBound={b => onFocusUserBound?.(b)}
                    showViolations={showUserBoundViolations}
                    onShowViolationsChange={v => onShowUserBoundViolationsChange?.(v)}
                    drawMode={boundDrawMode}
                    onDrawModeChange={v => onBoundDrawModeChange?.(v)}
                    drawFfOnly={boundDrawFfOnly}
                    onDrawFfOnlyChange={v => onBoundDrawFfOnlyChange?.(v)}
                    preferredTool={boundPreferredTool}
                    onPreferredToolChange={t => onBoundPreferredToolChange?.(t)}
                    onEnsureBoundsLayerOn={onEnsureBoundsLayerOn}
                    onHighlightBoundTargets={onHighlightBoundTargets}
                    canWrite={canWrite}
                  />
                )}

                {/* Step 3 (CMU · Clock) Workbench: Multi-select Target Clock Longest Path & Generated Point */}
                {isCmuItem && ctsPackStore && ctsView && onCtsViewChange && (
                  <div className="fp-cts-chk-workbench">
                    <div className="fp-cts-chk-wb-head">
                      <span>
                        <Route size={12} aria-hidden="true" />
                        <strong>Target Clock Longest Path · Generated Point</strong>
                      </span>
                      <span className={`fp-pill ${ctsLongestPaths.length > 0 ? 'is-ok' : ''}`}>
                        {ctsLongestPaths.length}개 표시 중
                      </span>
                    </div>
                    <CtsTargetClockPickerBody
                      store={ctsPackStore}
                      view={ctsView}
                      onViewChange={onCtsViewChange}
                      isDarkTheme={isDarkTheme}
                      longestPaths={ctsLongestPaths}
                      onFocusClockPath={cid => {
                        const target = ctsLongestPaths.find(p => p.clockId === cid)
                        if (target) {
                          const midX = (target.bbox[0] + target.bbox[2]) * 0.5
                          const midY = (target.bbox[1] + target.bbox[3]) * 0.5
                          onFocusCtsPoint?.(midX, midY)
                        }
                      }}
                      compact
                    />
                    {ctsLongestPaths.length > 0 && (
                      <div className="fp-cts-chk-lp-summary">
                        {ctsLongestPaths.map(lp => (
                          <div key={lp.clockId} className="fp-cts-chk-lp-card">
                            <div className="fp-cts-chk-lp-row">
                              <span className="fp-cts-chk-lp-name">
                                <i className="fp-cts-dot" style={{ background: lp.color }} aria-hidden="true" />
                                <em className={`fp-cts-mg-badge ${lp.isGenerated ? 'is-g' : 'is-m'}`}>{lp.isGenerated ? 'G' : 'M'}</em>
                                <strong>{lp.clockName}</strong>
                                {lp.genRule && <span className="fp-cts-rule-tag">{lp.genRule}</span>}
                              </span>
                              <span className="fp-cts-chk-lp-stat">
                                {lp.arrivalPs !== null ? `${lp.arrivalPs.toFixed(1)}ps` : `L${lp.depth}`}
                                {' · '}
                                {Math.round(lp.totalManhattanUm).toLocaleString()}µm
                                {lp.sinkCount > 0 && (
                                  <>
                                    {' · '}
                                    Sink {lp.sinkCount.toLocaleString()}
                                    {lp.macroSinkCount > 0 ? ` (M${lp.macroSinkCount})` : ''}
                                  </>
                                )}
                              </span>
                            </div>
                            {lp.generatedPoints.length > 0 && (
                              <div className="fp-cts-chk-gp-list">
                                {lp.generatedPoints.map(gp => (
                                  <button
                                    key={`${lp.clockId}-${gp.clockId}`}
                                    type="button"
                                    className="fp-cts-chk-gp-btn"
                                    title={`Generated Point ${gp.clockName} (${gp.xUm.toFixed(1)}, ${gp.yUm.toFixed(1)}) µm 로 이동`}
                                    onClick={() => onFocusCtsPoint?.(gp.xUm, gp.yUm)}
                                  >
                                    <Diamond size={10} aria-hidden="true" />
                                    <span>{gp.clockName}{gp.genRule ? ` (${gp.genRule})` : ''}</span>
                                    {gp.rootPin && <code>{gp.rootPin}</code>}
                                    <Crosshair size={10} aria-hidden="true" />
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Step 4 Dedicated AHB SRAM Picker */}
                {isAhbItem && onAhbSramListChange && (
                  <div className="fp-ahb-box">
                    <div className="fp-ahb-head">
                      <span>
                        <strong>AHB Access SRAM</strong>{' '}
                        <span className={`fp-pill ${ahbSramList.length > 0 ? 'is-ok' : 'is-warn'}`}>
                          {ahbSramList.length}개
                        </span>
                      </span>
                      {onHighlightAhbOnCanvasChange && (
                        <button
                          type="button"
                          className={`fp-chip-toggle${highlightAhbOnCanvas ? ' is-on' : ''}`}
                          aria-pressed={highlightAhbOnCanvas}
                          disabled={ahbSramList.length === 0}
                          onClick={() => onHighlightAhbOnCanvasChange(!highlightAhbOnCanvas)}
                        >
                          외곽선 강조
                        </button>
                      )}
                    </div>
                    {canWrite && (
                      <div className="fp-dp-row">
                        <select
                          value=""
                          aria-label="AHB Access 필요 SRAM 선택 추가"
                          onChange={e => {
                            const inst = e.target.value
                            if (!inst) return
                            const m = macroByInst.get(inst)
                            onAhbSramListChange([...ahbSramList, { inst_name: inst, master: m?.master || '', note: '' }])
                          }}
                        >
                          <option value="">+ SRAM / Macro 추가…</option>
                          {candidateMacros.map(m => (
                            <option key={m.inst_name} value={m.inst_name}>
                              [{KIND_LABELS[m.kind]}] {m.inst_name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="fp-chk-cap-btn"
                          onClick={() => setAhbPasteOpen(open => !open)}
                        >
                          {ahbPasteOpen ? '닫기' : '붙여넣기'}
                        </button>
                      </div>
                    )}
                    {canWrite && attrDetectedAhb.length > 0 && (
                      <button
                        type="button"
                        className="fp-link-btn"
                        onClick={() => onAhbSramListChange([...ahbSramList, ...attrDetectedAhb])}
                      >
                        + 감지된 AHB SRAM {attrDetectedAhb.length}개 불러오기
                      </button>
                    )}
                    {canWrite && ahbPasteOpen && (
                      <div className="fp-ahb-paste">
                        <textarea
                          rows={2}
                          placeholder="SRAM 인스턴스명 (줄바꿈/쉼표 구분)"
                          value={ahbPasteText}
                          onChange={e => setAhbPasteText(e.target.value)}
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!ahbPasteText.trim()}
                          onClick={() => {
                            const tokens = ahbPasteText.split(/[\r\n,\t;]+/).map(s => s.trim()).filter(Boolean)
                            const next = [...ahbSramList]
                            const seen = new Set(next.map(x => x.inst_name))
                            for (const raw of tokens) {
                              const hit = macroByInst.get(raw) || macroByShort.get(raw.split('/').pop() || raw)
                              const key = hit ? hit.inst_name : raw
                              if (seen.has(key)) continue
                              seen.add(key)
                              next.push({ inst_name: key, master: hit?.master || '', note: '' })
                            }
                            onAhbSramListChange(next)
                            setAhbPasteText('')
                            setAhbPasteOpen(false)
                          }}
                        >
                          <Plus size={12} />반영
                        </Button>
                      </div>
                    )}
                    {ahbSramList.length > 0 && (
                      <div className="fp-ahb-list">
                        {ahbSramList.map((entry, eIdx) => {
                          const hit = macroByInst.get(entry.inst_name) || macroByShort.get(entry.inst_name.split('/').pop() || entry.inst_name)
                          return (
                            <div key={`${entry.inst_name}-${eIdx}`} className="fp-ahb-row">
                              <div className="fp-ahb-row-top">
                                <button
                                  type="button"
                                  className="fp-ahb-inst-btn"
                                  disabled={!hit}
                                  title={entry.inst_name}
                                  onClick={e => hit && selectMacroFromInspector(hit.inst_name, e.shiftKey || e.ctrlKey || e.metaKey)}
                                >
                                  <code>{entry.inst_name}</code>
                                </button>
                                {!hit && <span className="fp-pill is-warn">미매칭</span>}
                                {canWrite && (
                                  <button
                                    type="button"
                                    className="fp-icon-btn"
                                    aria-label={`${entry.inst_name} 삭제`}
                                    onClick={() => onAhbSramListChange(ahbSramList.filter((_, i) => i !== eIdx))}
                                  >
                                    <X size={12} />
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Compact Screenshot View Strip */}
                {itemViews.length > 0 && activeViewObj && (
                  <div className="fp-wiz-view-box">
                    <div className="fp-view-tabs">
                      {itemViews.map((vw, vIdx) => {
                        const selected = isActiveCard && activeChecklistView?.viewId === vw.id
                        return (
                          <span key={vw.id} className={`fp-view-chip${selected ? ' is-active' : ''}`}>
                            <button
                              type="button"
                              className="fp-view-chip-btn"
                              onClick={() => {
                                if (!onSelectChecklistView || selected) return
                                if (onScheduleViewTransition) {
                                  onScheduleViewTransition(`체크리스트 #${idx + 1} 뷰 ${vIdx + 1} 불러오는 중…`, () => onSelectChecklistView(item.id, vw.id, idx + 1, item.title))
                                } else {
                                  onSelectChecklistView(item.id, vw.id, idx + 1, item.title)
                                }
                              }}
                            >
                              뷰 {vIdx + 1}
                            </button>
                            {itemViews.length > 1 && canWrite && onRemoveChecklistView && (
                              <button
                                type="button"
                                className="fp-view-chip-x"
                                aria-label={`뷰 ${vIdx + 1} 삭제`}
                                onClick={() => onRemoveChecklistView(item.id, vw.id)}
                              >
                                <X size={10} />
                              </button>
                            )}
                          </span>
                        )
                      })}
                      {canWrite && onAddChecklistView && itemViews.length < maxViewsForItem && (
                        <button
                          type="button"
                          className="fp-view-add-btn"
                          onClick={() => onAddChecklistView(item.id, idx + 1, item.title)}
                        >
                          <Plus size={11} />뷰
                        </button>
                      )}
                      {onResetChecklistView && (
                        <button
                          type="button"
                          className="fp-icon-btn"
                          title="뷰 초기화"
                          aria-label="뷰 초기화"
                          onClick={() => onResetChecklistView(item.id, activeViewObj.id, idx + 1, item.title)}
                        >
                          <RotateCcw size={11} />
                        </button>
                      )}
                      <label className="fp-tpl-check fp-wiz-inc-chk">
                        <input
                          type="checkbox"
                          disabled={!canWrite}
                          checked={included}
                          onChange={e => updateChecklistItem(item, { include_in_export: e.target.checked })}
                        />
                        <span>포함</span>
                      </label>
                    </div>
                    <input
                      type="text"
                      className="fp-wiz-caption-in"
                      disabled={!canWrite}
                      aria-label="스크린샷 제목"
                      placeholder="스크린샷 제목"
                      value={activeViewObj.caption}
                      onChange={e => onUpdateChecklistViewCaption?.(item.id, activeViewObj.id, e.target.value)}
                    />
                  </div>
                )}

                {/* Compact Memo Input */}
                <textarea
                  rows={2}
                  className="fp-wiz-memo"
                  disabled={!canWrite}
                  placeholder="검토 메모 · 요청 사항"
                  value={cur?.comment || ''}
                  onChange={e => updateChecklistItem(item, { comment: e.target.value })}
                />

                {/* Clean Previous / Next Step Navigation */}
                <div className="fp-wiz-nav-bar">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={idx === 0}
                    onClick={() => goToChecklistStep(Math.max(0, idx - 1))}
                  >
                    <ChevronLeft size={13} />이전
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => goToChecklistStep(isLast ? 'summary' : idx + 1)}
                  >
                    {isLast ? '요약 · 내보내기' : `다음 (${idx + 2}번)`}
                    <ChevronRight size={13} />
                  </Button>
                </div>
              </section>
            )
          })() : (
            /* Final Summary & Export Step */
            <>
              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>항목별 점검 요약 ({completedCount}/{activeItems.length})</h4>
                  {onOpenConfluence && (
                    <Button size="sm" onClick={onOpenConfluence}>
                      <Send size={12} />Confluence 내보내기
                    </Button>
                  )}
                </div>
                <div className="fp-wiz-summary-list">
                  {activeItems.map((item, idx) => {
                    const cur = verdictMap.get(item.id)
                    const v = cur?.verdict || 'PENDING'
                    const viewCnt = Math.max(1, checklistViews[item.id]?.length || 1)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="fp-wiz-sum-row"
                        onClick={() => goToChecklistStep(idx)}
                      >
                        <span className="fp-wiz-sum-left">
                          <span className="fp-wiz-sum-num">{idx + 1}</span>
                          <span className="fp-wiz-sum-title">{item.title}</span>
                        </span>
                        <span className="fp-wiz-sum-right">
                          <small>{viewCnt}장</small>
                          <em className={`fp-wiz-vbadge is-v-${v.toLowerCase().replace('/', '')}`}>
                            {v === 'PENDING' ? '미검토' : v}
                          </em>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </section>

              <section className="fp-card">
                <div className="fp-card-head">
                  <h4>종합 판정</h4>
                  {canWrite && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={savingRev}
                      onClick={async () => {
                        setSavingRev(true)
                        try { await onSaveReview() } finally { setSavingRev(false) }
                      }}
                    >
                      <Save size={12} />저장
                    </Button>
                  )}
                </div>
                <div className="fp-verdict-pills">
                  {(['PENDING', 'PASS', 'WARN', 'ACTION'] as const).map(v => (
                    <button
                      key={v}
                      type="button"
                      disabled={!canWrite}
                      className={`fp-verdict-btn is-${v.toLowerCase()}${overallVerdict === v ? ' is-active' : ''}`}
                      onClick={() => onOverallVerdictChange(v)}
                    >
                      {v}
                    </button>
                  ))}
                </div>
                <textarea
                  rows={2}
                  disabled={!canWrite}
                  placeholder="종합 리뷰 요약 및 후속 조치"
                  value={summaryNote}
                  onChange={e => onSummaryNoteChange(e.target.value)}
                />
              </section>

              {onAddCustomView && (
                <section className="fp-card">
                  <div className="fp-card-head">
                    <h4>추가 뷰 ({customViews.length})</h4>
                    {canWrite && customViews.length < 16 && (
                      <button type="button" className="fp-view-add-btn" onClick={onAddCustomView}>
                        <Plus size={11} />현재 화면 추가
                      </button>
                    )}
                  </div>
                  {customViews.length > 0 && (() => {
                    const activeCv = customViews.find(v => v.id === activeCustomViewId) || customViews[customViews.length - 1]
                    return (
                      <div className="fp-view-strip">
                        <div className="fp-view-tabs">
                          {customViews.map((vw, vIdx) => (
                            <span key={vw.id} className={`fp-view-chip${activeCustomViewId === vw.id ? ' is-active' : ''}`}>
                              <button
                                type="button"
                                className="fp-view-chip-btn"
                                title={summarizeViewConfig(vw)}
                                onClick={() => {
                                  if (!onSelectCustomView || activeCustomViewId === vw.id) return
                                  if (onScheduleViewTransition) {
                                    onScheduleViewTransition(`추가 뷰 ${vIdx + 1} 불러오는 중…`, () => onSelectCustomView(vw.id))
                                  } else {
                                    onSelectCustomView(vw.id)
                                  }
                                }}
                              >
                                뷰 {vIdx + 1}
                              </button>
                              {canWrite && onRemoveCustomView && (
                                <button type="button" className="fp-view-chip-x" aria-label={`추가 뷰 ${vIdx + 1} 삭제`} onClick={() => onRemoveCustomView(vw.id)}>
                                  <X size={10} />
                                </button>
                              )}
                            </span>
                          ))}
                        </div>
                        {activeCv && (
                          <input
                            type="text"
                            className="fp-wiz-caption-in"
                            disabled={!canWrite}
                            placeholder="추가 뷰 제목"
                            value={activeCv.caption}
                            onChange={e => onUpdateCustomViewCaption?.(activeCv.id, e.target.value)}
                          />
                        )}
                      </div>
                    )
                  })()}
                </section>
              )}

              {reviewPins.length > 0 && (
                <section className="fp-card">
                  <h4>도면 핀 코멘트 ({reviewPins.length})</h4>
                  <div className="fp-pin-list">
                    {reviewPins.map(pin => (
                      <div key={pin.id} className={`fp-pin-item${pin.resolved ? ' is-resolved' : ''}`}>
                        <div className="fp-check-top">
                          <span className="fp-pin-meta">
                            <strong>#{pin.number}</strong> <Badge variant="outline">{pin.severity}</Badge> <code className="fp-coord-val">({pin.x}, {pin.y})</code>
                          </span>
                          {canWrite && (
                            <div className="fp-row-btns">
                              <label className="fp-tpl-check">
                                <input
                                  type="checkbox"
                                  checked={pin.resolved}
                                  onChange={e => onReviewPinsChange(reviewPins.map(p => p.id === pin.id ? { ...p, resolved: e.target.checked } : p))}
                                />
                                <span>해결</span>
                              </label>
                              <button
                                type="button"
                                className="fp-icon-btn"
                                onClick={() => onReviewPinsChange(reviewPins.filter(p => p.id !== pin.id).map((p, i) => ({ ...p, number: i + 1 })))}
                                aria-label="핀 삭제"
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          )}
                        </div>
                        <input
                          type="text"
                          disabled={!canWrite}
                          value={pin.title}
                          onChange={e => onReviewPinsChange(reviewPins.map(p => p.id === pin.id ? { ...p, title: e.target.value } : p))}
                          placeholder="이슈 제목"
                        />
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {activeItems.length > 0 && (
                <div className="fp-wiz-nav-bar">
                  <Button size="sm" variant="outline" onClick={() => goToChecklistStep(activeItems.length - 1)}>
                    <ChevronLeft size={13} />{activeItems.length}번으로
                  </Button>
                  {onOpenConfluence && (
                    <Button size="sm" onClick={onOpenConfluence}>
                      <Send size={12} />Confluence 미리보기
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {copyMenu.portalNode}
    </aside>
  )
}
