/**
 * Floorplan Deterministic Command Engine, Local Query Runner & Phase-1 Interpreter.
 *
 * Designed so the browser is the deterministic executor + local data query engine,
 * while either:
 *  - Phase 1: local Korean/English interpreter or raw JSON action/query plan paste
 *  - Phase 2: OA OpenAI-compatible LLM (`OAAdvisor.infer_json`)
 * supplies validated `FloorplanAiPlanEnvelope` objects.
 */

import type { CanvasHandle, CanvasLayerKey, CanvasTool, CanvasViewState } from './FloorplanCanvas'
import type { InspectorTab } from './FloorplanInspector'
import type { CtsPanelTab, CtsTreeGraphMode } from './CtsAnalyzerDock'
import type { CellPackStore } from './cellPack'
import {
  splitCellInstancePath,
  type CellKindFilter,
  type CellNamePackStore,
  type ResolvedCellNameEntry,
} from './cellNamePack'
import type { PinPackStore } from './pinPack'
import type { PinColorMode } from './pinGl'
import { buildDemoNetRouteRenderBuffer, fetchNetRouteDiffBinary } from './netRoutePack'
import {
  CTS_SINK_FLAG_LATCH,
  CTS_SINK_FLAG_MACRO_CLK,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  CTS_SINK_FLAG_SKEW_OUTLIER,
  CTS_SINK_FLAG_SLEW_VIOL,
  DEFAULT_CTS_VIEW_STATE,
  type CtsPackStore,
  type CtsViewState,
} from './ctsPack'
import { computeClockLongestPaths } from './canvas/ctsLongestPath'
import type { RoutingPackStore } from './routingPack'
import {
  computeDensityDeltaMap,
  computeDensityMap,
  normalizeDensityMapMode,
  type DensityMapMode,
  type DriveFocusBucket,
  type VtFilterMode,
  type VtFocusClass,
} from './densityMap'
import {
  BIST_CHECKLIST_ITEM_ID,
  DEFAULT_CTS_CHECKLIST_ITEMS,
  DEFAULT_SUBBLOCK_CHECKLIST_ITEMS,
  DEFAULT_TOP_CHECKLIST_ITEMS,
  detectAhbSramsFromScene,
  evaluateSandboxState,
  flipOrientX,
  flipOrientY,
  macroWorldPolygon,
  offsetPolygonHalo,
  orientedSize,
  pointInPolygon,
  polygonsOverlap,
  rotateOrient90,
  type AhbSramEntry,
  type BlockageKind,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type ColorBy,
  type DatapathFlow,
  type EditableBlockage,
  type EffectiveMacroBox,
  type FloorplanMetricsData,
  type FloorplanScene,
  type FloorplanVersionDetail,
  type FloorplanVersionSummary,
  type MacroOverride,
  type Orient,
  type ReviewPin,
} from './floorplanApi'
import {
  blockageBbox,
  createNewBlockage,
  deleteUserBlockage,
  makeRectPoints,
  resolveEffectiveBlockages,
  restoreDefBlockage,
  upsertUserBlockage,
} from './canvas/blockageModel'
import { MODULE_PALETTE, type ModuleLayer } from './moduleContours'
import {
  boundBbox,
  formatBoundCommand,
  parseBoundCommands,
  pickUserBoundColor,
  rectToPolygon,
  type BoundContainmentSummary,
  type BoundSourceTool,
  type UserFloorplanBound,
} from './boundCommands'
import type { RulerItem } from './rulerGeometry'
import { PRIMARY_PANE_ID, type SplitAxis } from './splitLayout'
import type { PaneDbSource, PaneInitialViewConfig, SplitPaneViewMode } from './FloorplanSplitPane'
import type { ReuseDialogTab } from './ChecklistReuseDialog'
import type { ViewerPreset, ViewerPresetApplyMode, ViewerPresetKind } from './viewerPresets'
import { resolveVersionStage } from './designSteps'
import {
  ALL_ACTION_TYPES,
  ALL_QUERY_TYPES,
  FLOORPLAN_COMMAND_SCHEMA_VERSION,
  MAX_QUERY_LIMIT,
  classifyActionRisk,
  describeActionShort,
  validatePlanEnvelope,
  type CompareLayoutMode,
  type ComparePaneSpec,
  type FloorplanAction,
  type FloorplanAiPlanEnvelope,
  type FloorplanCellQueryType,
  type FloorplanClarification,
  type FloorplanClarificationOption,
  type FloorplanNetQueryType,
  type FloorplanPinQueryScope,
  type FloorplanQuery,
  type MacroHighlightKind,
  type PaneTarget,
  type RulerEndpointSpec,
  type SandboxPackCorner,
  type SandboxPackFlow,
  type SpatialSide,
} from './floorplanCommandSchema'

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
  cellPackStore: CellPackStore | null
  cellNamePackStore?: CellNamePackStore | null
  pinPackStore?: PinPackStore | null
  hasNetRoutePack?: boolean
  hasRoutingPack?: boolean
  requestRoutingPack?: () => void
  ctsPackStore: CtsPackStore | null
  routingPackStore: RoutingPackStore | null
  canvasHandle: CanvasHandle | null
  activeDensityMap: DensityMapMode
  colorBy: ColorBy
  moduleLayers: ModuleLayer[]
  selectedInst: string
  selectedModule: string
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
  blocks: { id: string; name: string }[]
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
  demo?: boolean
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
  boundDrawMode?: boolean
  boundDrawFfOnly?: boolean
  boundPreferredTool?: BoundSourceTool
  onlyChangedTcl?: boolean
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

  // Workspace mutations
  setDensityDeltaOn: (on: boolean) => void
  setCompareFpId: (fpId: string) => void
  switchPrimaryStep: (fpId: string) => void
  setFullscreen: (on: boolean) => void
  setFloatingNavCollapsed: (collapsed: boolean) => void
  setTool: (tool: CanvasTool) => void
  setSelectedBistGroup: (group: string) => void
  setSelectedSet: (next: Set<string>) => void
  setHighlightAhbOnCanvas: (on: boolean) => void
  setOverrides: (next: Map<string, MacroOverride>) => void
  setUserBounds: (next: UserFloorplanBound[]) => void
  setSelectedUserBoundId: (id: string | null) => void
  setShowUserBoundViolations: (on: boolean) => void
  highlightBoundTargets: (nodePaths: string[], boundName: string, color?: string, ffOnly?: boolean) => void
  setUserBlockages?: (next: EditableBlockage[]) => void
  setSelectedBlockageId?: (id: string | null) => void
  setBlockageDrawKind?: (kind: BlockageKind | null) => void
  setAhbSramList?: (next: AhbSramEntry[]) => void
  setDatapaths?: (next: DatapathFlow[]) => void
  setBoundDrawMode?: (on: boolean) => void
  setBoundDrawFfOnly?: (on: boolean) => void
  setBoundPreferredTool?: (tool: BoundSourceTool) => void
  setOnlyChangedTcl?: (on: boolean) => void
  setShowStepProgression?: (on: boolean) => void
  setInspectorWidthOverride?: (mode: 'auto' | 'narrow' | 'wide') => void
  setTopReviewMode?: (mode: 'planner' | 'viewer') => void
  setSelectedUploadId?: (uploadId: string) => void
  openReuseDialog?: (tab?: ReuseDialogTab) => void
  closeReuseDialog?: () => void
  selectWorkspaceScope?: (opts: { projectId?: string; blockId?: string; versionGroupKey?: string }) => void
  reorderViewerTabs?: (fromTabId: string, toIndex: number) => void
  setSplitRatio?: (branchId: string, ratio: number) => void
  openCtsTreeSplit?: (sourcePaneId: string, axis: SplitAxis, graphMode?: CtsTreeGraphMode) => void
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
    driveFocusBucket: DriveFocusBucket
    driveMinPct: number
    routingLayerId: number
    routingMinPct: number
    modLegendOpen: boolean
    ctsLegendOpen: boolean
    ptPanelOpen: boolean
    showPhysicalPins: boolean
    pinColorMode: PinColorMode
    netRouteEnabled: boolean
    snapEnabled: boolean
    snapUm: number
  } | null
  rulers: RulerItem[]
  densityMap: DensityMapMode
  colorBy: ColorBy
  moduleLayers: ModuleLayer[]
  selectedInst: string
  selectedModule: string
  cellKindFilter?: CellKindFilter
  paneViewMode?: SplitPaneViewMode
  ctsView: CtsViewState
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
  ahbSramList: AhbSramEntry[]
  datapaths: DatapathFlow[]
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

function resolveTargetPanes(host: FloorplanCommandHost, target?: PaneTarget): PaneCommandAccessor[] {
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

function getEffectiveMacrosForPane(host: FloorplanCommandHost, pane: PaneCommandAccessor): EffectiveMacroBox[] {
  if (!pane.scene) return []
  const ovMap = pane.isPrimary ? host.overrides : new Map<string, MacroOverride>()
  return evaluateSandboxState(pane.scene, ovMap).effectiveMacros
}

function macroBoundsOf(m: EffectiveMacroBox): [number, number, number, number] {
  const [ow, oh] = orientedSize(m.width, m.height, m.orient)
  return [m.llx, m.lly, m.llx + ow, m.lly + oh]
}

function resolveSpatialSideBbox(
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

function pointMatchesSpatialSide(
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

const SPATIAL_SIDE_KO_LABEL: Record<SpatialSide, string> = {
  left: '왼쪽',
  right: '오른쪽',
  top: '위쪽',
  bottom: '아래쪽',
  top_left: '좌상단',
  top_right: '우상단',
  bottom_left: '좌하단',
  bottom_right: '우하단',
}

interface MacroFilterCriteria {
  patterns?: string[]
  kind?: MacroHighlightKind
  side?: SpatialSide
  bbox?: [number, number, number, number]
  master?: string
  bistGroup?: string
  module?: string
}

function normalizePathPattern(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, '')
}

function macroMatchesPattern(m: EffectiveMacroBox, pattern: string, matcher: (v: string) => boolean): boolean {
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

function filterMacrosByCriteria(
  macros: EffectiveMacroBox[],
  dieBbox: [number, number, number, number] | null | undefined,
  criteria: MacroFilterCriteria,
): EffectiveMacroBox[] {
  let list = macros
  const kind = criteria.kind
  if (kind === 'sram') list = list.filter(m => m.kind === 'sram')
  else if (kind === 'ip') list = list.filter(m => m.kind === 'ip')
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

function findMatchingMacros(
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

function deduplicateAncestorPaths<T extends { path: string }>(items: T[]): T[] {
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

function findMatchingModulePaths(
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
  } else if (pane.scene?.module_regions?.length) {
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

function resolveRoutingLayerId(store: RoutingPackStore | null, spec?: string | number): number | null {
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

function resolveClockId(store: CtsPackStore | null, query?: string | null): number | null {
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

function parseEcoNumber(raw?: string | null): number | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase().replace(/번$/, '').replace(/[\s_-]+/g, '')
  const m = s.match(/^eco0*(\d+)$/)
  if (m) return Number(m[1])
  if (/^\d+$/.test(s)) return Number(s)
  return null
}

function normalizeStepQuery(raw: string): { norm: string; ecoNum: number | null; alias: string } {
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

function formatVersionLabel(v: FloorplanVersionSummary): string {
  const stage = (resolveVersionStage(v) || v.design_stage || v.step || '').trim()
  const eco = (v.eco_num || v.linked_eco_num || '').trim()
  if (stage) return stage.toUpperCase()
  if (eco) return /^eco/i.test(eco) ? eco.toUpperCase() : `ECO${eco}`
  return v.fp_ver || v.id
}

function scoreVersionMatch(v: FloorplanVersionSummary, rawQuery: string): number {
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

function resolveVersionByStepOrId(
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

  // Fallback: sibling_steps that might not be in host.versions (e.g. demo or synthetic payloads)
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

function buildInitialViewFromCompareSpec(spec: ComparePaneSpec): PaneInitialViewConfig | undefined {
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

function resolveComparePaneDbSource(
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
      return { ok: false, error: `프로젝트 '${spec.project}'을 찾지 못했습니다.` }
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
      return { ok: false, error: `블록 '${spec.block}'을 찾지 못했습니다.` }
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
        return { ok: false, error: `현재 블록에서 '${reqName}' 버전을 찾지 못했습니다.` }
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
      label: curHit?.label || host.detail?.fp_version?.fp_ver || '현재 DB',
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
    label: scopeLabel || '다른 DB',
  }
}

/* -------------------------------------------------------------------------- */
/* Multi-Tier Corner Macro Packing Solver (`sandbox.pack_grid`)               */
/* -------------------------------------------------------------------------- */

interface PackPlacement {
  inst_name: string
  llx: number
  lly: number
  ow: number
  oh: number
  orient: Orient
  halo_um: [number, number, number, number]
  tierIndex: number
}

interface PackGridResult {
  placements: PackPlacement[]
  tiersUsed: number
  preferredTiers: number
  maxTiers: number
  expandedFromPreferred: boolean
  fitsInDie: boolean
  overflowCount: number
  bbox: [number, number, number, number]
  avoidedObstacles: {
    macros: number
    blockages: number
    dieNotch: boolean
  }
}

interface PackObstacle {
  source: 'macro' | 'blockage'
  key: string
  bx0: number
  by0: number
  bx1: number
  by1: number
  hx0: number
  hy0: number
  hx1: number
  hy1: number
  isPoly: boolean
  poly?: [number, number][]
}

function computeMultiTierPacking(
  macros: EffectiveMacroBox[],
  scene: FloorplanScene,
  obstacles: EffectiveMacroBox[],
  opts: {
    corner: SandboxPackCorner
    flow?: SandboxPackFlow
    gapXUm: number
    gapYUm: number
    obstacleGapXUm: number
    obstacleGapYUm: number
    marginUm: number
    explicitMargin: boolean
    tiers: number
    maxTiers: number
    sortBy: 'width_desc' | 'height_desc' | 'area_desc' | 'name'
    respectHalo: boolean
  },
): PackGridResult {
  const [dx0, dy0, dx1, dy1] = scene.die_bbox
  const dieW = Math.max(1, dx1 - dx0)
  const dieH = Math.max(1, dy1 - dy0)
  const hasPolyDie = scene.die_polygon.length > 4

  const flow: SandboxPackFlow = opts.flow
    ?? (opts.corner === 'top' || opts.corner === 'bottom' ? 'row_first' : 'column_first')

  const xGrowDir: 1 | -1 =
    opts.corner === 'bottom_right' || opts.corner === 'top_right' || opts.corner === 'right' ? -1 : 1
  const yGrowDir: 1 | -1 =
    opts.corner === 'top_left' || opts.corner === 'top_right' || opts.corner === 'top' ? -1 : 1

  const items = macros.map(m => {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    const [hl, hb, hr, ht] = opts.respectHalo ? m.halo_um : [0, 0, 0, 0]
    return { m, ow, oh, hl, hb, hr, ht }
  })

  items.sort((a, b) => {
    if (opts.sortBy === 'name') {
      return a.m.inst_name.localeCompare(b.m.inst_name, undefined, { numeric: true })
    }
    if (opts.sortBy === 'width_desc') {
      const diff = b.ow - a.ow
      if (Math.abs(diff) > 0.01) return diff
    } else if (opts.sortBy === 'height_desc') {
      const diff = b.oh - a.oh
      if (Math.abs(diff) > 0.01) return diff
    } else {
      const diff = b.ow * b.oh - a.ow * a.oh
      if (Math.abs(diff) > 0.01) return diff
    }
    return a.m.inst_name.localeCompare(b.m.inst_name, undefined, { numeric: true })
  })

  const maxItemW = Math.max(...items.map(i => i.ow))
  const maxItemH = Math.max(...items.map(i => i.oh))
  const marginX = opts.explicitMargin
    ? opts.marginUm
    : Math.min(opts.marginUm, Math.max(0, (dieW - maxItemW) * 0.45))
  const marginY = opts.explicitMargin
    ? opts.marginUm
    : Math.min(opts.marginUm, Math.max(0, (dieH - maxItemH) * 0.45))

  const usableMinX = dx0 + marginX
  const usableMaxX = dx1 - marginX
  const usableMinY = dy0 + marginY
  const usableMaxY = dy1 - marginY

  // Build unified obstacle list: (1) non-moving / locked macros + halos/polygons, (2) hard placement blockages
  const obsList: PackObstacle[] = []
  for (const o of obstacles) {
    const [ow, oh] = orientedSize(o.width, o.height, o.orient)
    const [hl, hb, hr, ht] = opts.respectHalo ? o.halo_um : [0, 0, 0, 0]
    const isPoly = Boolean(o.polygon && o.polygon.length >= 3)
    const worldPoly = isPoly ? macroWorldPolygon(o) : undefined
    const haloPoly = isPoly && worldPoly
      ? (opts.respectHalo && (hl > 0 || hb > 0 || hr > 0 || ht > 0) ? offsetPolygonHalo(worldPoly, o.halo_um) : worldPoly)
      : undefined
    obsList.push({
      source: 'macro',
      key: `m:${o.inst_name}`,
      bx0: o.llx,
      by0: o.lly,
      bx1: o.llx + ow,
      by1: o.lly + oh,
      hx0: o.llx - hl,
      hy0: o.lly - hb,
      hx1: o.llx + ow + hr,
      hy1: o.lly + oh + ht,
      isPoly,
      poly: haloPoly,
    })
  }
  for (let rIdx = 0; rIdx < (scene.regions || []).length; rIdx++) {
    const reg = scene.regions[rIdx]
    if (reg.kind !== 'blockage' && reg.bound_type !== 'blockage') continue
    if (!reg.points || reg.points.length < 3) continue
    let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity
    for (const [px, py] of reg.points) {
      if (px < rx0) rx0 = px
      if (py < ry0) ry0 = py
      if (px > rx1) rx1 = px
      if (py > ry1) ry1 = py
    }
    if (rx1 - rx0 < 0.05 || ry1 - ry0 < 0.05) continue
    const isPoly = reg.points.length > 4
    obsList.push({
      source: 'blockage',
      key: `b:${reg.name || rIdx}`,
      bx0: rx0,
      by0: ry0,
      bx1: rx1,
      by1: ry1,
      hx0: rx0,
      hy0: ry0,
      hx1: rx1,
      hy1: ry1,
      isPoly,
      poly: isPoly ? reg.points : undefined,
    })
  }

  const diePolyXs = hasPolyDie ? Array.from(new Set(scene.die_polygon.map(p => p[0]))).sort((a, b) => a - b) : []
  const diePolyYs = hasPolyDie ? Array.from(new Set(scene.die_polygon.map(p => p[1]))).sort((a, b) => a - b) : []

  const isInsideDie = (llx: number, lly: number, ow: number, oh: number): boolean => {
    if (llx < usableMinX - 0.01 || llx + ow > usableMaxX + 0.01) return false
    if (lly < usableMinY - 0.01 || lly + oh > usableMaxY + 0.01) return false
    if (!hasPolyDie) return true
    const corners: [number, number][] = [
      [llx, lly],
      [llx + ow, lly],
      [llx + ow, lly + oh],
      [llx, lly + oh],
    ]
    return corners.every(([px, py]) => pointInPolygon(px, py, scene.die_polygon, true, 0.02))
  }

  interface ObstacleHit {
    ob: PackObstacle
    leftWall: number
    bottomWall: number
    rightWall: number
    topWall: number
  }

  const findOverlappingObstacle = (
    llx: number,
    lly: number,
    it: (typeof items)[number],
  ): ObstacleHit | null => {
    const cx0 = llx
    const cy0 = lly
    const cx1 = llx + it.ow
    const cy1 = lly + it.oh
    for (const ob of obsList) {
      // Combined clearance: satisfies BOTH halo non-overlap (DRC) AND obstacleGap channel spacing
      const leftWall = Math.min(ob.bx0 - opts.obstacleGapXUm, ob.hx0 - it.hr)
      const rightWall = Math.max(ob.bx1 + opts.obstacleGapXUm, ob.hx1 + it.hl)
      const bottomWall = Math.min(ob.by0 - opts.obstacleGapYUm, ob.hy0 - it.ht)
      const topWall = Math.max(ob.by1 + opts.obstacleGapYUm, ob.hy1 + it.hb)

      if (cx0 < rightWall - 0.01 && cx1 > leftWall + 0.01 && cy0 < topWall - 0.01 && cy1 > bottomWall + 0.01) {
        if (ob.isPoly && ob.poly) {
          const padL = Math.max(opts.obstacleGapXUm, it.hl)
          const padB = Math.max(opts.obstacleGapYUm, it.hb)
          const padR = Math.max(opts.obstacleGapXUm, it.hr)
          const padT = Math.max(opts.obstacleGapYUm, it.ht)
          const candPoly: [number, number][] = [
            [cx0 - padL, cy0 - padB],
            [cx1 + padR, cy0 - padB],
            [cx1 + padR, cy1 + padT],
            [cx0 - padL, cy1 + padT],
          ]
          if (!polygonsOverlap(candPoly, ob.poly, 0.01)) continue
        }
        return { ob, leftWall, bottomWall, rightWall, topWall }
      }
    }
    return null
  }

  const nextDiePolyCoord = (coords: number[], cur: number, dir: 1 | -1, pad: number): number | null => {
    if (!coords.length) return null
    if (dir === 1) {
      let best: number | null = null
      for (const v of coords) {
        for (const cand of [v, v + pad]) {
          if (cand > cur + 0.5 && (best === null || cand < best)) best = cand
        }
      }
      return best
    }
    let best: number | null = null
    for (const v of coords) {
      for (const cand of [v, v - pad]) {
        if (cand < cur - 0.5 && (best === null || cand > best)) best = cand
      }
    }
    return best
  }

  const preferredTiers = Math.max(1, Math.min(opts.tiers, items.length))
  const maxTiers = Math.max(preferredTiers, Math.min(opts.maxTiers, items.length))

  interface AttemptOutcome {
    placements: PackPlacement[]
    placedCount: number
    tiersUsed: number
    allFit: boolean
    avoidedMacroKeys: Set<string>
    avoidedBlockageKeys: Set<string>
    avoidedDieNotch: boolean
  }

  const runAttempt = (targetTiers: number, balanced: boolean): AttemptOutcome => {
    const placements: PackPlacement[] = []
    const avoidedMacroKeys = new Set<string>()
    const avoidedBlockageKeys = new Set<string>()
    let avoidedDieNotch = false
    let idx = 0
    let tierEdge = flow === 'column_first'
      ? (xGrowDir === 1 ? usableMinX : usableMaxX)
      : (yGrowDir === 1 ? usableMinY : usableMaxY)
    let tiersUsed = 0
    let emptyShifts = 0

    while (tiersUsed < targetTiers && idx < items.length && emptyShifts < 24) {
      const remainingItems = items.length - idx
      const remainingTiers = targetTiers - tiersUsed
      const maxInThisTier = balanced ? Math.ceil(remainingItems / remainingTiers) : remainingItems

      let primaryCursor = flow === 'column_first'
        ? (yGrowDir === 1 ? usableMinY : usableMaxY)
        : (xGrowDir === 1 ? usableMinX : usableMaxX)
      let prevPrimaryHaloTail = 0
      let hasPlacedInTier = false
      let tierMaxBodyPos = -Infinity
      let tierMinBodyPos = Infinity
      let tierMaxHaloPos = -Infinity
      let tierMinHaloPos = Infinity
      let placedInTier = 0

      const blockingHitsInStrip: ObstacleHit[] = []
      let hadNotchInStrip = false

      while (idx < items.length && placedInTier < maxInThisTier) {
        const it = items[idx]
        let placed = false

        // Advance primaryCursor past prior halo + gap when placing subsequent items in same tier
        let candidatePrimary = primaryCursor
        if (hasPlacedInTier) {
          if (flow === 'column_first') {
            if (yGrowDir === 1) {
              const haloStep = prevPrimaryHaloTail + it.hb
              candidatePrimary = primaryCursor + Math.max(opts.gapYUm, haloStep)
            } else {
              const haloStep = prevPrimaryHaloTail + it.ht
              candidatePrimary = primaryCursor - Math.max(opts.gapYUm, haloStep)
            }
          } else {
            if (xGrowDir === 1) {
              const haloStep = prevPrimaryHaloTail + it.hl
              candidatePrimary = primaryCursor + Math.max(opts.gapXUm, haloStep)
            } else {
              const haloStep = prevPrimaryHaloTail + it.hr
              candidatePrimary = primaryCursor - Math.max(opts.gapXUm, haloStep)
            }
          }
        }

        // Try up to 64 obstacle / polygon notch skips along primary axis
        for (let guard = 0; guard < 64; guard++) {
          const llx = flow === 'column_first'
            ? (xGrowDir === 1 ? tierEdge : tierEdge - it.ow)
            : (xGrowDir === 1 ? candidatePrimary : candidatePrimary - it.ow)
          const lly = flow === 'column_first'
            ? (yGrowDir === 1 ? candidatePrimary : candidatePrimary - it.oh)
            : (yGrowDir === 1 ? tierEdge : tierEdge - it.oh)

          // Primary or secondary outer die-bbox overflow -> end this strip
          if (flow === 'column_first') {
            if (yGrowDir === 1 && lly + it.oh > usableMaxY + 0.01) break
            if (yGrowDir === -1 && lly < usableMinY - 0.01) break
            if (xGrowDir === 1 && llx + it.ow > usableMaxX + 0.01) break
            if (xGrowDir === -1 && llx < usableMinX - 0.01) break
          } else {
            if (xGrowDir === 1 && llx + it.ow > usableMaxX + 0.01) break
            if (xGrowDir === -1 && llx < usableMinX - 0.01) break
            if (yGrowDir === 1 && lly + it.oh > usableMaxY + 0.01) break
            if (yGrowDir === -1 && lly < usableMinY - 0.01) break
          }

          const hit = findOverlappingObstacle(llx, lly, it)
          if (hit) {
            blockingHitsInStrip.push(hit)
            if (hit.ob.source === 'blockage') avoidedBlockageKeys.add(hit.ob.key)
            else avoidedMacroKeys.add(hit.ob.key)

            if (flow === 'column_first') {
              const stepFallback = Math.max(10, Math.min(it.ow, it.oh) * 0.2)
              if (yGrowDir === 1) {
                const targetY = hit.ob.isPoly
                  ? Math.min(hit.topWall, candidatePrimary + stepFallback)
                  : hit.topWall
                candidatePrimary = Math.max(candidatePrimary + 0.5, targetY)
              } else {
                const targetY = hit.ob.isPoly
                  ? Math.max(hit.bottomWall, candidatePrimary - stepFallback)
                  : hit.bottomWall
                candidatePrimary = Math.min(candidatePrimary - 0.5, targetY)
              }
            } else {
              const stepFallback = Math.max(10, Math.min(it.ow, it.oh) * 0.2)
              if (xGrowDir === 1) {
                const targetX = hit.ob.isPoly
                  ? Math.min(hit.rightWall, candidatePrimary + stepFallback)
                  : hit.rightWall
                candidatePrimary = Math.max(candidatePrimary + 0.5, targetX)
              } else {
                const targetX = hit.ob.isPoly
                  ? Math.max(hit.leftWall, candidatePrimary - stepFallback)
                  : hit.leftWall
                candidatePrimary = Math.min(candidatePrimary - 0.5, targetX)
              }
            }
            continue
          }

          if (!isInsideDie(llx, lly, it.ow, it.oh)) {
            avoidedDieNotch = true
            hadNotchInStrip = true
            const stepFallback = Math.max(10, Math.min(it.ow, it.oh) * 0.25)
            if (flow === 'column_first') {
              const polyNext = nextDiePolyCoord(diePolyYs, candidatePrimary, yGrowDir, marginY)
              candidatePrimary = polyNext !== null ? polyNext : (candidatePrimary + yGrowDir * stepFallback)
            } else {
              const polyNext = nextDiePolyCoord(diePolyXs, candidatePrimary, xGrowDir, marginX)
              candidatePrimary = polyNext !== null ? polyNext : (candidatePrimary + xGrowDir * stepFallback)
            }
            continue
          }

          placements.push({
            inst_name: it.m.inst_name,
            llx,
            lly,
            ow: it.ow,
            oh: it.oh,
            orient: it.m.orient,
            halo_um: it.m.halo_um,
            tierIndex: tiersUsed,
          })

          if (flow === 'column_first') {
            primaryCursor = yGrowDir === 1 ? lly + it.oh : lly
            prevPrimaryHaloTail = yGrowDir === 1 ? it.ht : it.hb
            tierMaxBodyPos = Math.max(tierMaxBodyPos, llx + it.ow)
            tierMinBodyPos = Math.min(tierMinBodyPos, llx)
            tierMaxHaloPos = Math.max(tierMaxHaloPos, llx + it.ow + it.hr)
            tierMinHaloPos = Math.min(tierMinHaloPos, llx - it.hl)
          } else {
            primaryCursor = xGrowDir === 1 ? llx + it.ow : llx
            prevPrimaryHaloTail = xGrowDir === 1 ? it.hr : it.hl
            tierMaxBodyPos = Math.max(tierMaxBodyPos, lly + it.oh)
            tierMinBodyPos = Math.min(tierMinBodyPos, lly)
            tierMaxHaloPos = Math.max(tierMaxHaloPos, lly + it.oh + it.ht)
            tierMinHaloPos = Math.min(tierMinHaloPos, lly - it.hb)
          }

          hasPlacedInTier = true
          placedInTier++
          idx++
          placed = true
          break
        }

        if (!placed) break
      }

      if (hasPlacedInTier) {
        tiersUsed++
        emptyShifts = 0
        // Advance secondary tier edge for next tier
        const nextRemaining = items.slice(idx)
        if (flow === 'column_first') {
          if (xGrowDir === 1) {
            const maxNextHl = nextRemaining.length ? Math.max(...nextRemaining.map(r => r.hl)) : 0
            tierEdge = Math.max(tierMaxBodyPos + opts.gapXUm, tierMaxHaloPos + maxNextHl)
          } else {
            const maxNextHr = nextRemaining.length ? Math.max(...nextRemaining.map(r => r.hr)) : 0
            tierEdge = Math.min(tierMinBodyPos - opts.gapXUm, tierMinHaloPos - maxNextHr)
          }
        } else {
          if (yGrowDir === 1) {
            const maxNextHb = nextRemaining.length ? Math.max(...nextRemaining.map(r => r.hb)) : 0
            tierEdge = Math.max(tierMaxBodyPos + opts.gapYUm, tierMaxHaloPos + maxNextHb)
          } else {
            const maxNextHt = nextRemaining.length ? Math.max(...nextRemaining.map(r => r.ht)) : 0
            tierEdge = Math.min(tierMinBodyPos - opts.gapYUm, tierMinHaloPos - maxNextHt)
          }
        }
      } else {
        // Entire strip was blocked by obstacle(s) or die polygon notch: auto-shift tierEdge inward without burning a tier!
        emptyShifts++
        const nextIt = items[idx]
        const secDir = flow === 'column_first' ? xGrowDir : yGrowDir
        const candidates: number[] = []

        for (const h of blockingHitsInStrip) {
          const jump = flow === 'column_first'
            ? (xGrowDir === 1 ? h.rightWall : h.leftWall)
            : (yGrowDir === 1 ? h.topWall : h.bottomWall)
          if (secDir === 1 ? jump > tierEdge + 0.5 : jump < tierEdge - 0.5) {
            candidates.push(jump)
          }
        }
        if (hadNotchInStrip && hasPolyDie) {
          const polyJump = flow === 'column_first'
            ? nextDiePolyCoord(diePolyXs, tierEdge, xGrowDir, marginX)
            : nextDiePolyCoord(diePolyYs, tierEdge, yGrowDir, marginY)
          if (polyJump !== null) candidates.push(polyJump)
        }

        if (candidates.length > 0) {
          tierEdge = secDir === 1 ? Math.min(...candidates) : Math.max(...candidates)
        } else {
          const fallbackStep = Math.max(15, (flow === 'column_first' ? nextIt.ow : nextIt.oh) * 0.5)
          tierEdge += secDir * fallbackStep
        }

        if (flow === 'column_first') {
          if (xGrowDir === 1 && tierEdge + nextIt.ow > usableMaxX + 0.01) break
          if (xGrowDir === -1 && tierEdge - nextIt.ow < usableMinX - 0.01) break
        } else {
          if (yGrowDir === 1 && tierEdge + nextIt.oh > usableMaxY + 0.01) break
          if (yGrowDir === -1 && tierEdge - nextIt.oh < usableMinY - 0.01) break
        }
      }
    }

    return {
      placements,
      placedCount: placements.length,
      tiersUsed,
      allFit: placements.length === items.length,
      avoidedMacroKeys,
      avoidedBlockageKeys,
      avoidedDieNotch,
    }
  }

  // Try preferredTiers first (balanced -> greedy), then expand up to maxTiers if overflow
  let chosen: AttemptOutcome | null = null
  for (let t = preferredTiers; t <= maxTiers; t++) {
    const bal = runAttempt(t, true)
    if (bal.allFit) {
      chosen = bal
      break
    }
    const greedy = runAttempt(t, false)
    if (greedy.allFit) {
      chosen = greedy
      break
    }
    if (!chosen || greedy.placedCount > chosen.placedCount) {
      chosen = greedy
    }
  }

  const finalPlacements = chosen ? [...chosen.placements] : []
  const placedNames = new Set(finalPlacements.map(p => p.inst_name))
  const unplaced = items.filter(it => !placedNames.has(it.m.inst_name))
  const overflowCount = unplaced.length

  // Place any overflow macros cleanly beyond the last tier (no overlap, clearly flagged as out-of-die)
  if (unplaced.length > 0) {
    const baseSecondary = flow === 'column_first'
      ? (xGrowDir === 1
        ? (finalPlacements.length ? Math.max(...finalPlacements.map(p => p.llx + p.ow)) + opts.gapXUm : usableMinX)
        : (finalPlacements.length ? Math.min(...finalPlacements.map(p => p.llx)) - opts.gapXUm : usableMaxX))
      : (yGrowDir === 1
        ? (finalPlacements.length ? Math.max(...finalPlacements.map(p => p.lly + p.oh)) + opts.gapYUm : usableMinY)
        : (finalPlacements.length ? Math.min(...finalPlacements.map(p => p.lly)) - opts.gapYUm : usableMaxY))
    let primCursor = flow === 'column_first'
      ? (yGrowDir === 1 ? usableMinY : usableMaxY)
      : (xGrowDir === 1 ? usableMinX : usableMaxX)
    for (const it of unplaced) {
      const llx = flow === 'column_first'
        ? (xGrowDir === 1 ? baseSecondary : baseSecondary - it.ow)
        : (xGrowDir === 1 ? primCursor : primCursor - it.ow)
      const lly = flow === 'column_first'
        ? (yGrowDir === 1 ? primCursor : primCursor - it.oh)
        : (yGrowDir === 1 ? baseSecondary : baseSecondary - it.oh)
      finalPlacements.push({
        inst_name: it.m.inst_name,
        llx,
        lly,
        ow: it.ow,
        oh: it.oh,
        orient: it.m.orient,
        halo_um: it.m.halo_um,
        tierIndex: Math.max(0, maxTiers - 1),
      })
      if (flow === 'column_first') {
        primCursor += yGrowDir * (it.oh + Math.max(opts.gapYUm, it.ht + it.hb))
      } else {
        primCursor += xGrowDir * (it.ow + Math.max(opts.gapXUm, it.hr + it.hl))
      }
    }
  }

  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
  for (const p of finalPlacements) {
    if (p.llx < bx0) bx0 = p.llx
    if (p.lly < by0) by0 = p.lly
    if (p.llx + p.ow > bx1) bx1 = p.llx + p.ow
    if (p.lly + p.oh > by1) by1 = p.lly + p.oh
  }
  const bbox: [number, number, number, number] = Number.isFinite(bx0) ? [bx0, by0, bx1, by1] : scene.die_bbox
  const tiersUsed = chosen ? Math.max(1, chosen.tiersUsed) : 1

  return {
    placements: finalPlacements,
    tiersUsed,
    preferredTiers,
    maxTiers,
    expandedFromPreferred: tiersUsed > preferredTiers,
    fitsInDie: overflowCount === 0 && Boolean(chosen?.allFit),
    overflowCount,
    bbox,
    avoidedObstacles: {
      macros: chosen ? chosen.avoidedMacroKeys.size : 0,
      blockages: chosen ? chosen.avoidedBlockageKeys.size : 0,
      dieNotch: Boolean(chosen?.avoidedDieNotch),
    },
  }
}

function resolveRulerPoint(
  spec: RulerEndpointSpec,
  macros: EffectiveMacroBox[],
): { x: number; y: number; label: string } | null {
  if ('x' in spec && 'y' in spec) {
    return { x: spec.x, y: spec.y, label: `(${Math.round(spec.x)}, ${Math.round(spec.y)})` }
  }
  const hit = findMatchingMacros(macros, spec.macro)[0]
  if (!hit) return null
  const [x0, y0, x1, y1] = macroBoundsOf(hit)
  return { x: (x0 + x1) * 0.5, y: (y0 + y1) * 0.5, label: hit.inst_name }
}

/* -------------------------------------------------------------------------- */
/* Spatial Hotspot Peak Finder (Grid Non-Max Suppression)                     */
/* -------------------------------------------------------------------------- */

export interface HotspotRegion {
  rank: number
  peakPct: number
  meanPct: number
  binCount: number
  bbox: [number, number, number, number]
  center: [number, number]
  layerName?: string
}

function findGridHotspots(
  valuesPct: Float32Array | Uint8Array,
  cols: number,
  rows: number,
  dieBbox: [number, number, number, number],
  opts: { thresholdPct: number; topN: number; layerName?: string },
): HotspotRegion[] {
  const [dx0, dy0, dx1, dy1] = dieBbox
  const dw = Math.max(1, dx1 - dx0)
  const dh = Math.max(1, dy1 - dy0)
  const binW = dw / cols
  const binH = dh / rows

  // Collect candidate bins above threshold (or top bins if nothing crosses threshold)
  const candidates: { gx: number; gy: number; val: number }[] = []
  let maxVal = -Infinity
  for (let gy = 0; gy < rows; gy++) {
    const rowOff = gy * cols
    for (let gx = 0; gx < cols; gx++) {
      const val = valuesPct[rowOff + gx]
      if (val > maxVal) maxVal = val
      if (val >= opts.thresholdPct) {
        candidates.push({ gx, gy, val })
      }
    }
  }

  // Fallback: if nothing exceeded threshold, relax to 75% of maxVal (if > 0)
  if (!candidates.length && maxVal > 0) {
    const relaxed = maxVal * 0.75
    for (let gy = 0; gy < rows; gy++) {
      const rowOff = gy * cols
      for (let gx = 0; gx < cols; gx++) {
        const val = valuesPct[rowOff + gx]
        if (val >= relaxed) candidates.push({ gx, gy, val })
      }
    }
  }

  candidates.sort((a, b) => b.val - a.val)

  // Non-maximum suppression radius (~6% of grid size, minimum 2 bins)
  const radius = Math.max(2, Math.round(Math.min(cols, rows) * 0.06))
  const claimed = new Uint8Array(cols * rows)
  const regions: HotspotRegion[] = []

  for (const cand of candidates) {
    if (regions.length >= opts.topN) break
    if (claimed[cand.gy * cols + cand.gx]) continue

    let minGx = cand.gx
    let maxGx = cand.gx
    let minGy = cand.gy
    let maxGy = cand.gy
    let sum = 0
    let count = 0
    const localCut = Math.max(opts.thresholdPct * 0.85, cand.val * 0.72)

    const yLo = Math.max(0, cand.gy - radius)
    const yHi = Math.min(rows - 1, cand.gy + radius)
    const xLo = Math.max(0, cand.gx - radius)
    const xHi = Math.min(cols - 1, cand.gx + radius)

    for (let gy = yLo; gy <= yHi; gy++) {
      for (let gx = xLo; gx <= xHi; gx++) {
        const idx = gy * cols + gx
        claimed[idx] = 1
        const v = valuesPct[idx]
        if (v >= localCut) {
          if (gx < minGx) minGx = gx
          if (gx > maxGx) maxGx = gx
          if (gy < minGy) minGy = gy
          if (gy > maxGy) maxGy = gy
          sum += v
          count += 1
        }
      }
    }

    const bx0 = Number((dx0 + minGx * binW).toFixed(2))
    const by0 = Number((dy0 + minGy * binH).toFixed(2))
    const bx1 = Number((dx0 + (maxGx + 1) * binW).toFixed(2))
    const by1 = Number((dy0 + (maxGy + 1) * binH).toFixed(2))
    regions.push({
      rank: regions.length + 1,
      peakPct: Number(cand.val.toFixed(1)),
      meanPct: Number((count > 0 ? sum / count : cand.val).toFixed(1)),
      binCount: Math.max(1, count),
      bbox: [bx0, by0, bx1, by1],
      center: [Number(((bx0 + bx1) * 0.5).toFixed(2)), Number(((by0 + by1) * 0.5).toFixed(2))],
      ...(opts.layerName ? { layerName: opts.layerName } : {}),
    })
  }

  return regions
}

/* -------------------------------------------------------------------------- */
/* Compact Context Digest (Phase 2 LLM Input Contract, ~3–8 KB)               */
/* -------------------------------------------------------------------------- */

export function buildFloorplanContextDigest(host: FloorplanCommandHost): Record<string, unknown> {
  const focusedPane = host.panes.find(p => p.paneId === host.focusedPaneId) || host.panes[0] || null
  const primaryPane = host.panes.find(p => p.isPrimary) || focusedPane
  const sc = focusedPane?.scene || null
  const viewState = focusedPane?.canvasHandle?.getViewState() || null
  const auxState = focusedPane?.canvasHandle?.getCanvasAuxState() || null

  const macroKindCounts: Record<string, number> = {}
  const macroMasterCounts = new Map<string, { master: string; kind: string; count: number }>()
  const macroPrefixCounts = new Map<string, number>()
  if (sc) {
    for (const m of sc.macros) {
      macroKindCounts[m.kind] = (macroKindCounts[m.kind] || 0) + 1
      const mEntry = macroMasterCounts.get(m.master)
      if (mEntry) mEntry.count += 1
      else macroMasterCounts.set(m.master, { master: m.master, kind: m.kind, count: 1 })
      const slash = m.inst_name.lastIndexOf('/')
      const pref = m.hier_prefix || (slash > 0 ? m.inst_name.slice(0, slash) : '')
      if (pref) macroPrefixCounts.set(pref, (macroPrefixCounts.get(pref) || 0) + 1)
    }
  }
  const macroMastersSummary = Array.from(macroMasterCounts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
  const macroPrefixesSummary = Array.from(macroPrefixCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([prefix, count]) => ({ prefix, count }))

  const topModules = focusedPane?.cellPackStore
    ? focusedPane.cellPackStore.treeRoots
        .slice(0, 24)
        .map(r => ({
          path: r.node.path,
          cells: r.subtreeCellCount,
          area_um2: Number(r.subtreeAreaUm2.toFixed(1)),
        }))
    : (sc?.module_regions || []).slice(0, 24).map(mr => ({
        path: mr.hier_path,
        cells: mr.cell_count,
        area_um2: Number(mr.area_um2.toFixed(1)),
      }))

  const ctsClocks = focusedPane?.ctsPackStore
    ? focusedPane.ctsPackStore.index.clocks.slice(0, 20).map(c => ({
        id: c.id,
        name: c.name,
        sinks: c.sink_count,
        max_depth: c.max_depth,
        skew_ps: c.global_skew_ps,
        oob: c.out_of_bound_sinks,
      }))
    : []

  const routingLayers = focusedPane?.routingPackStore
    ? focusedPane.routingPackStore.index.layers.map(l => ({
        id: l.id,
        name: l.name,
        kind: l.kind,
        peak_pct: l.peak_pct,
        overflow_bins: l.overflow_bins,
      }))
    : []

  return {
    schema: FLOORPLAN_COMMAND_SCHEMA_VERSION,
    scope: {
      project: host.projectName,
      block: host.blockName,
      scope_kind: sc?.scope_kind || (host.isTop ? 'top' : 'subblock'),
      design_name: sc?.design_name || '',
      fp_ver: host.detail?.fp_version?.fp_ver || sc?.fp_ver || '',
      design_stage: host.detail?.fp_version?.design_stage || sc?.design_stage || null,
      die_bbox: sc?.die_bbox || null,
      die_center: sc?.die_bbox
        ? [
            Number(((sc.die_bbox[0] + sc.die_bbox[2]) * 0.5).toFixed(1)),
            Number(((sc.die_bbox[1] + sc.die_bbox[3]) * 0.5).toFixed(1)),
          ]
        : null,
      can_write: host.canWrite,
      compare_fp_id: host.compareFpId || null,
    },
    available_data: {
      has_cell_pack: Boolean(focusedPane?.cellPackStore),
      has_cell_name_pack: Boolean(focusedPane?.cellNamePackStore),
      has_pin_pack: Boolean(focusedPane?.pinPackStore),
      has_net_route_pack: Boolean(focusedPane?.hasNetRoutePack),
      has_cts_pack: Boolean(focusedPane?.ctsPackStore),
      has_routing_pack: Boolean(focusedPane?.hasRoutingPack || focusedPane?.routingPackStore),
      has_vt_data: Boolean(auxState?.hasVtData),
      has_drive_data: Boolean(auxState?.hasDriveData),
      has_metrics: Boolean(focusedPane?.metrics),
      has_compare_scene: Boolean(host.detail?.compare_scene),
      macro_count: sc?.macros.length || 0,
      macro_kinds: macroKindCounts,
      cell_counts: (() => {
        const macroCnt = sc?.macros.length || 0
        const nameTotals = focusedPane?.cellNamePackStore?.index.totals
        const packTotals = focusedPane?.cellPackStore?.index.totals
        const ffCnt = nameTotals?.ff_count ?? packTotals?.ff_count ?? 0
        const latCnt = nameTotals?.lat_count ?? packTotals?.lat_count ?? 0
        const stdTotal = nameTotals?.cell_count ?? packTotals?.cell_count ?? 0
        const normalCnt = nameTotals?.std_count ?? Math.max(0, stdTotal - ffCnt - latCnt)
        return { macro: macroCnt, ff: ffCnt, lat: latCnt, normal: normalCnt, total: macroCnt + stdTotal }
      })(),
      pin_count: sc?.pins.length || 0,
      bist_groups: (sc?.bist_summary || []).slice(0, 20).map(b => ({ group: b.bist_group, count: b.member_count })),
      pt_path_count: auxState?.ptPathCount ?? 0,
    },
    workspace: {
      is_fullscreen: host.isFullscreen,
      is_split: host.isSplit,
      camera_sync: host.cameraSync,
      focused_pane_id: host.focusedPaneId,
      tool: host.tool,
      panes: host.panes.map(p => ({
        pane_id: p.paneId,
        pane_number: p.paneNumber,
        is_primary: p.isPrimary,
        context: p.contextText,
        density_map: p.activeDensityMap,
        cts_enabled: p.ctsView.enabled,
        view_mode: p.paneViewMode || 'layout',
      })),
      split_dividers: host.splitDividers || [],
      show_step_progression: Boolean(host.showStepProgression),
      inspector_width: host.inspectorWidthOverride || 'auto',
      top_review_mode: host.topReviewMode || 'planner',
      available_uploads_count: host.availableUploads?.length || 0,
      tabs: host.tabs,
      sibling_steps: (host.detail?.sibling_steps || []).map(s => ({
        fp_id: s.id,
        step: s.step || s.fp_ver,
        peak_density: s.step_kpi?.density_peak_pct ?? null,
        worst_skew_ps: s.step_kpi?.cts_worst_skew_ps ?? null,
      })),
      all_versions: host.versions.slice(0, 30).map(v => ({
        fp_id: v.id,
        fp_ver: v.fp_ver,
        step: resolveVersionStage(v) || v.design_stage || v.step || null,
        eco_num: v.eco_num || v.linked_eco_num || null,
        net_ver: v.net_ver || v.linked_net_ver || null,
        revision: v.revision || v.linked_revision || null,
        active: v.id === host.selectedFpId,
      })),
      catalog_projects: host.projects.slice(0, 20).map(p => ({
        id: p.id,
        name: p.name,
        blocks: p.blocks.slice(0, 20).map(b => ({ id: b.id, name: b.name })),
      })),
      viewer_presets: host.viewerPresets.slice(0, 20).map(p => ({ id: p.id, name: p.name, kind: p.preset_kind })),
    },
    active_view: {
      camera: viewState ? { zoom: viewState.zoom, panX: viewState.panX, panY: viewState.panY } : null,
      layers: viewState?.layers || null,
      density_map: focusedPane?.activeDensityMap || 'off',
      density_delta_on: host.densityDeltaOn,
      vt_min_lvt_pct: auxState?.vtMinLvtPct ?? 0,
      vt_split_llp: auxState?.vtSplitLlp ?? false,
      vt_focus_class: auxState?.vtFocusClass ?? 'all',
      vt_filter_mode: auxState?.vtFilterMode ?? 'all',
      target_lvt_pct: auxState?.targetLvtPct ?? null,
      drive_focus_bucket: auxState?.driveFocusBucket ?? 'all',
      drive_min_pct: auxState?.driveMinPct ?? 0,
      routing_layer_id: auxState?.routingLayerId ?? 0,
      routing_min_pct: auxState?.routingMinPct ?? 0,
      show_physical_pins: auxState?.showPhysicalPins ?? true,
      pin_color_mode: auxState?.pinColorMode ?? 'layer',
      net_routes: {
        enabled: auxState?.netRouteEnabled ?? false,
        mode: auxState?.netRouteMode ?? 'viewport',
        show_vias: auxState?.netRouteShowVias ?? true,
        opacity: auxState?.netRouteOpacity ?? 0.85,
        search_query: auxState?.netRouteSearchQuery ?? '',
        matched_pins: auxState?.netRouteMatchedPinCount ?? 0,
      },
      cell_kind_filter: focusedPane?.cellKindFilter ?? 'all',
      cell_select_mode: auxState?.cellSelectMode ?? false,
      selected_cells_count: auxState?.selectedCellsCount ?? 0,
      painted_cells_count: auxState?.paintedCellsCount ?? 0,
      snap_enabled: auxState?.snapEnabled ?? true,
      snap_um: auxState?.snapUm ?? 5,
      color_by: focusedPane?.colorBy || 'kind',
      selected_inst: focusedPane?.selectedInst || '',
      selected_module: focusedPane?.selectedModule || '',
      selected_bist_group: host.selectedBistGroup,
      selected_macro_count: host.selectedSet.size,
      module_layers: (focusedPane?.moduleLayers || []).slice(0, 20).map(l => ({
        path: l.path,
        group: l.groupName || null,
      })),
      cts: focusedPane?.ctsView || DEFAULT_CTS_VIEW_STATE,
      inspector_tab: focusedPane?.inspectorTab || 'layout',
      cts_panel_tab: focusedPane?.ctsPanelTab || 'overview',
      ruler_count: auxState?.rulerCount ?? 0,
    },
    entities: {
      top_modules: topModules,
      macro_masters: macroMastersSummary,
      macro_prefixes: macroPrefixesSummary,
      cts_clocks: ctsClocks,
      routing_layers: routingLayers,
      user_bounds: host.userBounds.slice(0, 20).map(b => {
        const an = host.boundAnalyses.get(b.id)
        return {
          id: b.id,
          name: b.name,
          type: b.bound_type,
          ff_only: Boolean(b.ff_only),
          inside_pct: an?.insidePct ?? null,
          outside_cells: an?.estimatedOutsideCells ?? 0,
        }
      }),
      checklist: (host.checklistItems.length
        ? host.checklistItems.map(item => {
            const vRow = host.checklistVerdicts.find(v => v.item_id === item.id)
            return {
              step: item.number,
              item_id: item.id,
              title: item.title,
              verdict: vRow?.verdict || 'PENDING',
              views: item.views.map((vw, vi) => ({
                index: vi + 1,
                id: vw.id,
                caption: vw.caption,
                density_map: vw.densityMap,
                cts_enabled: vw.ctsEnabled,
                module_count: vw.moduleCount,
              })),
            }
          })
        : host.checklistVerdicts.map((v, idx) => ({
            step: idx + 1,
            item_id: v.item_id,
            title: v.title,
            verdict: v.verdict,
            views: [],
          }))),
      active_checklist_view: host.activeChecklistView
        ? {
            item_id: host.activeChecklistView.itemId,
            item_number: host.activeChecklistView.itemNumber,
            item_title: host.activeChecklistView.itemTitle,
            view_id: host.activeChecklistView.viewId,
            caption: host.checklistItems
              .find(i => i.id === host.activeChecklistView?.itemId)
              ?.views.find(v => v.id === host.activeChecklistView?.viewId)?.caption
              || host.activeChecklistView.itemTitle,
          }
        : null,
      custom_views: host.customViews.slice(0, 16).map((cv, idx) => ({
        index: idx + 1,
        id: cv.id,
        caption: cv.caption,
        active: cv.id === host.activeCustomViewId,
        density_map: normalizeDensityMapMode(cv.densityMap),
        cts_enabled: Boolean(cv.cts?.enabled),
        module_count: cv.moduleLayers?.length || 0,
      })),
      override_count: primaryPane?.isPrimary ? host.overrides.size : 0,
      review_pin_count: host.reviewPins.length,
      blockage_count: resolveEffectiveBlockages(primaryPane?.scene?.regions, host.userBlockages).active.length,
      ahb_sram_count: host.ahbSramList?.length || 0,
      datapath_count: host.datapaths?.length || 0,
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Local Read-Only Query Runner                                               */
/* -------------------------------------------------------------------------- */

export function runFloorplanQuery(host: FloorplanCommandHost, query: FloorplanQuery): QueryResultEntry {
  switch (query.type) {
    case 'get_cells':
      return runGetCellsSyncFallback(host, query)

    case 'get_nets':
      return runGetNetsSyncFallback(host, query)

    case 'get_pins':
      return runGetPinsSyncFallback(host, query)

    case 'query.context': {
      const digest = buildFloorplanContextDigest(host)
      const bytes = new TextEncoder().encode(JSON.stringify(digest)).length
      return {
        queryType: query.type,
        title: '현재 Floorplan 컨텍스트 다이제스트',
        summary: `직렬화 크기 ${(bytes / 1024).toFixed(1)} KB (${bytes.toLocaleString()} B) — Phase 2 OA AI 플래너 입력 페이로드`,
        rows: [
          {
            project: host.projectName,
            block: host.blockName,
            step: host.detail?.fp_version?.design_stage || host.detail?.fp_version?.fp_ver || '-',
            panes: host.panes.length,
            bytes,
          },
        ],
        rawData: digest,
      }
    }

    case 'query.macros': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      if (!pane?.scene) {
        return { queryType: query.type, title: 'Hard Macro 조회', summary: '로드된 도면이 없습니다.', rows: [] }
      }
      const limit = query.limit ?? 15
      let macros = getEffectiveMacrosForPane(host, pane)
      if (query.pattern) {
        const m = compileWildcardMatcher(query.pattern)
        macros = macros.filter(x => m(x.inst_name) || m(x.master))
      }
      if (query.master) {
        const m = compileWildcardMatcher(query.master)
        macros = macros.filter(x => m(x.master))
      }
      if (query.kind) {
        const k = query.kind.toLowerCase()
        macros = macros.filter(x => x.kind.toLowerCase() === k)
      }
      if (query.bistGroup) {
        const b = compileWildcardMatcher(query.bistGroup)
        macros = macros.filter(x => Boolean(x.bist_group) && b(x.bist_group!))
      }
      if (query.side && pane.scene.die_bbox) {
        macros = macros.filter(x => {
          const b = macroBoundsOf(x)
          return pointMatchesSpatialSide((b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5, pane.scene!.die_bbox, query.side!)
        })
      }
      if (query.bbox) {
        const box = query.bbox
        const byCenter = macros.filter(x => {
          const b = macroBoundsOf(x)
          return pointInBbox((b[0] + b[2]) * 0.5, (b[1] + b[3]) * 0.5, box)
        })
        macros = byCenter.length > 0 ? byCenter : macros.filter(x => bboxIntersects(macroBoundsOf(x), box))
      }
      if (query.sortBy === 'name') {
        macros.sort((a, b) => a.inst_name.localeCompare(b.inst_name))
      } else {
        macros.sort((a, b) => b.width * b.height - a.width * a.height)
      }
      const sliced = macros.slice(0, limit)
      return {
        queryType: query.type,
        title: `Hard Macro 조회 (${macros.length}건 중 상위 ${sliced.length}건)`,
        summary: `총 ${macros.length}개 매크로 일치`,
        rows: sliced.map(m => {
          const bbox = macroBoundsOf(m)
          return {
            inst_name: m.inst_name,
            master: m.master,
            kind: m.kind,
            orient: m.orient,
            area_um2: Math.round(m.width * m.height),
            bist_group: m.bist_group || '-',
            bbox: bbox.map(v => Number(v.toFixed(1))),
          }
        }),
        focusTargets: sliced.slice(0, 8).map(m => ({
          label: m.inst_name,
          bbox: macroBoundsOf(m),
          paneId: pane.paneId,
        })),
      }
    }

    case 'query.modules': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      if (!pane?.scene) {
        return { queryType: query.type, title: '모듈 계층 조회', summary: '로드된 도면이 없습니다.', rows: [] }
      }
      const limit = query.limit ?? 15
      const pat = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const parentPrefix = query.parentPath ? `${query.parentPath.replace(/\/+$/, '')}/` : ''

      interface ModRow {
        path: string
        depth: number
        cells: number
        area_um2: number
        bbox?: [number, number, number, number]
      }
      const items: ModRow[] = []

      if (pane.cellPackStore) {
        for (const [path, entry] of pane.cellPackStore.treeByPath.entries()) {
          if (query.maxDepth !== undefined && entry.node.depth > query.maxDepth) continue
          if (parentPrefix && !path.startsWith(parentPrefix)) continue
          if (pat && !pat(path) && !pat(entry.node.name)) continue
          items.push({
            path,
            depth: entry.node.depth,
            cells: entry.subtreeCellCount,
            area_um2: Number(entry.subtreeAreaUm2.toFixed(1)),
            bbox: pane.cellPackStore.anchorForPath(path)?.bbox,
          })
        }
      } else {
        for (const mr of pane.scene.module_regions || []) {
          const depth = mr.hier_path.split('/').filter(Boolean).length
          if (query.maxDepth !== undefined && depth > query.maxDepth) continue
          if (parentPrefix && !mr.hier_path.startsWith(parentPrefix)) continue
          if (pat && !pat(mr.hier_path)) continue
          items.push({
            path: mr.hier_path,
            depth,
            cells: mr.cell_count,
            area_um2: Number(mr.area_um2.toFixed(1)),
            bbox: [mr.p10_x, mr.p10_y, mr.p90_x, mr.p90_y],
          })
        }
      }

      if (query.sortBy === 'cell_count') items.sort((a, b) => b.cells - a.cells)
      else if (query.sortBy === 'name') items.sort((a, b) => a.path.localeCompare(b.path))
      else items.sort((a, b) => b.area_um2 - a.area_um2)

      const sliced = items.slice(0, limit)
      return {
        queryType: query.type,
        title: `모듈 계층 조회 (${items.length}건 중 상위 ${sliced.length}건)`,
        summary: `총 ${items.length}개 모듈 일치`,
        rows: sliced.map(r => ({
          path: r.path,
          depth: r.depth,
          cells: r.cells,
          area_um2: r.area_um2,
        })),
        focusTargets: sliced
          .filter(r => Boolean(r.bbox))
          .slice(0, 8)
          .map(r => ({ label: r.path, bbox: r.bbox, paneId: pane.paneId })),
      }
    }

    case 'query.cts_clocks': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.ctsPackStore
      if (!store) {
        return { queryType: query.type, title: 'CTS Clock 조회', summary: 'CTS 팩이 로드되지 않았습니다.', rows: [] }
      }
      const limit = query.limit ?? 20
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const clocks = store.getOrderedClockSummaries().filter(c => !matcher || matcher(c.name))
      const sliced = clocks.slice(0, limit)
      return {
        queryType: query.type,
        title: `CTS Clock 도메인 (${clocks.length}건)`,
        summary: `전체 ${store.index.clocks.length}개 클럭 · 고유 Sink ${store.uniqueSinkCount.toLocaleString()}개`,
        rows: sliced.map(c => ({
          id: c.id,
          name: c.name,
          sinks: c.sink_count,
          max_depth: c.max_depth,
          max_latency_ps: c.max_latency_ps,
          skew_ps: c.global_skew_ps,
          oob: c.out_of_bound_sinks,
        })),
      }
    }

    case 'query.cts_sinks': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.ctsPackStore
      if (!store) {
        return { queryType: query.type, title: 'CTS Sink 조회', summary: 'CTS 팩이 로드되지 않았습니다.', rows: [] }
      }
      const limit = query.limit ?? 10
      const sortBy = query.sortBy ?? 'skew_abs'
      const status = query.status ?? 'all'
      const targetClkId = resolveClockId(store, query.clock)
      const allowedClockIds = targetClkId !== null ? store.collectActiveRawClockIds(targetClkId, true) : null

      const { sinks } = store
      const picked: { idx: number; score: number }[] = []
      for (let i = 0; i < sinks.count; i++) {
        if (allowedClockIds && !allowedClockIds.has(sinks.clockId[i])) continue
        const fl = sinks.flags[i]
        if (status === 'oob' && (fl & CTS_SINK_FLAG_OUT_OF_BOUND) === 0) continue
        if (status === 'skew_outlier' && (fl & CTS_SINK_FLAG_SKEW_OUTLIER) === 0) continue
        if (status === 'slew_viol' && (fl & CTS_SINK_FLAG_SLEW_VIOL) === 0) continue
        if (status === 'macro' && (fl & CTS_SINK_FLAG_MACRO_CLK) === 0) continue
        if (status === 'ff' && (fl & (CTS_SINK_FLAG_MACRO_CLK | CTS_SINK_FLAG_LATCH)) !== 0) continue

        let score = 0
        if (sortBy === 'arrival') score = Number.isFinite(sinks.arrivalPs[i]) ? sinks.arrivalPs[i] : -1e9
        else if (sortBy === 'skew_abs') score = Number.isFinite(sinks.skewPs[i]) ? Math.abs(sinks.skewPs[i]) : -1e9
        else if (sortBy === 'depth') score = sinks.depth[i]
        else score = Number.isFinite(sinks.slewPs[i]) ? sinks.slewPs[i] : -1e9

        // Maintain bounded top-K list cheaply for large 100K+ sink arrays
        if (picked.length < limit) {
          picked.push({ idx: i, score })
          if (picked.length === limit) picked.sort((a, b) => b.score - a.score)
        } else if (score > picked[picked.length - 1].score) {
          picked[picked.length - 1] = { idx: i, score }
          picked.sort((a, b) => b.score - a.score)
        }
      }
      picked.sort((a, b) => b.score - a.score)

      const records = picked
        .map(p => store.getSinkRecord(p.idx))
        .filter((r): r is NonNullable<typeof r> => Boolean(r))

      return {
        queryType: query.type,
        title: `CTS Sink 상위 ${records.length}건 (${sortBy}, 필터: ${status})`,
        summary: records.length
          ? `1위: ${records[0].label} (${records[0].clockName}, skew=${records[0].skewPs ?? '-'}ps, lat=${records[0].arrivalPs ?? '-'}ps)`
          : '조건에 맞는 Sink가 없습니다.',
        rows: records.map(r => ({
          sinkIdx: r.sinkIdx,
          label: r.label,
          clock: r.clockName,
          depth: r.depth,
          arrival_ps: r.arrivalPs,
          skew_ps: r.skewPs,
          slew_ps: r.slewPs,
          oob: r.outOfBound,
          x: Number(r.xUm.toFixed(1)),
          y: Number(r.yUm.toFixed(1)),
        })),
        focusTargets: records.slice(0, 8).map(r => ({
          label: `${r.label} (${r.skewPs !== null ? `${r.skewPs}ps` : `L${r.depth}`})`,
          point: [r.xUm, r.yUm],
          paneId: pane.paneId,
        })),
      }
    }

    case 'query.hotspots': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      if (!pane?.scene) {
        return { queryType: query.type, title: '핫스팟 조회', summary: '로드된 도면이 없습니다.', rows: [] }
      }
      const topN = query.topN ?? 5

      if (query.mode === 'routing_density') {
        const rStore = pane.routingPackStore
        if (!rStore) {
          return { queryType: query.type, title: 'Routing 핫스팟 조회', summary: 'Routing 팩이 로드되지 않았습니다.', rows: [] }
        }
        const layerId = resolveRoutingLayerId(rStore, query.routingLayer)
        const layer = layerId !== null ? rStore.layerById.get(layerId) : null
        const grid = layer ? rStore.getGrid(layer.id) : null
        if (!layer || !grid) {
          return { queryType: query.type, title: 'Routing 핫스팟 조회', summary: `요청한 메탈 레이어(${String(query.routingLayer)})를 찾지 못했습니다.`, rows: [] }
        }
        const regions = findGridHotspots(grid, rStore.index.grid_cols, rStore.index.grid_rows, rStore.index.die_bbox_um, {
          thresholdPct: query.thresholdPct ?? 85,
          topN,
          layerName: layer.name,
        })
        return {
          queryType: query.type,
          title: `Routing ${layer.name} 혼잡 핫스팟 상위 ${regions.length}개`,
          summary: regions.length
            ? `최대 ${regions[0].peakPct}% @ [${regions[0].bbox.map(v => Math.round(v)).join(', ')}]`
            : `${layer.name} 레이어에서 혼잡 핫스팟을 찾지 못했습니다.`,
          rows: regions.map(r => ({
            rank: r.rank,
            layer: r.layerName,
            peak_pct: r.peakPct,
            mean_pct: r.meanPct,
            bins: r.binCount,
            bbox: r.bbox,
          })),
          focusTargets: regions.map(r => ({
            label: `#${r.rank} ${layer.name} ${r.peakPct}%`,
            bbox: r.bbox,
            paneId: pane.paneId,
          })),
          rawData: { layerId: layer.id, layerName: layer.name, regions },
        }
      }

      if (query.mode === 'density_delta') {
        const cmpScene = host.detail?.compare_scene || null
        if (!cmpScene) {
          return { queryType: query.type, title: '밀도 Δ 핫스팟 조회', summary: '비교 대상 버전이 선택되지 않았습니다.', rows: [] }
        }
        const curIds = pane.cellPackStore ? Array.from(pane.cellPackStore.coverageMetaByNode.keys()) : []
        const cmpIds = host.compareCellPackStore ? Array.from(host.compareCellPackStore.coverageMetaByNode.keys()) : []
        const deltaMap = computeDensityDeltaMap(pane.scene, pane.cellPackStore, curIds, cmpScene, host.compareCellPackStore, cmpIds)
        if (!deltaMap) {
          return { queryType: query.type, title: '밀도 Δ 핫스팟 조회', summary: '밀도 Δ 그리드를 계산할 수 없습니다.', rows: [] }
        }
        // Convert fractional delta to positive %p increase
        const pctGrid = new Float32Array(deltaMap.deltaGrid.length)
        for (let i = 0; i < deltaMap.deltaGrid.length; i++) {
          pctGrid[i] = Math.max(0, deltaMap.deltaGrid[i] * 100)
        }
        const regions = findGridHotspots(pctGrid, deltaMap.cols, deltaMap.rows, pane.scene.die_bbox, {
          thresholdPct: query.thresholdPct ?? 10,
          topN,
        })
        return {
          queryType: query.type,
          title: `밀도 증가(Δ) 핫스팟 상위 ${regions.length}개`,
          summary: regions.length
            ? `최대 +${regions[0].peakPct}%p @ [${regions[0].bbox.map(v => Math.round(v)).join(', ')}]`
            : '유의미한 밀도 증가 핫스팟이 없습니다.',
          rows: regions.map(r => ({
            rank: r.rank,
            delta_peak_pp: r.peakPct,
            delta_mean_pp: r.meanPct,
            bins: r.binCount,
            bbox: r.bbox,
          })),
          focusTargets: regions.map(r => ({
            label: `#${r.rank} +${r.peakPct}%p`,
            bbox: r.bbox,
            paneId: pane.paneId,
          })),
          rawData: { regions },
        }
      }

      // cell_fc, vt_ratio, or drive_strength
      const allIds = pane.cellPackStore ? Array.from(pane.cellPackStore.coverageMetaByNode.keys()) : []
      const mapRes = computeDensityMap(query.mode, pane.scene, pane.cellPackStore, allIds, pane.metrics, 'all')
      if (!mapRes) {
        return { queryType: query.type, title: '밀도/Vth/Drive 핫스팟 조회', summary: '히트맵 데이터가 없습니다.', rows: [] }
      }
      const sourceGrid = query.mode === 'vt_ratio' && mapRes.vtBreakdown
        ? mapRes.vtBreakdown.lvtGrid
        : mapRes.grid
      const pctGrid = new Float32Array(sourceGrid.length)
      for (let i = 0; i < sourceGrid.length; i++) pctGrid[i] = sourceGrid[i] * 100
      const defaultTh = query.mode === 'vt_ratio' ? 45 : query.mode === 'drive_strength' ? 40 : 80
      const regions = findGridHotspots(pctGrid, mapRes.cols, mapRes.rows, pane.scene.die_bbox, {
        thresholdPct: query.thresholdPct ?? defaultTh,
        topN,
      })
      const label = query.mode === 'vt_ratio'
        ? 'LVT 밀집'
        : query.mode === 'drive_strength'
          ? '고드라이브(D4+)'
          : 'Cell Density'
      return {
        queryType: query.type,
        title: `${label} 핫스팟 상위 ${regions.length}개`,
        summary: regions.length
          ? `최대 ${regions[0].peakPct}% @ [${regions[0].bbox.map(v => Math.round(v)).join(', ')}]`
          : `${label} 핫스팟을 찾지 못했습니다.`,
        rows: regions.map(r => ({
          rank: r.rank,
          peak_pct: r.peakPct,
          mean_pct: r.meanPct,
          bins: r.binCount,
          bbox: r.bbox,
        })),
        focusTargets: regions.map(r => ({
          label: `#${r.rank} ${label} ${r.peakPct}%`,
          bbox: r.bbox,
          paneId: pane.paneId,
        })),
        rawData: { regions },
      }
    }

    case 'query.bounds_oob': {
      const limit = query.limit ?? 20
      const rows = host.userBounds.slice(0, limit).map(ub => {
        const an = host.boundAnalyses.get(ub.id)
        return {
          name: ub.name,
          type: ub.bound_type,
          ff_only: Boolean(ub.ff_only),
          inside_pct: an?.insidePct ?? null,
          outside_cells: an?.estimatedOutsideCells ?? 0,
          outside_macros: an?.outsideMacros?.length ?? 0,
          status: an?.status ?? 'unmatched',
        }
      })
      return {
        queryType: query.type,
        title: `CMU Bound 이탈 현황 (${host.userBounds.length}개)`,
        summary: host.userBounds.length
          ? `이탈(fail/warn) ${rows.filter(r => r.status === 'fail' || r.status === 'warn').length}개`
          : '등록된 사용자 Bound가 없습니다.',
        rows,
        focusTargets: host.userBounds.slice(0, 8).map(ub => ({
          label: ub.name,
          bbox: boundBbox(ub),
          paneId: PRIMARY_PANE_ID,
        })),
      }
    }

    case 'query.metrics': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const metrics = pane?.metrics
      if (!metrics) {
        return { queryType: query.type, title: 'Area·LVT 지표 조회', summary: '연결된 Area/Power 업로드 지표가 없습니다.', rows: [] }
      }
      const limit = query.limit ?? 15
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const matched = (metrics.instances || [])
        .filter(inst => !matcher || matcher(inst.path))
        .slice(0, limit)
      const sumVt = (vth: Record<string, string | number | null | undefined> | undefined, base: 'lvt' | 'rvt' | 'hvt'): number | null => {
        if (!vth) return null
        const reg = vth[`vt_${base}_pct`] ?? vth[`${base}_pct`]
        const llp = vth[`vt_${base}_llp_pct`]
        if (reg == null && llp == null) return null
        const v = (Number(reg ?? 0) || 0) + (Number(llp ?? 0) || 0)
        return Math.round(v * 10) / 10
      }
      const rootArea = Number(metrics.root.area.total_area ?? 0)
      const rootLvt = sumVt(metrics.root.vth, 'lvt') ?? 0
      return {
        queryType: query.type,
        title: `Area · LVT 지표 (${matched.length}건)`,
        summary: `Root Area ${Math.round(rootArea).toLocaleString()} µm² · LVT ${rootLvt.toFixed(1)}%`,
        rows: matched.map(m => ({
          path: m.path,
          total_area: Math.round(Number(m.area.total_area ?? 0)),
          logic_area: Math.round(Number(m.area.logic_area ?? 0)),
          lvt_pct: sumVt(m.vth, 'lvt'),
          rvt_pct: sumVt(m.vth, 'rvt'),
          hvt_pct: sumVt(m.vth, 'hvt'),
        })),
      }
    }

    case 'query.steps': {
      const steps = host.detail?.sibling_steps || []
      return {
        queryType: query.type,
        title: `PnR / ECO 스텝 목록 (${steps.length}개)`,
        summary: steps.length
          ? steps.map(s => (s.step || s.fp_ver).toUpperCase()).join(' → ')
          : '형제 스텝 정보가 없습니다.',
        rows: steps.map(s => ({
          step: (s.step || s.fp_ver).toUpperCase(),
          fp_id: s.id,
          active: s.id === host.selectedFpId,
          verdict: s.overall_verdict || '-',
          std_cells: s.step_kpi?.std_cell_count ?? null,
          peak_density_pct: s.step_kpi?.density_peak_pct ?? null,
          worst_skew_ps: s.step_kpi?.cts_worst_skew_ps ?? null,
        })),
      }
    }

    case 'query.versions': {
      const limit = query.limit ?? 20
      const matcher = query.pattern ? compileWildcardMatcher(query.pattern) : null
      const matched = host.versions.filter(v => {
        if (!matcher) return true
        const stage = resolveVersionStage(v) || v.design_stage || v.step || ''
        const eco = v.eco_num || v.linked_eco_num || ''
        return matcher(v.fp_ver) || matcher(stage) || matcher(eco) || matcher(v.title || '') || matcher(v.revision || '')
      })
      const sliced = matched.slice(0, limit)
      return {
        queryType: query.type,
        title: `Floorplan DB 버전 목록 (${matched.length}건 중 ${sliced.length}건)`,
        summary: sliced.length
          ? sliced.map(v => `${formatVersionLabel(v)}(${v.fp_ver})`).slice(0, 8).join(', ')
          : '일치하는 Floorplan DB 버전이 없습니다.',
        rows: sliced.map(v => ({
          fp_id: v.id,
          fp_ver: v.fp_ver,
          step: formatVersionLabel(v),
          eco_num: v.eco_num || v.linked_eco_num || '-',
          net_ver: v.net_ver || v.linked_net_ver || '-',
          revision: v.revision || v.linked_revision || '-',
          active: v.id === host.selectedFpId,
          has_cts: Boolean(v.has_cts_pack),
          has_routing: Boolean(v.has_routing_pack),
        })),
      }
    }

    case 'query.checklist_views': {
      const matcher = query.itemQuery ? compileWildcardMatcher(query.itemQuery) : null
      const items = host.checklistItems.filter(it => !matcher || matcher(it.title) || matcher(it.id))
      const rows: Record<string, unknown>[] = []
      for (const it of items) {
        const verdict = host.checklistVerdicts.find(v => v.item_id === it.id)?.verdict || 'PENDING'
        for (let vi = 0; vi < it.views.length; vi++) {
          const vw = it.views[vi]
          rows.push({
            kind: 'checklist',
            step: it.number,
            item_id: it.id,
            item_title: it.title,
            verdict,
            view_index: vi + 1,
            view_id: vw.id,
            caption: vw.caption,
            active: host.activeChecklistView?.itemId === it.id && host.activeChecklistView?.viewId === vw.id,
            density_map: vw.densityMap,
            cts_enabled: vw.ctsEnabled,
            modules: vw.moduleCount,
          })
        }
      }
      if (!matcher || matcher('custom') || matcher('추가') || matcher('요약')) {
        for (let ci = 0; ci < host.customViews.length; ci++) {
          const cv = host.customViews[ci]
          rows.push({
            kind: 'custom',
            step: 'summary',
            item_id: 'custom',
            item_title: 'Confluence 추가 뷰',
            verdict: '-',
            view_index: ci + 1,
            view_id: cv.id,
            caption: cv.caption,
            active: host.activeCustomViewId === cv.id,
            density_map: normalizeDensityMapMode(cv.densityMap),
            cts_enabled: Boolean(cv.cts?.enabled),
            modules: cv.moduleLayers?.length || 0,
          })
        }
      }
      const totalChkViews = items.reduce((acc, it) => acc + it.views.length, 0)
      return {
        queryType: query.type,
        title: `체크리스트 뷰 현황 (항목 ${items.length}개 · 뷰 ${totalChkViews}개 · 추가 뷰 ${host.customViews.length}개)`,
        summary: host.activeChecklistView
          ? `현재 활성: 체크리스트 #${host.activeChecklistView.itemNumber} (${host.activeChecklistView.itemTitle})`
          : host.activeCustomViewId
            ? `현재 활성: 추가 뷰 '${host.customViews.find(v => v.id === host.activeCustomViewId)?.caption || host.activeCustomViewId}'`
            : `체크리스트 항목 ${items.length}개 · 요약 추가 뷰 ${host.customViews.length}개`,
        rows,
      }
    }

    case 'query.blockages': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        return { queryType: query.type, title: 'Placement Blockage 조회', summary: '도면이 로드되지 않았습니다.', rows: [] }
      }
      const resolved = resolveEffectiveBlockages(primary.scene.regions, host.userBlockages)
      let list = query.includeDeleted ? [...resolved.active, ...resolved.deletedDef] : resolved.active
      if (query.kind) list = list.filter(b => b.kind === query.kind)
      const limited = list.slice(0, query.limit ?? 50)
      return {
        queryType: query.type,
        title: `Placement Blockage ${limited.length}개 (활성 ${resolved.active.length} · 삭제DEF ${resolved.deletedDef.length})`,
        summary: `총 ${list.length}개 · 수정/추가 ${resolved.modifiedCount}개`,
        rows: limited.map(b => {
          const bb = blockageBbox(b.points)
          return {
            id: b.id,
            name: b.name,
            kind: b.kind,
            max_density_pct: b.max_density_pct ?? null,
            bbox: bb.map(v => Number(v.toFixed(1))),
            deleted: Boolean(b.deleted),
            source: b.source_key ? 'DEF' : 'USER',
            note: b.note || '',
          }
        }),
        focusTargets: limited.filter(b => !b.deleted).slice(0, 12).map(b => ({
          label: `${b.name} (${b.kind})`,
          bbox: blockageBbox(b.points),
          paneId: primary.paneId,
        })),
      }
    }

    case 'query.cts_details': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const store = pane?.ctsPackStore
      if (!pane || !store) {
        return { queryType: query.type, title: 'CTS 상세 조회', summary: 'CTS 팩이 로드되지 않았습니다.', rows: [] }
      }
      const section = query.section || 'summary'
      const limit = query.limit ?? 30
      if (section === 'bounds') {
        const bounds = (store.index.bounds || []).slice(0, limit)
        const computeBoundBbox = (polys: [number, number][][]): [number, number, number, number] | undefined => {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
          for (const poly of polys || []) {
            for (const [x, y] of poly) {
              if (x < x0) x0 = x
              if (y < y0) y0 = y
              if (x > x1) x1 = x
              if (y > y1) y1 = y
            }
          }
          return Number.isFinite(x0) ? [x0, y0, x1, y1] : undefined
        }
        return {
          queryType: query.type,
          title: `CTS Bounds ${bounds.length}개`,
          summary: `총 ${store.index.bounds?.length || 0}개 CTS Bound`,
          rows: bounds.map(b => ({
            id: b.id,
            name: b.name,
            bound_type: b.bound_type,
            sink_count: b.sink_count,
            violation_sinks: b.violation_sink_count,
            bbox: computeBoundBbox(b.polygons) ?? null,
          })),
          focusTargets: bounds.slice(0, 10).flatMap(b => {
            const bb = computeBoundBbox(b.polygons)
            return bb ? [{ label: b.name, bbox: bb, paneId: pane.paneId }] : []
          }),
        }
      }
      if (section === 'longest_paths') {
        const targetClockIds = pane.ctsView.longestPathClockIds?.length
          ? pane.ctsView.longestPathClockIds
          : store.index.clocks.slice(0, Math.min(limit, 8)).map(c => c.id)
        const paths = computeClockLongestPaths(store, targetClockIds, false).slice(0, limit)
        return {
          queryType: query.type,
          title: `CTS 최장 경로 ${paths.length}개`,
          summary: paths.length
            ? `최장 ${paths[0].clockName}: wire ${paths[0].totalManhattanUm.toFixed(1)} µm · depth ${paths[0].depth}`
            : '계산된 최장 경로가 없습니다.',
          rows: paths.map(lp => ({
            clock_id: lp.clockId,
            clock_name: lp.clockName,
            total_wire_um: Number(lp.totalManhattanUm.toFixed(1)),
            depth: lp.depth,
            arrival_ps: lp.arrivalPs,
            skew_ps: lp.skewPs,
            sink_label: lp.sinkLabel,
            bbox: lp.bbox.map(v => Number(v.toFixed(1))),
          })),
          focusTargets: paths.slice(0, 10).map(lp => ({
            label: `${lp.clockName} (${lp.totalManhattanUm.toFixed(0)}µm)`,
            bbox: lp.bbox,
            paneId: pane.paneId,
          })),
        }
      }
      if (section === 'skew_groups') {
        const groups = (store.index.skew_groups || []).slice(0, limit)
        return {
          queryType: query.type,
          title: `CTS Skew Group ${groups.length}개`,
          summary: `총 ${store.index.skew_groups?.length || 0}개 Skew Group`,
          rows: groups.map((g, idx) => ({
            index: idx + 1,
            name: g,
          })),
        }
      }
      const clocks = store.index.clocks.slice(0, limit)
      return {
        queryType: query.type,
        title: `CTS 요약 (클럭 ${store.index.clocks.length}개 · Sink ${store.sinks.count.toLocaleString()}개)`,
        summary: `Bounds ${store.index.bounds?.length || 0}개 · Skew Groups ${store.index.skew_groups?.length || 0}개`,
        rows: clocks.map(c => ({
          id: c.id,
          name: c.name,
          sinks: c.sink_count,
          max_depth: c.max_depth,
          skew_ps: c.global_skew_ps,
          oob: c.out_of_bound_sinks,
        })),
      }
    }

    case 'query.net_routes_diff': {
      return {
        queryType: query.type,
        title: 'Net Routes ECO Diff',
        summary: '비동기 ECO Diff 쿼리(runFloorplanQueryAsync)로 실행하세요.',
        rows: [],
      }
    }

    case 'query.route_matched_pins': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const items = pane?.canvasHandle?.getMatchedNetPins() || []
      let filtered = items
      if (query.direction) {
        filtered = filtered.filter(p => (p.direction || '').toUpperCase() === query.direction)
      }
      const limited = filtered.slice(0, query.limit ?? 40)
      return {
        queryType: query.type,
        title: `활성 배선 매칭 핀 ${limited.length}개 (전체 ${filtered.length}개)`,
        summary: limited.length
          ? `${limited[0].instLabel}/${limited[0].pinName} 외 ${Math.max(0, filtered.length - 1)}개`
          : '현재 표시 중인 Data Routes와 매칭된 물리 핀이 없습니다.',
        rows: limited.map((p, idx) => ({
          index: idx,
          id: p.id,
          inst: p.instLabel,
          pin: p.pinName,
          layer: p.layer,
          direction: p.direction,
          kind: p.kind,
          x: Number(p.cx.toFixed(2)),
          y: Number(p.cy.toFixed(2)),
        })),
        focusTargets: limited.slice(0, 12).map(p => ({
          label: `${p.instLabel}/${p.pinName}`,
          point: [p.cx, p.cy],
          paneId: pane?.paneId,
        })),
      }
    }

    case 'query.pt_paths': {
      const pane = resolveTargetPanes(host, query.pane)[0]
      const paths = pane?.canvasHandle?.getPtPaths() || []
      const limited = paths.slice(0, query.limit ?? 30)
      return {
        queryType: query.type,
        title: `임포트된 PT 타이밍 경로 ${limited.length}개 (전체 ${paths.length}개)`,
        summary: limited.length
          ? `해석 완료 ${paths.filter(p => p.resolved).length}/${paths.length} · 위반 ${paths.filter(p => p.path.status === 'VIOLATED').length}개`
          : '임포트된 PrimeTime 타이밍 경로가 없습니다.',
        rows: limited.map(rp => ({
          index: rp.path.index + 1,
          id: rp.path.id,
          startpoint: rp.path.startpoint,
          endpoint: rp.path.endpoint,
          slack: rp.path.slack,
          status: rp.path.status,
          resolved: rp.resolved,
          manhattan_um: rp.manhattanUm !== null ? Number(rp.manhattanUm.toFixed(1)) : null,
          stages: rp.stages.length,
        })),
        focusTargets: limited.filter(rp => rp.resolved && rp.start.x !== null && rp.start.y !== null && rp.end.x !== null && rp.end.y !== null).slice(0, 10).map(rp => ({
          label: `PT #${rp.path.index + 1} (${rp.path.status})`,
          bbox: [
            Math.min(rp.start.x!, rp.end.x!),
            Math.min(rp.start.y!, rp.end.y!),
            Math.max(rp.start.x!, rp.end.x!),
            Math.max(rp.start.y!, rp.end.y!),
          ],
          paneId: pane?.paneId,
        })),
      }
    }

    case 'query.review_items': {
      const sec = query.section || 'all'
      const primary = host.panes.find(p => p.isPrimary)
      const blkCount = resolveEffectiveBlockages(primary?.scene?.regions, host.userBlockages).active.length
      if (sec === 'pins') {
        return {
          queryType: query.type,
          title: `리뷰 핀 ${host.reviewPins.length}개`,
          summary: `미해결 ${host.reviewPins.filter(p => !p.resolved).length}개 · 해결 ${host.reviewPins.filter(p => p.resolved).length}개`,
          rows: host.reviewPins.map(p => ({
            number: p.number,
            id: p.id,
            title: p.title,
            severity: p.severity,
            resolved: p.resolved,
            x: p.x,
            y: p.y,
            comment: p.comment,
          })),
          focusTargets: host.reviewPins.slice(0, 12).map(p => ({
            label: `핀 #${p.number} ${p.title}`,
            point: [p.x, p.y],
            paneId: primary?.paneId,
          })),
        }
      }
      if (sec === 'ahb') {
        const list = host.ahbSramList || []
        return {
          queryType: query.type,
          title: `AHB SRAM 목록 ${list.length}개`,
          summary: `등록된 AHB Access SRAM ${list.length}개 (강조 ${host.highlightAhbOnCanvas ? 'ON' : 'OFF'})`,
          rows: list.map(a => ({ inst_name: a.inst_name, master: a.master || '', note: a.note || '' })),
        }
      }
      if (sec === 'datapaths') {
        const list = host.datapaths || []
        return {
          queryType: query.type,
          title: `Data-path 화살표 ${list.length}개`,
          summary: `등록된 Data-path ${list.length}개`,
          rows: list.map(d => ({
            id: d.id,
            name: d.name,
            color: d.color,
            waypoint_count: d.waypoints.length,
            note: d.note,
          })),
        }
      }
      if (sec === 'verdicts') {
        return {
          queryType: query.type,
          title: `체크리스트 판정 ${host.checklistVerdicts.length}개 (종합 ${host.overallVerdict})`,
          summary: `PASS ${host.checklistVerdicts.filter(v => v.verdict === 'PASS').length} · WARN ${host.checklistVerdicts.filter(v => v.verdict === 'WARN').length} · ACTION ${host.checklistVerdicts.filter(v => v.verdict === 'ACTION').length}`,
          rows: host.checklistVerdicts.map((v, i) => ({
            step: i + 1,
            item_id: v.item_id,
            title: v.title,
            verdict: v.verdict,
            include_in_export: v.include_in_export !== false,
            comment: v.comment,
          })),
        }
      }
      if (sec === 'blockages') {
        return runFloorplanQuery(host, { type: 'query.blockages' })
      }
      return {
        queryType: query.type,
        title: `리뷰 항목 요약 (종합 ${host.overallVerdict})`,
        summary: `핀 ${host.reviewPins.length} · AHB ${host.ahbSramList?.length || 0} · Datapath ${host.datapaths?.length || 0} · Blockage ${blkCount} · Bound ${host.userBounds.length}`,
        rows: [
          {
            overall_verdict: host.overallVerdict,
            review_pins: host.reviewPins.length,
            unresolved_pins: host.reviewPins.filter(p => !p.resolved).length,
            ahb_srams: host.ahbSramList?.length || 0,
            datapaths: host.datapaths?.length || 0,
            active_blockages: blkCount,
            user_bounds: host.userBounds.length,
            checklist_pass: host.checklistVerdicts.filter(v => v.verdict === 'PASS').length,
            checklist_warn: host.checklistVerdicts.filter(v => v.verdict === 'WARN').length,
            checklist_action: host.checklistVerdicts.filter(v => v.verdict === 'ACTION').length,
          },
        ],
      }
    }

    case 'query.workspace_catalog': {
      const sec = query.section || 'all'
      if (sec === 'projects') {
        return {
          queryType: query.type,
          title: `프로젝트 카탈로그 ${host.projects.length}개`,
          summary: `현재: ${host.projectName} / ${host.blockName}`,
          rows: host.projects.map(p => ({
            id: p.id,
            name: p.name,
            blocks: p.blocks.map(b => b.name).join(', '),
          })),
        }
      }
      if (sec === 'presets') {
        return {
          queryType: query.type,
          title: `뷰어 프리셋 ${host.viewerPresets.length}개`,
          summary: `개인 ${host.viewerPresets.filter(p => p.scope === 'personal').length} · 팀 표준 ${host.viewerPresets.filter(p => p.scope === 'shared').length}`,
          rows: host.viewerPresets.map(p => ({
            id: p.id,
            name: p.name,
            scope: p.scope,
            kind: p.preset_kind,
            views: p.views.length,
          })),
        }
      }
      if (sec === 'uploads') {
        const ups = host.availableUploads || []
        return {
          queryType: query.type,
          title: `Area Metrics 업로드 ${ups.length}개`,
          summary: host.selectedUploadId ? `현재 선택: ${host.selectedUploadId}` : `사용 가능 ${ups.length}개`,
          rows: ups.map(u => ({
            id: u.id,
            filename: u.original_filename,
            process: u.process_label,
            step: u.step || u.design_stage || '',
            active: u.id === host.selectedUploadId,
          })),
        }
      }
      return {
        queryType: query.type,
        title: '워크스페이스 카탈로그 요약',
        summary: `프로젝트 ${host.projects.length}개 · 버전 그룹 ${host.versionGroups?.length || 0}개 · 프리셋 ${host.viewerPresets.length}개 · 업로드 ${host.availableUploads?.length || 0}개`,
        rows: [
          {
            current_project: host.projectName,
            current_block: host.blockName,
            projects: host.projects.length,
            version_groups: host.versionGroups?.length || 0,
            viewer_presets: host.viewerPresets.length,
            area_uploads: host.availableUploads?.length || 0,
          },
        ],
      }
    }

    case 'query.sandbox_drc': {
      const primary = host.panes.find(p => p.isPrimary)
      if (!primary?.scene) {
        return { queryType: query.type, title: 'Sandbox DRC 점검', summary: '도면이 로드되지 않았습니다.', rows: [] }
      }
      const res = evaluateSandboxState(primary.scene, host.overrides)
      return {
        queryType: query.type,
        title: 'Sandbox 배치 DRC 점검',
        summary: `수정 ${res.changedCount}개 · 겹침 ${res.overlapping.size}개 · Die 이탈 ${res.outOfBounds.size}개`,
        rows: [
          {
            modified_macros: res.changedCount,
            overlapping_macros: res.overlapping.size,
            out_of_die: res.outOfBounds.size,
            bist_groups: res.liveBist.length,
          },
        ],
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Unified EDA Queries: get_cells / get_nets / get_pins (Sync + Async)        */
/* -------------------------------------------------------------------------- */

function bboxIntersects(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  return !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3])
}

function pointInBbox(x: number, y: number, b: [number, number, number, number]): boolean {
  return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]
}

function collectMatchingMacrosForGetCells(
  host: FloorplanCommandHost,
  pane: PaneCommandAccessor,
  query: Extract<FloorplanQuery, { type: 'get_cells' }>,
): { row: Record<string, unknown>; bbox: [number, number, number, number]; dist: number }[] {
  const cellType = query.cellType ?? 'all'
  if (cellType !== 'all' && cellType !== 'macro' && cellType !== 'sram' && cellType !== 'ip') {
    return []
  }
  let macros = getEffectiveMacrosForPane(host, pane)
  if (cellType === 'sram') macros = macros.filter(m => m.kind === 'sram')
  else if (cellType === 'ip') macros = macros.filter(m => m.kind === 'ip')
  if (query.pattern && query.pattern !== '*') {
    const matcher = compileWildcardMatcher(query.pattern)
    macros = macros.filter(m => matcher(m.inst_name) || matcher(m.master))
  }
  if (query.module) {
    const modNorm = query.module.replace(/^\/+|\/+$/g, '').toLowerCase()
    macros = macros.filter(m => {
      const instL = m.inst_name.toLowerCase()
      const prefL = (m.hier_prefix || '').toLowerCase()
      return instL === modNorm || instL.startsWith(`${modNorm}/`) || prefL === modNorm || prefL.startsWith(`${modNorm}/`)
    })
  }
  if (query.master) {
    const mm = compileWildcardMatcher(query.master)
    macros = macros.filter(m => mm(m.master))
  }
  if (query.bistGroup) {
    const bm = compileWildcardMatcher(query.bistGroup)
    macros = macros.filter(m => Boolean(m.bist_group) && bm(m.bist_group!))
  }
  const near = query.near
  const radius = query.radiusUm ?? 80
  const results: { row: Record<string, unknown>; bbox: [number, number, number, number]; dist: number }[] = []
  for (const m of macros) {
    const bbox = macroBoundsOf(m)
    const cx = (bbox[0] + bbox[2]) * 0.5
    const cy = (bbox[1] + bbox[3]) * 0.5
    if (query.side && pane.scene?.die_bbox && !pointMatchesSpatialSide(cx, cy, pane.scene.die_bbox, query.side)) continue
    if (query.bbox && !pointInBbox(cx, cy, query.bbox) && !bboxIntersects(bbox, query.bbox)) continue
    let dist = 0
    if (near) {
      dist = Math.hypot(cx - near[0], cy - near[1])
      if (dist > radius) continue
    }
    const slashIdx = m.inst_name.lastIndexOf('/')
    const modPath = m.hier_prefix || (slashIdx > 0 ? m.inst_name.slice(0, slashIdx) : '-')
    results.push({
      bbox,
      dist,
      row: {
        name: m.inst_name,
        cell_type: 'macro',
        x: Number(cx.toFixed(2)),
        y: Number(cy.toFixed(2)),
        sub_kind: m.kind,
        module: modPath,
        master: m.master,
        orient: m.orient,
        bbox: bbox.map(v => Number(v.toFixed(1))),
        ...(m.bist_group ? { bist_group: m.bist_group } : {}),
        ...(near ? { dist_um: Number(dist.toFixed(1)) } : {}),
      },
    })
  }
  if (near) {
    results.sort((a, b) => a.dist - b.dist)
  } else {
    results.sort((a, b) => String(a.row.name).localeCompare(String(b.row.name)))
  }
  return results
}

function runGetCellsSyncFallback(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_cells' }>,
): QueryResultEntry {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_cells', title: 'get_cells 조회', summary: '로드된 도면이 없습니다.', rows: [] }
  }
  const limit = query.limit ?? 20
  const macroMatches = collectMatchingMacrosForGetCells(host, pane, query)
  const sliced = macroMatches.slice(0, limit)
  return {
    queryType: 'get_cells',
    title: `get_cells (${sliced.length}건 · 매크로 ${macroMatches.length}건)`,
    summary: `매크로 ${macroMatches.length}건 일치 (동기 모드: std-cell은 비동기 조회 필요)`,
    rows: sliced.map(m => m.row),
    focusTargets: sliced.slice(0, 8).map(m => ({
      label: String(m.row.name),
      bbox: m.bbox,
      paneId: pane.paneId,
    })),
  }
}

async function runGetCellsQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_cells' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_cells', title: 'get_cells 조회', summary: '로드된 도면이 없습니다.', rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const cellType = query.cellType ?? 'all'
  const macroMatches = collectMatchingMacrosForGetCells(host, pane, query)

  const wantStd = (cellType === 'all' || cellType === 'ff' || cellType === 'lat' || cellType === 'seq' || cellType === 'normal')
    && !query.master
    && !query.bistGroup

  const stdItems: { entry: ResolvedCellNameEntry; dist: number }[] = []
  let stdPackMissing = false
  let stdTruncated = false

  if (wantStd) {
    const store = pane.cellNamePackStore
    if (!store) {
      stdPackMissing = true
    } else {
      const kindFilter: CellKindFilter =
        cellType === 'ff' ? 'ff'
          : cellType === 'lat' ? 'lat'
            : cellType === 'seq' ? 'seq'
              : cellType === 'normal' ? 'std'
                : 'all'
      const near = query.near
      const radius = query.radiusUm ?? 60
      const sideBox: [number, number, number, number] | null = query.side && pane.scene?.die_bbox
        ? resolveSpatialSideBbox(pane.scene.die_bbox, query.side)
        : null
      const spatialBox: [number, number, number, number] | null = query.bbox
        ? query.bbox
        : sideBox
          ? sideBox
          : near
            ? [near[0] - radius, near[1] - radius, near[0] + radius, near[1] + radius]
            : null
      const fetchLimit = near ? Math.min(120, Math.max(limit * 4, 60)) : limit
      const res = spatialBox
        ? await store.searchCellsInBbox(
            spatialBox,
            {
              query: query.pattern,
              kindFilter,
              scopePrefix: query.module,
              limit: fetchLimit,
              maxBlocks: 20,
            },
            signal,
          )
        : await store.searchCells(
            query.pattern || '*',
            {
              kindFilter,
              scopePrefix: query.module,
              limit: fetchLimit,
              maxBlocks: 20,
              allowEmptyQuery: true,
            },
            signal,
          )
      stdTruncated = res.truncated
      for (const item of res.items) {
        if (query.side && pane.scene?.die_bbox && !pointMatchesSpatialSide(item.x, item.y, pane.scene.die_bbox, query.side)) continue
        if (query.bbox && !pointInBbox(item.x, item.y, query.bbox)) continue
        let dist = 0
        if (near) {
          dist = Math.hypot(item.x - near[0], item.y - near[1])
          if (dist > radius) continue
        }
        stdItems.push({ entry: item, dist })
      }
      if (near) {
        stdItems.sort((a, b) => a.dist - b.dist)
      }
    }
  }

  // Merge macro + std-cell rows up to `limit` with fair balance when cellType === 'all'
  let macroTake = macroMatches.length
  let stdTake = stdItems.length
  if (macroTake + stdTake > limit) {
    if (macroTake > 0 && stdTake > 0) {
      const half = Math.max(4, Math.floor(limit / 2))
      if (macroTake > half && stdTake > limit - half) {
        macroTake = half
        stdTake = limit - half
      } else if (macroTake <= half) {
        stdTake = limit - macroTake
      } else {
        macroTake = limit - stdTake
      }
    } else if (macroTake > limit) {
      macroTake = limit
    } else {
      stdTake = limit
    }
  }

  const chosenMacros = macroMatches.slice(0, macroTake)
  const chosenStd = stdItems.slice(0, stdTake)

  const rows: Record<string, unknown>[] = []
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = []
  let ffCount = 0
  let latCount = 0
  let normalCount = 0

  for (const m of chosenMacros) {
    rows.push(m.row)
    if (focusTargets.length < 10) {
      focusTargets.push({
        label: `[macro] ${String(m.row.name)}`,
        bbox: m.bbox,
        paneId: pane.paneId,
      })
    }
  }
  for (const s of chosenStd) {
    const ct = s.entry.kind === 'ff' ? 'ff' : s.entry.kind === 'lat' ? 'lat' : 'normal'
    if (ct === 'ff') ffCount++
    else if (ct === 'lat') latCount++
    else normalCount++
    rows.push({
      name: s.entry.fullPath,
      cell_type: ct,
      x: Number(s.entry.x.toFixed(2)),
      y: Number(s.entry.y.toFixed(2)),
      sub_kind: s.entry.kind,
      module: s.entry.parentPath || '-',
      ...(query.near ? { dist_um: Number(s.dist.toFixed(1)) } : {}),
    })
    if (focusTargets.length < 10) {
      focusTargets.push({
        label: `[${ct}] ${s.entry.leafName}`,
        point: [s.entry.x, s.entry.y],
        paneId: pane.paneId,
        cell: s.entry,
      })
    }
  }

  const parts: string[] = []
  if (chosenMacros.length > 0) parts.push(`macro ${chosenMacros.length}`)
  if (ffCount > 0) parts.push(`ff ${ffCount}`)
  if (latCount > 0) parts.push(`lat ${latCount}`)
  if (normalCount > 0) parts.push(`normal ${normalCount}`)
  const breakdown = parts.length ? ` (${parts.join(' · ')})` : ''
  const notes: string[] = []
  if (macroMatches.length > chosenMacros.length) {
    notes.push(`전체 일치 매크로 ${macroMatches.length}건 중 ${chosenMacros.length}건 표시`)
  }
  if (stdPackMissing) notes.push('개별 std-cell 이름 팩(DAFPNAME) 미로드')
  if (stdTruncated) notes.push('일부 블록 생략됨 — module/pattern/bbox 조건 추가 권장')

  return {
    queryType: 'get_cells',
    title: `get_cells (${rows.length}건${breakdown})`,
    summary: rows.length > 0
      ? `총 ${rows.length}개 셀 반환${breakdown}${notes.length ? ` · ${notes.join('; ')}` : ''}`
      : `조건에 일치하는 셀이 없습니다.${notes.length ? ` (${notes.join('; ')})` : ''}`,
    rows,
    focusTargets,
  }
}

function runGetNetsSyncFallback(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_nets' }>,
): QueryResultEntry {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_nets', title: 'get_nets 조회', summary: '로드된 도면이 없습니다.', rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const netType = query.netType ?? 'all'
  const matcher = query.pattern && query.pattern !== '*' ? compileWildcardMatcher(query.pattern) : null
  const rows: Record<string, unknown>[] = []
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = []

  if ((netType === 'all' || netType === 'clock') && pane.ctsPackStore && !query.layer) {
    for (const c of pane.ctsPackStore.index.clocks) {
      if (matcher && !matcher(c.name) && !(c.root_pin && matcher(c.root_pin))) continue
      const rx = Number.isFinite(c.root_x) ? c.root_x : null
      const ry = Number.isFinite(c.root_y) ? c.root_y : null
      if (query.bbox && rx !== null && ry !== null && !pointInBbox(rx, ry, query.bbox)) continue
      rows.push({
        name: c.name,
        net_type: 'clock',
        root_pin: c.root_pin || '-',
        sinks: c.sink_count,
        skew_ps: c.global_skew_ps,
        ...(rx !== null && ry !== null ? { center: [Number(rx.toFixed(1)), Number(ry.toFixed(1))] } : {}),
      })
      if (rx !== null && ry !== null && focusTargets.length < 8) {
        focusTargets.push({ label: `[clk] ${c.name}`, point: [rx, ry], paneId: pane.paneId })
      }
      if (rows.length >= limit) break
    }
  }

  if ((netType === 'all' || netType === 'bus') && pane.scene.top_bus_links?.length && rows.length < limit && !query.layer) {
    for (const b of pane.scene.top_bus_links) {
      if (matcher && !matcher(b.bus_name) && !matcher(b.src_inst) && !matcher(b.dst_inst)) continue
      rows.push({
        name: b.bus_name,
        net_type: 'bus',
        protocol: b.protocol,
        bit_width: b.bit_width,
        src: b.src_inst,
        dst: b.dst_inst,
      })
      if (rows.length >= limit) break
    }
  }

  return {
    queryType: 'get_nets',
    title: `get_nets (${rows.length}건)`,
    summary: rows.length > 0 ? `클럭/버스 넷 ${rows.length}건 일치` : '일치하는 클럭/버스 넷이 없습니다.',
    rows,
    focusTargets,
  }
}

async function runGetNetsQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_nets' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_nets', title: 'get_nets 조회', summary: '로드된 도면이 없습니다.', rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const netType = query.netType ?? 'all'
  const matcher = query.pattern && query.pattern !== '*' ? compileWildcardMatcher(query.pattern) : null
  const baseSync = runGetNetsSyncFallback(host, query)
  const rows: Record<string, unknown>[] = [...baseSync.rows]
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = [...(baseSync.focusTargets || [])]
  let signalPackMissing = false
  let signalCount = 0

  if ((netType === 'all' || netType === 'signal') && rows.length < limit) {
    const remaining = limit - rows.length
    if (!pane.hasNetRoutePack) {
      signalPackMissing = true
    } else if (host.demo) {
      const literalPrefix = (query.pattern || '').replace(/[*?].*$/, '').trim()
      const buf = buildDemoNetRouteRenderBuffer(pane.scene.die_bbox, 'routes', {
        bboxUm: query.bbox,
        prefix: literalPrefix || undefined,
      })
      const names = (buf.meta.sample_nets || []).filter(n => !matcher || matcher(n)).slice(0, remaining)
      const [dx0, dy0, dx1, dy1] = query.bbox ?? pane.scene.die_bbox
      const cx = Number(((dx0 + dx1) * 0.5).toFixed(1))
      const cy = Number(((dy0 + dy1) * 0.5).toFixed(1))
      const demoLayers = query.layer ? [query.layer.toUpperCase()] : buf.meta.metal_layers.slice(1, 5)
      for (const nm of names) {
        signalCount++
        rows.push({
          name: nm,
          net_type: 'signal',
          layers: demoLayers.join(','),
          center: [cx, cy],
          bbox: [Number(dx0.toFixed(1)), Number(dy0.toFixed(1)), Number(dx1.toFixed(1)), Number(dy1.toFixed(1))],
        })
        if (focusTargets.length < 8) {
          focusTargets.push({ label: nm, bbox: [dx0, dy0, dx1, dy1], paneId: pane.paneId })
        }
      }
    } else if (host.authRequest && pane.fpId) {
      try {
        const rawPat = (query.pattern || '').trim()
        const hasWildcard = rawPat.includes('*') || rawPat.includes('?')
        const literalPrefix = hasWildcard ? rawPat.slice(0, rawPat.search(/[*?]/)).trim() : rawPat
        const body: Record<string, unknown> = {
          include_vias: true,
          max_nets: Math.min(40, remaining * 2),
          max_segments: 4000,
        }
        if (literalPrefix) body.net_prefix = literalPrefix
        if (query.bbox) body.bbox_um = query.bbox
        if (query.layer) body.layers = [query.layer.toUpperCase()]
        const resp = await host.authRequest<{
          nets?: {
            name: string
            ndr_name?: string | null
            segments?: { layer: string; x0: number; y0: number; x1: number; y1: number }[]
            vias?: unknown[]
          }[]
        }>(
          `/api/floorplan/versions/${encodeURIComponent(pane.fpId)}/nets/routes`,
          body,
          undefined,
          signal,
        )
        const netList = Array.isArray(resp?.nets) ? resp.nets : []
        for (const nr of netList) {
          if (matcher && !matcher(nr.name)) continue
          const segs = Array.isArray(nr.segments) ? nr.segments : []
          const layerSet = new Set<string>()
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
          let totalLen = 0
          for (const s of segs) {
            if (s.layer) layerSet.add(s.layer)
            minX = Math.min(minX, s.x0, s.x1)
            minY = Math.min(minY, s.y0, s.y1)
            maxX = Math.max(maxX, s.x0, s.x1)
            maxY = Math.max(maxY, s.y0, s.y1)
            totalLen += Math.abs(s.x1 - s.x0) + Math.abs(s.y1 - s.y0)
          }
          const hasBox = Number.isFinite(minX) && Number.isFinite(minY)
          const bbox: [number, number, number, number] | undefined = hasBox
            ? [Number(minX.toFixed(1)), Number(minY.toFixed(1)), Number(maxX.toFixed(1)), Number(maxY.toFixed(1))]
            : undefined
          const center: [number, number] | undefined = bbox
            ? [Number(((bbox[0] + bbox[2]) * 0.5).toFixed(1)), Number(((bbox[1] + bbox[3]) * 0.5).toFixed(1))]
            : undefined
          signalCount++
          rows.push({
            name: nr.name,
            net_type: 'signal',
            layers: [...layerSet].join(',') || '-',
            length_um: Number(totalLen.toFixed(1)),
            segments: segs.length,
            vias: Array.isArray(nr.vias) ? nr.vias.length : 0,
            ...(nr.ndr_name ? { ndr: nr.ndr_name } : {}),
            ...(center ? { center } : {}),
            ...(bbox ? { bbox } : {}),
          })
          if (bbox && focusTargets.length < 8) {
            focusTargets.push({ label: nr.name, bbox, paneId: pane.paneId })
          }
          if (rows.length >= limit) break
        }
      } catch {
        // Keep clock/bus results cleanly even if route API fails
      }
    }
  }

  const clockCount = baseSync.rows.filter(r => r.net_type === 'clock').length
  const busCount = baseSync.rows.filter(r => r.net_type === 'bus').length
  const parts: string[] = []
  if (signalCount > 0) parts.push(`signal ${signalCount}`)
  if (clockCount > 0) parts.push(`clock ${clockCount}`)
  if (busCount > 0) parts.push(`bus ${busCount}`)
  const breakdown = parts.length ? ` (${parts.join(' · ')})` : ''
  const note = signalPackMissing ? ' · 신호 넷 팩(DAFPNET1) 미로드' : ''

  return {
    queryType: 'get_nets',
    title: `get_nets (${rows.length}건${breakdown})`,
    summary: rows.length > 0
      ? `총 ${rows.length}개 넷 반환${breakdown}${note}`
      : `일치하는 넷이 없습니다.${note}`,
    rows,
    focusTargets,
  }
}

function runGetPinsSyncFallback(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_pins' }>,
): QueryResultEntry {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_pins', title: 'get_pins 조회', summary: '로드된 도면이 없습니다.', rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const scope = query.pinScope ?? 'all'
  const matcher = query.pattern && query.pattern !== '*' ? compileWildcardMatcher(query.pattern) : null
  const layerUpper = query.layer ? query.layer.trim().toUpperCase() : ''
  const rows: Record<string, unknown>[] = []
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = []
  let portCount = 0
  let macroPinCount = 0

  // 1) Top / Block Port Pins (`scene.pins`)
  if ((scope === 'all' || scope === 'port') && !query.cell) {
    for (const p of pane.scene.pins || []) {
      if (matcher && !matcher(p.name)) continue
      if (query.direction && p.direction !== query.direction) continue
      if (query.side && p.side !== query.side) continue
      if (layerUpper && (p.layer || '').toUpperCase() !== layerUpper) continue
      if (query.bbox && !pointInBbox(p.x, p.y, query.bbox)) continue
      portCount++
      rows.push({
        name: p.name,
        pin_scope: 'port',
        direction: p.direction,
        x: Number(p.x.toFixed(2)),
        y: Number(p.y.toFixed(2)),
        side: p.side,
        layer: p.layer || '-',
      })
      if (focusTargets.length < 10) {
        focusTargets.push({ label: `[port] ${p.name}`, point: [p.x, p.y], paneId: pane.paneId })
      }
      if (rows.length >= limit) break
    }
  }

  // 2) Hard Macro Physical Pins (`pinPackStore.getMacroPinInfo`)
  const wantMacroPins = (scope === 'macro' || (scope === 'all' && (Boolean(query.cell) || Boolean(query.bbox) || Boolean(matcher) || rows.length < limit)))
  if (wantMacroPins && pane.pinPackStore && rows.length < limit && !query.side) {
    const cellMatcher = query.cell ? compileWildcardMatcher(query.cell) : null
    const effMacros = getEffectiveMacrosForPane(host, pane)
    for (let mi = 0; mi < effMacros.length && rows.length < limit; mi++) {
      const m = effMacros[mi]
      if (cellMatcher && !cellMatcher(m.inst_name) && !cellMatcher(m.master)) continue
      const mBox = macroBoundsOf(m)
      if (query.bbox && !bboxIntersects(mBox, query.bbox)) continue
      const info = pane.pinPackStore.getMacroPinInfo(mi, m)
      if (!info) continue
      for (const pin of info.pins) {
        const fullName = `${m.inst_name}/${pin.name}`
        if (matcher && !matcher(pin.name) && !matcher(fullName)) continue
        if (query.direction && pin.direction !== query.direction) continue
        if (layerUpper && !pin.layers.some(l => l.toUpperCase() === layerUpper)) continue
        if (query.bbox && !pointInBbox(pin.cx, pin.cy, query.bbox)) continue
        macroPinCount++
        rows.push({
          name: fullName,
          pin_scope: 'macro',
          direction: pin.direction,
          x: Number(pin.cx.toFixed(2)),
          y: Number(pin.cy.toFixed(2)),
          layer: pin.layers.join(',') || '-',
          use: pin.use,
          cell: m.inst_name,
        })
        if (focusTargets.length < 10) {
          focusTargets.push({ label: `[pin] ${pin.name} (${m.inst_name.split('/').pop()})`, point: [pin.cx, pin.cy], paneId: pane.paneId })
        }
        if (rows.length >= limit) break
      }
    }
  }

  const parts: string[] = []
  if (portCount > 0) parts.push(`port ${portCount}`)
  if (macroPinCount > 0) parts.push(`macro ${macroPinCount}`)
  const breakdown = parts.length ? ` (${parts.join(' · ')})` : ''
  return {
    queryType: 'get_pins',
    title: `get_pins (${rows.length}건${breakdown})`,
    summary: rows.length > 0 ? `총 ${rows.length}개 핀 반환${breakdown}` : '조건에 일치하는 핀이 없습니다.',
    rows,
    focusTargets,
  }
}

async function runGetPinsQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'get_pins' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: 'get_pins', title: 'get_pins 조회', summary: '로드된 도면이 없습니다.', rows: [] }
  }
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, query.limit ?? 20))
  const scope = query.pinScope ?? 'all'
  const syncRes = runGetPinsSyncFallback(host, query)
  const rows: Record<string, unknown>[] = [...syncRes.rows]
  const focusTargets: NonNullable<QueryResultEntry['focusTargets']> = [...(syncRes.focusTargets || [])]

  // 3) Std-Cell Physical Pins when a specific cell is requested
  let cellPinCount = 0
  let cellHint = ''
  if ((scope === 'cell' || (scope === 'all' && Boolean(query.cell))) && rows.length < limit && pane.cellNamePackStore) {
    const targetCellQuery = query.cell || (query.pattern && query.pattern.includes('/') ? query.pattern.slice(0, query.pattern.lastIndexOf('/')) : '')
    const pinMatcher = query.pattern && query.pattern !== '*' ? compileWildcardMatcher(query.pattern.includes('/') ? query.pattern.slice(query.pattern.lastIndexOf('/') + 1) : query.pattern) : null
    const layerUpper = query.layer ? query.layer.trim().toUpperCase() : ''
    if (targetCellQuery) {
      const exactMap = await pane.cellNamePackStore.lookupExactBatch([targetCellQuery], signal)
      let matchedCells: ResolvedCellNameEntry[] = [...exactMap.values()]
      if (!matchedCells.length) {
        const searchRes = await pane.cellNamePackStore.searchCells(targetCellQuery, { limit: 5, maxBlocks: 12 }, signal)
        matchedCells = searchRes.items
      }
      if (matchedCells.length && pane.cellPackStore && pane.pinPackStore) {
        for (const cEntry of matchedCells) {
          if (rows.length >= limit) break
          const found = pane.cellPackStore.findCellByOrigin(cEntry.x, cEntry.y, {
            preferredPath: cEntry.parentPath,
            kind: cEntry.kind,
          })
          const hit = found.hit
          if (!hit) {
            cellHint = `${cEntry.fullPath} (${cEntry.x.toFixed(1)}, ${cEntry.y.toFixed(1)}) 셀 청크 미캐시 — 해당 셀로 확대하면 물리 핀이 로드됩니다.`
            continue
          }
          const pinInfo = pane.pinPackStore.getCellPinInfo(hit)
          if (!pinInfo) {
            cellHint = `${cEntry.fullPath} (${cEntry.x.toFixed(1)}, ${cEntry.y.toFixed(1)})의 핀 청크 미캐시 — 해당 셀로 확대하면 물리 핀이 자동 로드됩니다.`
            continue
          }
          for (const pin of pinInfo.pins) {
            if (pinMatcher && !pinMatcher(pin.name)) continue
            if (query.direction && pin.direction !== query.direction) continue
            if (layerUpper && !pin.layers.some(l => l.toUpperCase() === layerUpper)) continue
            cellPinCount++
            rows.push({
              name: `${cEntry.fullPath}/${pin.name}`,
              pin_scope: 'cell',
              direction: pin.direction,
              x: Number(pin.cx.toFixed(2)),
              y: Number(pin.cy.toFixed(2)),
              layer: pin.layers.join(',') || '-',
              use: pin.use,
              cell: cEntry.fullPath,
            })
            if (focusTargets.length < 10) {
              focusTargets.push({ label: `[cell pin] ${pin.name}`, point: [pin.cx, pin.cy], paneId: pane.paneId, cell: cEntry })
            }
            if (rows.length >= limit) break
          }
        }
      } else if (matchedCells.length && !pane.pinPackStore) {
        cellHint = '물리 핀 팩(DAFPPIN1)이 로드되지 않았습니다.'
      }
    }
  }

  const note = cellHint ? ` · ${cellHint}` : ''
  const titleSuffix = cellPinCount > 0 ? ` (cell pin +${cellPinCount})` : ''
  return {
    queryType: 'get_pins',
    title: `get_pins (${rows.length}건)${titleSuffix}`,
    summary: rows.length > 0
      ? `총 ${rows.length}개 핀 반환${note}`
      : `조건에 일치하는 핀이 없습니다.${note}`,
    rows,
    focusTargets,
  }
}

async function runNetRoutesDiffQueryAsync(
  host: FloorplanCommandHost,
  query: Extract<FloorplanQuery, { type: 'query.net_routes_diff' }>,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  const pane = resolveTargetPanes(host, query.pane)[0]
  if (!pane?.scene) {
    return { queryType: query.type, title: 'Net Routes ECO Diff', summary: '도면이 로드되지 않았습니다.', rows: [] }
  }
  const fpId = pane.fpId || host.selectedFpId
  const cmpId = host.compareFpId
  if (!host.demo && (!fpId || !cmpId || !host.authRequest)) {
    return {
      queryType: query.type,
      title: 'Net Routes ECO Diff',
      summary: '비교 버전(compareFpId)이 선택되어 있지 않거나 인증 클라이언트가 없습니다.',
      rows: [],
    }
  }
  try {
    const buf = host.demo
      ? buildDemoNetRouteRenderBuffer(pane.scene.die_bbox, 'diff')
      : await fetchNetRouteDiffBinary(
          host.authRequest!,
          fpId,
          cmpId,
          { maxChangedNets: 500, maxSegments: 60_000, includeVias: false },
          signal,
        )
    let nets = buf.meta.changed_nets || []
    if (query.statusFilter && query.statusFilter !== 'all') {
      nets = nets.filter(n => n.status === query.statusFilter)
    }
    if (query.pattern) {
      const m = compileWildcardMatcher(query.pattern)
      nets = nets.filter(n => m(n.name))
    }
    const limited = nets.slice(0, query.limit ?? 40)
    return {
      queryType: query.type,
      title: `Net Routes ECO Diff 변경 넷 ${limited.length}개 (전체 ${nets.length}개)`,
      summary: `추가 ${nets.filter(n => n.status === 'added').length} · 수정 ${nets.filter(n => n.status === 'modified').length} · 삭제 ${nets.filter(n => n.status === 'removed').length}`,
      rows: limited.map(n => ({
        name: n.name,
        status: n.status,
        before_segments: n.before_segments,
        after_segments: n.after_segments,
        bbox: n.bbox_um ?? null,
      })),
      focusTargets: limited.filter(n => Array.isArray(n.bbox_um) && n.bbox_um.length === 4).slice(0, 12).map(n => ({
        label: `${n.name} (${n.status})`,
        bbox: n.bbox_um as [number, number, number, number],
        paneId: pane.paneId,
      })),
    }
  } catch (err) {
    return {
      queryType: query.type,
      title: 'Net Routes ECO Diff',
      summary: err instanceof Error ? err.message : 'ECO Diff 조회 실패',
      rows: [],
    }
  }
}

/** Async query runner supporting on-demand `DAFPNAME` / `DAFPPIN1` / `DAFPNET1` packs. */
export async function runFloorplanQueryAsync(
  host: FloorplanCommandHost,
  query: FloorplanQuery,
  signal?: AbortSignal,
): Promise<QueryResultEntry> {
  if (query.type === 'get_cells') return runGetCellsQueryAsync(host, query, signal)
  if (query.type === 'get_nets') return runGetNetsQueryAsync(host, query, signal)
  if (query.type === 'get_pins') return runGetPinsQueryAsync(host, query, signal)
  if (query.type === 'query.net_routes_diff') return runNetRoutesDiffQueryAsync(host, query, signal)
  return runFloorplanQuery(host, query)
}

/* -------------------------------------------------------------------------- */
/* Undo Snapshot Capture & Restore                                            */
/* -------------------------------------------------------------------------- */

export function captureUndoSnapshot(host: FloorplanCommandHost, label: string): FloorplanUndoSnapshot {
  return {
    capturedAt: new Date().toLocaleTimeString('ko-KR', { hour12: false }),
    label,
    panes: host.panes.map(p => ({
      paneId: p.paneId,
      viewState: p.canvasHandle?.getViewState() || null,
      auxState: p.canvasHandle ? p.canvasHandle.getCanvasAuxState() : null,
      rulers: p.canvasHandle ? p.canvasHandle.getRulers() : [],
      densityMap: p.activeDensityMap,
      colorBy: p.colorBy,
      moduleLayers: p.moduleLayers.map(l => ({ ...l })),
      selectedInst: p.selectedInst,
      selectedModule: p.selectedModule,
      cellKindFilter: p.cellKindFilter,
      paneViewMode: p.paneViewMode,
      ctsView: { ...p.ctsView },
      inspectorTab: p.inspectorTab,
      ctsPanelTab: p.ctsPanelTab,
    })),
    densityDeltaOn: host.densityDeltaOn,
    compareFpId: host.compareFpId,
    isFullscreen: host.isFullscreen,
    floatingNavCollapsed: host.floatingNavCollapsed,
    cameraSync: host.cameraSync,
    tool: host.tool,
    selectedBistGroup: host.selectedBistGroup,
    selectedSet: Array.from(host.selectedSet),
    highlightAhbOnCanvas: host.highlightAhbOnCanvas,
    overrides: Array.from(host.overrides.entries()).map(([k, v]) => [k, { ...v }]),
    userBounds: host.userBounds.map(b => ({
      ...b,
      points: b.points.map(pt => [pt[0], pt[1]] as [number, number]),
      ...(b.extra_polygons
        ? { extra_polygons: b.extra_polygons.map(poly => poly.map(pt => [pt[0], pt[1]] as [number, number])) }
        : {}),
      member_patterns: [...b.member_patterns],
    })),
    selectedUserBoundId: host.selectedUserBoundId,
    showUserBoundViolations: host.showUserBoundViolations,
    userBlockages: (host.userBlockages || []).map(b => ({
      ...b,
      points: b.points.map(pt => [pt[0], pt[1]] as [number, number]),
    })),
    selectedBlockageId: host.selectedBlockageId ?? null,
    ahbSramList: (host.ahbSramList || []).map(a => ({ ...a })),
    datapaths: (host.datapaths || []).map(d => ({
      ...d,
      waypoints: d.waypoints.map(wp => ({ ...wp })),
    })),
    showStepProgression: Boolean(host.showStepProgression),
    reviewPins: host.reviewPins.map(p => ({ ...p })),
    checklistVerdicts: host.checklistVerdicts.map(v => ({ ...v })),
    checklistViews: JSON.parse(JSON.stringify(host.checklistViews)) as Record<string, ChecklistViewConfig[]>,
    customViews: JSON.parse(JSON.stringify(host.customViews)) as ChecklistViewConfig[],
    overallVerdict: host.overallVerdict,
    summaryNote: host.summaryNote,
    wizardStep: host.wizardStep,
  }
}

export function restoreUndoSnapshot(host: FloorplanCommandHost, snap: FloorplanUndoSnapshot): void {
  for (const ps of snap.panes) {
    const pane = host.panes.find(p => p.paneId === ps.paneId)
    if (!pane) continue
    pane.setCtsView({ ...ps.ctsView })
    pane.setDensityMap(ps.densityMap)
    pane.setColorBy(ps.colorBy)
    pane.setModuleLayers(ps.moduleLayers.map(l => ({ ...l })))
    pane.setSelectedInst(ps.selectedInst)
    pane.setSelectedModule(ps.selectedModule)
    if (ps.cellKindFilter !== undefined) pane.setCellKindFilter?.(ps.cellKindFilter)
    if (ps.paneViewMode !== undefined) pane.setPaneViewMode?.(ps.paneViewMode)
    pane.setInspectorTab(ps.inspectorTab)
    pane.setCtsPanelTab(ps.ctsPanelTab)
    if (pane.canvasHandle) {
      if (ps.viewState) pane.canvasHandle.applyViewState(ps.viewState)
      if (ps.auxState) {
        pane.canvasHandle.setHeatmapOptions({
          vtMinLvtPct: ps.auxState.vtMinLvtPct,
          vtSplitLlp: ps.auxState.vtSplitLlp,
          vtFocusClass: ps.auxState.vtFocusClass,
          vtFilterMode: ps.auxState.vtFilterMode,
          driveFocusBucket: ps.auxState.driveFocusBucket,
          driveMinPct: ps.auxState.driveMinPct,
          routingLayerId: ps.auxState.routingLayerId,
          routingMinPct: ps.auxState.routingMinPct,
        })
        pane.canvasHandle.setFloatingPanels({
          modLegendOpen: ps.auxState.modLegendOpen,
          ctsLegendOpen: ps.auxState.ctsLegendOpen,
          ptPanelOpen: ps.auxState.ptPanelOpen,
        })
        pane.canvasHandle.setPhysicalPinsState({
          enabled: ps.auxState.showPhysicalPins,
          colorMode: ps.auxState.pinColorMode,
        })
        if (!ps.auxState.netRouteEnabled) {
          pane.canvasHandle.setNetRoutesState({ enabled: false })
        }
        pane.canvasHandle.setSandboxSnapOptions({
          enabled: ps.auxState.snapEnabled,
          gridUm: ([0, 1, 5, 10].includes(ps.auxState.snapUm) ? ps.auxState.snapUm : 5) as 0 | 1 | 5 | 10,
        })
      }
      pane.canvasHandle.setRulers(ps.rulers)
    }
  }
  host.setDensityDeltaOn(snap.densityDeltaOn)
  host.setCompareFpId(snap.compareFpId)
  host.setFullscreen(snap.isFullscreen)
  host.setFloatingNavCollapsed(snap.floatingNavCollapsed)
  host.setCameraSync(snap.cameraSync)
  host.setTool(snap.tool)
  host.setSelectedBistGroup(snap.selectedBistGroup)
  host.setSelectedSet(new Set(snap.selectedSet))
  host.setHighlightAhbOnCanvas(snap.highlightAhbOnCanvas)
  host.setOverrides(new Map(snap.overrides.map(([k, v]) => [k, { ...v }])))
  host.setUserBounds(snap.userBounds)
  host.setSelectedUserBoundId(snap.selectedUserBoundId)
  host.setShowUserBoundViolations(snap.showUserBoundViolations)
  host.setUserBlockages?.(snap.userBlockages)
  host.setSelectedBlockageId?.(snap.selectedBlockageId)
  host.setAhbSramList?.(snap.ahbSramList)
  host.setDatapaths?.(snap.datapaths)
  host.setShowStepProgression?.(snap.showStepProgression)
  host.setReviewPins(snap.reviewPins)
  host.setChecklistVerdicts(snap.checklistVerdicts)
  host.restoreChecklistViewsState(
    JSON.parse(JSON.stringify(snap.checklistViews)) as Record<string, ChecklistViewConfig[]>,
    JSON.parse(JSON.stringify(snap.customViews)) as ChecklistViewConfig[],
  )
  host.setOverallVerdict(snap.overallVerdict)
  host.setSummaryNote(snap.summaryNote)
  host.setWizardStep(snap.wizardStep)
}

/* -------------------------------------------------------------------------- */
/* Deterministic Action Executor (Scope A + B)                                */
/* -------------------------------------------------------------------------- */

function resolveSandboxTargetMacros(
  host: FloorplanCommandHost,
  explicitTargets?: string[],
): EffectiveMacroBox[] {
  const primary = host.panes.find(p => p.isPrimary)
  if (!primary?.scene) return []
  const eff = getEffectiveMacrosForPane(host, primary)
  if (explicitTargets?.length) {
    const out = new Map<string, EffectiveMacroBox>()
    for (const q of explicitTargets) {
      for (const m of findMatchingMacros(eff, q)) out.set(m.inst_name, m)
    }
    return Array.from(out.values())
  }
  if (host.selectedSet.size > 0) {
    return eff.filter(m => host.selectedSet.has(m.inst_name))
  }
  if (primary.selectedInst) {
    const hit = eff.find(m => m.inst_name === primary.selectedInst)
    return hit ? [hit] : []
  }
  return []
}

function resolveChecklistItemForCommand(
  host: FloorplanCommandHost,
  spec: { stepIndex?: number; itemId?: string; itemQuery?: string },
): ChecklistItemSummary | null {
  const items = host.checklistItems
  if (!items.length) return null
  if (spec.itemId) {
    const exact = items.find(it => it.id === spec.itemId)
    if (exact) return exact
  }
  if (spec.stepIndex !== undefined) {
    const byNum = items.find(it => it.number === spec.stepIndex)
    if (byNum) return byNum
  }
  if (spec.itemQuery) {
    const q = spec.itemQuery.trim().toLowerCase()
    const m = compileWildcardMatcher(spec.itemQuery)
    const hit = items.find(it => it.id.toLowerCase() === q || it.title.toLowerCase() === q)
      || items.find(it => m(it.title) || m(it.id))
    if (hit) return hit
  }
  if (host.activeChecklistView) {
    const active = items.find(it => it.id === host.activeChecklistView?.itemId)
    if (active) return active
  }
  if (typeof host.wizardStep === 'number' && items[host.wizardStep]) {
    return items[host.wizardStep]
  }
  return null
}

function resolveViewInChecklistItem(
  host: FloorplanCommandHost,
  item: ChecklistItemSummary,
  spec: { viewId?: string; viewIndex?: number; viewCaption?: string },
  preferActive = false,
): { id: string; caption: string; index: number } | null {
  const views = item.views
  if (!views.length) return { id: 'v1', caption: item.title, index: 1 }
  if (spec.viewId) {
    const idx = views.findIndex(v => v.id === spec.viewId)
    if (idx >= 0) return { id: views[idx].id, caption: views[idx].caption, index: idx + 1 }
  }
  if (spec.viewIndex !== undefined) {
    const idx = spec.viewIndex - 1
    if (idx >= 0 && idx < views.length) return { id: views[idx].id, caption: views[idx].caption, index: idx + 1 }
    return null
  }
  if (spec.viewCaption) {
    const m = compileWildcardMatcher(spec.viewCaption)
    const idx = views.findIndex(v => m(v.caption))
    if (idx >= 0) return { id: views[idx].id, caption: views[idx].caption, index: idx + 1 }
    return null
  }
  if (preferActive && host.activeChecklistView?.itemId === item.id) {
    const idx = views.findIndex(v => v.id === host.activeChecklistView?.viewId)
    if (idx >= 0) return { id: views[idx].id, caption: views[idx].caption, index: idx + 1 }
  }
  return { id: views[0].id, caption: views[0].caption, index: 1 }
}

function resolveCustomViewForCommand(
  host: FloorplanCommandHost,
  spec: { viewId?: string; viewIndex?: number; caption?: string },
  preferActive = false,
): { view: ChecklistViewConfig; index: number } | null {
  const list = host.customViews
  if (!list.length) return null
  if (spec.viewId) {
    const idx = list.findIndex(v => v.id === spec.viewId)
    if (idx >= 0) return { view: list[idx], index: idx + 1 }
  }
  if (spec.viewIndex !== undefined) {
    const idx = spec.viewIndex - 1
    if (idx >= 0 && idx < list.length) return { view: list[idx], index: idx + 1 }
    return null
  }
  if (spec.caption) {
    const m = compileWildcardMatcher(spec.caption)
    const idx = list.findIndex(v => m(v.caption))
    if (idx >= 0) return { view: list[idx], index: idx + 1 }
    return null
  }
  if (preferActive && host.activeCustomViewId) {
    const idx = list.findIndex(v => v.id === host.activeCustomViewId)
    if (idx >= 0) return { view: list[idx], index: idx + 1 }
  }
  return { view: list[0], index: 1 }
}

function waitForPostRenderFlush(): Promise<void> {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    } else {
      setTimeout(resolve, 16)
    }
  })
}

export async function executeFloorplanActions(
  host: FloorplanCommandHost,
  actions: FloorplanAction[],
  opts?: { label?: string },
): Promise<ActionExecutionReport> {
  const applied: ActionTraceItem[] = []
  const skipped: ActionTraceItem[] = []
  const pendingConfirmations: FloorplanAction[] = []
  let capturedSnapshotDataUrl: string | undefined

  const immediateActions = actions.filter(a => classifyActionRisk(a) < 2)
  const undoSnapshot = immediateActions.length > 0
    ? captureUndoSnapshot(host, opts?.label || describeActionShort(immediateActions[0]))
    : null

  // Track working mutable copies within a single multi-action batch so chained actions
  // (e.g. sandbox.select_macros -> sandbox.align -> sandbox.stack, or bound.add_box -> bound.focus)
  // see each other immediately before React re-renders!
  let workingSelectedSet = new Set(host.selectedSet)
  let workingOverrides = new Map(host.overrides)
  let workingUserBounds = [...host.userBounds]
  let workingUserBlockages = [...(host.userBlockages || [])]
  let workingAhbSramList = [...(host.ahbSramList || [])]
  let workingDatapaths = [...(host.datapaths || [])]
  let workingReviewPins = [...host.reviewPins]
  let workingChecklistVerdicts = [...host.checklistVerdicts]

  const resolveBatchTargets = (explicitTargets?: string[]): EffectiveMacroBox[] => {
    const primary = host.panes.find(p => p.isPrimary)
    if (!primary?.scene) return []
    const eff = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
    if (explicitTargets?.length) {
      const out = new Map<string, EffectiveMacroBox>()
      for (const q of explicitTargets) {
        for (const m of findMatchingMacros(eff, q)) out.set(m.inst_name, m)
      }
      return Array.from(out.values())
    }
    if (workingSelectedSet.size > 0) {
      return eff.filter(m => workingSelectedSet.has(m.inst_name))
    }
    return resolveSandboxTargetMacros(host)
  }

  for (const action of actions) {
    const riskTier = classifyActionRisk(action)
    const label = describeActionShort(action)

    if (riskTier === 2) {
      pendingConfirmations.push(action)
      applied.push({
        actionType: action.type,
        label,
        status: 'confirm',
        detail: 'DB 저장/외부 반영 작업은 사용자 확인 후 실행됩니다.',
        riskTier,
      })
      continue
    }

    const record = (ok: boolean, detail: string) => {
      const entry: ActionTraceItem = { actionType: action.type, label, status: ok ? 'applied' : 'skipped', detail, riskTier }
      if (ok) applied.push(entry)
      else skipped.push(entry)
    }

    try {
      switch (action.type) {
        /* ── A1. Camera & Viewport ── */
        case 'camera.fit': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (p.canvasHandle) {
              p.canvasHandle.fitToDie()
              cnt++
            }
          }
          record(cnt > 0, cnt > 0 ? `${cnt}개 창 화면 맞춤` : '대상 캔버스를 찾지 못했습니다.')
          break
        }

        case 'camera.pan_zoom': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            const cur = p.canvasHandle?.getViewState()
            if (p.canvasHandle && cur) {
              p.canvasHandle.setCamera({
                zoom: action.zoom ?? cur.zoom,
                panX: action.panX ?? cur.panX,
                panY: action.panY ?? cur.panY,
              })
              cnt++
            }
          }
          record(cnt > 0, cnt > 0 ? `카메라 조정 (${cnt}개 창)` : '대상 캔버스를 찾지 못했습니다.')
          break
        }

        case 'camera.focus_point': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (p.canvasHandle) {
              p.canvasHandle.focusPoint(action.x, action.y, action.minZoom ?? 2.4)
              cnt++
            }
          }
          record(cnt > 0, cnt > 0 ? `(${Math.round(action.x)}, ${Math.round(action.y)}) µm 이동` : '대상 캔버스 없음')
          break
        }

        case 'camera.focus_bbox': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (p.canvasHandle) {
              p.canvasHandle.focusBbox(action.bbox, action.paddingRatio)
              cnt++
            }
          }
          record(cnt > 0, cnt > 0 ? `영역 [${action.bbox.map(v => Math.round(v)).join(', ')}] 확대` : '대상 캔버스 없음')
          break
        }

        case 'camera.focus_cell': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene || !pane.canvasHandle) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const minZoom = action.minZoom ?? 8
          // 1) Try Hard Macro exact/wildcard match first
          if (action.name) {
            const macros = getEffectiveMacrosForPane(host, pane)
            const exactMacro = macros.find(m => m.inst_name.toLowerCase() === action.name!.toLowerCase())
            const matchedMacros = exactMacro ? [exactMacro] : (action.x === undefined ? findMatchingMacros(macros, action.name) : [])
            if (matchedMacros.length > 0) {
              const m = matchedMacros[0]
              pane.canvasHandle.focusBbox(macroBoundsOf(m), 0.35)
              pane.setSelectedInst(m.inst_name)
              pane.setHighlightedCell?.(null)
              record(true, `매크로 ${m.inst_name} 확대`)
              break
            }
          }
          // 2) Direct coordinates supplied (e.g. from get_cells result)
          if (action.x !== undefined && action.y !== undefined) {
            pane.canvasHandle.focusPoint(action.x, action.y, minZoom)
            if (action.name && pane.setHighlightedCell) {
              const { parentPath, leafName } = splitCellInstancePath(action.name)
              pane.setHighlightedCell({
                fullPath: action.name,
                parentPath,
                leafName,
                x: action.x,
                y: action.y,
                kind: 'std',
              })
              if (pane.cellNamePackStore) {
                void pane.cellNamePackStore.lookupExactBatch([action.name]).then(map => {
                  const exact = map.get(action.name!)
                  if (exact) pane.setHighlightedCell?.(exact)
                }).catch(() => undefined)
              }
            }
            record(true, `${action.name || `(${Math.round(action.x)}, ${Math.round(action.y)})`} 확대`)
            break
          }
          // 3) Name-only std-cell lookup via cellNamePackStore
          if (action.name && pane.cellNamePackStore) {
            const targetName = action.name
            void pane.cellNamePackStore.lookupExactBatch([targetName]).then(async map => {
              let entry = map.get(targetName) || [...map.values()][0] || null
              if (!entry) {
                const sr = await pane.cellNamePackStore!.searchCells(targetName, { limit: 1, maxBlocks: 16 })
                entry = sr.items[0] || null
              }
              if (entry) {
                pane.setHighlightedCell?.(entry)
                pane.canvasHandle?.focusPoint(entry.x, entry.y, minZoom)
              }
            }).catch(() => undefined)
            record(true, `셀 '${targetName}' 위치 조회 후 확대`)
            break
          }
          record(false, `'${action.name || ''}' 셀을 찾지 못했습니다.`)
          break
        }

        case 'camera.focus_macro': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene || !pane.canvasHandle) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const macros = getEffectiveMacrosForPane(host, pane)
          const matches = findMatchingMacros(macros, action.query)
          if (!matches.length) {
            record(false, `'${action.query}'와 일치하는 매크로가 없습니다.`)
            break
          }
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
          for (const m of matches.slice(0, 12)) {
            const [mx0, my0, mx1, my1] = macroBoundsOf(m)
            if (mx0 < x0) x0 = mx0
            if (my0 < y0) y0 = my0
            if (mx1 > x1) x1 = mx1
            if (my1 > y1) y1 = my1
          }
          pane.canvasHandle.focusBbox([x0, y0, x1, y1], 0.35)
          if (action.select !== false) {
            pane.setSelectedInst(matches[0].inst_name)
          }
          record(true, `${matches[0].inst_name}${matches.length > 1 ? ` 외 ${matches.length - 1}개` : ''} 확대`)
          break
        }

        case 'camera.focus_module': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene || !pane.canvasHandle) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const hits = findMatchingModulePaths(pane, [action.query])
          if (!hits.length) {
            record(false, `'${action.query}'와 일치하는 모듈을 찾지 못했습니다.`)
            break
          }
          const top = hits[0]
          if (action.highlight !== false) {
            const existing = pane.moduleLayers.some(l => l.path === top.path)
            if (!existing) {
              const used = new Set(pane.moduleLayers.map(l => l.color))
              const color = MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[pane.moduleLayers.length % MODULE_PALETTE.length]
              pane.setModuleLayers([...pane.moduleLayers, { path: top.path, color }])
            }
          }
          pane.setSelectedModule(top.path)
          if (top.bbox) {
            pane.canvasHandle.focusBbox(top.bbox, 0.25)
            record(true, `모듈 '${top.path}' 확대`)
          } else {
            record(true, `모듈 '${top.path}' 강조 (좌표 범위 정보 없음)`)
          }
          break
        }

        case 'viewport.set_fullscreen': {
          host.setFullscreen(action.enabled)
          record(true, action.enabled ? '전체화면 모드 전환' : '일반 화면 복귀')
          break
        }

        /* ── A2. Layers, Styling & Heatmaps ── */
        case 'view.set_layers': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            const cur = p.canvasHandle?.getViewState()
            if (p.canvasHandle && cur) {
              const merged = { ...cur.layers, ...action.layers }
              if (action.layers.pinLabels === true) merged.pins = true
              p.canvasHandle.applyViewState({ layers: merged })
              cnt++
            }
          }
          record(cnt > 0, cnt > 0 ? `레이어 업데이트 (${cnt}개 창)` : '대상 캔버스 없음')
          break
        }

        case 'view.set_color_by': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) p.setColorBy(action.colorBy)
          if (action.bistGroup !== undefined) {
            host.setSelectedBistGroup(action.bistGroup)
          }
          record(targets.length > 0, `컬러 모드 '${action.colorBy}'`)
          break
        }

        case 'view.set_cell_style': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (p.canvasHandle) {
              p.canvasHandle.applyViewState({
                cellLabelMode: action.labelMode,
              })
              cnt++
            }
          }
          record(cnt > 0, '셀 라벨 모드 변경')
          break
        }

        case 'view.set_ahb_highlight': {
          host.setHighlightAhbOnCanvas(action.enabled)
          record(true, action.enabled ? 'AHB SRAM 강조 활성화' : 'AHB SRAM 강조 해제')
          break
        }

        case 'heatmap.set': {
          const targets = resolveTargetPanes(host, action.pane)
          const mode = normalizeDensityMapMode(action.mode)
          let cnt = 0
          let note = ''
          for (const p of targets) {
            if (mode === 'routing_density' && !p.routingPackStore) {
              if (p.hasRoutingPack && p.requestRoutingPack) {
                p.requestRoutingPack()
              } else {
                note = 'Routing 팩이 로드되지 않았습니다.'
                continue
              }
            }
            if (mode !== 'off') {
              if (p.isPrimary && host.densityDeltaOn) host.setDensityDeltaOn(false)
              if (p.ctsView.enabled) p.setCtsView({ ...p.ctsView, enabled: false })
            }
            p.setDensityMap(mode)
            if (p.canvasHandle) {
              p.canvasHandle.applyViewState({ densityMap: mode })
              const resolvedLayerId = mode === 'routing_density' && action.routingLayer !== undefined
                ? resolveRoutingLayerId(p.routingPackStore, action.routingLayer)
                : null
              p.canvasHandle.setHeatmapOptions({
                ...(action.vtMinLvtPct !== undefined ? { vtMinLvtPct: action.vtMinLvtPct } : {}),
                ...(action.vtSplitLlp !== undefined ? { vtSplitLlp: action.vtSplitLlp } : {}),
                ...(action.vtFocusClass !== undefined ? { vtFocusClass: action.vtFocusClass } : {}),
                ...(action.vtFilterMode !== undefined ? { vtFilterMode: action.vtFilterMode } : {}),
                ...(action.vtTargetPct !== undefined ? { vtTargetPct: action.vtTargetPct } : {}),
                ...(action.driveFocusBucket !== undefined ? { driveFocusBucket: action.driveFocusBucket } : {}),
                ...(action.driveMinPct !== undefined ? { driveMinPct: action.driveMinPct } : {}),
                ...(resolvedLayerId !== null ? { routingLayerId: resolvedLayerId } : {}),
                ...(action.routingMinPct !== undefined ? { routingMinPct: action.routingMinPct } : {}),
              })
            }
            cnt++
          }
          record(cnt > 0, cnt > 0 ? `히트맵 '${mode}' 적용` : (note || '대상 캔버스 없음'))
          break
        }

        case 'pins.set_state': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (!p.canvasHandle || (!p.pinPackStore && action.enabled !== false)) continue
            p.canvasHandle.setPhysicalPinsState({
              enabled: action.enabled,
              colorMode: action.colorMode,
            })
            cnt++
          }
          record(cnt > 0, cnt > 0 ? '물리 핀 표시 상태 변경' : '물리 핀 팩(DAFPPIN1)이 로드되지 않았습니다.')
          break
        }

        case 'routes.set_state': {
          const targets = resolveTargetPanes(host, action.pane)
          let okAny = false
          let lastMsg = '대상 캔버스 없음'
          for (const p of targets) {
            if (!p.canvasHandle) continue
            const res = p.canvasHandle.setNetRoutesState({
              enabled: action.enabled,
              mode: action.mode,
              showVias: action.showVias,
              opacity: action.opacity,
              showDiffContext: action.showDiffContext,
              forceViewport: action.forceViewport,
              layers: action.layers,
            })
            lastMsg = res.detail
            if (res.ok) okAny = true
          }
          record(okAny, lastMsg)
          break
        }

        case 'routes.search': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.searchNetRoutes(action.query, action.kind || 'prefix', action.enable !== false)
          record(res.ok, res.detail)
          break
        }

        case 'routes.focus_pin': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.focusMatchedNetPin({
            pinId: action.pinId,
            index: action.index,
            pinName: action.pinName,
          })
          record(res.ok, res.detail)
          break
        }

        case 'cells.set_filter': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (p.setCellKindFilter) {
              p.setCellKindFilter(action.kind)
              cnt++
            }
          }
          record(cnt > 0, `셀 종류 필터 → ${action.kind.toUpperCase()}`)
          break
        }

        case 'cells.select': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          if (action.mode === 'clear') {
            const res = pane.canvasHandle.controlCellsSelection({ mode: 'clear', selectMode: action.selectMode })
            record(res.ok, res.detail)
            break
          }
          const entries: ResolvedCellNameEntry[] = []
          const nameStore = pane.cellNamePackStore
          const limit = Math.min(200, Math.max(1, action.limit ?? 50))
          if (nameStore) {
            const kindFilter: CellKindFilter = action.cellType === 'normal'
              ? 'std'
              : (action.cellType === 'ff' || action.cellType === 'lat' || action.cellType === 'seq' ? action.cellType : 'all')
            if (action.names?.length) {
              for (const nm of action.names) {
                const hits = await nameStore.searchCells(nm, { limit: 12, kindFilter })
                const exact = hits.items.find(h => h.fullPath.toLowerCase() === nm.toLowerCase()) || hits.items[0]
                if (exact && !entries.some(e => e.fullPath === exact.fullPath)) entries.push(exact)
                if (entries.length >= limit) break
              }
            } else if (action.pattern || action.bbox || action.cellType) {
              const queryStr = (action.pattern || '').replace(/^\*+|\*+$/g, '')
              const hits = await nameStore.searchCells(queryStr, { limit: Math.min(500, limit * 3), kindFilter })
              const matcher = action.pattern ? compileWildcardMatcher(action.pattern) : null
              for (const h of hits.items) {
                if (matcher && !matcher(h.fullPath)) continue
                if (action.bbox && !pointInBbox(h.x, h.y, action.bbox)) continue
                entries.push(h)
                if (entries.length >= limit) break
              }
            }
          }
          if (!entries.length && (action.names?.length || action.pattern || action.bbox)) {
            record(false, '조건과 일치하는 표준셀을 찾지 못했습니다 (DAFPNAME 필요).')
            break
          }
          const res = pane.canvasHandle.controlCellsSelection({
            mode: action.mode || 'replace',
            entries,
            focus: action.focus,
            selectMode: action.selectMode,
          })
          record(res.ok, res.detail)
          break
        }

        case 'cells.paint': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.controlCellsPaint({
            action: action.action,
            color: action.color,
            focus: action.focus,
          })
          record(res.ok, res.detail)
          break
        }

        case 'cells.clear_highlight': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) {
            p.setHighlightedCell?.(null)
            p.canvasHandle?.controlCellsSelection({ mode: 'clear' })
          }
          record(targets.length > 0, '셀 강조 및 선택 해제')
          break
        }

        case 'heatmap.set_delta': {
          if (action.enabled) {
            let cmpId = host.compareFpId
            if (action.compareStep || action.compareFpId) {
              const hit = resolveVersionByStepOrId(host, action.compareStep, action.compareFpId)
              if (hit) {
                host.setCompareFpId(hit.id)
                cmpId = hit.id
              }
            } else if (!cmpId) {
              const prev = resolveVersionByStepOrId(host, 'prev')
              if (prev) {
                host.setCompareFpId(prev.id)
                cmpId = prev.id
              }
            }
            if (!cmpId) {
              record(false, '비교할 이전 스텝/버전이 없습니다.')
              break
            }
            const primary = host.panes.find(p => p.isPrimary)
            if (primary?.ctsView.enabled) primary.setCtsView({ ...primary.ctsView, enabled: false })
            host.setDensityDeltaOn(true)
            record(true, '밀도 Δ 비교 히트맵 활성화')
          } else {
            host.setDensityDeltaOn(false)
            record(true, '밀도 Δ 비교 비활성화')
          }
          break
        }

        /* ── A3. Macro & Module Coloring / Groups ── */
        case 'macros.highlight': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allMacros = getEffectiveMacrosForPane(host, pane)
          const matched = filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
            patterns: action.patterns,
            kind: action.kind,
            side: action.side,
            bbox: action.bbox,
            master: action.master,
            bistGroup: action.bistGroup,
            module: action.module,
          }).slice(0, 500)
          if (!matched.length) {
            const conds = [
              action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
              action.kind && action.kind !== 'all' ? action.kind.toUpperCase() : '',
              action.master ? `master=${action.master}` : '',
              action.patterns?.length ? action.patterns.slice(0, 3).join(', ') : '',
            ].filter(Boolean).join(' · ')
            record(false, `조건(${conds || '전체'})과 일치하는 매크로가 없습니다. (전체 매크로 ${allMacros.length}개)`)
            break
          }
          const base = action.clearPrevious ? [] : [...pane.moduleLayers]
          const used = new Set(base.map(l => l.color))
          const color = action.color || MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[base.length % MODULE_PALETTE.length]
          const kindLabel = action.kind === 'sram'
            ? 'SRAM'
            : action.kind === 'ip'
              ? 'Hard IP'
              : action.kind === 'non_sram'
                ? '비-SRAM 매크로'
                : '매크로'
          const defaultGroup = [
            action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
            kindLabel,
            action.master || action.bistGroup || action.module || (!action.side && action.patterns?.length === 1 ? action.patterns[0] : ''),
          ].filter(Boolean).join(' ')
          const groupName = action.groupName || defaultGroup || '선택 매크로'
          const gid = `grp_mac_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
          const matchedNames = new Set(matched.map(m => m.inst_name))
          const nextLayers = base.filter(l => !matchedNames.has(l.path))
          let minX = Infinity
          let minY = Infinity
          let maxX = -Infinity
          let maxY = -Infinity
          matched.forEach((m, idx) => {
            const b = macroBoundsOf(m)
            if (b[0] < minX) minX = b[0]
            if (b[1] < minY) minY = b[1]
            if (b[2] > maxX) maxX = b[2]
            if (b[3] > maxY) maxY = b[3]
            nextLayers.push({
              path: m.inst_name,
              color: action.distinctColors ? MODULE_PALETTE[(base.length + idx) % MODULE_PALETTE.length] : color,
              isMacro: true,
              ...(action.distinctColors ? {} : { groupId: gid, groupName }),
              ...(action.patterns?.[0] ? { matchPattern: action.patterns[0] } : {}),
            })
          })
          pane.setModuleLayers(nextLayers)
          if (action.focusFirst && Number.isFinite(minX) && pane.canvasHandle) {
            pane.canvasHandle.focusBbox([minX, minY, maxX, maxY], 0.2)
          }
          record(true, `${groupName} ${matched.length}개 색칠`)
          break
        }

        case 'modules.highlight': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allMacros = getEffectiveMacrosForPane(host, pane)
          const hasMacroFilter = Boolean(action.kind || action.side || action.bbox || action.master || action.bistGroup)
          const rawPatterns = action.patterns?.length ? action.patterns : (action.module ? [action.module] : [])

          let moduleHits: { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }[] = []
          const macroHitMap = new Map<string, EffectiveMacroBox>()

          if (hasMacroFilter) {
            for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
              patterns: action.patterns,
              kind: action.kind,
              side: action.side,
              bbox: action.bbox,
              master: action.master,
              bistGroup: action.bistGroup,
              module: action.module,
            }).slice(0, 500)) {
              macroHitMap.set(m.inst_name, m)
            }
          } else {
            const exactMacroByLower = new Map(allMacros.map(m => [normalizePathPattern(m.inst_name).toLowerCase(), m]))
            const nonExactPatterns: string[] = []
            for (const pat of rawPatterns) {
              const exactM = exactMacroByLower.get(normalizePathPattern(pat).toLowerCase())
              if (exactM) {
                macroHitMap.set(exactM.inst_name, exactM)
              } else {
                nonExactPatterns.push(pat)
              }
            }
            if (nonExactPatterns.length > 0) {
              const unmatchedForMacro: string[] = []
              const collectedModules = new Map<string, { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }>()
              for (const pat of nonExactPatterns) {
                const patMods = findMatchingModulePaths(pane, [pat])
                if (patMods.length > 0) {
                  for (const h of patMods) collectedModules.set(h.path, h)
                } else {
                  unmatchedForMacro.push(pat)
                }
              }
              moduleHits = deduplicateAncestorPaths(Array.from(collectedModules.values()))
                .sort((a, b) => b.areaUm2 - a.areaUm2 || b.cellCount - a.cellCount)
                .slice(0, 32)
              if (unmatchedForMacro.length > 0) {
                for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, { patterns: unmatchedForMacro }).slice(0, 500)) {
                  macroHitMap.set(m.inst_name, m)
                }
              }
            }
          }

          const macroHits = Array.from(macroHitMap.values())
          if (!moduleHits.length && !macroHits.length) {
            record(false, `패턴(${rawPatterns.join(', ') || '필터'})과 일치하는 모듈 또는 매크로가 없습니다.`)
            break
          }
          const base = action.clearPrevious ? [] : [...pane.moduleLayers]
          const replacePaths = new Set([...moduleHits.map(h => h.path), ...macroHits.map(m => m.inst_name)])
          const nextLayers = base.filter(l => !replacePaths.has(l.path))
          let ci = nextLayers.length
          for (const h of moduleHits) {
            nextLayers.push({
              path: h.path,
              color: action.color || MODULE_PALETTE[ci % MODULE_PALETTE.length],
            })
            ci++
          }
          if (macroHits.length > 0) {
            const used = new Set(nextLayers.map(l => l.color))
            const macColor = action.color || MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[ci % MODULE_PALETTE.length]
            const macGid = `grp_mac_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
            const macGroupName = [
              action.side ? SPATIAL_SIDE_KO_LABEL[action.side] : '',
              action.kind === 'sram' ? 'SRAM' : action.kind === 'ip' ? 'Hard IP' : '매크로',
              action.master || (!action.side && rawPatterns.length === 1 ? rawPatterns[0] : ''),
            ].filter(Boolean).join(' ') || '매크로'
            for (const m of macroHits) {
              nextLayers.push({
                path: m.inst_name,
                color: macColor,
                isMacro: true,
                ...(macroHits.length > 1 || hasMacroFilter ? { groupId: macGid, groupName: macGroupName } : {}),
              })
            }
          }
          pane.setModuleLayers(nextLayers)
          if (action.focusFirst && pane.canvasHandle) {
            if (moduleHits[0]?.bbox) {
              pane.canvasHandle.focusBbox(moduleHits[0].bbox, 0.25)
            } else if (macroHits.length > 0) {
              let minX = Infinity
              let minY = Infinity
              let maxX = -Infinity
              let maxY = -Infinity
              for (const m of macroHits) {
                const b = macroBoundsOf(m)
                if (b[0] < minX) minX = b[0]
                if (b[1] < minY) minY = b[1]
                if (b[2] > maxX) maxX = b[2]
                if (b[3] > maxY) maxY = b[3]
              }
              if (Number.isFinite(minX)) pane.canvasHandle.focusBbox([minX, minY, maxX, maxY], 0.2)
            }
          }
          const summaryParts: string[] = []
          if (moduleHits.length > 0) summaryParts.push(`모듈 ${moduleHits.length}개`)
          if (macroHits.length > 0) summaryParts.push(`매크로 ${macroHits.length}개`)
          record(true, `${summaryParts.join(' · ')} 색칠`)
          break
        }

        case 'modules.color_all': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (action.enabled === false) {
              p.setModuleLayers([])
              p.setSelectedModule('')
              cnt++
              continue
            }
            if (p.cellPackStore) {
              const depth1 = p.cellPackStore.treeRoots.filter(r => r.node.depth === 1)
              const roots = depth1.length ? depth1 : p.cellPackStore.treeRoots
              if (roots.length) {
                p.setModuleLayers(roots.map((r, idx) => ({ path: r.node.path, color: MODULE_PALETTE[idx % MODULE_PALETTE.length] })))
                p.setSelectedModule('')
                cnt++
              }
            } else if (p.scene?.module_regions?.length) {
              p.setModuleLayers(p.scene.module_regions.slice(0, 16).map((mr, idx) => ({
                path: mr.hier_path,
                color: MODULE_PALETTE[idx % MODULE_PALETTE.length],
              })))
              p.setSelectedModule('')
              cnt++
            }
          }
          record(cnt > 0, action.enabled === false ? '모듈 색칠 해제' : `최상위 모듈 전체 색칠 (${cnt}개 창)`)
          break
        }

        case 'modules.clear': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) {
            p.setModuleLayers([])
            p.setSelectedModule('')
          }
          record(targets.length > 0, '모듈 색칠 초기화')
          break
        }

        case 'modules.create_group': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allMacros = getEffectiveMacrosForPane(host, pane)
          const hasMacroFilter = Boolean(action.kind || action.side || action.bbox || action.master || action.bistGroup)
          const rawPatterns = action.patterns?.length ? action.patterns : (action.module ? [action.module] : [])

          let moduleHits: { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }[] = []
          const macroHitMap = new Map<string, EffectiveMacroBox>()

          if (hasMacroFilter) {
            for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, {
              patterns: action.patterns,
              kind: action.kind,
              side: action.side,
              bbox: action.bbox,
              master: action.master,
              bistGroup: action.bistGroup,
              module: action.module,
            }).slice(0, 500)) {
              macroHitMap.set(m.inst_name, m)
            }
          } else {
            const exactMacroByLower = new Map(allMacros.map(m => [normalizePathPattern(m.inst_name).toLowerCase(), m]))
            const nonExactPatterns: string[] = []
            for (const pat of rawPatterns) {
              const exactM = exactMacroByLower.get(normalizePathPattern(pat).toLowerCase())
              if (exactM) {
                macroHitMap.set(exactM.inst_name, exactM)
              } else {
                nonExactPatterns.push(pat)
              }
            }
            if (nonExactPatterns.length > 0) {
              const unmatchedForMacro: string[] = []
              const collectedModules = new Map<string, { path: string; bbox?: [number, number, number, number]; areaUm2: number; cellCount: number }>()
              for (const pat of nonExactPatterns) {
                const patMods = findMatchingModulePaths(pane, [pat])
                if (patMods.length > 0) {
                  for (const h of patMods) collectedModules.set(h.path, h)
                } else {
                  unmatchedForMacro.push(pat)
                }
              }
              moduleHits = deduplicateAncestorPaths(Array.from(collectedModules.values()))
                .sort((a, b) => b.areaUm2 - a.areaUm2 || b.cellCount - a.cellCount)
                .slice(0, 32)
              if (unmatchedForMacro.length > 0) {
                for (const m of filterMacrosByCriteria(allMacros, pane.scene.die_bbox, { patterns: unmatchedForMacro }).slice(0, 500)) {
                  macroHitMap.set(m.inst_name, m)
                }
              }
            }
          }

          const macroHits = Array.from(macroHitMap.values())
          if (!moduleHits.length && !macroHits.length) {
            record(false, `그룹 '${action.groupName}'에 일치하는 모듈 또는 매크로가 없습니다.`)
            break
          }
          const base = action.clearPrevious ? [] : [...pane.moduleLayers]
          const used = new Set(base.map(l => l.color))
          const color = action.color || MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[base.length % MODULE_PALETTE.length]
          const gid = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
          const replacePaths = new Set([...moduleHits.map(h => h.path), ...macroHits.map(m => m.inst_name)])
          const nextLayers = base.filter(l => !replacePaths.has(l.path))
          for (const h of moduleHits) {
            nextLayers.push({
              path: h.path,
              color,
              groupId: gid,
              groupName: action.groupName,
              ...(rawPatterns[0] ? { matchPattern: rawPatterns[0] } : {}),
            })
          }
          for (const m of macroHits) {
            nextLayers.push({
              path: m.inst_name,
              color,
              isMacro: true,
              groupId: gid,
              groupName: action.groupName,
              ...(rawPatterns[0] ? { matchPattern: rawPatterns[0] } : {}),
            })
          }
          pane.setModuleLayers(nextLayers)
          const cntParts: string[] = []
          if (moduleHits.length > 0) cntParts.push(`모듈 ${moduleHits.length}개`)
          if (macroHits.length > 0) cntParts.push(`매크로 ${macroHits.length}개`)
          record(true, `그룹 '${action.groupName}' (${cntParts.join(' · ')}) 생성`)
          break
        }

        case 'modules.manage': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창 없음')
            break
          }
          if (action.operation === 'reset_offsets') {
            pane.canvasHandle?.resetFlowOffsets()
            record(true, '모듈·그룹 라벨/흐름선 위치 초기화')
            break
          }
          const targetStr = (action.target || '').trim()
          if (!targetStr) {
            record(false, '대상 모듈 또는 그룹 이름이 필요합니다.')
            break
          }
          const m = compileWildcardMatcher(targetStr)
          const matchesLayer = (l: ModuleLayer) =>
            l.path.toLowerCase() === targetStr.toLowerCase()
            || (l.groupName && l.groupName.toLowerCase() === targetStr.toLowerCase())
            || (l.groupId && l.groupId === targetStr)
            || m(l.path)
            || Boolean(l.groupName && m(l.groupName))
          const matchedCount = pane.moduleLayers.filter(matchesLayer).length
          if (!matchedCount) {
            record(false, `모듈 또는 그룹 '${targetStr}'을 찾지 못했습니다.`)
            break
          }
          if (action.operation === 'remove') {
            pane.setModuleLayers(pane.moduleLayers.filter(l => !matchesLayer(l)))
            record(true, `'${targetStr}' (${matchedCount}개 레이어) 제거`)
          } else if (action.operation === 'recolor') {
            const color = action.color || MODULE_PALETTE[0]
            pane.setModuleLayers(pane.moduleLayers.map(l => (matchesLayer(l) ? { ...l, color } : l)))
            record(true, `'${targetStr}' 색상 → ${color}`)
          } else if (action.operation === 'rename') {
            const newName = (action.newName || '').trim()
            if (!newName) {
              record(false, '새 그룹 이름이 필요합니다.')
              break
            }
            const gid = `grp_${Date.now().toString(36)}`
            pane.setModuleLayers(pane.moduleLayers.map(l => (matchesLayer(l) ? { ...l, groupId: l.groupId || gid, groupName: newName } : l)))
            record(true, `'${targetStr}' 이름 → '${newName}'`)
          } else if (action.operation === 'ungroup') {
            pane.setModuleLayers(pane.moduleLayers.map(l => {
              if (!matchesLayer(l)) return l
              const { groupId: _g, groupName: _gn, ...rest } = l
              void _g
              void _gn
              return rest
            }))
            record(true, `'${targetStr}' 그룹 해제`)
          }
          break
        }

        /* ── A4. CTS Analysis ── */
        case 'cts.set_state': {
          const targets = resolveTargetPanes(host, action.pane)
          let cnt = 0
          for (const p of targets) {
            if (!p.ctsPackStore && action.enabled !== false) continue
            const next: CtsViewState = { ...p.ctsView }
            if (action.enabled !== undefined) next.enabled = action.enabled
            else if (p.ctsPackStore) next.enabled = true
            if (action.clock !== undefined) {
              if (action.clock === null) {
                next.clockId = null
                next.clockName = null
              } else {
                const cid = resolveClockId(p.ctsPackStore, action.clock)
                if (cid !== null) {
                  next.clockId = cid
                  next.clockName = p.ctsPackStore?.clockNameById.get(cid) || action.clock
                }
              }
            }
            if (action.includeDerivedClocks !== undefined) next.includeDerivedClocks = action.includeDerivedClocks
            if (action.colorBy !== undefined) next.colorBy = action.colorBy
            if (action.routeColorBy !== undefined) next.routeColorBy = action.routeColorBy
            if (action.subtreeBuckets !== undefined) next.subtreeBuckets = action.subtreeBuckets
            if (action.selectedNodeId !== undefined) next.selectedNodeId = action.selectedNodeId
            if (action.longestPathClocks !== undefined && p.ctsPackStore) {
              const ids: number[] = []
              const names: string[] = []
              for (const clkSpec of action.longestPathClocks) {
                const cid = resolveClockId(p.ctsPackStore, clkSpec)
                if (cid !== null && !ids.includes(cid)) {
                  ids.push(cid)
                  names.push(p.ctsPackStore.clockNameById.get(cid) || clkSpec)
                }
              }
              next.longestPathClockIds = ids
              next.longestPathClockNames = names
            }
            if (action.showLongestPathGenPoints !== undefined) next.showLongestPathGenPoints = action.showLongestPathGenPoints
            if (action.showSinks !== undefined) next.showSinks = action.showSinks
            if (action.showMacroSinks !== undefined) next.showMacroSinks = action.showMacroSinks
            if (action.showBounds !== undefined) next.showBounds = action.showBounds
            if (action.showClockCells !== undefined) next.showClockCells = action.showClockCells
            if (action.showTrunkRoutes !== undefined) next.showTrunkRoutes = action.showTrunkRoutes
            if (action.showLeafRoutes !== undefined) next.showLeafRoutes = action.showLeafRoutes
            if (action.highlightNdrShield !== undefined) next.highlightNdrShield = action.highlightNdrShield
            if (action.selectedDepth !== undefined) next.selectedDepth = action.selectedDepth
            if (action.latencyRangePs !== undefined) next.latencyRangePs = action.latencyRangePs
            if (action.skewRangePs !== undefined) next.skewRangePs = action.skewRangePs
            if (action.boundName !== undefined) {
              if (action.boundName === null) {
                next.selectedBoundId = null
                next.boundName = null
              } else if (p.ctsPackStore) {
                const bm = compileWildcardMatcher(action.boundName)
                const bHit = p.ctsPackStore.index.bounds.find(b => bm(b.name))
                if (bHit) {
                  next.selectedBoundId = bHit.id
                  next.boundName = bHit.name
                }
              }
            }
            if (next.enabled && p.activeDensityMap !== 'off') {
              p.setDensityMap('off')
              p.canvasHandle?.applyViewState({ densityMap: 'off' })
            }
            p.setCtsView(next)
            if (next.enabled) p.setInspectorTab('cts')
            if (action.fitLongestPaths && p.canvasHandle) {
              p.canvasHandle.fitCtsLongestPaths()
            }
            cnt++
          }
          record(cnt > 0, cnt > 0 ? 'CTS 오버레이 설정 적용' : 'CTS 팩이 로드되지 않았습니다.')
          break
        }

        case 'cts.focus_sink': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          const store = pane?.ctsPackStore
          if (!pane || !store || !pane.canvasHandle) {
            record(false, 'CTS 팩이 로드되지 않았습니다.')
            break
          }
          let sinkIdx: number | null = null
          if (action.mode === 'index' && action.sinkIdx !== undefined) {
            sinkIdx = action.sinkIdx < store.sinks.count ? action.sinkIdx : null
          } else {
            const qRes = runFloorplanQuery(host, {
              type: 'query.cts_sinks',
              clock: action.clock,
              status: action.mode === 'oob' ? 'oob' : 'all',
              sortBy: action.mode === 'worst_latency' ? 'arrival' : 'skew_abs',
              limit: 1,
              pane: pane.paneId,
            })
            const first = qRes.rows[0]
            if (first && typeof first.sinkIdx === 'number') sinkIdx = first.sinkIdx
          }
          if (sinkIdx === null) {
            record(false, `조건(${action.mode})에 맞는 CTS Sink를 찾지 못했습니다.`)
            break
          }
          const rec = store.getSinkRecord(sinkIdx)
          if (!rec) {
            record(false, `Sink #${sinkIdx} 정보를 읽지 못했습니다.`)
            break
          }
          if (pane.activeDensityMap !== 'off') {
            pane.setDensityMap('off')
            pane.canvasHandle.applyViewState({ densityMap: 'off' })
          }
          pane.setCtsView({
            ...pane.ctsView,
            enabled: true,
            colorBy: action.mode === 'worst_latency' ? 'latency' : action.mode === 'worst_skew' ? 'skew' : pane.ctsView.colorBy,
            selectedSinkIdx: sinkIdx,
            selectedNodeId: null,
          })
          pane.setInspectorTab('cts')
          pane.setCtsPanelTab('sinks')
          pane.canvasHandle.focusPoint(rec.xUm, rec.yUm, action.minZoom ?? 3.2)
          record(true, `${rec.label} (${rec.clockName}, skew=${rec.skewPs ?? '-'}ps, lat=${rec.arrivalPs ?? '-'}ps)`)
          break
        }

        case 'cts.open_tab': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창을 찾지 못했습니다.')
            break
          }
          pane.setInspectorTab('cts')
          pane.setCtsPanelTab(action.tab)
          if (pane.ctsPackStore && !pane.ctsView.enabled) {
            pane.setCtsView({ ...pane.ctsView, enabled: true })
          }
          record(true, `CTS '${action.tab}' 탭 열기`)
          break
        }

        case 'cts.open_tree_split': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          const srcId = pane?.paneId || host.focusedPaneId || PRIMARY_PANE_ID
          if (!host.openCtsTreeSplit) {
            record(false, 'CTS 트리 분할 기능이 연결되지 않았습니다.')
            break
          }
          host.openCtsTreeSplit(srcId, action.axis || 'row', action.graphMode || 'latency')
          record(true, `CTS 클럭 트리 분할 창 열기 (${action.axis || 'row'} · ${action.graphMode || 'latency'})`)
          break
        }

        /* ── A5. Tabs, Split Panes, Scope, UI, Presets, Tools ── */
        case 'tabs.create': {
          host.createWindowTab(action.title)
          record(true, `새 Window 탭 생성${action.title ? ` ('${action.title}')` : ''}`)
          break
        }

        case 'tabs.select': {
          let hit = action.tabId ? host.tabs.find(t => t.id === action.tabId) : undefined
          if (!hit && action.index !== undefined) hit = host.tabs[action.index]
          if (!hit && action.title) {
            const m = compileWildcardMatcher(action.title)
            hit = host.tabs.find(t => m(t.title))
          }
          if (!hit) {
            record(false, '일치하는 탭을 찾지 못했습니다.')
            break
          }
          host.selectViewerTab(hit.id)
          record(true, `탭 '${hit.title}' 전환`)
          break
        }

        case 'tabs.rename': {
          const active = action.tabId ? host.tabs.find(t => t.id === action.tabId) : host.tabs.find(t => t.active)
          if (!active) {
            record(false, '이름을 변경할 탭을 찾지 못했습니다.')
            break
          }
          host.renameViewerTab(active.id, action.title)
          record(true, `탭 이름 → '${action.title}'`)
          break
        }

        case 'tabs.close': {
          const targetTab = action.tabId ? host.tabs.find(t => t.id === action.tabId) : host.tabs.find(t => t.active)
          if (!targetTab || host.tabs.length <= 1) {
            record(false, '마지막 탭은 닫을 수 없습니다.')
            break
          }
          host.closeViewerTab(targetTab.id)
          record(true, `탭 '${targetTab.title}' 닫기`)
          break
        }

        case 'tabs.reorder': {
          const fromTab = action.tabId
            ? host.tabs.find(t => t.id === action.tabId)
            : (action.fromIndex !== undefined ? host.tabs[action.fromIndex] : host.tabs.find(t => t.active))
          if (!fromTab || !host.reorderViewerTabs) {
            record(false, '순서를 변경할 탭을 찾지 못했습니다.')
            break
          }
          const toIdx = Math.max(0, Math.min(host.tabs.length - 1, action.toIndex))
          host.reorderViewerTabs(fromTab.id, toIdx)
          record(true, `탭 '${fromTab.title}' → 위치 #${toIdx + 1}`)
          break
        }

        case 'split.split': {
          const src = resolveTargetPanes(host, action.sourcePane)[0]
          const srcId = src?.paneId || host.focusedPaneId || PRIMARY_PANE_ID
          let targetFpId: string | undefined
          if (action.targetStep) {
            targetFpId = resolveVersionByStepOrId(host, action.targetStep)?.id
          }
          host.splitPane(srcId, action.axis, targetFpId)
          record(true, `${action.axis === 'row' ? '좌우' : '상하'} 분할${action.targetStep ? ` (${action.targetStep.toUpperCase()})` : ''}`)
          break
        }

        case 'split.compare': {
          const paneSources: PaneDbSource[] = []
          const labels: string[] = []
          let failed = false
          for (let i = 0; i < action.panes.length; i++) {
            const resolved = resolveComparePaneDbSource(host, action.panes[i])
            if (!resolved.ok) {
              record(false, `창 ${i + 1}: ${resolved.error}`)
              failed = true
              break
            }
            paneSources.push(resolved.source)
            labels.push(resolved.label)
          }
          if (failed) break
          const layout: CompareLayoutMode = action.layout || (paneSources.length >= 4 ? 'grid' : 'row')
          const cameraSync = action.cameraSync !== false
          host.applyCompareLayout({ layout, cameraSync, panes: paneSources })
          const layoutLabel = layout === 'col' ? '상하' : layout === 'grid' ? '2×2 그리드' : '좌우'
          const viewHints: string[] = action.panes
            .map((p): string | null => (p.ctsEnabled ? 'CTS' : p.densityMap && p.densityMap !== 'off' ? p.densityMap : null))
            .filter((v): v is string => v !== null)
          const uniqueViews = Array.from(new Set(viewHints))
          record(
            true,
            `${layoutLabel} ${paneSources.length}분할 비교 (${labels.join(' vs ')})`
              + `${uniqueViews.length ? ` · 오버레이 ${uniqueViews.join('/')}` : ''}`
              + `${cameraSync ? ' · 카메라 동기화' : ''}`,
          )
          break
        }

        case 'split.focus': {
          const hit = resolveTargetPanes(host, action.pane)[0]
          if (!hit) {
            record(false, `창 '${String(action.pane)}'을 찾지 못했습니다.`)
            break
          }
          host.focusPane(hit.paneId)
          record(true, `창 ${hit.paneNumber} 포커스`)
          break
        }

        case 'split.close': {
          const hit = resolveTargetPanes(host, action.pane)[0]
          if (!hit || host.panes.length <= 1) {
            record(false, '닫을 분할 창이 없습니다.')
            break
          }
          host.closeSplitPane(hit.paneId)
          record(true, `창 ${hit.paneNumber} 닫기`)
          break
        }

        case 'split.unsplit_all': {
          host.unsplitAll()
          record(true, '모든 분할 해제')
          break
        }

        case 'split.swap': {
          if (host.panes.length !== 2) {
            record(false, '2분할 상태에서만 위치를 바꿀 수 있습니다.')
            break
          }
          host.swapTwoPanes()
          record(true, '분할 창 위치 교체')
          break
        }

        case 'split.set_camera_sync': {
          host.setCameraSync(action.enabled)
          record(true, action.enabled ? '분할 창 카메라 동기화 켜기' : '분할 창 카메라 동기화 끄기')
          break
        }

        case 'split.set_pane_view': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창을 찾지 못했습니다.')
            break
          }
          if (host.setPaneViewMode) host.setPaneViewMode(pane.paneId, action.viewMode)
          else pane.setPaneViewMode?.(action.viewMode)
          record(true, `창 ${pane.paneNumber} 뷰 모드 → ${action.viewMode === 'cts_tree' ? 'CTS 트리' : '레이아웃'}`)
          break
        }

        case 'split.set_ratio': {
          const dividers = host.splitDividers || []
          const targetBranch = action.branchId
            ? dividers.find(d => d.branchId === action.branchId)?.branchId
            : dividers[0]?.branchId
          if (!targetBranch || !host.setSplitRatio) {
            record(false, '비율을 조정할 분할 경계선이 없습니다.')
            break
          }
          const ratio = Math.max(0.2, Math.min(0.8, action.ratio))
          host.setSplitRatio(targetBranch, ratio)
          record(true, `분할 비율 → ${Math.round(ratio * 100)}% : ${Math.round((1 - ratio) * 100)}%`)
          break
        }

        case 'scope.switch_step': {
          const hit = resolveVersionByStepOrId(host, action.step, action.fpId)
          if (!hit) {
            record(false, `스텝 '${action.step || action.fpId || ''}'을 찾지 못했습니다.`)
            break
          }
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (pane && !pane.isPrimary && pane.switchFpId) {
            pane.switchFpId(hit.id)
          } else {
            host.switchPrimaryStep(hit.id)
          }
          record(true, `스텝 ${hit.label} 전환`)
          break
        }

        case 'scope.set_compare': {
          if (action.step === null || action.fpId === null || (!action.step && !action.fpId)) {
            host.setCompareFpId('')
            host.setDensityDeltaOn(false)
            record(true, '비교 대상 해제')
            break
          }
          const hit = resolveVersionByStepOrId(host, action.step, action.fpId)
          if (!hit) {
            record(false, `비교 스텝 '${action.step || action.fpId}'을 찾지 못했습니다.`)
            break
          }
          host.setCompareFpId(hit.id)
          record(true, `비교 대상 → ${hit.label}`)
          break
        }

        case 'scope.select_workspace': {
          if (!host.selectWorkspaceScope) {
            record(false, '워크스페이스 전환 기능이 연결되지 않았습니다.')
            break
          }
          let targetProjId: string | undefined
          let targetBlkId: string | undefined
          if (action.project) {
            const q = action.project.toLowerCase()
            const pHit = host.projects.find(p => p.id === action.project || p.name.toLowerCase() === q)
              || host.projects.find(p => p.name.toLowerCase().includes(q))
            if (!pHit) {
              record(false, `프로젝트 '${action.project}'를 찾지 못했습니다.`)
              break
            }
            targetProjId = pHit.id
            if (action.block) {
              const bq = action.block.toLowerCase()
              const bHit = pHit.blocks.find(b => b.id === action.block || b.name.toLowerCase() === bq)
                || pHit.blocks.find(b => b.name.toLowerCase().includes(bq))
              if (bHit) targetBlkId = bHit.id
            }
          } else if (action.block) {
            const curProj = host.projects.find(p => p.id === host.projectId)
            const bq = action.block.toLowerCase()
            const bHit = curProj?.blocks.find(b => b.id === action.block || b.name.toLowerCase() === bq)
              || curProj?.blocks.find(b => b.name.toLowerCase().includes(bq))
            if (!bHit) {
              record(false, `블록 '${action.block}'을 찾지 못했습니다.`)
              break
            }
            targetBlkId = bHit.id
          }
          host.selectWorkspaceScope({
            projectId: targetProjId,
            blockId: targetBlkId,
            versionGroupKey: action.version,
          })
          const parts = [action.project, action.block, action.version].filter(Boolean)
          record(true, `워크스페이스 전환: ${parts.join(' / ')}`)
          break
        }

        case 'ui.set_inspector_tab': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane) {
            record(false, '대상 창 없음')
            break
          }
          if (!pane.isPrimary && action.tab === 'review') {
            record(false, '분할 창에서는 체크리스트 탭을 열 수 없습니다.')
            break
          }
          pane.setInspectorTab(action.tab)
          if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
          record(true, `우측 패널 '${action.tab}' 탭 전환`)
          break
        }

        case 'ui.set_floating_panel': {
          if (action.panel === 'nav') {
            host.setFloatingNavCollapsed(!action.open)
            record(true, `검토 패널 ${action.open ? '펼치기' : '접기'}`)
            break
          }
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          pane.canvasHandle.setFloatingPanels({
            ...(action.panel === 'mod' ? { modLegendOpen: action.open } : {}),
            ...(action.panel === 'cts' ? { ctsLegendOpen: action.open } : {}),
            ...(action.panel === 'pt' ? { ptPanelOpen: action.open } : {}),
          })
          record(true, `${action.panel.toUpperCase()} 플로팅 패널 ${action.open ? '열기' : '접기'}`)
          break
        }

        case 'ui.set_layout': {
          const notes: string[] = []
          if (action.stepProgression !== undefined) {
            host.setShowStepProgression?.(action.stepProgression)
            notes.push(`스텝 비교 매트릭스 ${action.stepProgression ? 'ON' : 'OFF'}`)
          }
          if (action.inspectorWidth !== undefined) {
            host.setInspectorWidthOverride?.(action.inspectorWidth)
            notes.push(`우측 패널 폭=${action.inspectorWidth}`)
          }
          if (action.reuseDialog !== undefined) {
            if (action.reuseDialog === 'close') {
              host.closeReuseDialog?.()
              notes.push('체크리스트/프리셋 재사용 창 닫기')
            } else {
              host.openReuseDialog?.(action.reuseDialog)
              notes.push(`재사용 창 열기 (${action.reuseDialog})`)
            }
          }
          if (action.topReviewMode !== undefined) {
            host.setTopReviewMode?.(action.topReviewMode)
            notes.push(`TOP 리뷰 모드 → ${action.topReviewMode}`)
          }
          if (action.metricsUploadId !== undefined) {
            host.setSelectedUploadId?.(action.metricsUploadId)
            notes.push(`Area Metrics 업로드 → ${action.metricsUploadId || '자동'}`)
          }
          record(notes.length > 0, notes.join(' · ') || '변경된 UI 레이아웃 옵션 없음')
          break
        }

        case 'preset.apply': {
          const m = compileWildcardMatcher(action.name)
          const hit = host.viewerPresets.find(p => p.name.toLowerCase() === action.name.toLowerCase())
            || host.viewerPresets.find(p => m(p.name))
          if (!hit) {
            record(false, `프리셋 '${action.name}'을 찾지 못했습니다.`)
            break
          }
          host.applyViewerPreset(hit, action.mode || 'current', action.preserveCamera ?? false)
          record(true, `뷰어 프리셋 '${hit.name}' 적용`)
          break
        }

        case 'ruler.measure': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.scene || !pane.canvasHandle) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const macros = getEffectiveMacrosForPane(host, pane)
          const p1 = resolveRulerPoint(action.from, macros)
          const p2 = resolveRulerPoint(action.to, macros)
          if (!p1 || !p2) {
            record(false, '룰러 시작/끝 지점 또는 매크로를 찾지 못했습니다.')
            break
          }
          pane.canvasHandle.addRuler(p1.x, p1.y, p2.x, p2.y, { manhattan: action.manhattan })
          const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y)
          record(true, `룰러 추가: ${p1.label} ↔ ${p2.label} (${dist.toFixed(1)} µm)`)
          break
        }

        case 'ruler.clear': {
          const targets = resolveTargetPanes(host, action.pane)
          for (const p of targets) p.canvasHandle?.clearRulers()
          record(targets.length > 0, '모든 룰러 삭제')
          break
        }

        case 'ruler.set_options': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.setRulerOptions({
            subMode: action.subMode,
            autoChop: action.autoChop,
            channelsOnly: action.channelsOnly,
            snapOn: action.snapOn,
            manhattan: action.manhattan,
            explode: action.explode,
            undo: action.undo,
            removeIndex: action.removeIndex,
          })
          record(res.ok, res.detail)
          break
        }

        case 'pt.control': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = pane.canvasHandle.controlPtTiming({
            action: action.action,
            pathId: action.pathId,
            showWaypoints: action.showWaypoints,
            reportText: action.reportText,
            importMode: action.importMode,
            stageIndex: action.stageIndex,
          })
          record(res.ok, res.detail)
          break
        }

        case 'tool.set': {
          host.setTool(action.tool)
          record(true, `도구 모드 '${action.tool}' 전환`)
          break
        }

        case 'capture.snapshot': {
          const pane = resolveTargetPanes(host, action.pane)[0]
          if (!pane?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const shot = await pane.canvasHandle.capture({ caption: action.caption })
          if (!shot) {
            record(false, '스냅샷 캡처에 실패했습니다.')
            break
          }
          capturedSnapshotDataUrl = shot.data_url
          record(true, `스냅샷 캡처 완료 (${Math.round(shot.byte_length / 1024)} KB)`)
          break
        }

        /* ── B1. CMU Bounds (Tier 1 — Undoable Draft) ── */
        case 'bound.add_from_tcl': {
          const primaryForBound = host.panes.find(p => p.isPrimary)
          const parsed = parseBoundCommands(action.tcl, {
            preferredTool: action.tool ?? 'auto',
            existingBounds: workingUserBounds,
            dieBbox: primaryForBound?.scene?.die_bbox,
          })
          if (!parsed.bounds.length) {
            const errMsg = parsed.diagnostics[0]?.message || '파싱 가능한 Bound Tcl 명령이 없습니다.'
            record(false, errMsg)
            break
          }
          workingUserBounds = [...workingUserBounds, ...parsed.bounds]
          host.setUserBounds(workingUserBounds)
          host.setSelectedUserBoundId(parsed.bounds[0].id)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
            primary.canvasHandle.focusBbox(boundBbox(parsed.bounds[0]), 0.25)
          }
          record(true, `CMU Bound ${parsed.bounds.length}개 추가 (${parsed.bounds.map(b => b.name).join(', ')})`)
          break
        }

        case 'bound.add_box': {
          const [bx0, by0, bx1, by1] = action.bbox
          const existingNames = new Set(workingUserBounds.map(b => b.name))
          let name = action.name || 'BND_AI_1'
          if (existingNames.has(name)) {
            let i = 2
            while (existingNames.has(`${name}_${i}`)) i++
            name = `${name}_${i}`
          }
          const sourceTool = action.sourceTool || 'fusion_compiler'
          const boundType = action.boundType || 'fence'
          const ffOnly = Boolean(action.ffOnly)
          const points = rectToPolygon(bx0, by0, bx1, by1)
          const memberPatterns = action.memberPatterns || []
          const newBound: UserFloorplanBound = {
            id: `ubnd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            name,
            source_tool: sourceTool,
            bound_type: boundType,
            points,
            member_patterns: memberPatterns,
            ...(ffOnly ? { ff_only: true } : {}),
            command: formatBoundCommand({
              name,
              source_tool: sourceTool,
              bound_type: boundType,
              points,
              member_patterns: memberPatterns,
              ff_only: ffOnly,
            }),
            color: pickUserBoundColor(workingUserBounds.map(b => b.color || '').filter(Boolean), workingUserBounds.length),
            visible: true,
            note: '',
          }
          workingUserBounds = [...workingUserBounds, newBound]
          host.setUserBounds(workingUserBounds)
          host.setSelectedUserBoundId(newBound.id)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
            primary.canvasHandle.focusBbox(action.bbox, 0.25)
          }
          record(true, `CMU Bound '${name}' 추가`)
          break
        }

        case 'bound.update': {
          const m = compileWildcardMatcher(action.nameOrId)
          const hit = workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
            || workingUserBounds.find(b => m(b.name))
          if (!hit) {
            record(false, `수정할 Bound '${action.nameOrId}'를 찾지 못했습니다.`)
            break
          }
          const nextName = action.name || hit.name
          const nextType = action.boundType || hit.bound_type
          const nextPoints = action.bbox ? rectToPolygon(action.bbox[0], action.bbox[1], action.bbox[2], action.bbox[3]) : hit.points
          const nextFfOnly = action.ffOnly !== undefined ? action.ffOnly : Boolean(hit.ff_only)
          const nextMembers = action.memberPatterns !== undefined ? action.memberPatterns : hit.member_patterns
          const updated: UserFloorplanBound = {
            ...hit,
            name: nextName,
            bound_type: nextType,
            points: nextPoints,
            member_patterns: nextMembers,
            ff_only: nextFfOnly,
            ...(action.color ? { color: action.color } : {}),
            ...(action.note !== undefined ? { note: action.note } : {}),
            command: formatBoundCommand({
              name: nextName,
              source_tool: hit.source_tool,
              bound_type: nextType,
              points: nextPoints,
              member_patterns: nextMembers,
              ff_only: nextFfOnly,
            }),
          }
          workingUserBounds = workingUserBounds.map(b => (b.id === hit.id ? updated : b))
          host.setUserBounds(workingUserBounds)
          host.setSelectedUserBoundId(updated.id)
          record(true, `CMU Bound '${updated.name}' 수정`)
          break
        }

        case 'bound.set_options': {
          const notes: string[] = []
          if (action.drawMode !== undefined) {
            host.setBoundDrawMode?.(action.drawMode)
            notes.push(`그리기 모드 ${action.drawMode ? 'ON' : 'OFF'}`)
          }
          if (action.drawFfOnly !== undefined) {
            host.setBoundDrawFfOnly?.(action.drawFfOnly)
            notes.push(`FF 전용 ${action.drawFfOnly ? 'ON' : 'OFF'}`)
          }
          if (action.preferredTool !== undefined) {
            host.setBoundPreferredTool?.(action.preferredTool)
            notes.push(`기본 툴=${action.preferredTool}`)
          }
          record(notes.length > 0, `Bound 옵션: ${notes.join(' · ')}`)
          break
        }

        case 'bound.focus': {
          const m = compileWildcardMatcher(action.nameOrId)
          const hit = workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
            || workingUserBounds.find(b => m(b.name))
          if (!hit) {
            record(false, `Bound '${action.nameOrId}'를 찾지 못했습니다.`)
            break
          }
          host.setSelectedUserBoundId(hit.id)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.bounds) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, bounds: true } })
            primary.canvasHandle.focusBbox(boundBbox(hit), 0.25)
          }
          record(true, `Bound '${hit.name}' 확대`)
          break
        }

        case 'bound.toggle_violations': {
          host.setShowUserBoundViolations(action.enabled)
          record(true, action.enabled ? 'Bound 이탈 강조 활성화' : 'Bound 이탈 강조 비활성화')
          break
        }

        case 'bound.highlight_targets': {
          const m = compileWildcardMatcher(action.nameOrId)
          const hit = workingUserBounds.find(b => b.id === action.nameOrId || b.name.toLowerCase() === action.nameOrId.toLowerCase())
            || workingUserBounds.find(b => m(b.name))
          if (!hit) {
            record(false, `Bound '${action.nameOrId}'를 찾지 못했습니다.`)
            break
          }
          const an = host.boundAnalyses.get(hit.id)
          if (!an?.matchedNodePaths?.length) {
            record(false, `Bound '${hit.name}'에 매칭된 셀 계층이 없습니다.`)
            break
          }
          host.highlightBoundTargets(an.matchedNodePaths, hit.name, hit.color, Boolean(hit.ff_only))
          record(true, `Bound '${hit.name}' 대상 ${an.matchedNodePaths.length}개 색칠${hit.ff_only ? ' (FF+LAT)' : ''}`)
          break
        }

        case 'bound.remove': {
          const rawTarget = action.nameOrId.trim()
          if (/^(all|\*|전체|모두|전부|everything)$/i.test(rawTarget)) {
            if (!workingUserBounds.length) {
              record(false, '삭제할 Bound가 없습니다.')
              break
            }
            const cnt = workingUserBounds.length
            workingUserBounds = []
            host.setUserBounds(workingUserBounds)
            host.setSelectedUserBoundId(null)
            record(true, `Bound ${cnt}개 전체 삭제 (Undo 가능)`)
            break
          }
          const m = compileWildcardMatcher(rawTarget)
          const hit = workingUserBounds.find(b => b.id === rawTarget || b.name.toLowerCase() === rawTarget.toLowerCase())
            || workingUserBounds.find(b => m(b.name))
          if (!hit) {
            record(false, `삭제할 Bound '${action.nameOrId}'를 찾지 못했습니다.`)
            break
          }
          workingUserBounds = workingUserBounds.filter(b => b.id !== hit.id)
          host.setUserBounds(workingUserBounds)
          if (host.selectedUserBoundId === hit.id) host.setSelectedUserBoundId(null)
          record(true, `Bound '${hit.name}' 삭제 (Undo 가능)`)
          break
        }

        case 'blockage.add': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
          const kind = action.kind || 'blockage'
          const [bx0, by0, bx1, by1] = action.bbox
          const created = createNewBlockage(resolved.active, kind, bx0, by0, bx1, by1)
          const blk: EditableBlockage = {
            ...created,
            ...(action.name ? { name: action.name } : {}),
            ...(kind === 'partial_blockage' && action.maxDensityPct !== undefined ? { max_density_pct: action.maxDensityPct } : {}),
            ...(action.note !== undefined ? { note: action.note } : {}),
          }
          workingUserBlockages = upsertUserBlockage(workingUserBlockages, blk)
          host.setUserBlockages?.(workingUserBlockages)
          host.setSelectedBlockageId?.(blk.id)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
            primary.canvasHandle.focusBbox(blockageBbox(blk.points), 0.25)
          }
          record(true, `Blockage '${blk.name}' (${blk.kind}) 추가`)
          break
        }

        case 'blockage.update': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
          const m = compileWildcardMatcher(action.target)
          const hit = resolved.active.find(b => b.id === action.target || b.name.toLowerCase() === action.target.toLowerCase())
            || resolved.active.find(b => m(b.name))
          if (!hit) {
            record(false, `수정할 Blockage '${action.target}'를 찾지 못했습니다.`)
            break
          }
          const nextKind = action.kind || hit.kind
          const nextPoints = action.bbox ? makeRectPoints(action.bbox[0], action.bbox[1], action.bbox[2], action.bbox[3]) : hit.points
          const updated: EditableBlockage = {
            ...hit,
            name: action.name || hit.name,
            kind: nextKind,
            points: nextPoints,
            max_density_pct: nextKind === 'partial_blockage'
              ? (action.maxDensityPct ?? hit.max_density_pct ?? 50)
              : null,
            note: action.note !== undefined ? action.note : hit.note,
          }
          workingUserBlockages = upsertUserBlockage(workingUserBlockages, updated)
          host.setUserBlockages?.(workingUserBlockages)
          host.setSelectedBlockageId?.(updated.id)
          record(true, `Blockage '${updated.name}' 수정`)
          break
        }

        case 'blockage.remove': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
          const rawTarget = action.target.trim()
          const lowTarget = rawTarget.toLowerCase()
          const isAll = /^(all|\*|전체|모두|전부|everything)$/i.test(rawTarget)
          const kindFromTarget: BlockageKind | undefined =
            lowTarget === 'soft' || lowTarget === 'soft_blockage' ? 'soft_blockage'
              : lowTarget === 'hard' || lowTarget === 'hard_blockage' || lowTarget === 'blockage' ? 'blockage'
                : lowTarget === 'partial' || lowTarget === 'partial_blockage' ? 'partial_blockage'
                  : undefined
          const effKind = action.kind || (isAll ? undefined : kindFromTarget)
          const pool = effKind ? resolved.active.filter(b => b.kind === effKind) : resolved.active

          let hits: EditableBlockage[] = []
          if (isAll) {
            hits = pool
          } else {
            const exact = pool.find(b => b.id === rawTarget || b.source_key === rawTarget || b.name.toLowerCase() === lowTarget)
            if (exact) {
              hits = [exact]
            } else if (kindFromTarget && !action.kind) {
              hits = pool
            } else {
              const m = compileWildcardMatcher(rawTarget)
              const matched = pool.filter(b => m(b.name))
              hits = (rawTarget.includes('*') || rawTarget.includes('?')) ? matched : matched.slice(0, 1)
            }
          }
          if (!hits.length) {
            const emptyMsg = isAll
              ? (effKind ? `삭제할 ${effKind} Blockage가 없습니다.` : '현재 활성 Blockage가 없습니다.')
              : `삭제할 Blockage '${action.target}'를 찾지 못했습니다.`
            record(false, emptyMsg)
            break
          }
          const deletedIds = new Set<string>()
          for (const hit of hits) {
            workingUserBlockages = deleteUserBlockage(workingUserBlockages, hit)
            deletedIds.add(hit.id)
          }
          host.setUserBlockages?.(workingUserBlockages)
          if (host.selectedBlockageId && deletedIds.has(host.selectedBlockageId)) {
            host.setSelectedBlockageId?.(null)
          }
          if (hits.length === 1 && !isAll) {
            record(true, `Blockage '${hits[0].name}' 삭제 (Undo 가능)`)
          } else {
            const kindPrefix = effKind === 'soft_blockage'
              ? 'Soft '
              : effKind === 'partial_blockage'
                ? 'Partial '
                : effKind === 'blockage'
                  ? 'Hard '
                  : ''
            record(true, `${kindPrefix}Blockage ${hits.length}개 삭제 (Undo 가능)`)
          }
          break
        }

        case 'blockage.restore': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
          const rawTarget = action.target.trim()
          const lowTarget = rawTarget.toLowerCase()
          const isAll = /^(all|\*|전체|모두|전부|everything)$/i.test(rawTarget)
          const kindFromTarget: BlockageKind | undefined =
            lowTarget === 'soft' || lowTarget === 'soft_blockage' ? 'soft_blockage'
              : lowTarget === 'hard' || lowTarget === 'hard_blockage' || lowTarget === 'blockage' ? 'blockage'
                : lowTarget === 'partial' || lowTarget === 'partial_blockage' ? 'partial_blockage'
                  : undefined
          const effKind = action.kind || (isAll ? undefined : kindFromTarget)
          const pool = effKind ? resolved.deletedDef.filter(b => b.kind === effKind) : resolved.deletedDef

          let hits: EditableBlockage[] = []
          if (isAll) {
            hits = pool
          } else {
            const exact = pool.find(b => b.id === rawTarget || b.source_key === rawTarget || b.name.toLowerCase() === lowTarget)
            if (exact) {
              hits = [exact]
            } else if (kindFromTarget && !action.kind) {
              hits = pool
            } else {
              const m = compileWildcardMatcher(rawTarget)
              const matched = pool.filter(b => m(b.name))
              hits = (rawTarget.includes('*') || rawTarget.includes('?')) ? matched : matched.slice(0, 1)
            }
          }
          if (!hits.length) {
            const emptyMsg = isAll
              ? '복원할 삭제된 DEF Blockage가 없습니다.'
              : `복원할 삭제 DEF Blockage '${action.target}'를 찾지 못했습니다.`
            record(false, emptyMsg)
            break
          }
          for (const hit of hits) {
            workingUserBlockages = restoreDefBlockage(workingUserBlockages, hit.source_key || hit.id)
          }
          host.setUserBlockages?.(workingUserBlockages)
          if (hits.length === 1 && !isAll) {
            record(true, `DEF Blockage '${hits[0].name}' 복원`)
          } else {
            record(true, `삭제된 DEF Blockage ${hits.length}개 복원`)
          }
          break
        }

        case 'blockage.focus': {
          const primary = host.panes.find(p => p.isPrimary)
          const resolved = resolveEffectiveBlockages(primary?.scene?.regions, workingUserBlockages)
          const m = compileWildcardMatcher(action.target)
          const hit = resolved.active.find(b => b.id === action.target || b.name.toLowerCase() === action.target.toLowerCase())
            || resolved.active.find(b => m(b.name))
          if (!hit || !primary?.canvasHandle) {
            record(false, `포커스할 Blockage '${action.target}'를 찾지 못했습니다.`)
            break
          }
          if (action.select !== false) host.setSelectedBlockageId?.(hit.id)
          const cur = primary.canvasHandle.getViewState()
          if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
          primary.canvasHandle.focusBbox(blockageBbox(hit.points), 0.25)
          record(true, `Blockage '${hit.name}' 확대`)
          break
        }

        case 'blockage.set_draw_mode': {
          host.setBlockageDrawKind?.(action.kind)
          if (action.kind) {
            const primary = host.panes.find(p => p.isPrimary)
            if (primary?.canvasHandle) {
              const cur = primary.canvasHandle.getViewState()
              if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
            }
          }
          record(true, action.kind ? `Blockage 그리기 모드 (${action.kind})` : 'Blockage 그리기 모드 해제')
          break
        }

        /* ── B2. Sandbox Macro Placement (Tier 1 — Undoable Draft) ── */
        case 'sandbox.select_macros': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const eff = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
          const matched = eff.filter(m => {
            if (action.filter === 'sram' && m.kind !== 'sram') return false
            if (action.filter === 'non_sram' && m.kind === 'sram') return false
            if (action.bistGroup) {
              const bm = compileWildcardMatcher(action.bistGroup)
              if (!m.bist_group || !bm(m.bist_group)) return false
            } else if (action.filter === 'bist' && !m.bist_group) {
              return false
            }
            if (action.master) {
              const mm = compileWildcardMatcher(action.master)
              if (!mm(m.master)) return false
            }
            if (action.patterns?.length) {
              const pms = action.patterns.map(compileWildcardMatcher)
              if (!pms.some(fn => fn(m.inst_name) || fn(m.master))) return false
            }
            return true
          })
          if (!matched.length) {
            record(false, '조건과 일치하는 매크로가 없습니다.')
            break
          }
          workingSelectedSet = new Set(matched.map(m => m.inst_name))
          host.setSelectedSet(new Set(workingSelectedSet))
          primary.setSelectedInst(matched[0].inst_name)
          host.setTool('sandbox')
          record(true, `매크로 ${matched.length}개 선택 (Sandbox 활성)`)
          break
        }

        case 'sandbox.move': {
          const targets = resolveBatchTargets(action.targets)
          if (!targets.length) {
            record(false, '이동할 매크로가 선택되지 않았습니다.')
            break
          }
          let moved = 0
          for (const m of targets) {
            if (m.locked) continue
            const prevOv = workingOverrides.get(m.inst_name)
            const nextLlx = action.llx !== undefined ? action.llx : m.llx + (action.dx ?? 0)
            const nextLly = action.lly !== undefined ? action.lly : m.lly + (action.dy ?? 0)
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: Number(nextLlx.toFixed(2)),
              lly: Number(nextLly.toFixed(2)),
              orient: m.orient,
              halo_um: prevOv?.halo_um ?? m.halo_um,
              locked: false,
            })
            moved++
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(moved > 0, moved > 0 ? `매크로 ${moved}개 이동` : '잠긴 매크로만 선택되어 이동하지 않았습니다.')
          break
        }

        case 'sandbox.align': {
          const targets = resolveBatchTargets(action.targets)
          if (targets.length < 2) {
            record(false, '정렬하려면 2개 이상의 매크로가 필요합니다.')
            break
          }
          const horizontal = action.edge === 'left' || action.edge === 'right' || action.edge === 'hcenter'
          const keyOf = (m: EffectiveMacroBox) => {
            const [x0, y0, x1, y1] = macroBoundsOf(m)
            switch (action.edge) {
              case 'left': return x0
              case 'right': return x1
              case 'hcenter': return (x0 + x1) * 0.5
              case 'bottom': return y0
              case 'top': return y1
              default: return (y0 + y1) * 0.5
            }
          }
          const anchor = targets.find(m => m.locked)
          const vals = targets.map(keyOf)
          const refVal = anchor
            ? keyOf(anchor)
            : action.edge === 'left' || action.edge === 'bottom'
              ? Math.min(...vals)
              : action.edge === 'right' || action.edge === 'top'
                ? Math.max(...vals)
                : vals.reduce((a, b) => a + b, 0) / vals.length
          let moved = 0
          for (const m of targets) {
            if (m.locked) continue
            const [ow, oh] = orientedSize(m.width, m.height, m.orient)
            const size = horizontal ? ow : oh
            const start = action.edge === 'right' || action.edge === 'top'
              ? refVal - size
              : action.edge === 'hcenter' || action.edge === 'vcenter'
                ? refVal - size * 0.5
                : refVal
            const prevOv = workingOverrides.get(m.inst_name)
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: horizontal ? Number(start.toFixed(2)) : m.llx,
              lly: horizontal ? m.lly : Number(start.toFixed(2)),
              orient: m.orient,
              halo_um: prevOv?.halo_um ?? m.halo_um,
              locked: false,
            })
            moved++
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(moved > 0, `매크로 ${moved}개 ${action.edge} 정렬`)
          break
        }

        case 'sandbox.stack': {
          const targets = resolveBatchTargets(action.targets)
          if (targets.length < 2) {
            record(false, '배치하려면 2개 이상의 매크로가 필요합니다.')
            break
          }
          const gap = action.gapUm ?? 15
          const sorted = [...targets].sort((a, b) => (action.axis === 'x' ? a.llx - b.llx : a.lly - b.lly))
          const anchor = sorted.find(m => m.locked) || sorted[0]
          let cursor = action.axis === 'x' ? anchor.llx : anchor.lly
          let moved = 0
          for (const m of sorted) {
            const [ow, oh] = orientedSize(m.width, m.height, m.orient)
            const prevOv = workingOverrides.get(m.inst_name)
            if (!m.locked) {
              workingOverrides.set(m.inst_name, {
                inst_name: m.inst_name,
                llx: action.axis === 'x' ? Number(cursor.toFixed(2)) : anchor.llx,
                lly: action.axis === 'x' ? anchor.lly : Number(cursor.toFixed(2)),
                orient: m.orient,
                halo_um: prevOv?.halo_um ?? m.halo_um,
                locked: false,
              })
              moved++
            } else {
              cursor = action.axis === 'x' ? m.llx : m.lly
            }
            cursor += (action.axis === 'x' ? ow : oh) + gap
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(moved > 0, `매크로 ${moved}개 ${action.axis.toUpperCase()}축 ${gap}µm 간격 배치`)
          break
        }

        case 'sandbox.pack_grid': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.scene) {
            record(false, '도면이 로드되지 않았습니다.')
            break
          }
          const allEffective = evaluateSandboxState(primary.scene, workingOverrides).effectiveMacros
          let matched: EffectiveMacroBox[]
          if (action.targets?.length) {
            const seen = new Map<string, EffectiveMacroBox>()
            for (const pat of action.targets) {
              for (const m of findMatchingMacros(allEffective, pat)) seen.set(m.inst_name, m)
            }
            matched = Array.from(seen.values())
          } else if (workingSelectedSet.size > 0) {
            matched = allEffective.filter(m => workingSelectedSet.has(m.inst_name))
          } else {
            matched = [...allEffective]
          }

          let fallbackKindNote = ''
          if (action.kind === 'sram') {
            const sramOnly = matched.filter(m => m.kind === 'sram')
            if (sramOnly.length > 0) {
              matched = sramOnly
            } else if (action.targets?.length && matched.length > 0) {
              const nonSub = matched.filter(m => m.kind !== 'subblock')
              if (nonSub.length > 0) {
                matched = nonSub
                fallbackKindNote = ' (kind=sram 미분류 매크로 포함)'
              } else {
                matched = []
              }
            } else {
              matched = []
            }
          } else if (action.kind === 'non_sram') {
            matched = matched.filter(m => m.kind !== 'sram')
          }

          if (!matched.length) {
            const desc = action.targets?.length ? `패턴(${action.targets.join(', ')})` : (action.kind || '선택')
            record(false, `${desc} 조건에 일치하는 배치 대상 매크로가 없습니다.`)
            break
          }

          const movable = matched.filter(m => !m.locked)
          if (!movable.length) {
            record(false, `일치하는 매크로 ${matched.length}개가 모두 잠금(Lock) 상태여서 이동하지 않았습니다.`)
            break
          }

          const movableNames = new Set(movable.map(m => m.inst_name))
          const obstacles = allEffective.filter(m => !movableNames.has(m.inst_name))
          const gapXUm = action.gapXUm ?? action.gapUm ?? 15
          const gapYUm = action.gapYUm ?? action.gapUm ?? 15
          const corner: SandboxPackCorner = action.corner || 'bottom_left'
          const tiers = action.tiers ?? 2
          const maxTiers = Math.max(tiers, action.maxTiers ?? tiers)
          const defaultFlow: SandboxPackFlow = action.flow || (corner === 'top' || corner === 'bottom' ? 'row_first' : 'column_first')
          const defaultSortBy = action.sortBy || (defaultFlow === 'column_first' ? 'width_desc' : 'height_desc')

          const packRes = computeMultiTierPacking(movable, primary.scene, obstacles, {
            corner,
            flow: action.flow,
            gapXUm,
            gapYUm,
            obstacleGapXUm: action.obstacleGapUm ?? gapXUm,
            obstacleGapYUm: action.obstacleGapUm ?? gapYUm,
            marginUm: action.marginUm ?? 10,
            explicitMargin: action.marginUm !== undefined,
            tiers,
            maxTiers,
            sortBy: defaultSortBy,
            respectHalo: action.respectHalo !== false,
          })

          for (const p of packRes.placements) {
            const prevOv = workingOverrides.get(p.inst_name)
            workingOverrides.set(p.inst_name, {
              inst_name: p.inst_name,
              llx: Number(p.llx.toFixed(2)),
              lly: Number(p.lly.toFixed(2)),
              orient: p.orient,
              halo_um: prevOv?.halo_um ?? p.halo_um,
              locked: false,
            })
          }

          workingSelectedSet = new Set(movable.map(m => m.inst_name))
          host.setSelectedSet(new Set(workingSelectedSet))
          primary.setSelectedInst(movable[0].inst_name)
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          primary.canvasHandle?.focusBbox(packRes.bbox, 0.28)

          const drc = evaluateSandboxState(primary.scene, workingOverrides)
          const gapLabel = gapXUm === gapYUm ? `${gapXUm}µm` : `${gapXUm}/${gapYUm}µm`
          const tierNote = packRes.expandedFromPreferred
            ? `${packRes.preferredTiers}단 공간 부족 → ${packRes.tiersUsed}단 자동 확장`
            : `${packRes.tiersUsed}단`
          const avoidedParts: string[] = []
          if (packRes.avoidedObstacles.macros > 0) avoidedParts.push(`매크로 ${packRes.avoidedObstacles.macros}`)
          if (packRes.avoidedObstacles.blockages > 0) avoidedParts.push(`블로키지 ${packRes.avoidedObstacles.blockages}`)
          if (packRes.avoidedObstacles.dieNotch) avoidedParts.push('Die 노치')
          const avoidedNote = avoidedParts.length ? ` · 장애물 회피(${avoidedParts.join('/')})` : ''
          const overflowNote = packRes.overflowCount > 0 ? ` · 주의: 최대 ${packRes.maxTiers}단 초과 ${packRes.overflowCount}개` : ''
          const lockedNote = matched.length > movable.length ? ` · 잠금 제외 ${matched.length - movable.length}개` : ''
          record(
            true,
            `매크로 ${movable.length}개 ${corner} ${tierNote} 배치 (간격 ${gapLabel}${avoidedNote} · DRC 겹침 ${drc.overlapping.size} / 이탈 ${drc.outOfBounds.size})${overflowNote}${lockedNote}${fallbackKindNote}`,
          )
          break
        }

        case 'sandbox.orient': {
          const targets = resolveBatchTargets(action.targets)
          if (!targets.length) {
            record(false, '방향을 변경할 매크로가 선택되지 않았습니다.')
            break
          }
          let changed = 0
          for (const m of targets) {
            if (m.locked) continue
            const prevOv = workingOverrides.get(m.inst_name)
            const nextOrient: Orient = action.op === 'flip_x'
              ? flipOrientX(m.orient)
              : action.op === 'flip_y'
                ? flipOrientY(m.orient)
                : action.op === 'rotate_90'
                  ? rotateOrient90(m.orient)
                  : (action.orient || m.orient)
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: m.llx,
              lly: m.lly,
              orient: nextOrient,
              halo_um: prevOv?.halo_um ?? m.halo_um,
              locked: false,
            })
            changed++
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(changed > 0, `매크로 ${changed}개 방향 변경 (${action.op})`)
          break
        }

        case 'sandbox.toggle_lock': {
          const targets = resolveBatchTargets(action.targets)
          if (!targets.length) {
            record(false, '잠금 설정할 매크로가 선택되지 않았습니다.')
            break
          }
          const nextLocked = action.locked !== undefined ? action.locked : !targets.every(m => m.locked)
          for (const m of targets) {
            const prevOv = workingOverrides.get(m.inst_name)
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: m.llx,
              lly: m.lly,
              orient: m.orient,
              halo_um: prevOv?.halo_um ?? m.halo_um,
              locked: nextLocked,
            })
          }
          host.setTool('sandbox')
          host.setOverrides(new Map(workingOverrides))
          record(true, `매크로 ${targets.length}개 ${nextLocked ? '잠금' : '잠금 해제'}`)
          break
        }

        case 'sandbox.set_halo': {
          const primary = host.panes.find(p => p.isPrimary)
          const targets = resolveBatchTargets(action.targets)
          if (!targets.length || !primary?.scene) {
            record(false, 'Halo를 변경할 매크로가 선택되지 않았습니다.')
            break
          }
          const origByName = new Map(primary.scene.macros.map(m => [m.inst_name, m]))
          for (const m of targets) {
            const prevOv = workingOverrides.get(m.inst_name)
            const orig = origByName.get(m.inst_name)
            let nextHalo: [number, number, number, number]
            if (action.reset) {
              nextHalo = orig ? [...orig.halo_um] as [number, number, number, number] : [0, 0, 0, 0]
            } else if (Array.isArray(action.haloUm)) {
              nextHalo = action.haloUm.map(v => Number(Math.max(0, Math.min(500, v)).toFixed(2))) as [number, number, number, number]
            } else {
              const v = Number(Math.max(0, Math.min(500, action.haloUm ?? 0)).toFixed(2))
              nextHalo = [v, v, v, v]
            }
            workingOverrides.set(m.inst_name, {
              inst_name: m.inst_name,
              llx: prevOv?.llx ?? m.llx,
              lly: prevOv?.lly ?? m.lly,
              orient: prevOv?.orient ?? m.orient,
              halo_um: nextHalo,
              locked: prevOv?.locked ?? m.locked,
            })
          }
          host.setOverrides(new Map(workingOverrides))
          if (!action.reset && primary.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.halo) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, halo: true } })
          }
          record(true, action.reset ? `매크로 ${targets.length}개 Halo 원복` : `매크로 ${targets.length}개 Halo 변경`)
          break
        }

        case 'sandbox.set_snap': {
          const primary = host.panes.find(p => p.isPrimary)
          primary?.canvasHandle?.setSandboxSnapOptions({
            enabled: action.enabled,
            gridUm: action.gridUm,
          })
          if (action.onlyChangedTcl !== undefined) host.setOnlyChangedTcl?.(action.onlyChangedTcl)
          record(true, 'Sandbox 스냅/Tcl 옵션 변경')
          break
        }

        case 'sandbox.history': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = primary.canvasHandle.runSandboxHistory(action.direction)
          record(res.ok, res.detail)
          break
        }

        case 'sandbox.export_tcl': {
          const primary = host.panes.find(p => p.isPrimary)
          if (!primary?.canvasHandle) {
            record(false, '대상 캔버스 없음')
            break
          }
          const res = primary.canvasHandle.exportSandboxTcl(action.format, action.onlyChanged)
          record(res.ok, res.detail)
          break
        }

        case 'sandbox.reset': {
          if (action.targets?.length) {
            const targets = resolveBatchTargets(action.targets)
            for (const m of targets) workingOverrides.delete(m.inst_name)
            host.setOverrides(new Map(workingOverrides))
            record(true, `선택 매크로 ${targets.length}개 배치 초기화`)
          } else {
            workingOverrides = new Map()
            host.setOverrides(new Map())
            record(true, '모든 Sandbox 배치 변경 초기화')
          }
          break
        }

        /* ── B3. Review & Checklist Assistance ── */
        case 'review.select_step': {
          const primary = host.panes.find(p => p.isPrimary)
          if (primary) primary.setInspectorTab('review')
          if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
          if (action.summary) {
            host.setWizardStep('summary')
            record(true, '체크리스트 요약 화면으로 이동')
            break
          }
          const resolvedItem = resolveChecklistItemForCommand(host, {
            stepIndex: action.stepIndex,
            itemId: action.itemId,
            itemQuery: action.itemQuery,
          })
          if (resolvedItem) {
            const targetView = resolveViewInChecklistItem(host, resolvedItem, {}, true)
            if (action.openView !== false && targetView) {
              host.selectChecklistView(resolvedItem.id, targetView.id, resolvedItem.number, resolvedItem.title)
              record(true, `체크리스트 #${resolvedItem.number} '${resolvedItem.title}' 뷰 열기`)
            } else {
              host.setWizardStep(resolvedItem.number - 1)
              record(true, `체크리스트 #${resolvedItem.number} (${resolvedItem.title}) 이동`)
            }
            break
          }
          let idx = action.stepIndex !== undefined ? action.stepIndex - 1 : -1
          if (idx < 0 && action.itemId) {
            idx = workingChecklistVerdicts.findIndex(v => v.item_id === action.itemId)
          }
          if (idx < 0 || idx >= workingChecklistVerdicts.length) {
            record(false, '해당 체크리스트 항목을 찾지 못했습니다.')
            break
          }
          host.setWizardStep(idx)
          record(true, `체크리스트 #${idx + 1} (${workingChecklistVerdicts[idx].title}) 이동`)
          break
        }

        case 'checklist.open_view': {
          const item = resolveChecklistItemForCommand(host, {
            stepIndex: action.stepIndex,
            itemId: action.itemId,
            itemQuery: action.itemQuery,
          })
          if (!item) {
            record(false, '열려는 체크리스트 항목을 찾지 못했습니다.')
            break
          }
          const vw = resolveViewInChecklistItem(
            host,
            item,
            { viewId: action.viewId, viewIndex: action.viewIndex, viewCaption: action.viewCaption },
            false,
          )
          if (!vw) {
            record(false, `체크리스트 #${item.number}에서 요청한 뷰를 찾지 못했습니다. (현재 ${item.views.length}개)`)
            break
          }
          if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
          host.selectChecklistView(item.id, vw.id, item.number, item.title)
          record(
            true,
            `체크리스트 #${item.number} 뷰 #${vw.index} '${vw.caption}' 열기`,
          )
          break
        }

        case 'checklist.add_view': {
          const item = resolveChecklistItemForCommand(host, {
            stepIndex: action.stepIndex,
            itemId: action.itemId,
            itemQuery: action.itemQuery,
          })
          if (!item) {
            record(false, '뷰를 추가할 체크리스트 항목을 찾지 못했습니다. (항목 번호나 이름을 함께 지정해 주세요.)')
            break
          }
          if (item.id === BIST_CHECKLIST_ITEM_ID) {
            record(false, 'BIST Group 체크리스트 항목은 단일 뷰만 유지하므로 추가 뷰를 생성할 수 없습니다.')
            break
          }
          // If earlier actions in the same batch mutated heatmap/modules/CTS, wait for React commit so the new view captures them cleanly!
          if (applied.length > 0) {
            await waitForPostRenderFlush()
          }
          if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
          const created = host.addChecklistView(item.id, item.number, item.title, action.caption)
          if (!created) {
            record(false, `체크리스트 #${item.number}에 새 뷰를 추가하지 못했습니다.`)
            break
          }
          record(
            true,
            `체크리스트 #${item.number} (${item.title}) 새 뷰 '${created.caption}' 추가 (Undo 가능)`,
          )
          break
        }

        case 'checklist.rename_view': {
          const item = resolveChecklistItemForCommand(host, {
            stepIndex: action.stepIndex,
            itemId: action.itemId,
            itemQuery: action.itemQuery,
          })
          if (!item) {
            record(false, '이름을 변경할 체크리스트 항목을 찾지 못했습니다.')
            break
          }
          const vw = resolveViewInChecklistItem(
            host,
            item,
            { viewId: action.viewId, viewIndex: action.viewIndex },
            true,
          )
          if (!vw) {
            record(false, `체크리스트 #${item.number}에서 이름을 변경할 뷰를 찾지 못했습니다.`)
            break
          }
          host.updateChecklistViewCaption(item.id, vw.id, action.caption)
          record(true, `체크리스트 #${item.number} 뷰 #${vw.index} 이름 → '${action.caption}'`)
          break
        }

        case 'checklist.remove_view': {
          const item = resolveChecklistItemForCommand(host, {
            stepIndex: action.stepIndex,
            itemId: action.itemId,
            itemQuery: action.itemQuery,
          })
          if (!item) {
            record(false, '뷰를 삭제할 체크리스트 항목을 찾지 못했습니다.')
            break
          }
          if (item.views.length <= 1) {
            record(false, `체크리스트 #${item.number}의 마지막 기본 뷰는 삭제할 수 없습니다.`)
            break
          }
          const vw = resolveViewInChecklistItem(
            host,
            item,
            { viewId: action.viewId, viewIndex: action.viewIndex, viewCaption: action.viewCaption },
            true,
          )
          if (!vw) {
            record(false, `체크리스트 #${item.number}에서 삭제할 뷰를 찾지 못했습니다.`)
            break
          }
          host.removeChecklistView(item.id, vw.id)
          record(true, `체크리스트 #${item.number} 뷰 #${vw.index} '${vw.caption}' 삭제 (Undo 가능)`)
          break
        }

        case 'checklist.reset_view': {
          const item = resolveChecklistItemForCommand(host, {
            stepIndex: action.stepIndex,
            itemId: action.itemId,
            itemQuery: action.itemQuery,
          })
          if (!item) {
            record(false, '초기화할 체크리스트 항목을 찾지 못했습니다.')
            break
          }
          const vw = resolveViewInChecklistItem(
            host,
            item,
            { viewId: action.viewId, viewIndex: action.viewIndex },
            true,
          )
          if (!vw) {
            record(false, `체크리스트 #${item.number}에서 초기화할 뷰를 찾지 못했습니다.`)
            break
          }
          host.resetChecklistView(item.id, vw.id, item.number, item.title)
          record(true, `체크리스트 #${item.number} 뷰 #${vw.index} 기본값으로 초기화`)
          break
        }

        case 'checklist.add_custom_view': {
          if (host.customViews.length >= 16) {
            record(false, '요약 추가 뷰는 최대 16개까지 등록할 수 있습니다.')
            break
          }
          if (applied.length > 0) {
            await waitForPostRenderFlush()
          }
          if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
          const created = host.addCustomView(action.caption)
          if (!created) {
            record(false, '요약 추가 뷰를 등록하지 못했습니다.')
            break
          }
          record(true, `Confluence 요약 추가 뷰 '${created.caption}' 등록 (Undo 가능)`)
          break
        }

        case 'checklist.open_custom_view': {
          const hit = resolveCustomViewForCommand(
            host,
            { viewId: action.viewId, viewIndex: action.viewIndex, caption: action.caption },
            false,
          )
          if (!hit) {
            record(false, '열려는 요약 추가 뷰를 찾지 못했습니다.')
            break
          }
          if (host.isFullscreen && host.floatingNavCollapsed) host.setFloatingNavCollapsed(false)
          host.selectCustomView(hit.view.id)
          record(true, `요약 추가 뷰 #${hit.index} '${hit.view.caption}' 열기`)
          break
        }

        case 'checklist.rename_custom_view': {
          const hit = resolveCustomViewForCommand(
            host,
            { viewId: action.viewId, viewIndex: action.viewIndex, caption: action.targetCaption },
            true,
          )
          if (!hit) {
            record(false, '이름을 변경할 요약 추가 뷰를 찾지 못했습니다.')
            break
          }
          host.updateCustomViewCaption(hit.view.id, action.caption)
          record(true, `요약 추가 뷰 #${hit.index} 이름 → '${action.caption}'`)
          break
        }

        case 'checklist.remove_custom_view': {
          const hit = resolveCustomViewForCommand(
            host,
            { viewId: action.viewId, viewIndex: action.viewIndex, caption: action.caption },
            true,
          )
          if (!hit) {
            record(false, '삭제할 요약 추가 뷰를 찾지 못했습니다.')
            break
          }
          host.removeCustomView(hit.view.id)
          record(true, `요약 추가 뷰 #${hit.index} '${hit.view.caption}' 삭제 (Undo 가능)`)
          break
        }

        case 'review.add_pin': {
          const nextNum = workingReviewPins.reduce((acc, p) => Math.max(acc, p.number), 0) + 1
          const newPin: ReviewPin = {
            id: `pin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
            number: nextNum,
            x: Number(action.x.toFixed(2)),
            y: Number(action.y.toFixed(2)),
            severity: action.severity || 'ACTION',
            title: action.title,
            comment: action.comment || '',
            resolved: false,
          }
          workingReviewPins = [...workingReviewPins, newPin]
          host.setReviewPins(workingReviewPins)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.reviewPins) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, reviewPins: true } })
            primary.canvasHandle.focusPoint(newPin.x, newPin.y, 2.0)
          }
          record(true, `리뷰 핀 #${nextNum} '${newPin.title}' 추가 (미저장 초안)`)
          break
        }

        case 'review.manage_pin': {
          const target = action.target
          const hit = workingReviewPins.find(p =>
            p.id === String(target)
            || (typeof target === 'number' && p.number === target)
            || (!Number.isNaN(Number(target)) && p.number === Number(target))
            || p.title.toLowerCase().includes(String(target).toLowerCase()),
          )
          if (!hit) {
            record(false, `리뷰 핀 '${String(target)}'를 찾지 못했습니다.`)
            break
          }
          if (action.operation === 'focus') {
            const primary = host.panes.find(p => p.isPrimary)
            if (primary?.canvasHandle) {
              const cur = primary.canvasHandle.getViewState()
              if (!cur.layers.reviewPins) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, reviewPins: true } })
              primary.canvasHandle.focusPoint(hit.x, hit.y, 2.5)
            }
            record(true, `리뷰 핀 #${hit.number} '${hit.title}' 포커스`)
            break
          }
          if (action.operation === 'remove') {
            workingReviewPins = workingReviewPins.filter(p => p.id !== hit.id)
            host.setReviewPins(workingReviewPins)
            record(true, `리뷰 핀 #${hit.number} 삭제 (미저장 초안)`)
            break
          }
          workingReviewPins = workingReviewPins.map(p => {
            if (p.id !== hit.id) return p
            if (action.operation === 'resolve') return { ...p, resolved: true }
            if (action.operation === 'reopen') return { ...p, resolved: false }
            return {
              ...p,
              ...(action.title !== undefined ? { title: action.title } : {}),
              ...(action.comment !== undefined ? { comment: action.comment } : {}),
              ...(action.severity !== undefined ? { severity: action.severity } : {}),
            }
          })
          host.setReviewPins(workingReviewPins)
          record(true, `리뷰 핀 #${hit.number} ${action.operation === 'resolve' ? '해결' : action.operation === 'reopen' ? '재오픈' : '수정'} (미저장 초안)`)
          break
        }

        case 'review.set_verdict': {
          let idx = action.stepIndex !== undefined ? action.stepIndex - 1 : -1
          if (idx < 0 && action.itemId) {
            idx = workingChecklistVerdicts.findIndex(v => v.item_id === action.itemId)
          }
          if (idx < 0 && typeof host.wizardStep === 'number') {
            idx = host.wizardStep
          }
          if (idx < 0 || idx >= workingChecklistVerdicts.length) {
            record(false, '판정을 기록할 체크리스트 항목을 찾지 못했습니다.')
            break
          }
          workingChecklistVerdicts = workingChecklistVerdicts.map((item, i) =>
            i === idx
              ? {
                  ...item,
                  verdict: action.verdict,
                  ...(action.comment !== undefined ? { comment: action.comment } : {}),
                  ...(action.includeInExport !== undefined ? { include_in_export: action.includeInExport } : {}),
                }
              : item,
          )
          host.setChecklistVerdicts(workingChecklistVerdicts)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary) primary.setInspectorTab('review')
          host.setWizardStep(idx)
          record(true, `체크리스트 #${idx + 1} → ${action.verdict} (미저장 초안)`)
          break
        }

        case 'review.set_summary': {
          if (action.overallVerdict) host.setOverallVerdict(action.overallVerdict)
          if (action.summaryNote !== undefined) host.setSummaryNote(action.summaryNote)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary) primary.setInspectorTab('review')
          host.setWizardStep('summary')
          record(true, '종합 리뷰 의견 초안 업데이트 (미저장)')
          break
        }

        case 'ahb.manage': {
          const primary = host.panes.find(p => p.isPrimary)
          if (action.operation === 'clear') {
            workingAhbSramList = []
            host.setAhbSramList?.([])
            record(true, 'AHB SRAM 목록 초기화')
            break
          }
          if (action.operation === 'auto_detect') {
            if (!primary?.scene) {
              record(false, '도면이 로드되지 않았습니다.')
              break
            }
            const detected = detectAhbSramsFromScene(primary.scene)
            const existing = new Set(workingAhbSramList.map(a => a.inst_name))
            const added = detected.filter(d => !existing.has(d.inst_name))
            workingAhbSramList = [...workingAhbSramList, ...added]
            host.setAhbSramList?.(workingAhbSramList)
            if (workingAhbSramList.length > 0) host.setHighlightAhbOnCanvas(true)
            record(true, `AHB SRAM 자동 감지: ${added.length}개 추가 (총 ${workingAhbSramList.length}개)`)
            break
          }
          const macros = action.macros || []
          if (!macros.length) {
            record(false, '대상 매크로 이름이 필요합니다.')
            break
          }
          if (action.operation === 'remove') {
            const matchers = macros.map(compileWildcardMatcher)
            const before = workingAhbSramList.length
            workingAhbSramList = workingAhbSramList.filter(e => !matchers.some(m => m(e.inst_name)))
            host.setAhbSramList?.(workingAhbSramList)
            record(true, `AHB SRAM ${before - workingAhbSramList.length}개 제거`)
            break
          }
          const allMacros = primary?.scene ? getEffectiveMacrosForPane(host, primary) : []
          const existing = new Set(workingAhbSramList.map(a => a.inst_name))
          let addedCnt = 0
          for (const pat of macros) {
            const hits = findMatchingMacros(allMacros, pat)
            if (hits.length) {
              for (const h of hits) {
                if (!existing.has(h.inst_name)) {
                  existing.add(h.inst_name)
                  workingAhbSramList = [...workingAhbSramList, { inst_name: h.inst_name, master: h.master, note: '' }]
                  addedCnt++
                }
              }
            } else if (!existing.has(pat)) {
              existing.add(pat)
              workingAhbSramList = [...workingAhbSramList, { inst_name: pat, master: '', note: '' }]
              addedCnt++
            }
          }
          host.setAhbSramList?.(workingAhbSramList)
          if (workingAhbSramList.length > 0) host.setHighlightAhbOnCanvas(true)
          record(addedCnt > 0, `AHB SRAM ${addedCnt}개 추가 (총 ${workingAhbSramList.length}개)`)
          break
        }

        case 'datapath.manage': {
          if (action.operation === 'clear') {
            workingDatapaths = []
            host.setDatapaths?.([])
            record(true, '모든 Data-path 화살표 삭제')
            break
          }
          if (action.operation === 'remove') {
            const key = (action.id || action.label || '').trim()
            if (!key) {
              record(false, '삭제할 Data-path ID 또는 이름이 필요합니다.')
              break
            }
            const before = workingDatapaths.length
            workingDatapaths = workingDatapaths.filter(d => d.id !== key && d.name.toLowerCase() !== key.toLowerCase())
            host.setDatapaths?.(workingDatapaths)
            record(workingDatapaths.length < before, workingDatapaths.length < before ? `Data-path '${key}' 삭제` : `Data-path '${key}'를 찾지 못했습니다.`)
            break
          }
          const pts = action.points || []
          if (pts.length < 2) {
            record(false, 'Data-path 추가에는 최소 2개의 [x, y] 좌표가 필요합니다.')
            break
          }
          const dp: DatapathFlow = {
            id: `dp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
            name: (action.label || `Data-path ${workingDatapaths.length + 1}`).trim(),
            color: action.color || MODULE_PALETTE[workingDatapaths.length % MODULE_PALETTE.length],
            waypoints: pts.map((pt, idx) => ({ label: `P${idx + 1}`, x: Number(pt[0].toFixed(2)), y: Number(pt[1].toFixed(2)) })),
            note: '',
          }
          workingDatapaths = [...workingDatapaths, dp]
          host.setDatapaths?.(workingDatapaths)
          const primary = host.panes.find(p => p.isPrimary)
          if (primary?.canvasHandle) {
            const cur = primary.canvasHandle.getViewState()
            if (!cur.layers.datapaths) primary.canvasHandle.applyViewState({ layers: { ...cur.layers, datapaths: true } })
          }
          record(true, `Data-path '${dp.name}' (${dp.waypoints.length}개 점) 추가`)
          break
        }

        case 'confluence.open': {
          host.openConfluenceDialog()
          record(true, 'Confluence 내보내기 대화상자 열기')
          break
        }
      }
    } catch (err) {
      record(false, err instanceof Error ? err.message : '액션 실행 중 오류 발생')
    }
  }

  return {
    applied,
    skipped,
    pendingConfirmations,
    undoSnapshot: applied.some(a => a.status === 'applied') ? undoSnapshot : null,
    capturedSnapshotDataUrl,
  }
}

export async function executeConfirmedTier2Action(
  host: FloorplanCommandHost,
  action: FloorplanAction,
): Promise<{ ok: boolean; detail: string }> {
  if (action.type === 'preset.save') {
    if (!host.saveViewerPreset) return { ok: false, detail: '뷰어 프리셋 저장 기능이 연결되지 않았습니다.' }
    const scope = action.scope || 'personal'
    if (scope === 'shared' && !host.canManageSharedViewerPresets) {
      return { ok: false, detail: '팀 표준 프리셋을 저장할 권한이 없습니다.' }
    }
    const saved = await host.saveViewerPreset({
      name: action.name,
      scope,
      presetKind: 'single',
    })
    return { ok: true, detail: `뷰어 프리셋 '${saved.name}' (${saved.scope})을 DB에 저장했습니다.` }
  }
  if (action.type === 'preset.delete') {
    if (!host.deleteViewerPreset) return { ok: false, detail: '뷰어 프리셋 삭제 기능이 연결되지 않았습니다.' }
    const hit = host.viewerPresets.find(p => p.id === action.target || p.name.toLowerCase() === action.target.toLowerCase())
    if (!hit) return { ok: false, detail: `삭제할 프리셋 '${action.target}'을 찾지 못했습니다.` }
    if (hit.scope === 'shared' && !host.canManageSharedViewerPresets) {
      return { ok: false, detail: '팀 표준 프리셋을 삭제할 권한이 없습니다.' }
    }
    await host.deleteViewerPreset(hit)
    return { ok: true, detail: `뷰어 프리셋 '${hit.name}'을 삭제했습니다.` }
  }
  if (!host.canWrite) {
    return { ok: false, detail: '현재 계정에 쓰기 권한이 없습니다.' }
  }
  if (action.type === 'review.save') {
    await host.saveReview()
    return { ok: true, detail: '리뷰 체크리스트와 뷰 설정을 DB에 저장했습니다.' }
  }
  if (action.type === 'proposal.save') {
    await host.saveProposal(action.title, action.note || '')
    return { ok: true, detail: `배치 제안 '${action.title}'을 DB에 저장했습니다.` }
  }
  if (action.type === 'heatmap.save_target_lvt') {
    if (!host.saveBlockTargetLvt) return { ok: false, detail: '블록 Target LVT 저장 기능이 연결되지 않았습니다.' }
    await host.saveBlockTargetLvt(action.targetLvtPct)
    return { ok: true, detail: `블록 Target LVT 기준을 ${action.targetLvtPct}%로 DB에 저장했습니다.` }
  }
  if (action.type === 'checklist.save_template') {
    if (!host.saveChecklistTemplate) return { ok: false, detail: '체크리스트 템플릿 저장 기능이 연결되지 않았습니다.' }
    const current = (host.checklistTemplateItems || []).map(it => ({ ...it }))
    let nextItems: ChecklistTemplateItem[] = current
    if (action.operation === 'reset_defaults') {
      nextItems = (host.isTop ? DEFAULT_TOP_CHECKLIST_ITEMS : DEFAULT_SUBBLOCK_CHECKLIST_ITEMS).map(x => ({ ...x }))
    } else if (action.operation === 'add_cts_items') {
      const existingIds = new Set(current.map(x => x.id))
      nextItems = [...current, ...DEFAULT_CTS_CHECKLIST_ITEMS.filter(x => !existingIds.has(x.id)).map(x => ({ ...x }))]
    } else if (action.operation === 'add_item') {
      const title = (action.title || '').trim()
      if (!title) return { ok: false, detail: '추가할 체크리스트 항목 제목이 필요합니다.' }
      nextItems = [
        ...current,
        {
          id: `chk_custom_${Date.now().toString(36)}`,
          title,
          description: (action.category || '').trim(),
          active: true,
        },
      ]
    } else if (action.operation === 'toggle_item') {
      const id = (action.itemId || '').trim()
      if (!id) return { ok: false, detail: '토글할 체크리스트 항목 ID가 필요합니다.' }
      let found = false
      nextItems = current.map(it => {
        if (it.id === id || it.title.toLowerCase() === id.toLowerCase()) {
          found = true
          return { ...it, active: action.active !== undefined ? action.active : !it.active }
        }
        return it
      })
      if (!found) return { ok: false, detail: `체크리스트 항목 '${id}'을 찾지 못했습니다.` }
    }
    await host.saveChecklistTemplate(nextItems)
    return { ok: true, detail: `체크리스트 템플릿 (${nextItems.length}개 항목)을 DB에 저장했습니다.` }
  }
  return { ok: false, detail: `확인 실행 대상이 아닌 액션입니다: ${action.type}` }
}

/* -------------------------------------------------------------------------- */
/* Phase-1 Local Natural-Language & JSON/Tcl Command Interpreter              */
/* -------------------------------------------------------------------------- */

export interface LocalInterpretResult {
  envelope: FloorplanAiPlanEnvelope
  preExecutedQueries?: QueryResultEntry[]
  isUndoRequest?: boolean
}

function extractFirstNumber(text: string): number | null {
  const m = text.match(/(-?\d+(?:\.\d+)?)/)
  return m ? Number(m[1]) : null
}

function extractRoutingLayerToken(text: string): string | undefined {
  const metal = text.match(/\b(m(?:et(?:al)?)?\s*_?\d+)\b/i)
  if (metal) return metal[1].replace(/\s+/g, '').toUpperCase()
  if (/수평|가로|\bhorizontal\b/i.test(text)) return 'horizontal'
  if (/수직|세로|\bvertical\b/i.test(text)) return 'vertical'
  return undefined
}

function extractQuotedOrIdentifier(text: string, stopWords: RegExp): string | null {
  const quoted = text.match(/['"`]([^'"`]{1,160})['"`]/)
  if (quoted) return quoted[1].trim()
  const cleaned = text.replace(stopWords, ' ').trim()
  const tokens = cleaned.split(/\s+/).filter(Boolean)
  // Pick first token that looks like a hierarchy/macro/identifier or wildcard
  const ident = tokens.find(t => /[a-zA-Z0-9_*?/-]{2,}/.test(t) && !/^\d+(?:%|um|µm|ps)?$/i.test(t))
  return ident || null
}

function looksLikeBoundTcl(raw: string): boolean {
  return /\b(?:create_bound|create_movebound|create_placement_bound|add_to_bound|createFence|createGuide|createRegion|createSoftGuide|create_fence|create_guide|create_region|createInstGroup|create_inst_group|create_group|addInstToInstGroup|add_to_group|setObjFPlanBox)\b/i.test(raw)
}

function parseClauseToPlan(
  clause: string,
  host: FloorplanCommandHost,
  actions: FloorplanAction[],
  queries: FloorplanQuery[],
  preQueries: QueryResultEntry[],
  notes: string[],
): boolean {
  const t = clause.trim()
  if (!t) return false

  // 0. Checklist Views & Confluence Summary Custom Views (run before CTS/BIST/Confluence so "BIST 체크리스트 뷰" / "요약 추가 뷰" match cleanly)
  if (/(추가\s*뷰|요약\s*(?:추가\s*)?뷰|custom\s*view)/i.test(t)) {
    const quotedCaption = t.match(/['"`]([^'"`]{1,120})['"`]/)?.[1]?.trim()
    const idxMatch = t.match(/(?:추가\s*뷰|custom\s*view)\s*#?(\d+)\s*(?:번|번째)?|(\d+)\s*(?:번|번째)\s*(?:추가\s*뷰|custom\s*view)/i)
    const viewIndex = idxMatch ? Number(idxMatch[1] || idxMatch[2]) : undefined
    if (/(삭제|지워|제거|remove|delete)/i.test(t)) {
      actions.push({
        type: 'checklist.remove_custom_view',
        ...(viewIndex !== undefined ? { viewIndex } : {}),
        ...(quotedCaption ? { caption: quotedCaption } : {}),
      })
      return true
    }
    if (quotedCaption && /(이름|캡션|제목|바꿔|변경|수정|rename)/i.test(t)) {
      actions.push({
        type: 'checklist.rename_custom_view',
        caption: quotedCaption,
        ...(viewIndex !== undefined ? { viewIndex } : {}),
      })
      return true
    }
    if (/(열어|열기|전환|보기|보여|이동|open|select)/i.test(t) && !/(추가|등록|생성|만들|add|create)/i.test(t)) {
      actions.push({
        type: 'checklist.open_custom_view',
        ...(viewIndex !== undefined ? { viewIndex } : {}),
        ...(quotedCaption ? { caption: quotedCaption } : {}),
      })
      return true
    }
    actions.push({
      type: 'checklist.add_custom_view',
      ...(quotedCaption ? { caption: quotedCaption } : {}),
    })
    return true
  }

  if (/(체크리스트|checklist)/i.test(t) && !/(리뷰|체크리스트).*(저장|save)/i.test(t)) {
    const quotedCaption = t.match(/['"`]([^'"`]{1,120})['"`]/)?.[1]?.trim()
    if (/(뷰\s*목록|목록|리스트|조회|현황|list|몇\s*개)/i.test(t) && !/(추가|삭제|열어|초기화|리셋|바꿔|변경)/i.test(t)) {
      queries.push({ type: 'query.checklist_views' })
      return true
    }
    const stepMatch = t.match(/(?:체크리스트|checklist)\s*#?(\d+)\s*(?:번|번째)?|(\d+)\s*(?:번|번째)\s*(?:체크리스트|checklist)/i)
    const stepIndex = stepMatch ? Number(stepMatch[1] || stepMatch[2]) : undefined
    const restForView = stepMatch ? t.replace(stepMatch[0], ' ') : t
    const viewMatch = restForView.match(/(?:뷰|view)\s*#?(\d+)\s*(?:번|번째)?|(\d+)\s*(?:번|번째)\s*(?:뷰|view)/i)
    const viewIndex = viewMatch ? Number(viewMatch[1] || viewMatch[2]) : undefined

    let itemQuery: string | undefined
    if (stepIndex === undefined) {
      if (/\bbist\b/i.test(t)) itemQuery = 'bist'
      else if (/\bahb\b/i.test(t)) itemQuery = 'ahb'
      else if (/(data\s*chain|데이터\s*체인)/i.test(t)) itemQuery = 'data chain'
      else if (/\bcmu\b/i.test(t)) itemQuery = 'cmu'
      else if (/(hard\s*macro|하드\s*매크로|매크로\s*위치)/i.test(t)) itemQuery = 'hard macro'
      else if (/(cts|클럭)/i.test(t) && /(bound|바운드|이탈)/i.test(t)) itemQuery = 'cts_bound_compliance'
      else if (/(cts|클럭)/i.test(t) && /(depth|깊이|레벨)/i.test(t)) itemQuery = 'cts_depth_balance'
      else if (/(cts|클럭)/i.test(t) && /(rout|배선|metal|ndr)/i.test(t)) itemQuery = 'cts_routing_layout'
      else if (/(cts|클럭)/i.test(t) && /(skew|스큐|latency|레이턴시)/i.test(t)) itemQuery = 'cts_skew_latency'
      else if (/(cts|클럭)/i.test(t) && /(longest|최장|generated|생성)/i.test(t)) itemQuery = 'cts_longest_path'
      else if (/(cts|클럭)/i.test(t)) itemQuery = 'cts'
    }

    const baseTarget = {
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      ...(itemQuery ? { itemQuery } : {}),
    }

    if (/(뷰|view)/i.test(t)) {
      if (/(추가|생성|등록|만들|add|new)/i.test(t)) {
        actions.push({
          type: 'checklist.add_view',
          ...baseTarget,
          ...(quotedCaption ? { caption: quotedCaption } : {}),
        })
        return true
      }
      if (quotedCaption && /(이름|캡션|제목|바꿔|변경|수정|rename)/i.test(t)) {
        actions.push({
          type: 'checklist.rename_view',
          caption: quotedCaption,
          ...baseTarget,
          ...(viewIndex !== undefined ? { viewIndex } : {}),
        })
        return true
      }
      if (/(삭제|지워|제거|remove|delete)/i.test(t)) {
        actions.push({
          type: 'checklist.remove_view',
          ...baseTarget,
          ...(viewIndex !== undefined ? { viewIndex } : {}),
          ...(quotedCaption ? { viewCaption: quotedCaption } : {}),
        })
        return true
      }
      if (/(초기화|리셋|기본값|reset)/i.test(t)) {
        actions.push({
          type: 'checklist.reset_view',
          ...baseTarget,
          ...(viewIndex !== undefined ? { viewIndex } : {}),
        })
        return true
      }
      if (stepIndex !== undefined || itemQuery || viewIndex !== undefined || quotedCaption) {
        actions.push({
          type: 'checklist.open_view',
          ...baseTarget,
          ...(viewIndex !== undefined ? { viewIndex } : {}),
          ...(quotedCaption ? { viewCaption: quotedCaption } : {}),
        })
        return true
      }
    }

    if (/(요약|summary)/i.test(t)) {
      actions.push({ type: 'review.select_step', summary: true })
      return true
    }
    if (stepIndex !== undefined || itemQuery) {
      actions.push({ type: 'review.select_step', ...baseTarget, openView: true })
      return true
    }
    actions.push({ type: 'ui.set_inspector_tab', tab: 'review' })
    return true
  }

  // 1. Hotspot search + zoom ("M4 congestion 제일 심한 곳 확대", "LVT 핫스팟 확대", "밀도 제일 높은 곳 줌인")
  if (/(핫스팟|hotspot|제일\s*(?:심한|높은|밀집|혼잡)|최대\s*(?:혼잡|밀도|lvt)|worst\s*(?:congestion|density))/i.test(t)) {
    const isRouting = /(routing|라우팅|배선|congestion|혼잡|\bm\d+\b)/i.test(t)
    const isVt = /(lvt|vth|vt\b)/i.test(t)
    const isDelta = /(delta|델타|차이|증가|비교)/i.test(t)
    const mode: 'cell_fc' | 'vt_ratio' | 'routing_density' | 'density_delta' =
      isRouting ? 'routing_density' : isVt ? 'vt_ratio' : isDelta ? 'density_delta' : 'cell_fc'
    const routingLayer = isRouting ? extractRoutingLayerToken(t) : undefined
    const qRes = runFloorplanQuery(host, {
      type: 'query.hotspots',
      mode,
      ...(routingLayer ? { routingLayer } : {}),
      topN: 3,
    })
    preQueries.push(qRes)

    if (mode === 'density_delta') {
      actions.push({ type: 'heatmap.set_delta', enabled: true })
    } else {
      actions.push({
        type: 'heatmap.set',
        mode,
        ...(routingLayer ? { routingLayer } : {}),
        ...(mode === 'routing_density' ? { routingMinPct: 70 } : {}),
        ...(mode === 'vt_ratio' ? { vtMinLvtPct: 40 } : {}),
      })
    }
    const topTarget = qRes.focusTargets?.[0]
    if (topTarget?.bbox) {
      actions.push({ type: 'camera.focus_bbox', bbox: topTarget.bbox, paddingRatio: 0.35 })
      notes.push(`${qRes.title} — 1위 영역(${topTarget.label})으로 확대합니다.`)
    } else {
      notes.push(qRes.summary)
    }
    return true
  }

  // 2. CTS worst skew / latency / OOB sink jump or query
  if (/(cts|클럭|clock|sink|싱크|skew|스큐|latency|레이턴시|oob)/i.test(t)) {
    if (/(꺼|끄기|해제|off|hide|종료)/i.test(t) && !/(sinks|tree|탭)/i.test(t)) {
      actions.push({ type: 'cts.set_state', enabled: false })
      return true
    }
    if (/(최악|제일|가장|worst|max|1등|top|찾아|조회|리스트|보여)/i.test(t) && /(skew|스큐|latency|레이턴시|oob|이탈|sink|싱크)/i.test(t)) {
      const mode: 'worst_skew' | 'worst_latency' | 'oob' =
        /(oob|이탈)/i.test(t) ? 'oob' : /(latency|레이턴시|지연|arrival)/i.test(t) ? 'worst_latency' : 'worst_skew'
      const limitMatch = t.match(/(\d+)\s*개/)
      const topK = limitMatch ? Math.min(10, Math.max(1, Number(limitMatch[1]))) : 3
      const qRes = runFloorplanQuery(host, {
        type: 'query.cts_sinks',
        status: mode === 'oob' ? 'oob' : 'all',
        sortBy: mode === 'worst_latency' ? 'arrival' : 'skew_abs',
        limit: topK,
      })
      preQueries.push(qRes)
      if (/(줌|확대|이동|점프|focus|zoom|1등|보여)/i.test(t)) {
        actions.push({ type: 'cts.focus_sink', mode })
      } else {
        actions.push({ type: 'cts.open_tab', tab: 'sinks' })
      }
      return true
    }
    if (/(tree|트리|그래프|히스토그램|hist)/i.test(t)) {
      actions.push({ type: 'cts.open_tab', tab: 'tree' })
      return true
    }
    if (/(sinks?|싱크\s*탭|싱크\s*목록)/i.test(t)) {
      actions.push({ type: 'cts.open_tab', tab: 'sinks' })
      return true
    }
    if (/(clock\s*목록|클럭\s*조회|클럭\s*리스트)/i.test(t)) {
      queries.push({ type: 'query.cts_clocks', limit: 20 })
      return true
    }
    const colorBy = /(skew|스큐)/i.test(t)
      ? 'skew'
      : /(latency|레이턴시)/i.test(t)
        ? 'latency'
        : /(slew|슬루)/i.test(t)
          ? 'slew'
          : /(clock|도메인)/i.test(t)
            ? 'clock'
            : /(bound|바운드)/i.test(t)
              ? 'bound'
              : /(depth|레벨|깊이)/i.test(t)
                ? 'depth'
                : undefined
    const showTrunkRoutes = /(trunk|트렁크|배선|route)/i.test(t) ? true : undefined
    const showLeafRoutes = /(leaf|리프)/i.test(t) ? true : undefined
    const showClockCells = /(버퍼|buffer|icg|clock\s*cell|클럭\s*셀)/i.test(t) ? true : undefined
    const highlightNdrShield = /(ndr|shield|쉴드)/i.test(t) ? true : undefined
    actions.push({
      type: 'cts.set_state',
      enabled: true,
      ...(colorBy ? { colorBy } : {}),
      ...(showTrunkRoutes ? { showTrunkRoutes } : {}),
      ...(showLeafRoutes ? { showLeafRoutes } : {}),
      ...(showClockCells ? { showClockCells } : {}),
      ...(highlightNdrShield ? { highlightNdrShield } : {}),
    })
    return true
  }

  // 3. Density Delta / Step Comparison
  if (/(밀도\s*(?:차이|델타|delta|비교)|density\s*delta|이전\s*스텝.*비교|step.*밀도\s*비교)/i.test(t)) {
    const off = /(꺼|끄기|해제|off)/i.test(t)
    const stepMatch = t.match(/\b(syn|init_floorplan|floorplan|place|cts|route_opt|route|chip_finish|eco\d{2})\b/i)
    actions.push({
      type: 'heatmap.set_delta',
      enabled: !off,
      ...(stepMatch ? { compareStep: stepMatch[1] } : {}),
    })
    return true
  }

  // 4. Heatmaps (Vth / Routing / Cell Density / Off)
  if (/(히트맵|heatmap|밀도|density|lvt|vth|routing|라우팅|congestion|혼잡)/i.test(t)) {
    if (/(꺼|끄기|해제|off)/i.test(t)) {
      actions.push({ type: 'heatmap.set', mode: 'off' })
      return true
    }
    const pctMatch = t.match(/(\d{1,3})\s*%/)
    const pct = pctMatch ? Number(pctMatch[1]) : undefined
    if (/(routing|라우팅|배선|congestion|혼잡|\bm\d+\b)/i.test(t)) {
      const layer = extractRoutingLayerToken(t)
      actions.push({
        type: 'heatmap.set',
        mode: 'routing_density',
        ...(layer ? { routingLayer: layer } : {}),
        ...(pct !== undefined ? { routingMinPct: pct } : {}),
      })
      return true
    }
    if (/(lvt|vth|vt\b)/i.test(t)) {
      actions.push({
        type: 'heatmap.set',
        mode: 'vt_ratio',
        ...(pct !== undefined ? { vtMinLvtPct: pct } : {}),
      })
      return true
    }
    actions.push({ type: 'heatmap.set', mode: 'cell_fc' })
    return true
  }

  // 5. Split panes & Camera sync
  if (/(분할|split|나눠|나누기)/i.test(t)) {
    if (/(해제|닫|끄기|unsplit|단일|원래)/i.test(t)) {
      actions.push({ type: 'split.unsplit_all' })
      return true
    }
    const axis: SplitAxis = /(상하|위아래|가로\s*선|vertical|col|row-?split\s*no)/i.test(t) ? 'col' : 'row'
    const stepMatch = t.match(/\b(syn|floorplan|place|cts|route_opt|route|chip_finish|eco\d{2})\b/i)
    actions.push({ type: 'split.split', axis, ...(stepMatch ? { targetStep: stepMatch[1] } : {}) })
    return true
  }
  if (/(창\s*(?:위치\s*)?바꾸|swap\s*pane|좌우\s*바꾸)/i.test(t)) {
    actions.push({ type: 'split.swap' })
    return true
  }
  if (/(카메라\s*동기화|줌.*동기화|sync|동기화)/i.test(t)) {
    actions.push({ type: 'split.set_camera_sync', enabled: !/(꺼|끄기|해제|off)/i.test(t) })
    return true
  }
  const focusPaneMatch = t.match(/(?:창|pane)\s*([1-4])\s*(?:포커스|선택|활성|focus)/i)
  if (focusPaneMatch) {
    actions.push({ type: 'split.focus', pane: Number(focusPaneMatch[1]) })
    return true
  }

  // 6. Fullscreen
  if (/(전체\s*화면|fullscreen|풀\s*스크린)/i.test(t)) {
    actions.push({ type: 'viewport.set_fullscreen', enabled: !/(꺼|끄기|해제|종료|나가기|exit|off)/i.test(t) })
    return true
  }

  // 7. Tabs
  if (/(새\s*탭|탭\s*추가|new\s*tab)/i.test(t)) {
    const title = t.match(/['"`]([^'"`]{1,50})['"`]/)?.[1]
    actions.push({ type: 'tabs.create', ...(title ? { title } : {}) })
    return true
  }
  if (/(탭\s*닫|close\s*tab)/i.test(t)) {
    actions.push({ type: 'tabs.close' })
    return true
  }

  // 8. Step switching & compare
  if (/(스텝|step|단계|버전)/i.test(t) && /(목록|조회|추이|list)/i.test(t)) {
    queries.push({ type: 'query.steps' })
    return true
  }
  const stepToken = t.match(/\b(syn|init_floorplan|floorplan|place|cts|route_opt|route|chip_finish|eco\d{2})\b/i)
  if (stepToken && /(비교|compare)/i.test(t)) {
    actions.push({ type: 'scope.set_compare', step: stepToken[1] })
    return true
  }
  if (stepToken && /(이동|전환|열어|보여|switch|go|스텝|step)/i.test(t)) {
    actions.push({ type: 'scope.switch_step', step: stepToken[1] })
    return true
  }

  // 9. Sandbox Macro Placement (Scope B)
  if (/(샌드박스|sandbox).*(drc|점검|검사|체크|겹침)/i.test(t) || /(drc\s*점검|겹침\s*확인)/i.test(t)) {
    queries.push({ type: 'query.sandbox_drc' })
    return true
  }
  if (/(샌드박스|sandbox|배치\s*변경).*(초기화|리셋|reset)/i.test(t)) {
    actions.push({ type: 'sandbox.reset' })
    return true
  }
  if (/(정렬|align)/i.test(t) && /(왼쪽|오른쪽|위|아래|중앙|수평|수직|left|right|top|bottom|center)/i.test(t)) {
    if (/sram/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'sram' })
    else if (/bist/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'bist' })
    const edge =
      /(왼쪽|left)/i.test(t) ? 'left'
      : /(오른쪽|right)/i.test(t) ? 'right'
      : /(위|상단|top)/i.test(t) ? 'top'
      : /(아래|하단|bottom)/i.test(t) ? 'bottom'
      : /(세로\s*중앙|vcenter)/i.test(t) ? 'vcenter'
      : 'hcenter'
    actions.push({ type: 'sandbox.align', edge })
    return true
  }
  if (/(간격|stack|나열|줄세워)/i.test(t) && /(매크로|sram|선택|x축|y축|가로|세로)/i.test(t)) {
    if (/sram/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'sram' })
    const axis = /(y축|세로|수직|\by\b)/i.test(t) ? 'y' : 'x'
    const gap = extractFirstNumber(t)
    actions.push({ type: 'sandbox.stack', axis, ...(gap !== null ? { gapUm: gap } : {}) })
    return true
  }
  if (/(90도\s*회전|회전|rotate|좌우\s*반전|상하\s*반전|flip)/i.test(t)) {
    const op = /(좌우|flip_?x|\bmy\b)/i.test(t)
      ? 'flip_x'
      : /(상하|flip_?y|\bmx\b)/i.test(t)
        ? 'flip_y'
        : 'rotate_90'
    actions.push({ type: 'sandbox.orient', op })
    return true
  }
  if (/(매크로|sram).*(선택|select)/i.test(t)) {
    if (/sram/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'sram' })
    else if (/전체|모두|all/i.test(t)) actions.push({ type: 'sandbox.select_macros', filter: 'all' })
    else {
      const q = extractQuotedOrIdentifier(t, /(매크로|선택|select|다|전부|해줘|해)/gi)
      if (q) actions.push({ type: 'sandbox.select_macros', patterns: [q] })
    }
    return true
  }

  // 10. CMU Bounds (Scope B)
  if (/(바운드|bound)/i.test(t)) {
    if (/(이탈\s*(?:확인|조회|현황|분석)|oob)/i.test(t)) {
      queries.push({ type: 'query.bounds_oob' })
      actions.push({ type: 'bound.toggle_violations', enabled: true })
      actions.push({ type: 'view.set_layers', layers: { bounds: true } })
      return true
    }
    if (/(이탈\s*강조|violation)/i.test(t)) {
      actions.push({ type: 'bound.toggle_violations', enabled: !/(꺼|끄기|해제|off)/i.test(t) })
      return true
    }
    const name = extractQuotedOrIdentifier(t, /(바운드|bound|확대|이동|포커스|삭제|지워|색칠|대상|켜|꺼|보여|해줘)/gi)
    if (name && /(확대|이동|포커스|focus|zoom)/i.test(t)) {
      actions.push({ type: 'bound.focus', nameOrId: name })
      return true
    }
    if (name && /(삭제|지워|remove|delete)/i.test(t)) {
      actions.push({ type: 'bound.remove', nameOrId: name })
      return true
    }
    if (name && /(색칠|강조|대상|highlight)/i.test(t)) {
      actions.push({ type: 'bound.highlight_targets', nameOrId: name })
      return true
    }
    actions.push({ type: 'view.set_layers', layers: { bounds: !/(꺼|끄기|숨|off)/i.test(t) } })
    return true
  }

  // 11. Review / Checklist / Proposal / Confluence (Scope B — Tier 2 Guarded!)
  if (/(리뷰|체크리스트).*(저장|save)/i.test(t)) {
    actions.push({ type: 'review.save' })
    return true
  }
  if (/(배치\s*제안|proposal).*(저장|save)/i.test(t)) {
    const title = t.match(/['"`]([^'"`]{1,80})['"`]/)?.[1] || `AI 배치 제안 ${new Date().toLocaleTimeString('ko-KR', { hour12: false })}`
    actions.push({ type: 'proposal.save', title })
    return true
  }
  if (/(confluence|컨플루언스)/i.test(t)) {
    actions.push({ type: 'confluence.open' })
    return true
  }
  if (/(체크리스트|리뷰\s*탭|review\s*tab)/i.test(t)) {
    const stepNum = extractFirstNumber(t)
    if (stepNum !== null && stepNum >= 1 && stepNum <= 20) {
      actions.push({ type: 'review.select_step', stepIndex: Math.trunc(stepNum) })
    } else if (/(요약|summary)/i.test(t)) {
      actions.push({ type: 'review.select_step', summary: true })
    } else {
      actions.push({ type: 'ui.set_inspector_tab', tab: 'review' })
    }
    return true
  }

  // 12. Rulers
  if (/(룰러|ruler|자\b)/i.test(t)) {
    if (/(초기화|지워|삭제|clear)/i.test(t)) {
      actions.push({ type: 'ruler.clear' })
      return true
    }
    if (/(꺼|끄기|해제|off)/i.test(t)) {
      actions.push({ type: 'tool.set', tool: 'inspect' })
      return true
    }
    actions.push({ type: 'tool.set', tool: 'ruler' })
    return true
  }

  // 13. BIST / AHB / Color mode
  if (/\bbist\b/i.test(t)) {
    const off = /(꺼|끄기|해제|off|기본|kind)/i.test(t)
    actions.push({ type: 'view.set_color_by', colorBy: off ? 'kind' : 'bist' })
    return true
  }
  if (/\bahb\b/i.test(t)) {
    actions.push({ type: 'view.set_ahb_highlight', enabled: !/(꺼|끄기|해제|off)/i.test(t) })
    return true
  }

  // 13b. Placement Blockages: remove / restore / query
  if (/(블로키지|blockage)/i.test(t)) {
    const blkKind: BlockageKind | undefined =
      /(soft|소프트)/i.test(t) ? 'soft_blockage'
        : /(partial|파셜|부분)/i.test(t) ? 'partial_blockage'
          : /(hard|하드)/i.test(t) ? 'blockage'
            : undefined
    const isAllWord = /(모두|전체|전부|다\s*지|다\s*제거|다\s*삭제|\ball\b|\*)/i.test(t)
    if (/(제거|삭제|지워|없애|clear|remove|delete)/i.test(t)) {
      const q = isAllWord
        ? 'all'
        : (extractQuotedOrIdentifier(t, /(블로키지|blockages?|soft|hard|partial|소프트|하드|파셜|제거|삭제|지워|없애|clear|remove|delete|모두|전체|전부|해줘|해)/gi) || 'all')
      actions.push({ type: 'blockage.remove', target: q, ...(blkKind ? { kind: blkKind } : {}) })
      return true
    }
    if (/(복원|되돌|원복|restore)/i.test(t)) {
      const q = isAllWord
        ? 'all'
        : (extractQuotedOrIdentifier(t, /(블로키지|blockages?|def|soft|hard|partial|소프트|하드|파셜|복원|되돌|원복|restore|모두|전체|전부|해줘|해)/gi) || 'all')
      actions.push({ type: 'blockage.restore', target: q, ...(blkKind ? { kind: blkKind } : {}) })
      return true
    }
    if (/(조회|목록|찾아|검색|list|query)/i.test(t) && !/(켜|끄기|꺼|숨|보여|표시)/i.test(t)) {
      queries.push({ type: 'query.blockages' })
      return true
    }
  }

  // 14. Layer toggles
  const layerMap: [RegExp, CanvasLayerKey][] = [
    [/(핀\s*라벨|포트\s*라벨|pin\s*label)/i, 'pinLabels'],
    [/(io\s*핀|포트|io\s*pin|\bpins?\b)/i, 'pins'],
    [/(헤일로|halo|keepout|블로키지|blockage)/i, 'halo'],
    [/(노치|notch|pin\s*1)/i, 'notches'],
    [/(매크로\s*라벨|라벨|label)/i, 'labels'],
    [/(셀\s*윤곽|cell\s*outline)/i, 'cellOutline'],
    [/(고스트|diff\s*overlay|비교\s*윤곽)/i, 'diffOverlay'],
    [/(리뷰\s*핀|review\s*pin)/i, 'reviewPins'],
  ]
  for (const [re, key] of layerMap) {
    if (re.test(t) && /(켜|끄기|꺼|숨|보여|표시|on|off|show|hide)/i.test(t)) {
      const enabled = !/(꺼|끄기|숨|off|hide)/i.test(t)
      actions.push({ type: 'view.set_layers', layers: { [key]: enabled } })
      return true
    }
  }

  // 15. Modules: color all / clear / highlight / search
  if (/(모듈|인스턴스|instance|hier).*(전체\s*색칠|다\s*색칠|color\s*all)/i.test(t)) {
    actions.push({ type: 'modules.color_all', enabled: true })
    return true
  }
  if (/(모듈|인스턴스|색칠).*(초기화|해제|지워|clear|꺼)/i.test(t)) {
    actions.push({ type: 'modules.clear' })
    return true
  }
  if (/(모듈|인스턴스|계층|module|hier)/i.test(t)) {
    const q = extractQuotedOrIdentifier(t, /(모듈|인스턴스|계층|module|hier|색칠|강조|확대|찾아|조회|검색|보여|그룹|해줘|해)/gi)
    if (/(조회|찾아|검색|목록|list|query)/i.test(t) && !/(색칠|확대)/i.test(t)) {
      queries.push({ type: 'query.modules', ...(q ? { pattern: q } : {}), limit: 15 })
      return true
    }
    if (q) {
      if (/(확대|줌|이동|focus|zoom)/i.test(t)) {
        actions.push({ type: 'camera.focus_module', query: q, highlight: true })
      } else {
        actions.push({ type: 'modules.highlight', patterns: [q], focusFirst: /(포커스|보여)/i.test(t) })
      }
      return true
    }
  }

  // 16. Macros / SRAM highlight, query, or focus
  if (/(매크로|macro|sram|메모리|hard\s*ip)/i.test(t)) {
    const sideMatch: SpatialSide | undefined =
      /(좌상단|좌상|왼쪽\s*위|top[\s_-]*left|\bnw\b)/i.test(t) ? 'top_left'
        : /(우상단|우상|오른쪽\s*위|top[\s_-]*right|\bne\b)/i.test(t) ? 'top_right'
          : /(좌하단|좌하|왼쪽\s*아래|bottom[\s_-]*left|\bsw\b)/i.test(t) ? 'bottom_left'
            : /(우하단|우하|오른쪽\s*아래|bottom[\s_-]*right|\bse\b)/i.test(t) ? 'bottom_right'
              : /(왼쪽|좌측|좌반|left)/i.test(t) ? 'left'
                : /(오른쪽|우측|우반|right)/i.test(t) ? 'right'
                  : /(위쪽|상단|상반|\btop\b)/i.test(t) ? 'top'
                    : /(아래쪽|하단|하반|\bbottom\b)/i.test(t) ? 'bottom'
                      : undefined
    const macroKind: MacroHighlightKind | undefined =
      /(sram|메모리)/i.test(t) ? 'sram'
        : /(hard\s*ip)/i.test(t) ? 'ip'
          : undefined
    if (/(색칠|칠해|칠하|강조|하이라이트|highlight|color|paint)/i.test(t)) {
      const colorMap: [RegExp, string][] = [
        [/(빨간|빨강|적색|\bred\b)/i, '#ef4444'],
        [/(파란|파랑|청색|\bblue\b)/i, '#2563eb'],
        [/(초록|녹색|\bgreen\b)/i, '#16a34a'],
        [/(주황|오렌지|\borange\b)/i, '#ea580c'],
        [/(보라|자주|\bpurple\b|\bviolet\b)/i, '#7c3aed'],
        [/(노란|노랑|\byellow\b|\bamber\b)/i, '#d97706'],
        [/(청록|하늘|\bcyan\b|\bteal\b)/i, '#0891b2'],
        [/(분홍|핑크|\bpink\b)/i, '#db2777'],
      ]
      const pickedColor = colorMap.find(([re]) => re.test(t))?.[1]
      const q = extractQuotedOrIdentifier(
        t,
        /(가운데|기준|왼쪽|오른쪽|좌측|우측|위쪽|아래쪽|상단|하단|좌상단|우상단|좌하단|우하단|left|right|top|bottom|매크로|macros?|srams?|메모리|hard|ip|들을|들의|들|을|를|만|전부|전체|모두|색칠|칠해|칠하|강조|하이라이트|highlight|color|paint|빨간|빨강|파란|파랑|초록|녹색|주황|보라|노란|청록|분홍|red|blue|green|orange|purple|violet|yellow|amber|cyan|teal|pink|색으로|색|해줘|해)/gi,
      )
      const groupLabel = [
        sideMatch ? SPATIAL_SIDE_KO_LABEL[sideMatch] : '',
        macroKind === 'sram' ? 'SRAM' : macroKind === 'ip' ? 'Hard IP' : '매크로',
        q || '',
      ].filter(Boolean).join(' ')
      actions.push({
        type: 'macros.highlight',
        ...(macroKind ? { kind: macroKind } : { kind: 'all' }),
        ...(sideMatch ? { side: sideMatch } : {}),
        ...(q ? { patterns: [q] } : {}),
        ...(pickedColor ? { color: pickedColor } : {}),
        ...(groupLabel ? { groupName: groupLabel } : {}),
      })
      return true
    }
    const q = extractQuotedOrIdentifier(t, /(가운데|기준|왼쪽|오른쪽|좌측|우측|위쪽|아래쪽|상단|하단|매크로|macro|sram|메모리|찾아|조회|검색|확대|이동|포커스|보여|목록|해줘|해)/gi)
    if (/(조회|찾아|검색|목록|list|query)/i.test(t) && !/(확대|줌|이동)/i.test(t)) {
      queries.push({
        type: 'query.macros',
        ...(q && q.toLowerCase() !== 'sram' ? { pattern: q } : {}),
        ...(macroKind ? { kind: macroKind } : {}),
        ...(sideMatch ? { side: sideMatch } : {}),
        limit: 40,
      })
      return true
    }
    if (q) {
      actions.push({ type: 'camera.focus_macro', query: q, select: true })
      return true
    }
  }

  // 17. Camera: fit / zoom / coordinate jump
  if (/(화면\s*맞춤|전체\s*보기|원래\s*크기|fit\b|줌\s*초기화|reset\s*zoom)/i.test(t)) {
    actions.push({ type: 'camera.fit' })
    return true
  }
  const coordMatch = t.match(/(?:좌표|coord|point|이동|가줘)?\s*\(?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\)?\s*(?:um|µm)?/i)
  if (coordMatch && /(좌표|coord|point|이동|줌|확대|가줘)/i.test(t)) {
    actions.push({ type: 'camera.focus_point', x: Number(coordMatch[1]), y: Number(coordMatch[2]), minZoom: 2.5 })
    return true
  }
  const zoomMatch = t.match(/(?:줌|zoom)\s*(\d+(?:\.\d+)?)\s*(%|배|x)?|(\d+(?:\.\d+)?)\s*(?:배|x)\s*(?:확대|줌)/i)
  if (zoomMatch) {
    const num = Number(zoomMatch[1] || zoomMatch[3])
    const unit = zoomMatch[2] || ''
    const z = unit === '%' || num > 30 ? num / 100 : num
    actions.push({ type: 'camera.pan_zoom', zoom: Math.max(0.5, Math.min(64, z)) })
    return true
  }

  // 18. Inspector tabs (metrics / layout)
  if (/(area|면적|지표|metrics|메트릭)/i.test(t)) {
    if (/(조회|찾아|목록|query)/i.test(t)) queries.push({ type: 'query.metrics', limit: 15 })
    actions.push({ type: 'ui.set_inspector_tab', tab: 'metrics' })
    return true
  }
  if (/(hard\s*macro|레이아웃\s*탭|기본\s*탭)/i.test(t)) {
    actions.push({ type: 'ui.set_inspector_tab', tab: 'layout' })
    return true
  }

  // 19. Snapshot capture
  if (/(스냅샷|캡처|스크린샷|capture|screenshot)/i.test(t)) {
    actions.push({ type: 'capture.snapshot' })
    return true
  }

  // 20. Preset apply
  if (/(프리셋|preset)/i.test(t)) {
    const q = extractQuotedOrIdentifier(t, /(프리셋|preset|적용|불러와|열어|해줘)/gi)
    if (q) {
      actions.push({ type: 'preset.apply', name: q })
      return true
    }
  }

  // 21. Direct identifier fallback (e.g. user typed "u_cpu 확대" or "u_sram_0")
  if (/(확대|줌|이동|포커스|색칠|focus|zoom)/i.test(t)) {
    const q = extractQuotedOrIdentifier(t, /(확대|줌인|줌|이동|포커스|색칠|보여|focus|zoom|해줘|해)/gi)
    if (q) {
      const pane = resolveTargetPanes(host)[0]
      if (pane?.scene) {
        const macroHit = findMatchingMacros(getEffectiveMacrosForPane(host, pane), q)
        if (macroHit.length) {
          actions.push({ type: 'camera.focus_macro', query: q, select: true })
          return true
        }
        const modHit = findMatchingModulePaths(pane, [q])
        if (modHit.length) {
          actions.push({ type: 'camera.focus_module', query: q, highlight: true })
          return true
        }
      }
    }
  }

  return false
}

export function guardPlanCapabilities(
  envelope: FloorplanAiPlanEnvelope,
  host: FloorplanCommandHost,
): FloorplanAiPlanEnvelope {
  if (envelope.mode !== 'execute' || !envelope.actions?.length) return envelope
  const focusedPane = host.panes.find(p => p.paneId === host.focusedPaneId) || host.panes[0] || null
  const hasCompare = Boolean(host.detail?.compare_scene)
  const siblingCount = host.detail?.sibling_steps?.length || 0

  for (const act of envelope.actions) {
    const targetPane = 'pane' in act && act.pane !== undefined
      ? (resolveTargetPanes(host, act.pane)[0] || focusedPane)
      : focusedPane
    const paneHasCts = Boolean(targetPane?.ctsPackStore)
    const paneHasRouting = Boolean(targetPane?.hasRoutingPack || targetPane?.routingPackStore)
    const paneHasPins = Boolean(targetPane?.pinPackStore)
    const paneHasNetRoutes = Boolean(targetPane?.hasNetRoutePack)

    if (!paneHasCts && (act.type === 'cts.focus_sink' || act.type === 'cts.open_tab' || act.type === 'cts.open_tree_split' || (act.type === 'cts.set_state' && act.enabled !== false))) {
      return {
        mode: 'unsupported',
        reply: '현재 버전에 CTS 팩(DAFPCTS1)이 로드되지 않아 CTS 분석을 수행할 수 없습니다.',
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: '현재 버전에 CTS 팩(DAFPCTS1)이 업로드되지 않았습니다.',
          alternatives: [
            { label: 'Cell Density 히트맵 보기', prompt: 'Cell Density 히트맵 켜줘' },
            { label: '모듈 전체 색칠', prompt: '모듈 전체 색칠해줘' },
          ],
        },
      }
    }
    if (!paneHasRouting && act.type === 'heatmap.set' && act.mode === 'routing_density') {
      return {
        mode: 'unsupported',
        reply: '현재 버전에 Routing 팩(DAFPRTG1)이 업로드되지 않아 Routing Congestion 히트맵을 표시할 수 없습니다.',
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: '현재 버전에 Routing 팩(DAFPRTG1)이 업로드되지 않았습니다.',
          alternatives: [
            { label: 'Cell Density 히트맵 보기', prompt: 'Cell Density 히트맵 켜줘' },
            { label: 'LVT 40%+ 히트맵 보기', prompt: 'LVT 히트맵 켜고 40% 이상만 보여줘' },
          ],
        },
      }
    }
    if (!paneHasPins && act.type === 'pins.set_state' && act.enabled !== false) {
      return {
        mode: 'unsupported',
        reply: '현재 버전에 물리 핀 팩(DAFPPIN1)이 없어 물리 핀 오버레이를 표시할 수 없습니다.',
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: '현재 버전에 DAFPPIN1 물리 핀 팩이 업로드되지 않았습니다.',
          alternatives: [
            { label: 'IO Pin 레이어 켜기', prompt: 'IO 핀 레이어 켜줘' },
          ],
        },
      }
    }
    if (!paneHasNetRoutes && ((act.type === 'routes.set_state' && act.enabled !== false) || act.type === 'routes.search' || act.type === 'routes.focus_pin')) {
      return {
        mode: 'unsupported',
        reply: '현재 버전에 Net Routes 팩(DAFPNET1)이 없어 배선 오버레이/검색을 실행할 수 없습니다.',
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: '현재 버전에 DAFPNET1 배선 팩이 업로드되지 않았습니다.',
          alternatives: [
            { label: 'Routing 혼잡도 히트맵 보기', prompt: 'Routing 혼잡도 히트맵 켜줘' },
          ],
        },
      }
    }
    if (!hasCompare && siblingCount <= 1 && act.type === 'heatmap.set_delta' && act.enabled && !act.compareStep && !act.compareFpId) {
      return {
        mode: 'unsupported',
        reply: '비교할 이전 스텝이나 다른 Floorplan 버전이 없어 밀도 차이(Δ) 비교를 실행할 수 없습니다.',
        unsupported: {
          reasonCode: 'data_not_loaded',
          missingRequirement: '비교 가능한 다른 스텝/버전이 존재하지 않습니다.',
          alternatives: [
            { label: '현재 Cell Density 보기', prompt: 'Cell Density 히트맵 켜줘' },
          ],
        },
      }
    }
    if (!host.canWrite && (act.type === 'review.save' || act.type === 'proposal.save' || act.type === 'heatmap.save_target_lvt' || act.type === 'checklist.save_template')) {
      return {
        mode: 'unsupported',
        reply: '현재 계정은 읽기 전용 권한이라 리뷰·제안·Target LVT·체크리스트 템플릿을 DB에 저장할 수 없습니다.',
        unsupported: {
          reasonCode: 'permission_denied',
          missingRequirement: '현재 프로젝트/블록의 쓰기 권한(can_write)이 필요합니다.',
          alternatives: [
            { label: '현재 화면 스냅샷 캡처', prompt: '화면 스냅샷 캡처해줘' },
          ],
        },
      }
    }
    if (act.type === 'preset.save' && act.scope === 'shared' && !host.canManageSharedViewerPresets) {
      return {
        mode: 'unsupported',
        reply: '현재 계정에 팀 표준 프리셋 저장 권한이 없습니다. 개인 프리셋(personal)으로 저장해 보세요.',
        unsupported: {
          reasonCode: 'permission_denied',
          missingRequirement: '팀 표준 프리셋 관리 권한이 필요합니다.',
          alternatives: [
            { label: '개인 프리셋으로 저장', prompt: `개인 프리셋 '${act.name}'으로 저장해줘` },
          ],
        },
      }
    }
  }
  return envelope
}

function detectLocalUnsupportedRequest(text: string): FloorplanAiPlanEnvelope | null {
  if (/(실제\s*(?:라우팅|배치|pnr)|innovus\s*실행|fc\s*실행|fusion\s*compiler\s*실행|auto\s*route|run\s*(?:pnr|route|place))/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: 'Floorplan Review 뷰어는 읽기·검토·배치 초안 도구이므로 실제 PnR(Innovus/FC) 라우팅이나 배치를 직접 실행할 수 없습니다.',
      unsupported: {
        reasonCode: 'external_tool_required',
        missingRequirement: '실제 배치·라우팅 실행은 VWP의 Innovus / Fusion Compiler에서 수행해야 합니다.',
        alternatives: [
          { label: 'Sandbox에서 SRAM 배치 초안 만들기', prompt: 'SRAM 매크로 선택' },
          { label: 'Routing 혼잡 핫스팟 확인', prompt: 'routing congestion 제일 심한 곳 확대' },
        ],
      },
    }
  }
  if (/(버퍼\s*삽입|netlist\s*수정|네트리스트\s*수정|eco\s*실행|타이밍\s*재계산|ir\s*drop|em\s*해석|lvs\s*검사|drc\s*signoff)/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: '네트리스트/ECO 수정, Signoff DRC/LVS, IR Drop·EM 해석이나 정적 타이밍 재계산은 이 뷰어에서 수행할 수 없습니다.',
      unsupported: {
        reasonCode: 'capability_not_supported',
        missingRequirement: '외부 Signoff/STA 도구(PrimeTime, RedHawk, Calibre 등) 영역의 작업입니다.',
        alternatives: [
          { label: 'Sandbox 매크로 겹침/이탈 점검', prompt: '샌드박스 DRC 점검해줘' },
          { label: 'CTS 최악 Skew Sink 확인', prompt: 'CTS skew 제일 큰 sink 찾아서 줌인해줘' },
        ],
      },
    }
  }
  if (/(원본\s*(?:def|lef)|def\s*(?:파일\s*)?다운로드|lef\s*다운로드|netlist\s*다운로드)/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: '보안·저장 경계 정책상 원본 DEF/LEF 파일이나 네트리스트는 OA 웹에서 다운로드하거나 AI에 제공할 수 없습니다.',
      unsupported: {
        reasonCode: 'out_of_scope',
        missingRequirement: '원본 CAD 파일(DEF/LEF)은 VWP 내부에만 보관됩니다.',
        alternatives: [
          { label: '현재 도면 스냅샷 캡처', prompt: '화면 스냅샷 캡처해줘' },
          { label: '컨텍스트 요약 보기', prompt: '/context' },
        ],
      },
    }
  }
  if (/(confluence|컨플루언스).*(수정|편집|삭제|덮어쓰|update|delete|edit)/i.test(text)) {
    return {
      mode: 'unsupported',
      reply: 'Confluence 연동은 안전 정책상 신규 페이지 생성(Create-Only)만 지원하며 기존 페이지 수정·삭제는 불가능합니다.',
      unsupported: {
        reasonCode: 'capability_not_supported',
        missingRequirement: 'Confluence 기존 페이지 수정/삭제는 정책상 차단되어 있습니다.',
        alternatives: [
          { label: 'Confluence 신규 게시 창 열기', prompt: 'Confluence 열기' },
        ],
      },
    }
  }
  return null
}

function detectLocalClarification(text: string, host: FloorplanCommandHost): FloorplanAiPlanEnvelope | null {
  const t = text.trim()

  // 1. Ambiguous "매크로 이동해줘" without dx/dy/coordinates
  if (/(매크로|sram).*(이동|옮겨|move)/i.test(t) && !/(-?\d+(?:\.\d+)?)/.test(t)) {
    return {
      mode: 'clarify',
      reply: '매크로를 어느 방향으로 얼마나 이동할지 알려주세요.',
      clarification: {
        question: '이동 방향과 거리(µm) 또는 정렬 방식을 선택해 주세요.',
        reason: 'missing_parameter',
        options: [
          { label: '선택 매크로 왼쪽 정렬', value: '선택 매크로 왼쪽 정렬', action: { type: 'sandbox.align', edge: 'left' } },
          { label: '선택 매크로 오른쪽 +20µm 이동', value: '오른쪽으로 20um 이동', action: { type: 'sandbox.move', dx: 20, dy: 0 } },
          { label: '선택 매크로 위쪽 +20µm 이동', value: '위쪽으로 20um 이동', action: { type: 'sandbox.move', dx: 0, dy: 20 } },
          { label: 'X축 15µm 간격 나열', value: 'X축 15um 간격 배치', action: { type: 'sandbox.stack', axis: 'x', gapUm: 15 } },
        ],
        allowFreeText: true,
      },
    }
  }

  // 2. Ambiguous step switch / compare without specifying which step
  const hasExplicitStep = /\b(syn|init_floorplan|floorplan|place|cts|route_opt|route|chip_finish|eco\d{2}|prev|이전|직전)\b/i.test(t)
  if (!hasExplicitStep && /(스텝|step|단계).*(바꿔|전환|이동|비교)/i.test(t)) {
    const siblings = (host.detail?.sibling_steps || []).filter(s => s.id !== host.selectedFpId)
    if (siblings.length >= 2) {
      const isCompare = /(비교|compare)/i.test(t)
      const options: FloorplanClarificationOption[] = siblings.slice(0, 5).map(s => {
        const label = (s.step || s.fp_ver).toUpperCase()
        return {
          label: isCompare ? `${label} 스텝과 비교` : `${label} 스텝으로 이동`,
          value: isCompare ? `${label} 스텝 비교` : `${label} 스텝으로 이동`,
          action: isCompare
            ? { type: 'scope.set_compare', fpId: s.id }
            : { type: 'scope.switch_step', fpId: s.id },
        }
      })
      return {
        mode: 'clarify',
        reply: isCompare ? '비교할 대상 스텝을 선택해 주세요.' : '전환할 대상 스텝을 선택해 주세요.',
        clarification: {
          question: isCompare ? '어느 스텝과 비교할까요?' : '어느 스텝으로 전환할까요?',
          reason: 'missing_parameter',
          options,
          allowFreeText: true,
        },
      }
    }
  }

  // 3. Ambiguous module/macro focus when multiple distinct candidates match a short generic token
  if (/^(?:['"`]?[a-zA-Z0-9_*/-]+['"`]?\s*)?(?:모듈|매크로)?\s*['"`]?[a-zA-Z0-9_*/-]{2,40}['"`]?\s*(?:확대|줌인|줌|포커스|focus|zoom)\s*(?:해줘|해)?$/i.test(t)) {
    const q = extractQuotedOrIdentifier(t, /(모듈|매크로|확대|줌인|줌|포커스|focus|zoom|해줘|해)/gi)
    const pane = resolveTargetPanes(host)[0]
    if (q && pane?.scene && !/(화면|전체|핫스팟|혼잡|밀도|lvt|skew|sink|cts)/i.test(t)) {
      const macros = findMatchingMacros(getEffectiveMacrosForPane(host, pane), q)
      const mods = findMatchingModulePaths(pane, [q])
      const exactMacro = macros.find(m => m.inst_name.toLowerCase() === q.toLowerCase())
      const exactMod = mods.find(m => m.path.toLowerCase() === q.toLowerCase())
      if (!exactMacro && !exactMod) {
        const candidates: FloorplanClarificationOption[] = []
        for (const m of mods.slice(0, 4)) {
          candidates.push({
            label: `모듈 ${m.path} (${m.cellCount.toLocaleString()} cells)`,
            value: `모듈 '${m.path}' 확대`,
            action: { type: 'camera.focus_module', query: m.path, highlight: true },
          })
        }
        for (const m of macros.slice(0, Math.max(0, 5 - candidates.length))) {
          candidates.push({
            label: `매크로 ${m.inst_name} (${m.kind})`,
            value: `매크로 '${m.inst_name}' 확대`,
            action: { type: 'camera.focus_macro', query: m.inst_name, select: true },
          })
        }
        if (candidates.length >= 2) {
          if (mods.length >= 2) {
            candidates.push({
              label: `일치 모듈 전체 색칠 (${Math.min(mods.length, 16)}개)`,
              value: `모듈 '${q}' 색칠`,
              action: { type: 'modules.highlight', patterns: [q], focusFirst: true },
            })
          }
          return {
            mode: 'clarify',
            reply: `'${q}'와 일치하는 후보가 ${mods.length + macros.length}개 있습니다. 어느 대상을 확대할까요?`,
            clarification: {
              question: `'${q}' 검색 결과 중 확대할 대상을 선택해 주세요.`,
              reason: 'ambiguous_target',
              options: candidates.slice(0, 6),
              allowFreeText: true,
            },
          }
        }
      }
    }
  }

  return null
}

function extractSharedCompareOverlay(t: string): Partial<ComparePaneSpec> {
  const out: Partial<ComparePaneSpec> = {}
  const pctMatch = t.match(/(\d{1,3})\s*%/)
  const pct = pctMatch ? Number(pctMatch[1]) : undefined

  if (/(routing|라우팅|배선|congestion|혼잡|(?<![a-zA-Z0-9_])m\d+(?![a-zA-Z0-9_]))/i.test(t)) {
    out.densityMap = 'routing_density'
    const layer = extractRoutingLayerToken(t)
    if (layer) out.routingLayer = layer
    if (pct !== undefined) out.routingMinPct = pct
  } else if (/(lvt|vth|(?<![a-zA-Z])vt(?![a-zA-Z]))/i.test(t)) {
    out.densityMap = 'vt_ratio'
    if (pct !== undefined) out.vtMinLvtPct = pct
  } else if (/(cell\s*밀도|셀\s*밀도|cell\s*density|밀도|density|cell_fc|히트맵|heatmap)/i.test(t)) {
    out.densityMap = 'cell_fc'
  } else if (/(cts\s*(?:오버레이|뷰|스큐|레이턴시|컬러|비교|서브트리|분기)|스큐|skew|레이턴시|latency|클럭\s*트리|서브트리|subtree)/i.test(t)) {
    out.ctsEnabled = true
    if (/(skew|스큐)/i.test(t)) out.ctsColorBy = 'skew'
    else if (/(latency|레이턴시)/i.test(t)) out.ctsColorBy = 'latency'
    else if (/(subtree|서브트리|branch|분기)/i.test(t)) out.ctsColorBy = 'subtree'
    else if (/(icg|게이팅)/i.test(t)) out.ctsColorBy = 'icg'
    else if (/(depth|레벨|깊이)/i.test(t)) out.ctsColorBy = 'depth'
  }

  if (/\bbist\b/i.test(t)) {
    out.colorBy = 'bist'
  }
  return out
}

function detectLocalSplitCompare(text: string, host: FloorplanCommandHost): FloorplanAiPlanEnvelope | null {
  const t = text.trim()
  const hasSplitKeyword = /(스플릿|분할|나눠|나누어|나란히|split|side\s*by\s*side|4분할|3분할|2분할|그리드|grid)/i.test(t)
  const hasCompareKeyword = /(비교|compare|같이\s*보|함께\s*보|띄워|열어)/i.test(t)
  if (!hasSplitKeyword && !hasCompareKeyword) return null
  if (/(분할\s*해제|스플릿\s*해제|unsplit|단일\s*창)/i.test(t)) return null

  const stepRe = /(?<![a-zA-Z0-9_])(init_floorplan|chip_finish|route_opt|floorplan|place|cts|route|syn|eco[\s_-]?\d{1,3}번?)(?![a-zA-Z0-9_])/gi
  const rawTokens: string[] = []
  const seenKeys = new Set<string>()
  for (const m of t.matchAll(stepRe)) {
    const raw = m[1].trim()
    const key = normalizeStepQuery(raw).alias
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      rawTokens.push(raw)
    }
  }

  // Support "현재와 eco17 좌우 스플릿 비교" (1 explicit token + current)
  if (rawTokens.length === 1 && hasSplitKeyword && /(현재|지금|current)/i.test(t)) {
    rawTokens.unshift('current')
  }

  if (rawTokens.length < 2) return null

  const pickedTokens = rawTokens.slice(0, 4)
  const layout: CompareLayoutMode =
    pickedTokens.length >= 4 || /(4분할|2x2|2×2|그리드|grid)/i.test(t)
      ? 'grid'
      : /(상하|위아래|수직\s*분할|가로\s*선|\bcol\b)/i.test(t)
        ? 'col'
        : 'row'
  const sharedView = extractSharedCompareOverlay(t)

  const resolvedList = pickedTokens.map(tok => ({
    raw: tok,
    hit: resolveVersionByStepOrId(host, tok),
  }))
  const missing = resolvedList.filter(r => !r.hit)

  if (missing.length > 0) {
    // Collect actual available DB versions in this workspace for a helpful clarify card
    const availMap = new Map<string, { id: string; label: string; fpVer: string }>()
    for (const v of host.versions) {
      availMap.set(v.id, { id: v.id, label: formatVersionLabel(v), fpVer: v.fp_ver })
    }
    for (const s of host.detail?.sibling_steps || []) {
      if (!availMap.has(s.id)) {
        availMap.set(s.id, { id: s.id, label: (s.step || s.fp_ver).toUpperCase(), fpVer: s.fp_ver })
      }
    }
    const avail = Array.from(availMap.values())
    const foundFirst = resolvedList.find(r => r.hit)?.hit || null
    const options: FloorplanClarificationOption[] = []

    if (foundFirst && avail.length >= 2) {
      for (const cand of avail) {
        if (cand.id === foundFirst.id) continue
        if (options.length >= 6) break
        const pairSpecs: ComparePaneSpec[] = [
          { fpId: foundFirst.id, ...sharedView },
          { fpId: cand.id, ...sharedView },
        ]
        options.push({
          label: `${foundFirst.label} vs ${cand.label} (${cand.fpVer}) 비교`,
          value: `좌우 분할해서 ${foundFirst.label}과 ${cand.label} 비교해줘`,
          action: { type: 'split.compare', layout: layout === 'grid' ? 'row' : layout, cameraSync: true, panes: pairSpecs },
        })
      }
    } else if (avail.length >= 2) {
      // Offer adjacent pairs of real versions
      for (let i = 0; i < avail.length - 1 && options.length < 6; i++) {
        const a = avail[i]
        const b = avail[i + 1]
        options.push({
          label: `${a.label} vs ${b.label} 비교`,
          value: `좌우 분할해서 ${a.label}과 ${b.label} 비교해줘`,
          action: {
            type: 'split.compare',
            layout: 'row',
            cameraSync: true,
            panes: [
              { fpId: a.id, ...sharedView },
              { fpId: b.id, ...sharedView },
            ],
          },
        })
      }
    }

    const availSummary = avail.length
      ? `현재 블록 DB 버전: ${avail.slice(0, 10).map(a => `${a.label}(${a.fpVer})`).join(', ')}`
      : '현재 블록에 비교 가능한 다른 DB 버전이 없습니다.'

    return {
      mode: 'clarify',
      reply: `요청하신 '${missing.map(m => m.raw).join(', ')}' 버전을 현재 블록 DB에서 찾지 못했습니다. ${availSummary}`,
      clarification: {
        question: '실제 등록된 버전 중 비교할 대상을 선택해 주세요.',
        reason: 'ambiguous_target',
        options,
        allowFreeText: true,
      },
    }
  }

  const panes: ComparePaneSpec[] = resolvedList.map(r => ({
    fpId: r.hit!.id,
    ...sharedView,
  }))
  const layoutText = layout === 'col' ? '상하' : layout === 'grid' ? '2×2 그리드' : '좌우'
  const viewText = sharedView.ctsEnabled
    ? 'CTS 오버레이'
    : sharedView.densityMap === 'cell_fc'
      ? 'Cell Density 히트맵'
      : sharedView.densityMap === 'vt_ratio'
        ? 'LVT/Vth 히트맵'
        : sharedView.densityMap === 'routing_density'
          ? `Routing(${sharedView.routingLayer || 'All'}) 히트맵`
          : ''

  return {
    mode: 'execute',
    reply: `${resolvedList.map(r => r.hit!.label).join(' vs ')}를 ${layoutText} ${panes.length}분할로 열고`
      + `${viewText ? ` 양쪽 창에 ${viewText}를 적용해` : ''} 카메라 동기화로 비교합니다.`,
    actions: [
      {
        type: 'split.compare',
        layout,
        cameraSync: true,
        panes,
      },
    ],
  }
}

function detectLocalPackGrid(text: string, host: FloorplanCommandHost): FloorplanAiPlanEnvelope | null {
  const t = text.trim()
  const hasPackVerb = /(쌓아|쌓기|쌓고|배치|정렬|몰아|모아|pack|grid|배열|줄세워)/i.test(t)
  if (!hasPackVerb) return null

  const hasTierSpec = /(\d+)\s*(?:단|열|행|줄|층|tiers?|cols?|rows?)/i.test(t)
  const hasCornerSpec = /(구석|코너|모서리|좌하단?|좌상단?|우하단?|우상단?|corner|(?:왼쪽|왼쪾|오른쪽|오른쪾)\s*(?:아래|위|끝|벽|가장자리|구석))/i.test(t)
  if (!hasTierSpec && !hasCornerSpec) return null

  // Extract target wildcard or identifier
  let targetPattern: string | undefined
  const wildMatch = t.match(/['"`]?([a-zA-Z0-9_/-]*[*?][a-zA-Z0-9_*?/-]*)['"`]?/)
  if (wildMatch && wildMatch[1].replace(/[*?]/g, '').length > 0) {
    targetPattern = wildMatch[1]
  } else {
    const quoted = t.match(/['"`]([a-zA-Z0-9_*/-]{2,80})['"`]/)
    if (quoted) {
      targetPattern = quoted[1]
    } else {
      const prefixMatch = t.match(/(?<![a-zA-Z0-9_])([a-zA-Z][a-zA-Z0-9_-]{1,32})\s*(?:memory|메모리|sram|스램|매크로|macro)/i)
      const cand = prefixMatch?.[1]
      if (cand && !/^(all|sram|ram|hard|macro|memory|non|std|cell|subblock)$/i.test(cand)) {
        targetPattern = `*${cand}*`
      }
    }
  }

  const kind: 'all' | 'sram' | 'non_sram' | undefined =
    /(non[-_\s]?sram|일반\s*매크로|ip\s*매크로)/i.test(t)
      ? 'non_sram'
      : /(memory|메모리|sram|스램|\bram\b)/i.test(t)
        ? 'sram'
        : undefined

  // Corner (with typo tolerance like "왼쪾", "오른쪾")
  const leftHit = /(왼쪽|왼쪾|좌측|좌변|좌하단?|좌상단?|\bleft\b)/i.test(t)
  const rightHit = /(오른쪽|오른쪾|우측|우변|우하단?|우상단?|\bright\b)/i.test(t)
  const topHit = /(위쪽|위측|상단|윗|좌상단?|우상단?|\btop\b|(?:왼쪽|왼쪾|오른쪽|오른쪾)\s*위)/i.test(t)
  const bottomHit = /(아래쪽|아래|하단|밑|좌하단?|우하단?|\bbottom\b|(?:왼쪽|왼쪾|오른쪽|오른쪾)\s*아래)/i.test(t)

  let corner: SandboxPackCorner = 'bottom_left'
  if (leftHit && topHit) corner = 'top_left'
  else if (leftHit && bottomHit) corner = 'bottom_left'
  else if (rightHit && topHit) corner = 'top_right'
  else if (rightHit && bottomHit) corner = 'bottom_right'
  else if (leftHit) corner = 'bottom_left'
  else if (rightHit) corner = 'bottom_right'
  else if (topHit) corner = 'top'
  else if (bottomHit) corner = 'bottom'

  let flow: SandboxPackFlow | undefined
  if (/(행\s*우선|가로\s*로\s*쌓|가로\s*배열|row_first)/i.test(t)) flow = 'row_first'
  else if (/(열\s*우선|세로\s*로\s*쌓|세로\s*배열|column_first)/i.test(t)) flow = 'column_first'

  const gapMatch =
    t.match(/(\d+(?:\.\d+)?)\s*(?:um|µm|마이크론)?\s*(?:간격|띄워|띄우|spacing|gap)/i)
    || t.match(/(?:간격|spacing|gap)\s*(\d+(?:\.\d+)?)\s*(?:um|µm)?/i)
  const gapUm = gapMatch ? Math.max(0, Math.min(500, Number(gapMatch[1]))) : undefined

  const tierNums = Array.from(t.matchAll(/(\d+)\s*(?:단|열|행|줄|층|tiers?|cols?|rows?)/gi))
    .map(m => Number(m[1]))
    .filter(n => n >= 1 && n <= 12)
  const maxTierMatch =
    t.match(/(?:최대|부족하면|안\s*되면|넘치면|넘으면|필요하면|최고|up\s*to|max)\s*(?:최대\s*)?(\d+)\s*(?:단|열|행|줄|층|tiers?|cols?|rows?)/i)
    || t.match(/(\d+)\s*(?:단|열|행|줄|층|tiers?)\s*(?:까지|가능|허용|이내)/i)

  const tiers = tierNums[0] ?? 1
  const maxTiers = maxTierMatch
    ? Math.max(tiers, Math.min(12, Number(maxTierMatch[1])))
    : tierNums.length >= 2
      ? Math.max(tiers, Math.min(12, tierNums[1]))
      : tierNums.length === 1
        ? tiers
        : 4

  // If an explicit pattern was given and the loaded scene has ZERO matching macros, clarify with actual SRAM prefixes
  const primary = host.panes.find(p => p.isPrimary)
  if (targetPattern && primary?.scene) {
    const eff = getEffectiveMacrosForPane(host, primary)
    const directHits = findMatchingMacros(eff, targetPattern)
    if (directHits.length === 0) {
      const srams = eff.filter(m => m.kind === 'sram')
      const sampleMasters = Array.from(new Set(srams.map(m => m.master).filter(Boolean))).slice(0, 4)
      const options: FloorplanClarificationOption[] = sampleMasters.map(master => ({
        label: `${master} (${srams.filter(m => m.master === master).length}개) ${tiers}단 배치`,
        value: `*${master}* memory들을 ${corner}에 ${gapUm ?? 15}um 간격 ${tiers}단 배치`,
        action: {
          type: 'sandbox.pack_grid',
          targets: [`*${master}*`],
          kind: 'sram',
          corner,
          ...(flow ? { flow } : {}),
          ...(gapUm !== undefined ? { gapUm } : {}),
          tiers,
          maxTiers,
        },
      }))
      if (srams.length > 0) {
        options.push({
          label: `전체 SRAM (${srams.length}개) ${tiers}단 배치`,
          value: `전체 SRAM ${corner}에 ${gapUm ?? 15}um 간격 ${tiers}단 배치`,
          action: {
            type: 'sandbox.pack_grid',
            kind: 'sram',
            corner,
            ...(flow ? { flow } : {}),
            ...(gapUm !== undefined ? { gapUm } : {}),
            tiers,
            maxTiers,
          },
        })
      }
      return {
        mode: 'clarify',
        reply: `현재 도면에서 '${targetPattern}' 패턴과 일치하는 매크로를 찾지 못했습니다. (전체 SRAM ${srams.length}개)`,
        clarification: {
          question: '현재 도면에 존재하는 매크로 대상으로 배치할까요?',
          reason: 'ambiguous_target',
          options: options.slice(0, 6),
          allowFreeText: true,
        },
      }
    }
  }

  const action: FloorplanAction = {
    type: 'sandbox.pack_grid',
    ...(targetPattern ? { targets: [targetPattern] } : {}),
    ...(kind ? { kind } : {}),
    corner,
    ...(flow ? { flow } : {}),
    ...(gapUm !== undefined ? { gapUm } : {}),
    tiers,
    maxTiers,
  }

  const targetDesc = targetPattern || (kind === 'sram' ? 'SRAM 메모리' : '선택 매크로')
  const tierDesc = maxTiers > tiers ? `${tiers}단(부족 시 최대 ${maxTiers}단)` : `${tiers}단`
  return {
    mode: 'execute',
    reply: `${targetDesc}를 ${corner} 구석에 ${gapUm ?? 15}µm 간격 · ${tierDesc}으로 자동 배치합니다 (Sandbox 초안 · Undo 가능).`,
    actions: [action],
  }
}

export function interpretLocalCommand(
  rawText: string,
  host: FloorplanCommandHost,
  prevClarification?: FloorplanClarification | null,
): LocalInterpretResult {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { envelope: { mode: 'reply', reply: '명령을 입력하세요. (`/help`로 예시 보기)' } }
  }

  // Follow-up numeric answer to a previous clarification card ("1", "2번", "#3")
  if (prevClarification?.options?.length) {
    const numPick = trimmed.match(/^#?(\d+)\s*(?:번|번째)?$/)
    if (numPick) {
      const idx = Number(numPick[1]) - 1
      const chosen = prevClarification.options[idx]
      if (chosen) {
        if (chosen.action) {
          return {
            envelope: guardPlanCapabilities(
              {
                mode: 'execute',
                reply: `'${chosen.label}' 선택지를 실행합니다.`,
                actions: [chosen.action],
              },
              host,
            ),
          }
        }
        return interpretLocalCommand(chosen.value, host, null)
      }
    }
  }

  // Direct EDA CLI commands: get_cells / get_nets / get_pins
  const edaCliMatch = trimmed.match(/^\/?(get_cells|get_nets|get_pins)\b(.*)$/i)
  if (edaCliMatch) {
    const cmd = edaCliMatch[1].toLowerCase() as 'get_cells' | 'get_nets' | 'get_pins'
    const rest = edaCliMatch[2].trim()
    const tokens = rest ? (rest.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(t => t.replace(/^["']|["']$/g, '')) : []
    const flags: Record<string, string> = {}
    const positional: string[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.startsWith('-') && i + 1 < tokens.length) {
        flags[tok.slice(1).toLowerCase()] = tokens[++i]
      } else if (!tok.startsWith('-')) {
        positional.push(tok)
      }
    }
    const pattern = positional[0] || flags.pattern || flags.name
    const limitVal = flags.limit ? Math.max(1, Math.min(MAX_QUERY_LIMIT, Number(flags.limit) || 20)) : 20
    if (cmd === 'get_cells') {
      const rawType = (flags.type || flags.celltype || flags.kind || '').toLowerCase()
      const typeMap: Record<string, FloorplanCellQueryType> = {
        all: 'all', macro: 'macro', sram: 'sram', ip: 'ip', ff: 'ff', flop: 'ff', reg: 'ff',
        lat: 'lat', latch: 'lat', seq: 'seq', normal: 'normal', std: 'normal', comb: 'normal',
      }
      const cellType = typeMap[rawType]
      const module = flags.module || flags.mod || flags.hier
      return {
        envelope: {
          mode: 'query',
          reply: `get_cells 조회를 실행합니다.${pattern ? ` (${pattern})` : ''}`,
          queries: [{
            type: 'get_cells',
            ...(pattern ? { pattern } : {}),
            ...(cellType ? { cellType } : {}),
            ...(module ? { module } : {}),
            limit: limitVal,
          }],
        },
      }
    }
    if (cmd === 'get_nets') {
      const rawType = (flags.type || flags.nettype || '').toLowerCase()
      const typeMap: Record<string, FloorplanNetQueryType> = { all: 'all', signal: 'signal', data: 'signal', clock: 'clock', clk: 'clock', bus: 'bus' }
      const netType = typeMap[rawType]
      const layer = flags.layer || flags.metal
      return {
        envelope: {
          mode: 'query',
          reply: `get_nets 조회를 실행합니다.${pattern ? ` (${pattern})` : ''}`,
          queries: [{
            type: 'get_nets',
            ...(pattern ? { pattern } : {}),
            ...(netType ? { netType } : {}),
            ...(layer ? { layer } : {}),
            limit: limitVal,
          }],
        },
      }
    }
    const rawScope = (flags.scope || flags.pinscope || '').toLowerCase()
    const scopeMap: Record<string, FloorplanPinQueryScope> = { all: 'all', port: 'port', io: 'port', macro: 'macro', cell: 'cell' }
    const pinScope = scopeMap[rawScope]
    const rawDir = (flags.dir || flags.direction || '').toUpperCase()
    const direction = (rawDir === 'IN' ? 'INPUT' : rawDir === 'OUT' ? 'OUTPUT' : rawDir) as 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU' | undefined
    const validDir = direction && ['INPUT', 'OUTPUT', 'INOUT', 'FEEDTHRU'].includes(direction) ? direction : undefined
    const rawSide = (flags.side || flags.edge || '').toUpperCase()
    const side = (rawSide === 'LEFT' ? 'L' : rawSide === 'RIGHT' ? 'R' : rawSide === 'BOTTOM' ? 'B' : rawSide === 'TOP' ? 'T' : rawSide) as 'L' | 'R' | 'B' | 'T' | undefined
    const validSide = side && ['L', 'R', 'B', 'T'].includes(side) ? side : undefined
    return {
      envelope: {
        mode: 'query',
        reply: `get_pins 조회를 실행합니다.${pattern ? ` (${pattern})` : ''}`,
        queries: [{
          type: 'get_pins',
          ...(pattern ? { pattern } : {}),
          ...(flags.cell ? { cell: flags.cell } : {}),
          ...(pinScope ? { pinScope } : {}),
          ...(validDir ? { direction: validDir } : {}),
          ...(validSide ? { side: validSide } : {}),
          ...(flags.layer || flags.metal ? { layer: flags.layer || flags.metal } : {}),
          limit: limitVal,
        }],
      },
    }
  }

  // Slash utility commands
  if (/^\/help\b/i.test(trimmed)) {
    return {
      envelope: {
        mode: 'reply',
        reply: [
          'Floorplan AI 커맨드 (OA AI 연결 시 자유 자연어 · 미연결 시 로컬 엔진/JSON/Tcl 지원):',
          '• 다중 DB 분할 비교: "좌우로 스플릿해서 eco12번과 eco17의 cell 밀도를 비교해줘", "place, cts, route, eco12 4분할"',
          '• 다단 매크로 배치(B): "*ELG* memory들을 왼쪽 구석에 40um간격으로 2단으로 쌓아줘 부족하면 3단까지 가능"',
          '• 핫스팟/히트맵: "M4 congestion 제일 심한 곳 확대", "LVT 40% 이상 히트맵", "이전 스텝 밀도 비교", "히트맵 꺼"',
          '• CTS: "CTS 최악 skew sink 줌인", "CTS latency 컬러", "CTS tree 탭 열어", "CTS 꺼"',
          '• 모듈/매크로: "모듈 전체 색칠", "모듈 색칠 초기화", "SRAM 매크로 조회", "화면 맞춤"',
          '• 창 분할/전체화면: "좌우 분할하고 카메라 동기화 켜줘", "분할 해제", "전체화면 켜"',
          '• 체크리스트 뷰: "체크리스트 2번 뷰 열어줘", "BIST 체크리스트 뷰 열어줘", "LVT 40% 켜고 1번 체크리스트에 \'LVT 확인\' 뷰 추가해줘", "현재 화면 추가 뷰로 등록해줘"',
          '• 편집 초안(B): "SRAM 매크로 선택해서 왼쪽 정렬", "바운드 이탈 확인", "create_bound ..." Tcl 붙여넣기, "리뷰 저장해줘"(확인 카드)',
          '• 역질문/불가능 안내: 없는 버전이나 모호한 명령은 선택지 역질문, 뷰어 밖 요청("실제 PnR 라우팅 돌려줘")은 불가 사유+대안 안내',
          '• EDA 조회 명령: `get_cells *alu* -type ff`, `get_cells -type macro`, `get_nets *clk*`, `get_pins -side L -dir INPUT`',
          '• 개발/검증: `/context`, `/schema`, `/undo`, JSON `{"actions":[...]}` 직접 붙여넣기',
        ].join('\n'),
      },
    }
  }

  if (/^\/undo\b/i.test(trimmed)) {
    return {
      envelope: { mode: 'reply', reply: '직전 AI 커맨드 배치를 되돌립니다.' },
      isUndoRequest: true,
    }
  }

  if (/^\/context\b/i.test(trimmed)) {
    return {
      envelope: {
        mode: 'query',
        reply: 'OA AI 플래너에 전달될 Compact Context Digest를 조회합니다.',
        queries: [{ type: 'query.context' }],
      },
    }
  }

  if (/^\/schema\b/i.test(trimmed)) {
    return {
      envelope: {
        mode: 'reply',
        reply: `지원 스키마 (${FLOORPLAN_COMMAND_SCHEMA_VERSION}): Action ${ALL_ACTION_TYPES.length}종 (Tier 0/1/2) · Query ${ALL_QUERY_TYPES.length}종 · Mode 5종(execute/query/clarify/unsupported/reply).\n`
          + `Action: ${ALL_ACTION_TYPES.join(', ')}\n`
          + `Query: ${ALL_QUERY_TYPES.join(', ')}`,
      },
    }
  }

  // Raw JSON Plan Envelope or Action Array
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      const validated = validatePlanEnvelope(parsed)
      if (!validated.value) {
        return {
          envelope: {
            mode: 'reply',
            reply: `JSON 스키마 검증 실패:\n• ${validated.errors.join('\n• ')}`,
            warnings: validated.errors,
          },
        }
      }
      return {
        envelope: guardPlanCapabilities(
          {
            ...validated.value,
            ...(validated.errors.length ? { warnings: [...(validated.value.warnings || []), ...validated.errors] } : {}),
          },
          host,
        ),
      }
    } catch (err) {
      return {
        envelope: {
          mode: 'reply',
          reply: `JSON 파싱 오류: ${err instanceof Error ? err.message : '올바른 JSON 형식이 아닙니다.'}`,
        },
      }
    }
  }

  // Raw FC/Innovus Bound Tcl commands pasted directly
  if (looksLikeBoundTcl(trimmed)) {
    return {
      envelope: {
        mode: 'execute',
        reply: '입력한 Floorplan Bound Tcl 명령을 파싱해 도면에 추가합니다.',
        actions: [{ type: 'bound.add_from_tcl', tcl: trimmed, tool: 'auto' }],
      },
    }
  }

  // Explicitly detect impossible / external-tool requests before rule parsing
  const unsupported = detectLocalUnsupportedRequest(trimmed)
  if (unsupported) {
    return { envelope: unsupported }
  }

  // Whole-sentence composite intents (must run BEFORE comma/clause split and generic clarification)
  const splitCompare = detectLocalSplitCompare(trimmed, host)
  if (splitCompare) {
    return { envelope: guardPlanCapabilities(splitCompare, host) }
  }

  const packGrid = detectLocalPackGrid(trimmed, host)
  if (packGrid) {
    return { envelope: guardPlanCapabilities(packGrid, host) }
  }

  // Explicitly detect ambiguous / missing-parameter requests and ask clarifying question
  const clarify = detectLocalClarification(trimmed, host)
  if (clarify) {
    return { envelope: clarify }
  }

  // Multi-clause natural language split (supports Korean verb suffixes like "분할하고 ...")
  const clauses = trimmed
    .split(
      /(?:\n+|;|,|(?:\s+(?:그리고|하고|한\s*다음|한\s*뒤|및|then|and)\s+)|(?<=(?:하고|하고서|한\s*다음|한\s*뒤|한\s*후))\s+|(?<=(?:켜고|끄고|열고|닫고))\s+(?=(?:좌우|상하|분할|카메라|전체\s*화면|cts|모듈|룰러|새\s*탭|리뷰|바운드|히트맵|스텝|체크리스트|추가\s*뷰|요약|\d+\s*번)))/i,
    )
    .map(c => c.trim())
    .filter(Boolean)

  const actions: FloorplanAction[] = []
  const queries: FloorplanQuery[] = []
  const preQueries: QueryResultEntry[] = []
  const notes: string[] = []
  const unmatched: string[] = []

  // First try splitting; if multi-clause yields nothing, retry whole sentence
  for (const c of clauses) {
    const ok = parseClauseToPlan(c, host, actions, queries, preQueries, notes)
    if (!ok) unmatched.push(c)
  }
  if (!actions.length && !queries.length && !preQueries.length && clauses.length > 1) {
    unmatched.length = 0
    if (!parseClauseToPlan(trimmed, host, actions, queries, preQueries, notes)) {
      unmatched.push(trimmed)
    }
  }

  if (!actions.length && !queries.length && !preQueries.length) {
    return {
      envelope: {
        mode: 'clarify',
        reply: `로컬 엔진에서 요청 의도를 명확히 파악하지 못했습니다: "${trimmed}"`,
        clarification: {
          question: '어떤 작업을 원하시는지 선택하거나 조금 더 구체적으로 말씀해 주세요. (OA AI 연결 시 자유 자연어가 지원됩니다.)',
          reason: 'ambiguous_target',
          options: [
            { label: 'Routing 혼잡 핫스팟 확대', value: 'routing congestion 제일 심한 곳 확대' },
            { label: 'LVT 40%+ 히트맵 보기', value: 'LVT 히트맵 켜고 40% 이상만 보여줘' },
            { label: '모듈 전체 색칠', value: '모듈 전체 색칠해줘' },
            { label: '지원 명령어 도움말 (/help)', value: '/help' },
          ],
          allowFreeText: true,
        },
      },
    }
  }

  const summaryParts: string[] = []
  if (notes.length) summaryParts.push(notes.join(' '))
  if (actions.length && !notes.length) {
    summaryParts.push(`${actions.map(describeActionShort).join(' → ')} 실행`)
  }
  if (queries.length) {
    summaryParts.push(`조회 ${queries.length}건 수행`)
  }

  return {
    envelope: guardPlanCapabilities(
      {
        mode: actions.length ? 'execute' : 'query',
        reply: summaryParts.join(' · '),
        ...(actions.length ? { actions } : {}),
        ...(queries.length ? { queries } : {}),
        ...(unmatched.length ? { warnings: [`해석 생략 구문: ${unmatched.join(' / ')}`] } : {}),
      },
      host,
    ),
    ...(preQueries.length ? { preExecutedQueries: preQueries } : {}),
  }
}

export { MAX_QUERY_LIMIT }
