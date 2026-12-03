import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ArrowLeftRight,
  Columns2,
  FolderInput,
  Link2,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Rows2,
  Scan,
  Share2,
  Sparkles,
  Terminal,
  TrendingUp,
  Unlink2,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { useAtlas } from '@/features/atlas/atlasContext'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import {
  FloorplanCanvas,
  type CanvasCameraSnapshot,
  type CanvasHandle,
  type CanvasLayerKey,
  type CanvasTool,
  type CanvasViewState,
  type ViewerTabItem,
} from './FloorplanCanvas'
import { FloatingLegendPanel } from './FloatingLegendPanel'
import { FloorplanAiCommandBar } from './FloorplanAiCommandBar'
import type { FloorplanCommandHost, PaneCommandAccessor } from './floorplanCommandEngine'
import { FloorplanInspector, type InspectorTab } from './FloorplanInspector'
import { FloorplanContextMenu, type FloorplanContextMenuState } from './FloorplanContextMenu'
import {
  SecondarySplitPane,
  SplitDividerHandle,
  SplitPaneHeader,
  type PaneDbSource,
  type PaneInitialViewConfig,
  type SecondaryPaneController,
  type SplitPaneInspectorBinding,
} from './FloorplanSplitPane'
import {
  MAX_SPLIT_PANES,
  PRIMARY_PANE_ID,
  allocateNextPaneId,
  computeSplitLayout,
  countPanes,
  createSinglePaneTree,
  leafRectToStyle,
  listPaneIds,
  removeLeaf,
  replaceLeafId,
  splitLeaf,
  swapLeafIds,
  updateBranchRatio,
  type SplitAxis,
  type SplitNode,
} from './splitLayout'
import { ConfluencePublishDialog } from './ConfluencePublishDialog'
import {
  ChecklistReuseDialog,
  type ChecklistReuseApplyPayload,
  type ReuseDialogTab,
  type SaveViewerPresetDialogInput,
} from './ChecklistReuseDialog'
import { ViewerPresetMenu } from './ViewerPresetMenu'
import {
  formatViewerPresetApplyNotice,
  normalizeViewerCtsPanelTab,
  normalizeViewerInspectorTab,
  prepareViewerPresetViewsForExport,
  rebindViewerPresetViews,
  type ViewerPreset,
  type ViewerPresetApplyMode,
  type ViewerPresetKind,
  type ViewerPresetViewEntry,
  type ViewerPresetsResponse,
} from './viewerPresets'
import type { CtsPanelTab } from './CtsAnalyzerDock'
import { StepProgressionPanel } from './StepProgressionPanel'
import { TopFloorplanWorkspace } from './TopFloorplanWorkspace'
import { DENSITY_MAP_META, normalizeDensityMapMode, type DensityMapMode } from './densityMap'
import {
  DESIGN_STEPS,
  formatCatalogVersionLabel,
  getStageSpec,
  groupVersionsByCatalog,
  normalizeDesignStep,
  resolveVersionStage,
  type DesignStep,
} from './designSteps'
import type { RulerItem } from './rulerGeometry'
import {
  buildTargetDesignIndex,
  createEmptyRebindReport,
  extractGroupRulesFromLayers,
  formatRebindSummary,
  mergeChecklistTemplates,
  rebindAhbSramList,
  rebindViewConfigForTarget,
  type RebindReport,
} from './checklistReuse'
import { MODULE_PALETTE, type ModuleLayer } from './moduleContours'
import { buildDemoCellPackStore, loadCellPackStore, type CellPackStore } from './cellPack'
import {
  buildDemoCellNamePackStore,
  loadCellNamePackStore,
  type CellNameKind,
  type CellNamePackStore,
  type ResolvedCellNameEntry,
} from './cellNamePack'
import { buildDemoRoutingPackStore, loadRoutingPackStore, type RoutingPackStore } from './routingPack'
import {
  DEFAULT_CTS_VIEW_STATE,
  buildDemoCtsPackStore,
  loadCtsPackStore,
  type CtsPackStore,
  type CtsViewState,
} from './ctsPack'
import {
  BIST_CHECKLIST_ITEM_ID,
  CMU_CHECKLIST_ITEM_ID,
  detectTopCmuTargets,
  evaluateSandboxState,
  floorplanRequest,
  normalizeOffsetMap,
  type AhbSramEntry,
  type CapturedCanvasSnapshot,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type ColorBy,
  type ConfluenceInstanceSummary,
  type ConfluenceUserBoundSummary,
  type DatapathFlow,
  type FloorplanMetricsData,
  type FloorplanScene,
  type FloorplanVersionDetail,
  type FloorplanWorkspaceData,
  type MacroOverride,
  type ReviewPin,
} from './floorplanApi'
import {
  boundBbox,
  evaluateBoundContainment,
  formatBoundCommand,
  pickUserBoundColor,
  rectToPolygon,
  syncBoundCommandGeometry,
  type BoundContainmentSummary,
  type BoundSourceTool,
  type UserFloorplanBound,
} from './boundCommands'
import './floorplan.css'

const EMPTY_SELECTED_SET = new Set<string>()
const EMPTY_OVERRIDES_MAP = new Map<string, MacroOverride>()
const NOOP = () => {}
const NOOP_ASYNC = async () => {}

const INSPECTOR_WIDTH_STORAGE_KEY = 'da-fp-inspector-width'
const INSPECTOR_MIN_WIDTH = 340
const INSPECTOR_MAX_WIDTH = 1200
const INSPECTOR_MIN_CANVAS_WIDTH = 440
const INSPECTOR_RESIZER_TRACK_WIDTH = 14

type InspectorResizeDrag = {
  id: number
  startX: number
  startWidth: number
  previousCustomWidth: number | null
  nextWidth: number
  target: HTMLDivElement
}

function readStoredInspectorWidth(): number | null {
  try {
    const raw = localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return null
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return null
    return Math.round(Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, parsed)))
  } catch {
    return null
  }
}

function writeStoredInspectorWidth(width: number | null) {
  try {
    if (width === null) localStorage.removeItem(INSPECTOR_WIDTH_STORAGE_KEY)
    else localStorage.setItem(INSPECTOR_WIDTH_STORAGE_KEY, String(Math.round(width)))
  } catch {
    // Storage can be disabled.
  }
}

interface ViewerTabRecord {
  id: string
  kind: 'window' | 'checklist' | 'custom'
  title: string
  checklistItemId?: string
  checklistViewId?: string
  customViewId?: string
  viewState?: ChecklistViewConfig
  inspectorTab: InspectorTab
  ctsPanelTab: CtsPanelTab
}

function createInitialWindowTab(inspectorTab: InspectorTab = 'layout'): ViewerTabRecord {
  return {
    id: 'win-1',
    kind: 'window',
    title: 'Window 1',
    inspectorTab: inspectorTab === 'review' ? 'layout' : inspectorTab,
    ctsPanelTab: 'overview',
  }
}

function normalizeChecklistViewsMap(
  views: Record<string, ChecklistViewConfig[]> | undefined,
): Record<string, ChecklistViewConfig[]> {
  if (!views) return {}
  const bist = views[BIST_CHECKLIST_ITEM_ID]
  if (bist && bist.length > 1) {
    return { ...views, [BIST_CHECKLIST_ITEM_ID]: bist.slice(0, 1) }
  }
  return views
}

function allocateNextWindowTitle(tabs: ViewerTabRecord[]): string {
  const used = new Set<number>()
  for (const t of tabs) {
    if (t.kind !== 'window') continue
    const m = /^Window\s+(\d+)$/i.exec(t.title.trim())
    if (m) used.add(Number(m[1]))
  }
  let n = 1
  while (used.has(n)) n += 1
  return `Window ${n}`
}

interface OffscreenCaptureJob {
  stageSize: { w: number; h: number }
  rulers: RulerItem[]
  colorBy: ColorBy
  highlightAhbOnCanvas: boolean
  moduleLayers: ModuleLayer[]
  selectedModule: string
  selectedInst: string
  selectedBistGroup: string
  ctsView: CtsViewState
  viewState: CanvasViewState
}

interface OffscreenCaptureHostHandle {
  setJob: (job: OffscreenCaptureJob | null) => void
  getCanvasHandle: () => CanvasHandle | null
}

function OffscreenFloorplanCaptureHost({
  hostRef,
  scene,
  compareScene,
  metrics,
  cellPackStore,
  ctsPackStore,
  routingPackStore,
  targetLvtPct,
  vtSplitLlp,
  ahbSramList,
  userBounds,
  boundAnalyses,
  showUserBoundViolations,
  overrides,
  datapaths,
  reviewPins,
}: {
  hostRef: MutableRefObject<OffscreenCaptureHostHandle | null>
  scene: FloorplanScene
  compareScene: FloorplanScene | null
  metrics: FloorplanMetricsData | null
  cellPackStore: CellPackStore | null
  ctsPackStore: CtsPackStore | null
  routingPackStore: RoutingPackStore | null
  targetLvtPct: number | null
  vtSplitLlp: boolean
  ahbSramList: AhbSramEntry[]
  userBounds: UserFloorplanBound[]
  boundAnalyses: Map<string, BoundContainmentSummary>
  showUserBoundViolations: boolean
  overrides: Map<string, MacroOverride>
  datapaths: DatapathFlow[]
  reviewPins: ReviewPin[]
}) {
  const [job, setJob] = useState<OffscreenCaptureJob | null>(null)
  const canvasRef = useRef<CanvasHandle | null>(null)

  useEffect(() => {
    hostRef.current = {
      setJob,
      getCanvasHandle: () => canvasRef.current,
    }
    return () => {
      hostRef.current = null
    }
  }, [hostRef])

  const ahbHighlightInsts = useMemo(
    () => (job?.highlightAhbOnCanvas ? new Set(ahbSramList.map(e => e.inst_name).filter(Boolean)) : undefined),
    [job?.highlightAhbOnCanvas, ahbSramList],
  )

  if (!job) return null

  return (
    <div className="fp-offscreen-capture-host" aria-hidden="true">
      <FloorplanCanvas
        scene={scene}
        compareScene={compareScene}
        metrics={metrics}
        cellPackStore={cellPackStore}
        ctsPackStore={ctsPackStore}
        routingPackStore={routingPackStore}
        targetLvtPct={targetLvtPct}
        vtSplitLlp={vtSplitLlp}
        ctsView={job.ctsView}
        canvasHandleRef={canvasRef}
        captureStageSize={job.stageSize}
        captureViewState={job.viewState}
        initialRulers={job.rulers}
        tool="inspect"
        onToolChange={NOOP}
        selectedInst={job.selectedInst}
        onSelectInst={NOOP}
        selectedModule={job.selectedModule}
        moduleLayers={job.moduleLayers}
        onToggleModuleLayer={NOOP}
        onFocusModule={NOOP}
        selectedBistGroup={job.selectedBistGroup}
        selectedSet={EMPTY_SELECTED_SET}
        onSelectedSetChange={NOOP}
        colorBy={job.colorBy}
        onColorByChange={NOOP}
        ahbHighlightInsts={ahbHighlightInsts}
        userBounds={userBounds}
        boundAnalyses={boundAnalyses}
        showUserBoundViolations={showUserBoundViolations}
        overrides={overrides}
        onOverridesChange={NOOP}
        datapaths={datapaths}
        reviewPins={reviewPins}
        onAddPinAt={NOOP}
        canWrite={false}
        onlyChangedTcl={false}
        onOnlyChangedTclChange={NOOP}
        onSaveProposal={NOOP_ASYNC}
      />
    </div>
  )
}

export default function FloorplanReviewPage() {
  const atlas = useAtlas()!
  const auth = useDashboardAuth(true)
  const projects = atlas.catalog?.projects || []

  const [projectId, setProjectId] = useState(() => atlas.scope.projectId || projects[0]?.id || '')
  useEffect(() => {
    if (atlas.scope.projectId) setProjectId(atlas.scope.projectId)
  }, [atlas.scope.projectId])
  useEffect(() => {
    if (!projectId && projects[0]) setProjectId(projects[0].id)
  }, [projects, projectId])

  const project = projects.find(p => p.id === projectId)
  const areaProjectId = project?.area_id || ''
  const blocks = project?.blocks || []

  const [selectedBlockId, setSelectedBlockId] = useState('')
  const initialUrlStepRef = useRef<DesignStep | null>(
    typeof window !== 'undefined'
      ? normalizeDesignStep(
          new URLSearchParams(window.location.search).get('eco')
          || new URLSearchParams(window.location.search).get('step'),
        )
      : null,
  )
  const initialScopeVersionRef = useRef<string>(atlas.scope.versionId || '')
  useEffect(() => {
    if (atlas.scope.versionId) initialScopeVersionRef.current = atlas.scope.versionId
  }, [atlas.scope.versionId])
  useEffect(() => {
    if (!blocks.length) { setSelectedBlockId(''); return }
    const scopedBlock = atlas.scope.blockId
      ? blocks.find(b => b.id === atlas.scope.blockId || b.area_id === atlas.scope.blockId)
      : null
    if (scopedBlock && selectedBlockId !== (scopedBlock.area_id || scopedBlock.id)) {
      setSelectedBlockId(scopedBlock.area_id || scopedBlock.id)
      return
    }
    if (!blocks.some(b => (b.area_id || b.id) === selectedBlockId)) {
      const preferred = blocks.find(b => b.area_id) || blocks[0]
      setSelectedBlockId(preferred.area_id || preferred.id)
    }
  }, [atlas.scope.blockId, blocks, selectedBlockId])

  const selectedBlock = blocks.find(b => (b.area_id || b.id) === selectedBlockId)
  const isTopBlock = Boolean(project && selectedBlock && selectedBlock.name.trim() === project.name.trim())

  const [workspace, setWorkspace] = useState<FloorplanWorkspaceData | null>(null)
  const [selectedFpId, setSelectedFpId] = useState('')
  const [compareFpId, setCompareFpId] = useState('')
  const [showStepProgression, setShowStepProgression] = useState(false)
  const [densityDeltaOn, setDensityDeltaOn] = useState(false)
  const [activeDensityMap, setActiveDensityMap] = useState<DensityMapMode>('off')
  const [compareCellPackStore, setCompareCellPackStore] = useState<CellPackStore | null>(null)
  const [selectedUploadId, setSelectedUploadId] = useState('')
  const [detail, setDetail] = useState<FloorplanVersionDetail | null>(null)
  const [cellPackStore, setCellPackStore] = useState<CellPackStore | null>(null)
  const [cellNamePackStore, setCellNamePackStore] = useState<CellNamePackStore | null>(null)
  const [cellKindFilter, setCellKindFilter] = useState<'all' | CellNameKind>('all')
  const [highlightedCell, setHighlightedCell] = useState<ResolvedCellNameEntry | null>(null)
  const [ctsPackStore, setCtsPackStore] = useState<CtsPackStore | null>(null)
  const [routingPackStore, setRoutingPackStore] = useState<RoutingPackStore | null>(null)
  const [ctsView, setCtsView] = useState<CtsViewState>(() => ({ ...DEFAULT_CTS_VIEW_STATE }))
  const [ctsPanelTab, setCtsPanelTab] = useState<CtsPanelTab>('overview')
  const [inspectorWidthOverride, setInspectorWidthOverride] = useState<'auto' | 'narrow' | 'wide'>('auto')
  const [customInspectorWidth, setCustomInspectorWidth] = useState<number | null>(readStoredInspectorWidth)
  const [inspectorResizing, setInspectorResizing] = useState(false)
  const [workspaceGridEl, setWorkspaceGridEl] = useState<HTMLDivElement | null>(null)
  const [gridContainerWidth, setGridContainerWidth] = useState<number | null>(null)
  const [isUltraWideViewport, setIsUltraWideViewport] = useState<boolean>(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 2560px)').matches
      : false
  ))
  const inspectorDragRef = useRef<InspectorResizeDrag | null>(null)
  const inspectorDragFrameRef = useRef<number>(0)
  const [ctsHoveredNodeId, setCtsHoveredNodeId] = useState<number | null>(null)
  const [ctsHoveredSinkIdx, setCtsHoveredSinkIdx] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [cellPackLoading, setCellPackLoading] = useState(false)
  const [cellPackStreaming, setCellPackStreaming] = useState(false)
  const [ctsPackLoading, setCtsPackLoading] = useState(false)
  const [savingReview, setSavingReview] = useState(false)
  const [viewTransitionLabel, setViewTransitionLabel] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // Canvas & Review working state
  const [tool, setTool] = useState<CanvasTool>('inspect')
  const [selectedInst, setSelectedInst] = useState('')
  const [selectedModule, setSelectedModule] = useState('')
  const [moduleLayers, setModuleLayers] = useState<ModuleLayer[]>([])
  const [selectedSet, setSelectedSet] = useState<Set<string>>(new Set())
  const [colorBy, setColorBy] = useState<ColorBy>('kind')
  const [selectedBistGroup, setSelectedBistGroup] = useState('')
  const [overrides, setOverrides] = useState<Map<string, MacroOverride>>(new Map())
  const [overallVerdict, setOverallVerdict] = useState<'PENDING' | 'PASS' | 'WARN' | 'ACTION'>('PENDING')
  const [summaryNote, setSummaryNote] = useState('')
  const [checklistVerdicts, setChecklistVerdicts] = useState<ChecklistVerdict[]>([])
  const [reviewPins, setReviewPins] = useState<ReviewPin[]>([])
  const [datapaths, setDatapaths] = useState<DatapathFlow[]>([])
  const [ahbSramList, setAhbSramList] = useState<AhbSramEntry[]>([])
  const [highlightAhbOnCanvas, setHighlightAhbOnCanvas] = useState(false)
  const [userBounds, setUserBounds] = useState<UserFloorplanBound[]>([])
  const [selectedUserBoundId, setSelectedUserBoundId] = useState<string | null>(null)
  const [showUserBoundViolations, setShowUserBoundViolations] = useState(true)
  const [boundDrawMode, setBoundDrawMode] = useState(false)
  const [boundPreferredTool, setBoundPreferredTool] = useState<BoundSourceTool>('fusion_compiler')
  const [boundCovRev, setBoundCovRev] = useState(0)
  const [checklistViews, setChecklistViews] = useState<Record<string, ChecklistViewConfig[]>>({})
  const [activeChecklistView, setActiveChecklistView] = useState<{ itemId: string; viewId: string; itemNumber: number; itemTitle: string } | null>(null)
  const [customViews, setCustomViews] = useState<ChecklistViewConfig[]>([])
  const [activeCustomViewId, setActiveCustomViewId] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('layout')
  const [wizardStep, setWizardStep] = useState<number | 'summary'>(0)
  const [viewerTabs, setViewerTabs] = useState<ViewerTabRecord[]>(() => [createInitialWindowTab('layout')])
  const [activeViewerTabId, setActiveViewerTabId] = useState<string>('win-1')
  const [pendingViewerTabId, setPendingViewerTabId] = useState<string | null>(null)
  const [onlyChangedTcl, setOnlyChangedTcl] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [reuseOpen, setReuseOpen] = useState(false)
  const [reuseInitialTab, setReuseInitialTab] = useState<ReuseDialogTab>('project')
  const [personalViewerPresets, setPersonalViewerPresets] = useState<ViewerPreset[]>([])
  const [sharedViewerPresets, setSharedViewerPresets] = useState<ViewerPreset[]>([])
  const [canManageSharedViewerPresets, setCanManageSharedViewerPresets] = useState(false)
  const [viewerPresetsLoading, setViewerPresetsLoading] = useState(false)
  const [detailLoadSeq, setDetailLoadSeq] = useState(0)
  const canvasHandleRef = useRef<CanvasHandle | null>(null)
  const offscreenHostRef = useRef<OffscreenCaptureHostHandle | null>(null)
  const offscreenCaptureGenRef = useRef(0)
  const suppressViewSyncRef = useRef(false)
  const applyGenRef = useRef(0)
  const viewerTabsRef = useRef<ViewerTabRecord[]>(viewerTabs)
  const activeViewerTabIdRef = useRef<string>(activeViewerTabId)
  const lastWindowTabIdRef = useRef<string>('win-1')
  const inspectorTabRef = useRef<InspectorTab>(inspectorTab)
  inspectorTabRef.current = inspectorTab
  const detailReqSeqRef = useRef(0)
  const viewTransitionGenRef = useRef(0)
  const viewTransitionRafsRef = useRef<number[]>([])
  const loadedFpIdRef = useRef('')
  const autoUploadIdRef = useRef('')
  const pendingCellPackDefaultRef = useRef<{ itemId: string; viewId: string; itemTitle: string } | null>(null)
  const promotedPrimaryFpIdRef = useRef('')
  const pendingPrimaryViewRef = useRef<{ fpId: string; view: PaneInitialViewConfig } | null>(null)
  const compareApplyNonceRef = useRef(0)
  const [primaryViewApplyTick, setPrimaryViewApplyTick] = useState(0)

  // Split-window state (nested binary tree up to 4 panes, focus-linked inspector, camera sync, right-click menu)
  const [splitRoot, setSplitRoot] = useState<SplitNode>(() => createSinglePaneTree())
  const [secondaryPaneConfigs, setSecondaryPaneConfigs] = useState<Record<string, PaneDbSource>>({})
  const [focusedPaneId, setFocusedPaneId] = useState<string>(PRIMARY_PANE_ID)
  const [cameraSync, setCameraSync] = useState(false)
  const cameraSyncRef = useRef(false)
  cameraSyncRef.current = cameraSync
  const [splitResizing, setSplitResizing] = useState(false)
  const [contextMenu, setContextMenu] = useState<FloorplanContextMenuState | null>(null)
  const [focusedSecondaryBinding, setFocusedSecondaryBinding] = useState<SplitPaneInspectorBinding | null>(null)
  const secondaryControllersRef = useRef<Map<string, SecondaryPaneController>>(new Map())
  const splitHostRef = useRef<HTMLDivElement | null>(null)
  const splitWorkspaceRef = useRef<HTMLDivElement | null>(null)
  const [splitWorkspaceHeight, setSplitWorkspaceHeight] = useState(720)

  const commitViewerTabs = useCallback((nextTabs: ViewerTabRecord[], nextActiveId: string) => {
    viewerTabsRef.current = nextTabs
    activeViewerTabIdRef.current = nextActiveId
    setViewerTabs(nextTabs)
    setActiveViewerTabId(nextActiveId)
  }, [])

  const cancelPendingViewTransition = useCallback(() => {
    viewTransitionGenRef.current += 1
    for (const id of viewTransitionRafsRef.current) cancelAnimationFrame(id)
    viewTransitionRafsRef.current = []
    setViewTransitionLabel('')
    setPendingViewerTabId(null)
  }, [])

  const scheduleViewTransition = useCallback((label: string, apply: () => void) => {
    viewTransitionGenRef.current += 1
    for (const id of viewTransitionRafsRef.current) cancelAnimationFrame(id)
    viewTransitionRafsRef.current = []
    const gen = viewTransitionGenRef.current
    setViewTransitionLabel(label)
    const schedule = (fn: () => void) => {
      const id = requestAnimationFrame(() => {
        viewTransitionRafsRef.current = viewTransitionRafsRef.current.filter(x => x !== id)
        if (viewTransitionGenRef.current !== gen) return
        fn()
      })
      viewTransitionRafsRef.current.push(id)
    }
    // Wait two rAF ticks so the browser paints the progress cursor & spinner before heavy view/WebGL work runs.
    schedule(() => {
      schedule(() => {
        try {
          apply()
        } finally {
          schedule(() => {
            schedule(() => {
              if (viewTransitionGenRef.current === gen) {
                setViewTransitionLabel('')
                setPendingViewerTabId(null)
              }
            })
          })
        }
      })
    })
  }, [])

  useEffect(() => () => {
    viewTransitionGenRef.current += 1
    for (const id of viewTransitionRafsRef.current) cancelAnimationFrame(id)
    viewTransitionRafsRef.current = []
  }, [])

  const loadWorkspace = useCallback(async (signal?: AbortSignal) => {
    if (!areaProjectId && !atlas.demo) {
      setWorkspace(null); setDetail(null); setLoading(false)
      return
    }
    setLoading(true); setError('')
    try {
      const targetProj = areaProjectId || project?.id || 'demo'
      const qs = selectedBlockId ? `?block_id=${encodeURIComponent(selectedBlockId)}` : ''
      const ws = await floorplanRequest<FloorplanWorkspaceData>(auth.request, atlas.demo, atlas.catalog, `/projects/${encodeURIComponent(targetProj)}/workspace${qs}`, undefined, signal)
      if (signal?.aborted) return
      setWorkspace(ws)
      if (ws.versions.length > 0) {
        setSelectedFpId(prev => {
          const promoted = promotedPrimaryFpIdRef.current
          if (promoted && ws.versions.some(v => v.id === promoted)) {
            promotedPrimaryFpIdRef.current = ''
            return promoted
          }
          promotedPrimaryFpIdRef.current = ''
          if (ws.versions.some(v => v.id === prev)) return prev
          const groups = groupVersionsByCatalog(ws.versions)
          const wantedVer = initialScopeVersionRef.current
          const wantedStep = initialUrlStepRef.current
          if (wantedVer) {
            const exactVerMatches = ws.versions.filter(
              v => v.native_version_id === wantedVer || v.area_version_id === wantedVer,
            )
            if (exactVerMatches.length === 1) return exactVerMatches[0].id
            if (exactVerMatches.length > 1 && wantedStep) {
              const stepHit = exactVerMatches.find(v => resolveVersionStage(v) === wantedStep)
              if (stepHit) return stepHit.id
            }
            if (exactVerMatches.length > 1) return exactVerMatches[exactVerMatches.length - 1].id
          }
          const targetGroup = (wantedVer
            ? groups.find(g => g.items.some(v => v.native_version_id === wantedVer || v.area_version_id === wantedVer))
            : null) || groups[0]
          if (targetGroup) {
            if (wantedStep && targetGroup.stepsByKey[wantedStep]) {
              return targetGroup.stepsByKey[wantedStep]!.id
            }
            const preferredStep = targetGroup.stepsByKey.cts
              || targetGroup.stepsByKey.chip_finish
              || targetGroup.stepsByKey.route_opt
              || targetGroup.stepsByKey.place
              || targetGroup.items[targetGroup.items.length - 1]
            if (preferredStep) return preferredStep.id
          }
          return ws.versions[0].id
        })
      } else {
        setSelectedFpId('')
        setDetail(null)
      }
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : 'Floorplan 현황을 불러오지 못했습니다.')
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [areaProjectId, atlas.demo, atlas.catalog, auth.request, project?.id, selectedBlockId])

  useEffect(() => {
    const ctrl = new AbortController()
    void loadWorkspace(ctrl.signal)
    return () => ctrl.abort()
  }, [loadWorkspace])

  const loadViewerPresets = useCallback(async (signal?: AbortSignal) => {
    setViewerPresetsLoading(true)
    try {
      const res = await floorplanRequest<ViewerPresetsResponse>(
        auth.request, atlas.demo, atlas.catalog, '/viewer-presets', undefined, signal,
      )
      if (signal?.aborted) return
      setPersonalViewerPresets(res.personal || [])
      setSharedViewerPresets(res.shared || [])
      setCanManageSharedViewerPresets(Boolean(res.can_manage_shared))
    } catch {
      // Non-fatal background fetch; user sees feedback if they explicitly save/refresh
    } finally {
      if (!signal?.aborted) setViewerPresetsLoading(false)
    }
  }, [auth.request, atlas.demo, atlas.catalog])

  useEffect(() => {
    if (!atlas.demo && !atlas.catalog) return
    const ctrl = new AbortController()
    void loadViewerPresets(ctrl.signal)
    return () => ctrl.abort()
  }, [atlas.demo, atlas.catalog, loadViewerPresets])

  const loadDetail = useCallback(async (fpId: string, signal?: AbortSignal, opts?: { forceReviewReset?: boolean }) => {
    if (!fpId) {
      detailReqSeqRef.current += 1
      loadedFpIdRef.current = ''
      setDetail(null)
      setDetailLoading(false)
      return
    }
    const reqSeq = ++detailReqSeqRef.current
    cancelPendingViewTransition()
    setDetailLoading(true)
    setError('')
    try {
      const params = new URLSearchParams()
      if (compareFpId && compareFpId !== fpId) params.set('compare_fp_version_id', compareFpId)
      if (selectedUploadId) params.set('area_upload_id', selectedUploadId)
      if (project?.process) params.set('process', project.process)
      const qs = params.toString() ? `?${params.toString()}` : ''
      const d = await floorplanRequest<FloorplanVersionDetail>(auth.request, atlas.demo, atlas.catalog, `/versions/${encodeURIComponent(fpId)}${qs}`, undefined, signal)
      if (signal?.aborted || detailReqSeqRef.current !== reqSeq) return
      const preserveReviewState = !opts?.forceReviewReset && loadedFpIdRef.current === fpId
      loadedFpIdRef.current = fpId
      setDetail(d)
      if (!atlas.demo && d.scene) {
        if (d.cell_pack) setCellPackLoading(true)
        if (d.cts_pack) setCtsPackLoading(true)
      }
      if (!preserveReviewState) {
        setOverrides(new Map())
        setSelectedInst('')
        setSelectedModule('')
        setModuleLayers([])
        setSelectedSet(new Set())
        setColorBy('kind')
        setSelectedBistGroup('')
        setOverallVerdict(d.review.overall_verdict || 'PENDING')
        setSummaryNote(d.review.summary_note || '')
        setChecklistVerdicts(d.review.checklist || [])
        setReviewPins(d.review.review_pins || [])
        setDatapaths(d.review.datapaths || [])
        setAhbSramList(d.review.ahb_sram_list || [])
        setUserBounds(d.review.user_bounds || [])
        setSelectedUserBoundId(null)
        setBoundDrawMode(false)
        const detectedSceneTool = String(d.scene?.tool_name || d.fp_version?.tool_name || '').toLowerCase()
        if (detectedSceneTool.includes('innovus')) setBoundPreferredTool('innovus')
        else if (detectedSceneTool.includes('fc') || detectedSceneTool.includes('fusion') || detectedSceneTool.includes('icc')) setBoundPreferredTool('fusion_compiler')
        setChecklistViews(normalizeChecklistViewsMap(d.review.checklist_views))
        setCustomViews(d.review.custom_views || [])
        setHighlightAhbOnCanvas(false)
        setActiveChecklistView(null)
        setActiveCustomViewId(null)
        pendingCellPackDefaultRef.current = null
        const initialWin = createInitialWindowTab(inspectorTabRef.current)
        commitViewerTabs([initialWin], initialWin.id)
        lastWindowTabIdRef.current = initialWin.id
        setPendingViewerTabId(null)
        setDetailLoadSeq(n => n + 1)
      }
      if (d.metrics?.upload_id && !selectedUploadId) {
        autoUploadIdRef.current = d.metrics.upload_id
        setSelectedUploadId(d.metrics.upload_id)
      }
    } finally {
      if (!signal?.aborted && detailReqSeqRef.current === reqSeq) {
        setDetailLoading(false)
      }
    }
  }, [auth.request, atlas.demo, atlas.catalog, compareFpId, selectedUploadId, project?.process, cancelPendingViewTransition, commitViewerTabs])

  useEffect(() => {
    if (!selectedFpId) {
      detailReqSeqRef.current += 1
      loadedFpIdRef.current = ''
      cancelPendingViewTransition()
      setDetailLoading(false)
      return
    }
    if (loadedFpIdRef.current === selectedFpId && selectedUploadId && autoUploadIdRef.current === selectedUploadId) {
      autoUploadIdRef.current = ''
      return
    }
    const ctrl = new AbortController()
    void loadDetail(selectedFpId, ctrl.signal).catch(err => {
      if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : '버전 상세 조회 실패')
    })
    return () => ctrl.abort()
  }, [selectedFpId, loadDetail, selectedUploadId])

  const blockUploads = useMemo(
    () => (workspace?.available_area_uploads || []).filter(u => !selectedBlockId || u.block_id === selectedBlockId),
    [workspace?.available_area_uploads, selectedBlockId],
  )

  const activeIsTop = detail ? detail.fp_version.scope_kind === 'top' : isTopBlock
  const [topReviewMode, setTopReviewMode] = useState<'planner' | 'viewer'>('planner')
  const [blankTopSpec, setBlankTopSpec] = useState<{ dieW: number; dieH: number; populate: boolean } | null>(null)
  const [blankTopDieWInput, setBlankTopDieWInput] = useState('3000')
  const [blankTopDieHInput, setBlankTopDieHInput] = useState('2400')
  const [blankTopPopulateInput, setBlankTopPopulateInput] = useState(true)

  useEffect(() => {
    setBlankTopSpec(null)
    if (isTopBlock) setTopReviewMode('planner')
  }, [projectId, selectedBlockId, isTopBlock])

  const activeChecklistTpl = activeIsTop
    ? (workspace?.checklist_template.top_items || [])
    : (workspace?.checklist_template.subblock_items || [])
  const activeChecklistItems = useMemo(
    () => activeChecklistTpl.filter(i => i.active),
    [activeChecklistTpl],
  )

  async function handleSaveReview() {
    if (!selectedFpId) return
    setSavingReview(true)
    setError(''); setNotice('')
    try {
      const flushed = buildFlushedViews()
      if (flushed.checklistViews !== checklistViews) setChecklistViews(flushed.checklistViews)
      if (flushed.customViews !== customViews) setCustomViews(flushed.customViews)
      await floorplanRequest(auth.request, atlas.demo, atlas.catalog, `/versions/${encodeURIComponent(selectedFpId)}/review`, {
        overall_verdict: overallVerdict,
        summary_note: summaryNote,
        checklist: checklistVerdicts,
        review_pins: reviewPins,
        datapaths,
        ahb_sram_list: ahbSramList,
        user_bounds: userBounds,
        checklist_views: flushed.checklistViews,
        custom_views: flushed.customViews,
      })
      setNotice('Floorplan 리뷰 내용을 저장했습니다.')
      await loadWorkspace()
    } finally {
      setSavingReview(false)
    }
  }

  async function handleSaveChecklistTemplate(items: ChecklistTemplateItem[]) {
    if (!workspace) return
    const body = activeIsTop
      ? { top_items: items, subblock_items: workspace.checklist_template.subblock_items }
      : { top_items: workspace.checklist_template.top_items, subblock_items: items }
    const saved = await floorplanRequest<FloorplanWorkspaceData['checklist_template']>(
      auth.request, atlas.demo, atlas.catalog, `/projects/${encodeURIComponent(workspace.project_id)}/checklist-template`, body,
    )
    setWorkspace(prev => prev ? { ...prev, checklist_template: saved } : prev)
  }

  async function handleApplyReusedSettings(payload: ChecklistReuseApplyPayload): Promise<RebindReport> {
    if (!workspace) throw new Error('프로젝트 워크스페이스가 로드되지 않았습니다.')
    const report = createEmptyRebindReport()
    setError('')

    // 1) Checklist template (TOP / Sub-block) merge or replace
    if (payload.includeTemplate && payload.template) {
      const curTop = workspace.checklist_template.top_items || []
      const curSub = workspace.checklist_template.subblock_items || []
      const srcTop = payload.template.top_items?.length ? payload.template.top_items : (payload.template.subblock_items || [])
      const srcSub = payload.template.subblock_items?.length ? payload.template.subblock_items : (payload.template.top_items || [])

      let nextTop = curTop
      let nextSub = curSub
      if (payload.templateScope === 'both' || activeIsTop) {
        if (srcTop.length) {
          const res = mergeChecklistTemplates(curTop, srcTop, payload.templateMode, activeIsTop ? checklistVerdicts : [])
          nextTop = res.items
          report.templateApplied = true
          report.templateAdded += res.added
          report.templateUpdated += res.updated
          report.templateKept += res.kept
        }
      }
      if (payload.templateScope === 'both' || !activeIsTop) {
        if (srcSub.length) {
          const res = mergeChecklistTemplates(curSub, srcSub, payload.templateMode, !activeIsTop ? checklistVerdicts : [])
          nextSub = res.items
          report.templateApplied = true
          report.templateAdded += res.added
          report.templateUpdated += res.updated
          report.templateKept += res.kept
        }
      }
      if (report.templateApplied) {
        const savedTpl = await floorplanRequest<FloorplanWorkspaceData['checklist_template']>(
          auth.request,
          atlas.demo,
          atlas.catalog,
          `/projects/${encodeURIComponent(workspace.project_id)}/checklist-template`,
          {
            top_items: nextTop,
            subblock_items: nextSub,
            copied_from: {
              source_kind: payload.sourceKind,
              source_label: payload.sourceLabel,
              source_ref: payload.sourceRef || null,
            },
          },
        )
        setWorkspace(prev => prev ? { ...prev, checklist_template: savedTpl } : prev)
      }
    }

    // 2) Re-bind Checklist views, Custom views & AHB SRAM list to target design
    let nextChecklistViews = checklistViews
    let nextCustomViews = customViews
    let nextAhbList = ahbSramList

    if (detail?.scene && (payload.includeViews || payload.includeAhb)) {
      const targetIndex = buildTargetDesignIndex(detail.scene, cellPackStore)

      if (payload.includeViews) {
        const incomingViews = payload.checklistViews || {}
        const mergedViews: Record<string, ChecklistViewConfig[]> = { ...checklistViews }
        for (const [itemId, list] of Object.entries(incomingViews)) {
          if (!list?.length) continue
          const bounded = itemId === BIST_CHECKLIST_ITEM_ID ? list.slice(0, 1) : list
          mergedViews[itemId] = bounded.map(cfg =>
            rebindViewConfigForTarget(cfg, targetIndex, ctsPackStore, { preserveCamera: payload.preserveCamera }, report),
          )
          report.viewItemsApplied += 1
          report.viewsApplied += bounded.length
        }
        nextChecklistViews = mergedViews
        setChecklistViews(mergedViews)

        if (payload.customViews?.length) {
          const reboundCustom = payload.customViews.map(cfg =>
            rebindViewConfigForTarget(cfg, targetIndex, ctsPackStore, { preserveCamera: payload.preserveCamera }, report),
          )
          nextCustomViews = reboundCustom
          report.customViewsApplied = reboundCustom.length
          setCustomViews(reboundCustom)
        }

        // Reconcile open viewer tabs with rebound views and immediately reflect on live canvas
        const reconciledTabs: ViewerTabRecord[] = []
        let nextActiveId = activeViewerTabIdRef.current
        for (const t of viewerTabsRef.current) {
          if (t.kind === 'checklist' && t.checklistItemId && mergedViews[t.checklistItemId]?.length) {
            const updatedList = mergedViews[t.checklistItemId]
            const match = updatedList.find(v => v.id === t.checklistViewId) || updatedList[0]
            reconciledTabs.push({ ...t, checklistViewId: match.id })
          } else if (t.kind === 'custom' && payload.customViews?.length) {
            const match = nextCustomViews.find(v => v.id === t.customViewId)
            if (match) {
              reconciledTabs.push(t)
            } else if (t.id === nextActiveId) {
              nextActiveId = ''
            }
          } else {
            reconciledTabs.push(t)
          }
        }
        if (reconciledTabs.length === 0) {
          const fallbackWin = createInitialWindowTab('layout')
          reconciledTabs.push(fallbackWin)
          nextActiveId = fallbackWin.id
          lastWindowTabIdRef.current = fallbackWin.id
        } else if (!nextActiveId || !reconciledTabs.some(t => t.id === nextActiveId)) {
          nextActiveId = reconciledTabs[0].id
        }
        commitViewerTabs(reconciledTabs, nextActiveId)

        if (activeChecklistView && mergedViews[activeChecklistView.itemId]?.length) {
          const updatedList = mergedViews[activeChecklistView.itemId]
          const match = updatedList.find(v => v.id === activeChecklistView.viewId) || updatedList[0]
          if (match) {
            setActiveChecklistView(prev => prev ? { ...prev, viewId: match.id } : null)
            applyViewConfigToViewer(match)
          }
        } else if (activeCustomViewId && nextCustomViews.length) {
          const match = nextCustomViews.find(v => v.id === activeCustomViewId)
          if (match) {
            applyViewConfigToViewer(match)
          } else {
            const nextTab = reconciledTabs.find(t => t.id === nextActiveId)
            if (nextTab) activateViewerTabRecord(nextTab, reconciledTabs, mergedViews, nextCustomViews)
          }
        }
      }

      if (payload.includeAhb && payload.ahbSramList?.length) {
        nextAhbList = rebindAhbSramList(payload.ahbSramList, targetIndex, report)
        setAhbSramList(nextAhbList)
      }
    }

    // 3) Optionally persist review right away with the freshly rebound state
    if (payload.saveReviewAfter && selectedFpId) {
      await floorplanRequest(auth.request, atlas.demo, atlas.catalog, `/versions/${encodeURIComponent(selectedFpId)}/review`, {
        overall_verdict: overallVerdict,
        summary_note: summaryNote,
        checklist: checklistVerdicts,
        review_pins: reviewPins,
        datapaths,
        ahb_sram_list: nextAhbList,
        user_bounds: userBounds,
        checklist_views: nextChecklistViews,
        custom_views: nextCustomViews,
      })
      await loadWorkspace()
    }

    setNotice(`설정 재활용 완료 (${payload.sourceLabel}): ${formatRebindSummary(report)}`)
    return report
  }

  function openReuseDialog(initial: ReuseDialogTab = 'project') {
    setReuseInitialTab(initial)
    setReuseOpen(true)
  }

  function captureViewerPresetDraft(kind: ViewerPresetKind): {
    views: ViewerPresetViewEntry[]
    activeViewIndex: number
  } {
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)

    const buildSingleEntry = (): ViewerPresetViewEntry => {
      const title = curTab?.kind === 'window'
        ? curTab.title
        : (activeChecklistBanner?.viewCaption || suggestCustomViewCaption(1))
      const cfg = buildCurrentViewConfig('vp-1', title)
      return {
        title: title.trim().slice(0, 60) || 'Window 1',
        inspector_tab: normalizeViewerInspectorTab(inspectorTabRef.current),
        cts_panel_tab: normalizeViewerCtsPanelTab(ctsPanelTab),
        config: {
          ...cfg,
          layers: { ...cfg.layers, datapaths: false, reviewPins: false },
        },
      }
    }

    if (kind === 'single') {
      return { views: [buildSingleEntry()], activeViewIndex: 0 }
    }

    const winTabs = curTabs.filter(t => t.kind === 'window').slice(0, 12)
    if (winTabs.length === 0) {
      return { views: [buildSingleEntry()], activeViewIndex: 0 }
    }

    const entries: ViewerPresetViewEntry[] = winTabs.map((t, idx) => {
      const isLive = t.id === curActiveId
      const rawCfg = isLive
        ? buildCurrentViewConfig(t.id, t.title)
        : (t.viewState ?? buildDefaultHardMacroView())
      const title = t.title.trim().slice(0, 60) || `Window ${idx + 1}`
      return {
        title,
        inspector_tab: normalizeViewerInspectorTab(isLive ? inspectorTabRef.current : t.inspectorTab),
        cts_panel_tab: normalizeViewerCtsPanelTab(isLive ? ctsPanelTab : t.ctsPanelTab),
        config: {
          ...rawCfg,
          caption: title,
          layers: { ...(rawCfg.layers || {}), datapaths: false, reviewPins: false },
        },
      }
    })

    let activeIdx = winTabs.findIndex(t => t.id === curActiveId)
    if (activeIdx < 0) {
      activeIdx = winTabs.findIndex(t => t.id === lastWindowTabIdRef.current)
    }
    return { views: entries, activeViewIndex: Math.max(0, activeIdx) }
  }

  async function handleSaveViewerPreset(input: SaveViewerPresetDialogInput): Promise<ViewerPreset> {
    const trimmedName = input.name.trim()
    if (!trimmedName) throw new Error('프리셋 이름을 입력해 주세요.')
    const strip = input.scope === 'shared'
    const draft = input.views && input.views.length > 0
      ? { views: input.views, activeViewIndex: input.activeViewIndex ?? 0 }
      : captureViewerPresetDraft(input.presetKind)
    const effectiveKind: ViewerPresetKind = input.presetKind === 'tabset' ? 'tabset' : 'single'
    const rawViews = effectiveKind === 'single' ? draft.views.slice(0, 1) : draft.views.slice(0, 12)
    const preparedViews = prepareViewerPresetViewsForExport(rawViews, {
      ctsPackStore,
      stripDesignSpecific: strip,
    })
    const activeIdx = Math.max(0, Math.min(Math.max(0, preparedViews.length - 1), draft.activeViewIndex))

    const res = await floorplanRequest<{ preset: ViewerPreset; revision: number }>(
      auth.request,
      atlas.demo,
      atlas.catalog,
      '/viewer-presets',
      {
        scope: input.scope,
        name: trimmedName,
        description: (input.description || '').trim(),
        preset_kind: effectiveKind,
        views: preparedViews,
        active_view_index: activeIdx,
        source_project_name: strip ? '' : (project?.name || workspace?.project_name || ''),
        source_block_name: strip ? '' : (selectedBlock?.name || ''),
      },
    )
    const saved = res.preset
    if (saved.scope === 'shared') {
      setSharedViewerPresets(prev => [saved, ...prev.filter(p => p.id !== saved.id)])
    } else {
      setPersonalViewerPresets(prev => [saved, ...prev.filter(p => p.id !== saved.id)])
    }
    setNotice(
      saved.scope === 'shared'
        ? `팀 표준 뷰어 프리셋 '${saved.name}'을 저장했습니다 (프로젝트별 경로·카메라 제거됨).`
        : `뷰어 프리셋 '${saved.name}'을 저장했습니다.`,
    )
    void loadViewerPresets()
    return saved
  }

  async function handleDeleteViewerPreset(preset: ViewerPreset): Promise<void> {
    await floorplanRequest(
      auth.request,
      atlas.demo,
      atlas.catalog,
      `/viewer-presets/${encodeURIComponent(preset.id)}/delete`,
      { scope: preset.scope },
    )
    if (preset.scope === 'shared') {
      setSharedViewerPresets(prev => prev.filter(p => p.id !== preset.id))
    } else {
      setPersonalViewerPresets(prev => prev.filter(p => p.id !== preset.id))
    }
    setNotice(`뷰어 프리셋 '${preset.name}'을 삭제했습니다.`)
    void loadViewerPresets()
  }

  function handleApplyViewerPreset(
    source: { name: string; preset_kind: ViewerPresetKind; views: ViewerPresetViewEntry[]; active_view_index: number },
    mode: ViewerPresetApplyMode,
    preserveCamera: boolean,
  ): RebindReport | null {
    if (!detail?.scene || !source.views?.length) return null
    const targetIndex = buildTargetDesignIndex(detail.scene, cellPackStore)
    const { views: rebound, report, fallbackNotes } = rebindViewerPresetViews(
      source.preset_kind === 'single' ? source.views.slice(0, 1) : source.views.slice(0, 12),
      targetIndex,
      ctsPackStore,
      { preserveCamera },
    )
    if (rebound.length === 0) return null

    cancelPendingViewTransition()
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)
    const nowTag = Date.now().toString(36)
    let protectedChecklistTab = false

    const makeWindowTab = (entry: ViewerPresetViewEntry, idx: number, overrideTitle?: string): ViewerTabRecord => {
      const title = (overrideTitle || entry.title || `Window ${idx + 1}`).trim().slice(0, 60) || `Window ${idx + 1}`
      return {
        id: `win-${nowTag}-${idx}-${Math.random().toString(36).slice(2, 5)}`,
        kind: 'window',
        title,
        viewState: { ...entry.config, caption: title },
        inspectorTab: entry.inspector_tab,
        ctsPanelTab: entry.cts_panel_tab,
      }
    }

    if (source.preset_kind === 'single') {
      const entry = rebound[0]
      if (mode === 'current' && curTab?.kind === 'window') {
        const updatedWin: ViewerTabRecord = {
          ...curTab,
          viewState: { ...entry.config, caption: curTab.title },
          inspectorTab: entry.inspector_tab,
          ctsPanelTab: entry.cts_panel_tab,
        }
        const nextTabs = curTabs.map(t => (t.id === curTab.id ? updatedWin : t))
        commitViewerTabs(nextTabs, updatedWin.id)
        activateWindowTab(updatedWin)
      } else {
        if (mode === 'current' && curTab?.kind !== 'window') {
          protectedChecklistTab = true
        }
        const { tabs: flushedTabs } = flushActiveTabSnapshot(curTabs, curActiveId)
        const newWin = makeWindowTab(entry, 0, source.name)
        const nextTabs = [...flushedTabs, newWin]
        commitViewerTabs(nextTabs, newWin.id)
        activateWindowTab(newWin)
      }
    } else {
      const { tabs: flushedTabs } = flushActiveTabSnapshot(curTabs, curActiveId)
      const newWindows = rebound.map((entry, idx) => makeWindowTab(entry, idx))
      const clampedActiveIdx = Math.max(0, Math.min(newWindows.length - 1, source.active_view_index || 0))
      const targetWin = newWindows[clampedActiveIdx] || newWindows[0]
      if (mode === 'append-tabs') {
        const nextTabs = [...flushedTabs, ...newWindows]
        commitViewerTabs(nextTabs, targetWin.id)
        activateWindowTab(targetWin)
      } else {
        const preservedNonWindows = flushedTabs.filter(t => t.kind !== 'window')
        const nextTabs = [...newWindows, ...preservedNonWindows]
        commitViewerTabs(nextTabs, targetWin.id)
        activateWindowTab(targetWin)
      }
    }

    setNotice(
      formatViewerPresetApplyNotice(
        source.name,
        source.preset_kind,
        mode,
        rebound.length,
        report,
        fallbackNotes,
        protectedChecklistTab,
      ),
    )
    return report
  }

  async function handleSaveProposal(title: string, note: string) {
    if (!selectedFpId || !overrides.size) return
    await floorplanRequest(auth.request, atlas.demo, atlas.catalog, `/versions/${encodeURIComponent(selectedFpId)}/proposals`, {
      title,
      note,
      overrides: [...overrides.values()],
    })
    setOverrides(new Map())
    setNotice(`Designer 배치 제안안 '${title}'을 저장했습니다.`)
    await loadDetail(selectedFpId)
  }

  function isCurrentTabWindow(): boolean {
    const tab = viewerTabsRef.current.find(t => t.id === activeViewerTabIdRef.current)
    return tab ? tab.kind === 'window' : (!activeChecklistView && !activeCustomViewId)
  }

  function handleAddPinAt(xUm: number, yUm: number) {
    if (isCurrentTabWindow()) return
    const nextNum = reviewPins.length + 1
    setReviewPins(prev => [
      ...prev,
      { id: `pin-${Date.now()}`, number: nextNum, x: xUm, y: yUm, severity: 'ACTION', title: `리뷰 코멘트 #${nextNum}`, comment: '', resolved: false },
    ])
    setTool('inspect')
  }

  useEffect(() => {
    const cp = detail?.cell_pack
    const sc = detail?.scene
    if (!cp || !sc) {
      setCellPackLoading(false)
      setCellPackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    if (atlas.demo) {
      setCellPackLoading(false)
      const demoStore = buildDemoCellPackStore(sc)
      setCellPackStore(prev => {
        prev?.dispose()
        return demoStore
      })
      return () => {
        demoStore.dispose()
      }
    }
    const ctrl = new AbortController()
    let activeStore: CellPackStore | null = null
    setCellPackLoading(true)
    setCellPackStore(prev => {
      prev?.dispose()
      return null
    })
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadCellPackStore(cp, fetchArtifactBytes, ctrl.signal)
      .then(store => {
        if (ctrl.signal.aborted) {
          store.dispose()
          return
        }
        activeStore = store
        setCellPackStore(prev => {
          prev?.dispose()
          return store
        })
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCellPackStore(null)
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setCellPackLoading(false)
      })
    return () => {
      ctrl.abort()
      activeStore?.dispose()
    }
  }, [atlas.demo, auth.request, detail?.cell_pack, detail?.scene])

  useEffect(() => {
    if (!cellPackStore) {
      setCellPackStreaming(false)
      return
    }
    return cellPackStore.subscribePendingLoads(setCellPackStreaming)
  }, [cellPackStore])

  useEffect(() => {
    const cnp = detail?.cell_name_pack
    const sc = detail?.scene
    setHighlightedCell(null)
    setCellKindFilter('all')
    if (!sc || (!atlas.demo && !cnp)) {
      setCellNamePackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    if (atlas.demo) {
      const demoNames = buildDemoCellNamePackStore(sc, cellPackStore)
      setCellNamePackStore(prev => {
        prev?.dispose()
        return demoNames
      })
      return () => demoNames.dispose()
    }
    if (!cnp) return
    const ctrl = new AbortController()
    let activeStore: CellNamePackStore | null = null
    setCellNamePackStore(prev => {
      prev?.dispose()
      return null
    })
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    const fetchArtifactSlice = async (
      artifactId: string,
      byteOffset: number,
      byteLength: number,
      sig?: AbortSignal,
    ): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content?offset=${byteOffset}&length=${byteLength}`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadCellNamePackStore(cnp, fetchArtifactBytes, fetchArtifactSlice, ctrl.signal)
      .then(store => {
        if (ctrl.signal.aborted) {
          store.dispose()
          return
        }
        activeStore = store
        setCellNamePackStore(prev => {
          prev?.dispose()
          return store
        })
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCellNamePackStore(null)
      })
    return () => {
      ctrl.abort()
      activeStore?.dispose()
    }
  }, [atlas.demo, auth.request, detail?.cell_name_pack, detail?.scene, cellPackStore])

  useEffect(() => {
    if (!compareFpId || compareFpId === selectedFpId) {
      setDensityDeltaOn(false)
    }
  }, [compareFpId, selectedFpId])

  useEffect(() => {
    const cmpScene = detail?.compare_scene
    const cmpPack = detail?.compare_fp_version?.cell_pack
    if (!densityDeltaOn || !cmpScene) {
      setCompareCellPackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    if (atlas.demo) {
      const demoStore = buildDemoCellPackStore(cmpScene)
      setCompareCellPackStore(prev => {
        prev?.dispose()
        return demoStore
      })
      return () => {
        demoStore.dispose()
      }
    }
    if (!cmpPack) {
      setCompareCellPackStore(prev => {
        prev?.dispose()
        return null
      })
      return
    }
    const ctrl = new AbortController()
    let activeStore: CellPackStore | null = null
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadCellPackStore(cmpPack, fetchArtifactBytes, ctrl.signal)
      .then(store => {
        if (ctrl.signal.aborted) {
          store.dispose()
          return
        }
        activeStore = store
        setCompareCellPackStore(prev => {
          prev?.dispose()
          return store
        })
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCompareCellPackStore(null)
      })
    return () => {
      ctrl.abort()
      activeStore?.dispose()
    }
  }, [atlas.demo, auth.request, densityDeltaOn, detail?.compare_scene, detail?.compare_fp_version?.cell_pack])

  useEffect(() => {
    const sc = detail?.scene
    const ctsSummary = detail?.cts_pack
    setCtsView({ ...DEFAULT_CTS_VIEW_STATE })
    setCtsPanelTab('overview')
    setInspectorWidthOverride('auto')
    setCtsHoveredNodeId(null)
    if (!sc) {
      setCtsPackLoading(false)
      setCtsPackStore(null)
      return
    }
    if (atlas.demo) {
      setCtsPackLoading(false)
      setCtsPackStore(ctsSummary ? buildDemoCtsPackStore(sc) : null)
      return
    }
    if (!ctsSummary) {
      setCtsPackLoading(false)
      setCtsPackStore(null)
      return
    }
    const ctrl = new AbortController()
    setCtsPackLoading(true)
    setCtsPackStore(null)
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadCtsPackStore(ctsSummary, fetchArtifactBytes, ctrl.signal)
      .then(store => {
        if (!ctrl.signal.aborted) setCtsPackStore(store)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCtsPackStore(null)
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setCtsPackLoading(false)
      })
    return () => {
      ctrl.abort()
    }
  }, [atlas.demo, auth.request, detail?.cts_pack, detail?.scene])

  useEffect(() => {
    const sc = detail?.scene
    const rtgSummary = detail?.routing_pack
    if (!sc) {
      setRoutingPackStore(null)
      return
    }
    if (atlas.demo) {
      setRoutingPackStore(rtgSummary ? buildDemoRoutingPackStore(sc, rtgSummary.grid_cols || 512) : null)
      return
    }
    if (!rtgSummary) {
      setRoutingPackStore(null)
      return
    }
    const ctrl = new AbortController()
    setRoutingPackStore(null)
    const fetchArtifactBytes = async (artifactId: string, sig?: AbortSignal): Promise<ArrayBuffer> => {
      const blob = await auth.request<Blob>(
        `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
        sig,
      )
      return blob.arrayBuffer()
    }
    void loadRoutingPackStore(rtgSummary, fetchArtifactBytes, ctrl.signal)
      .then(store => {
        if (!ctrl.signal.aborted) setRoutingPackStore(store)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setRoutingPackStore(null)
      })
    return () => {
      ctrl.abort()
    }
  }, [atlas.demo, auth.request, detail?.routing_pack, detail?.scene])

  function addModuleLayer(path: string) {
    pendingCellPackDefaultRef.current = null
    setModuleLayers(prev => {
      if (prev.some(l => l.path === path)) return prev
      const used = new Set(prev.map(l => l.color))
      const color = MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[prev.length % MODULE_PALETTE.length]
      return [...prev, { path, color }]
    })
  }

  function toggleModuleLayer(path: string) {
    pendingCellPackDefaultRef.current = null
    if (path.startsWith('grp:')) {
      const gid = path.slice(4)
      setModuleLayers(prev => prev.filter(l => l.groupId !== gid))
      if (selectedModule === path) setSelectedModule('')
      return
    }
    if (moduleLayers.some(l => l.path === path)) {
      const rest = moduleLayers.filter(l => l.path !== path)
      setModuleLayers(rest)
      if (selectedModule === path) setSelectedModule('')
    } else {
      addModuleLayer(path)
      // Keep multi-instance comparisons equal-brightness; users hover/click a legend row or pill to isolate one
      setSelectedModule('')
    }
  }

  function handleSelectModule(path: string) {
    setSelectedModule(path)
    if (cellPackStore) {
      const hit = cellPackStore.treeByPath.get(path)
      if (hit) {
        addModuleLayer(hit.node.path)
        return
      }
    }
    const region = detail?.scene?.module_regions.find(mr => mr.hier_path === path || path.startsWith(mr.hier_path + '/'))
    if (region) addModuleLayer(region.hier_path)
  }

  function handleToggleAllInstances() {
    if (!cellPackStore) return
    pendingCellPackDefaultRef.current = null
    const depth1 = cellPackStore.treeRoots.filter(r => r.node.depth === 1)
    const targets = depth1.length ? depth1 : cellPackStore.treeRoots
    if (!targets.length) return
    const activeSet = new Set(moduleLayers.map(l => l.path))
    const allActive = targets.every(t => activeSet.has(t.node.path))
    if (allActive) {
      setModuleLayers([])
      setSelectedModule('')
    } else {
      setModuleLayers(targets.map((t, idx) => ({ path: t.node.path, color: MODULE_PALETTE[idx % MODULE_PALETTE.length] })))
      setSelectedModule('')
    }
  }

  function handleSelectBistGroup(group: string) {
    setSelectedBistGroup(group)
    if (group) setColorBy('bist')
  }

  useEffect(() => {
    setActiveChecklistView(null)
    setActiveCustomViewId(null)
    const initialWin = createInitialWindowTab(inspectorTabRef.current)
    commitViewerTabs([initialWin], initialWin.id)
    lastWindowTabIdRef.current = initialWin.id
    setPendingViewerTabId(null)
  }, [selectedFpId, commitViewerTabs])

  const summaryModuleLayers = useMemo(() => {
    if (activeChecklistView || activeCustomViewId) return moduleLayers
    const savedDc = checklistViews['chk_data_chain_mem']?.[0]?.moduleLayers
    return savedDc && savedDc.length > 0 ? savedDc : []
  }, [activeChecklistView, activeCustomViewId, moduleLayers, checklistViews])

  const activeInstancesSummary = useMemo<ConfluenceInstanceSummary[]>(() => {
    if (!summaryModuleLayers.length) return []
    const sep = cellPackStore?.index.hier_separator || '/'
    const macros = detail?.scene?.macros || []
    const grouped = new Map<string, { label: string; color: string; members: number; cellCount: number; areaUm2: number; macroSet: Set<string> }>()
    const order: string[] = []
    for (const layer of summaryModuleLayers) {
      const key = layer.groupId ? `grp:${layer.groupId}` : layer.path
      let entry = grouped.get(key)
      if (!entry) {
        entry = {
          label: layer.groupId ? (layer.groupName || '그룹') : layer.path,
          color: layer.color,
          members: 0,
          cellCount: 0,
          areaUm2: 0,
          macroSet: new Set(),
        }
        grouped.set(key, entry)
        order.push(key)
      }
      entry.members += 1
      if (!layer.isMacro) {
        const tree = cellPackStore?.treeByPath.get(layer.path)
        const mr = detail?.scene?.module_regions.find(m => m.hier_path === layer.path)
        entry.cellCount += tree ? tree.subtreeCellCount : (mr?.cell_count || 0)
        entry.areaUm2 += tree ? tree.subtreeAreaUm2 : (mr?.area_um2 || 0)
      }
      for (const m of macros) {
        if (m.inst_name === layer.path || (!layer.isMacro && m.inst_name.startsWith(layer.path + sep))) {
          entry.macroSet.add(m.inst_name)
        }
      }
    }
    return order.map(k => {
      const e = grouped.get(k)!
      return {
        path: k.startsWith('grp:') ? `${e.label} (${e.members}개)` : e.label,
        color: e.color,
        cell_count: e.cellCount,
        area_um2: Number(e.areaUm2.toFixed(2)),
        macro_count: e.macroSet.size,
      }
    })
  }, [summaryModuleLayers, cellPackStore, detail?.scene])

  const findMatchingInstancePaths = useCallback((pattern: RegExp): string[] => {
    const out: string[] = []
    if (cellPackStore) {
      const visit = (nodes: typeof cellPackStore.treeRoots) => {
        for (const n of nodes) {
          if (pattern.test(n.node.path) || pattern.test(n.node.name)) {
            out.push(n.node.path)
            if (out.length >= 4) return
          } else if (n.children.length) {
            visit(n.children)
          }
        }
      }
      visit(cellPackStore.treeRoots)
    }
    if (!out.length && detail?.scene?.module_regions?.length) {
      for (const mr of detail.scene.module_regions) {
        if (pattern.test(mr.hier_path)) {
          out.push(mr.hier_path)
          if (out.length >= 4) break
        }
      }
    }
    return out
  }, [cellPackStore, detail?.scene])

  const buildDefaultViewForItem = useCallback((itemId: string, itemTitle: string, viewId = 'v1'): ChecklistViewConfig => {
    const sc = detail?.scene
    const base: Omit<ChecklistViewConfig, 'caption' | 'colorBy' | 'layers' | 'highlightAhb'> = {
      id: viewId,
      densityMap: 'off',
      moduleLayers: [],
      selectedModule: '',
      selectedInst: '',
      selectedBistGroup: '',
      zoom: 1,
      panX: 0,
      panY: 0,
      cellOpacity: 1.0,
      cellBlurStrength: 1.0,
      cellLabelMode: 'auto',
      cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
    }
    if (itemId === 'chk_data_chain_mem') {
      return {
        ...base,
        caption: 'Data chain · Memory & Instance 배치',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: true, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === BIST_CHECKLIST_ITEM_ID) {
      return {
        ...base,
        caption: 'Memory BIST Group 배치',
        colorBy: sc?.bist_summary?.length ? 'bist' : 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: true, labels: true, pins: false, pinLabels: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === CMU_CHECKLIST_ITEM_ID) {
      const cmuTargets = detectTopCmuTargets({
        treeRoots: cellPackStore?.treeRoots,
        hierSeparator: cellPackStore?.index.hier_separator,
        scene: sc,
        blockName: selectedBlock?.name,
        designName: cellPackStore?.index.design_name,
      })
      const groupColorMap = new Map<string, string>()
      let colorIdx = 0
      const cmuLayers: ModuleLayer[] = cmuTargets.map(t => {
        const key = t.groupId || t.path
        let color = groupColorMap.get(key)
        if (!color) {
          color = MODULE_PALETTE[colorIdx % MODULE_PALETTE.length]
          groupColorMap.set(key, color)
          colorIdx += 1
        }
        return {
          path: t.path,
          color,
          ...(t.isMacro ? { isMacro: true } : {}),
          ...(t.groupId ? { groupId: t.groupId } : {}),
          ...(t.groupName ? { groupName: t.groupName } : {}),
        }
      })
      return {
        ...base,
        caption: 'CMU · Clock 배치',
        colorBy: 'kind',
        moduleLayers: cmuLayers,
        selectedInst: '',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === 'chk_async_ahb_sram') {
      const bridgePaths = findMatchingInstancePaths(/(?:^|\/|_)(?:async|bridge|ahb|apb|bus|csr|xbar)(?:$|\/|_|\d)/i)
      return {
        ...base,
        caption: 'Async Bridge · AHB Access Memory',
        colorBy: 'kind',
        moduleLayers: bridgePaths.map((p, idx) => ({ path: p, color: MODULE_PALETTE[idx % MODULE_PALETTE.length] })),
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: false, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: true,
      }
    }
    if (itemId === 'chk_macro_screenshots') {
      return {
        ...base,
        caption: '전체 Hard Macro 위치',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: true, bounds: false, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
      }
    }
    if (itemId === 'cts_bound_compliance') {
      return {
        ...base,
        caption: 'CTS Floorplan Bound · Sink 이탈 확인',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: false, labels: true, pins: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: true,
          colorBy: 'bound',
          routeColorBy: 'depth',
          showBounds: true,
          showClockCells: false,
          showSinks: true,
          showTrunkRoutes: false,
          showLeafRoutes: false,
        },
      }
    }
    if (itemId === 'cts_depth_balance') {
      return {
        ...base,
        caption: 'CTS Sink Cell Depth(Level) 분포',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: false, labels: true, pins: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: true,
          colorBy: 'depth',
          routeColorBy: 'depth',
          showBounds: true,
          showClockCells: false,
          showSinks: true,
          showTrunkRoutes: false,
          showLeafRoutes: false,
        },
      }
    }
    if (itemId === 'cts_routing_layout') {
      return {
        ...base,
        caption: 'CTS Clock Routing (Metal Layer · NDR/Shield)',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: true, notches: false, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: true,
          colorBy: 'depth',
          routeColorBy: 'metal',
          showBounds: true,
          showClockCells: false,
          showSinks: false,
          showTrunkRoutes: true,
          showLeafRoutes: false,
          highlightNdrShield: true,
        },
      }
    }
    if (itemId === 'cts_skew_latency') {
      return {
        ...base,
        caption: 'CTS Sink Latency · Skew · Macro CLK 분포',
        colorBy: 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: false, labels: true, pins: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
        cts: {
          ...DEFAULT_CTS_VIEW_STATE,
          enabled: true,
          colorBy: 'skew',
          routeColorBy: 'trunk_leaf',
          showBounds: false,
          showClockCells: false,
          showSinks: true,
          showTrunkRoutes: false,
          showLeafRoutes: false,
          showMacroSinks: true,
        },
      }
    }
    return {
      ...base,
      caption: itemTitle,
      colorBy: 'kind',
      layers: { cellOutline: true, density: false, halo: true, bounds: true, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
      highlightAhb: false,
      cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
    }
  }, [cellPackStore, detail?.scene, selectedBlock?.name, findMatchingInstancePaths])

  const resolvedChecklistViews = useMemo(() => {
    const out: Record<string, ChecklistViewConfig[]> = {}
    for (const item of activeChecklistTpl) {
      if (!item.active) continue
      const saved = checklistViews[item.id]
      const list = saved && saved.length > 0 ? saved : [buildDefaultViewForItem(item.id, item.title)]
      out[item.id] = item.id === BIST_CHECKLIST_ITEM_ID ? list.slice(0, 1) : list
    }
    return out
  }, [activeChecklistTpl, checklistViews, buildDefaultViewForItem])

  useEffect(() => {
    const pending = pendingCellPackDefaultRef.current
    if (!cellPackStore || !pending) return
    if (!activeChecklistView || activeChecklistView.itemId !== pending.itemId || activeChecklistView.viewId !== pending.viewId) {
      pendingCellPackDefaultRef.current = null
      return
    }
    pendingCellPackDefaultRef.current = null
    const def = buildDefaultViewForItem(pending.itemId, pending.itemTitle, pending.viewId)
    if (!def.moduleLayers.length) return
    setModuleLayers(def.moduleLayers)
    setChecklistViews(prev => {
      const list = prev[pending.itemId]
      if (!list?.length) return { ...prev, [pending.itemId]: [def] }
      return {
        ...prev,
        [pending.itemId]: list.map(v => (v.id === pending.viewId ? { ...v, moduleLayers: def.moduleLayers } : v)),
      }
    })
  }, [cellPackStore, activeChecklistView, buildDefaultViewForItem])

  const applyViewConfigToViewer = useCallback((cfg: ChecklistViewConfig) => {
    const gen = ++applyGenRef.current
    suppressViewSyncRef.current = true
    setTool('inspect')
    setSelectedSet(new Set())
    setColorBy(cfg.colorBy === 'bist' ? 'bist' : 'kind')
    setHighlightAhbOnCanvas(Boolean(cfg.highlightAhb))
    setModuleLayers(cfg.moduleLayers || [])
    setSelectedModule(cfg.selectedModule || '')
    setSelectedInst(cfg.selectedInst || '')
    setSelectedBistGroup(cfg.selectedBistGroup || '')
    const nextCts = cfg.cts ? { ...DEFAULT_CTS_VIEW_STATE, ...cfg.cts } : { ...DEFAULT_CTS_VIEW_STATE, enabled: false }
    setCtsView(nextCts)
    if (!nextCts.enabled) {
      setInspectorWidthOverride('auto')
    }
    canvasHandleRef.current?.applyViewState({
      layers: cfg.layers as Record<CanvasLayerKey, boolean>,
      densityMap: cfg.densityMap !== undefined ? normalizeDensityMapMode(cfg.densityMap) : (cfg.layers?.density ? 'cell_fc' : 'off'),
      zoom: cfg.zoom ?? 1,
      panX: cfg.panX ?? 0,
      panY: cfg.panY ?? 0,
      cellOpacity: cfg.cellOpacity ?? 1.0,
      cellBlurStrength: cfg.cellBlurStrength ?? 1.0,
      cellLabelMode: cfg.cellLabelMode ?? 'auto',
      groupPillOffsets: normalizeOffsetMap(cfg.groupPillOffsets),
      groupFlowArcOffsets: normalizeOffsetMap(cfg.groupFlowArcOffsets),
    })
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (applyGenRef.current === gen) {
          suppressViewSyncRef.current = false
        }
      })
    })
  }, [])

  const withCtsNames = useCallback((view: CtsViewState): CtsViewState => {
    const clockName = view.clockId !== null && view.clockId !== undefined
      ? (ctsPackStore?.clockById.get(view.clockId)?.name ?? view.clockName ?? null)
      : null
    const boundName = view.selectedBoundId !== null && view.selectedBoundId !== undefined
      ? (ctsPackStore?.index.bounds.find(b => b.id === view.selectedBoundId)?.name ?? view.boundName ?? null)
      : null
    return { ...view, clockName, boundName }
  }, [ctsPackStore])

  function mergeLiveIntoViewConfig(cfg: ChecklistViewConfig, liveCanvas: CanvasViewState | undefined): ChecklistViewConfig {
    const nextRules = extractGroupRulesFromLayers(moduleLayers, true)
    return {
      ...cfg,
      colorBy,
      highlightAhb: highlightAhbOnCanvas,
      moduleLayers: moduleLayers.map(l => ({ ...l })),
      groupRules: nextRules.length ? nextRules : (cfg.moduleLayers.length === 0 ? cfg.groupRules : undefined),
      selectedModule,
      selectedInst,
      selectedBistGroup,
      cts: withCtsNames(ctsView),
      ...(liveCanvas ? {
        layers: { ...liveCanvas.layers },
        densityMap: liveCanvas.densityMap ?? 'off',
        zoom: liveCanvas.zoom,
        panX: liveCanvas.panX,
        panY: liveCanvas.panY,
        cellOpacity: liveCanvas.cellOpacity,
        cellBlurStrength: liveCanvas.cellBlurStrength,
        cellLabelMode: liveCanvas.cellLabelMode,
        groupPillOffsets: normalizeOffsetMap(liveCanvas.groupPillOffsets),
        groupFlowArcOffsets: normalizeOffsetMap(liveCanvas.groupFlowArcOffsets),
      } : {}),
    }
  }

  function buildFlushedViews(): {
    checklistViews: Record<string, ChecklistViewConfig[]>
    customViews: ChecklistViewConfig[]
  } {
    const liveCanvas = canvasHandleRef.current?.getViewState()
    let nextChecklistViews = checklistViews
    let nextCustomViews = customViews

    if (activeChecklistView) {
      const { itemId, viewId, itemTitle } = activeChecklistView
      const baseList = checklistViews[itemId]?.length
        ? checklistViews[itemId]
        : (resolvedChecklistViews[itemId] || [buildDefaultViewForItem(itemId, itemTitle)])
      nextChecklistViews = {
        ...checklistViews,
        [itemId]: baseList.map(v => (v.id === viewId ? mergeLiveIntoViewConfig(v, liveCanvas) : v)),
      }
    } else if (activeCustomViewId) {
      nextCustomViews = customViews.map(v => (v.id === activeCustomViewId ? mergeLiveIntoViewConfig(v, liveCanvas) : v))
    }

    return { checklistViews: nextChecklistViews, customViews: nextCustomViews }
  }

  function flushActiveViewToState() {
    const flushed = buildFlushedViews()
    if (flushed.checklistViews !== checklistViews) setChecklistViews(flushed.checklistViews)
    if (flushed.customViews !== customViews) setCustomViews(flushed.customViews)
    return flushed
  }

  function handleCtsViewChange(next: CtsViewState) {
    const turningOn = next.enabled && !ctsView.enabled
    const turningOff = !next.enabled && ctsView.enabled
    setCtsView(next)
    if (turningOn) {
      const curTabs = viewerTabsRef.current
      const curActiveId = activeViewerTabIdRef.current
      const curTab = curTabs.find(t => t.id === curActiveId)
      if (curTab?.kind === 'window' && inspectorTab !== 'cts') {
        const nextTabs = curTabs.map(t => (t.id === curTab.id ? { ...t, inspectorTab: 'cts' as InspectorTab } : t))
        commitViewerTabs(nextTabs, curTab.id)
        setInspectorTab('cts')
        setInspectorWidthOverride('auto')
      }
    } else if (turningOff) {
      setInspectorWidthOverride('auto')
    }
  }

  function handleToggleDensityMap(mode: DensityMapMode) {
    const next: DensityMapMode = activeDensityMap === mode ? 'off' : mode
    if (next !== 'off') {
      if (densityDeltaOn) setDensityDeltaOn(false)
      if (ctsView.enabled) handleCtsViewChange({ ...ctsView, enabled: false })
    }
    canvasHandleRef.current?.applyViewState({ densityMap: next })
    setActiveDensityMap(next)
  }

  function handleCtsPanelTabChange(next: CtsPanelTab) {
    setCtsPanelTab(next)
    setInspectorWidthOverride('auto')
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)
    if (curTab && curTab.ctsPanelTab !== next) {
      const nextTabs = curTabs.map(t => (t.id === curTab.id ? { ...t, ctsPanelTab: next } : t))
      commitViewerTabs(nextTabs, curActiveId)
    }
  }

  function openCtsPanelSubTab(target: 'sinks' | 'tree', opts?: { toggleToOverview?: boolean }) {
    if (opts?.toggleToOverview && inspectorTab === 'cts' && ctsPanelTab === target && !(isFullscreen && floatingNavCollapsed)) {
      handleCtsPanelTabChange('overview')
      return
    }
    if (isFullscreen) {
      setFloatingNavCollapsed(false)
      bringFloatingPanelToFront('nav')
    }
    setCtsPanelTab(target)
    setInspectorWidthOverride('auto')
    setInspectorTab('cts')
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)
    if (curTab) {
      const nextTabs = curTabs.map(t =>
        t.id === curTab.id
          ? {
              ...t,
              ...(t.kind === 'window' ? { inspectorTab: 'cts' as InspectorTab } : {}),
              ctsPanelTab: target,
            }
          : t,
      )
      commitViewerTabs(nextTabs, curActiveId)
    }
  }

  function buildDefaultHardMacroView(): ChecklistViewConfig {
    return {
      id: '__hard_macro__',
      caption: 'Hard Macro',
      colorBy: 'kind',
      layers: {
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
      },
      densityMap: 'off',
      moduleLayers: [],
      selectedModule: '',
      selectedInst: '',
      selectedBistGroup: '',
      highlightAhb: false,
      zoom: 1,
      panX: 0,
      panY: 0,
      cellOpacity: 1.0,
      cellBlurStrength: 1.0,
      cellLabelMode: 'auto',
      groupPillOffsets: {},
      groupFlowArcOffsets: {},
      cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
    }
  }

  function flushActiveTabSnapshot(
    tabs: ViewerTabRecord[],
    activeId: string,
    opts?: { skipWindowSnapshot?: boolean },
  ): {
    tabs: ViewerTabRecord[]
    checklistViews: Record<string, ChecklistViewConfig[]>
    customViews: ChecklistViewConfig[]
  } {
    const flushed = flushActiveViewToState()
    const nextTabs = tabs.map(t => {
      if (t.id !== activeId) return t
      if (t.kind === 'window') {
        return {
          ...t,
          ...(opts?.skipWindowSnapshot ? {} : { viewState: buildCurrentViewConfig(t.id, t.title) }),
          ctsPanelTab,
        }
      }
      return { ...t, ctsPanelTab }
    })
    return {
      tabs: nextTabs,
      checklistViews: flushed.checklistViews,
      customViews: flushed.customViews,
    }
  }

  function activateWindowTab(
    targetWin: ViewerTabRecord,
    opts?: { overrideInspectorTab?: InspectorTab; overrideCtsEnabled?: boolean; overrideCtsPanelTab?: CtsPanelTab },
  ) {
    lastWindowTabIdRef.current = targetWin.id
    setActiveChecklistView(null)
    setActiveCustomViewId(null)
    const nextInspTab: InspectorTab = opts?.overrideInspectorTab ?? (targetWin.inspectorTab === 'review' ? 'layout' : targetWin.inspectorTab)
    setInspectorTab(nextInspTab)
    setInspectorWidthOverride('auto')
    const baseCfg = targetWin.viewState ?? buildDefaultHardMacroView()
    const effectiveCfg = opts?.overrideCtsEnabled !== undefined
      ? {
          ...baseCfg,
          cts: { ...(baseCfg.cts || DEFAULT_CTS_VIEW_STATE), enabled: opts.overrideCtsEnabled },
        }
      : baseCfg
    applyViewConfigToViewer(effectiveCfg)
    setCtsPanelTab(opts?.overrideCtsPanelTab ?? targetWin.ctsPanelTab ?? 'overview')
  }

  function activateViewerTabRecord(
    targetTab: ViewerTabRecord,
    allTabs: ViewerTabRecord[],
    chkViewsMap: Record<string, ChecklistViewConfig[]>,
    customViewsList: ChecklistViewConfig[],
  ) {
    if (targetTab.kind === 'window') {
      activateWindowTab(targetTab)
      return
    }
    if (targetTab.kind === 'checklist' && targetTab.checklistItemId) {
      const itemIdx = activeChecklistItems.findIndex(i => i.id === targetTab.checklistItemId)
      const item = itemIdx >= 0 ? activeChecklistItems[itemIdx] : null
      if (item) {
        const list = chkViewsMap[item.id]?.length
          ? chkViewsMap[item.id]
          : (resolvedChecklistViews[item.id] || [buildDefaultViewForItem(item.id, item.title)])
        const viewObj = list.find(v => v.id === targetTab.checklistViewId) || list[0]
        setActiveCustomViewId(null)
        setActiveChecklistView({ itemId: item.id, viewId: viewObj.id, itemNumber: itemIdx + 1, itemTitle: item.title })
        setInspectorTab('review')
        setInspectorWidthOverride('auto')
        setWizardStep(itemIdx)
        applyViewConfigToViewer(viewObj)
        setCtsPanelTab(targetTab.ctsPanelTab || 'overview')
        return
      }
    }
    if (targetTab.kind === 'custom' && targetTab.customViewId) {
      const viewObj = customViewsList.find(v => v.id === targetTab.customViewId)
      if (viewObj) {
        setActiveChecklistView(null)
        setActiveCustomViewId(viewObj.id)
        setInspectorTab('review')
        setInspectorWidthOverride('auto')
        setWizardStep('summary')
        applyViewConfigToViewer(viewObj)
        setCtsPanelTab(targetTab.ctsPanelTab || 'overview')
        return
      }
    }
    // Fallback if target checklist/custom item no longer exists
    const fallbackWin = allTabs.find(t => t.kind === 'window') || createInitialWindowTab('layout')
    const nextTabs = allTabs.some(t => t.id === fallbackWin.id) ? allTabs : [fallbackWin, ...allTabs]
    commitViewerTabs(nextTabs, fallbackWin.id)
    activateWindowTab(fallbackWin)
  }

  function selectViewerTabNow(tabId: string) {
    setPendingViewerTabId(null)
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const target = curTabs.find(t => t.id === tabId)
    if (!target) return
    if (tabId === curActiveId) {
      if (target.kind === 'window') {
        const expected = target.inspectorTab === 'review' ? 'layout' : target.inspectorTab
        if (inspectorTab !== expected) setInspectorTab(expected)
      } else if (target.kind === 'checklist' && target.checklistItemId) {
        const itemIdx = activeChecklistItems.findIndex(i => i.id === target.checklistItemId)
        if (inspectorTab !== 'review') setInspectorTab('review')
        if (itemIdx >= 0 && wizardStep !== itemIdx) setWizardStep(itemIdx)
      } else if (target.kind === 'custom') {
        if (inspectorTab !== 'review') setInspectorTab('review')
        if (wizardStep !== 'summary') setWizardStep('summary')
      }
      return
    }
    const { tabs: flushedTabs, checklistViews: flushedChk, customViews: flushedCustom } = flushActiveTabSnapshot(curTabs, curActiveId)
    const nextTarget = flushedTabs.find(t => t.id === tabId)
    if (!nextTarget) return
    commitViewerTabs(flushedTabs, nextTarget.id)
    activateViewerTabRecord(nextTarget, flushedTabs, flushedChk, flushedCustom)
  }

  function closeViewerTabNow(tabId: string) {
    setPendingViewerTabId(null)
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const closedIdx = curTabs.findIndex(t => t.id === tabId)
    if (closedIdx < 0) return
    const closedTab = curTabs[closedIdx]
    if (curTabs.length <= 1 && closedTab.kind === 'window') return
    if (tabId !== curActiveId) {
      const remaining = curTabs.filter(t => t.id !== tabId)
      commitViewerTabs(remaining, curActiveId)
      return
    }
    const { tabs: flushedTabs, checklistViews: flushedChk, customViews: flushedCustom } = flushActiveTabSnapshot(curTabs, curActiveId)
    const remaining = flushedTabs.filter(t => t.id !== tabId)
    if (remaining.length === 0) {
      const freshWin: ViewerTabRecord = {
        ...createInitialWindowTab('layout'),
        viewState: buildDefaultHardMacroView(),
      }
      commitViewerTabs([freshWin], freshWin.id)
      activateWindowTab(freshWin)
      return
    }
    const neighbor = remaining[Math.max(0, closedIdx - 1)]
    commitViewerTabs(remaining, neighbor.id)
    activateViewerTabRecord(neighbor, remaining, flushedChk, flushedCustom)
  }

  function addWindowTabNow(customTitle?: string) {
    setPendingViewerTabId(null)
    const { tabs: flushedTabs } = flushActiveTabSnapshot(viewerTabsRef.current, activeViewerTabIdRef.current)
    const title = customTitle?.trim().slice(0, 60) || allocateNextWindowTitle(flushedTabs)
    const newWin: ViewerTabRecord = {
      id: `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      kind: 'window',
      title,
      viewState: buildDefaultHardMacroView(),
      inspectorTab: 'layout',
      ctsPanelTab: 'overview',
    }
    const nextTabs = [...flushedTabs, newWin]
    commitViewerTabs(nextTabs, newWin.id)
    activateWindowTab(newWin)
  }

  const tabActionsRef = useRef({ selectViewerTabNow, closeViewerTabNow, addWindowTabNow })
  tabActionsRef.current = { selectViewerTabNow, closeViewerTabNow, addWindowTabNow }

  function describeViewerTab(tab: ViewerTabRecord): string {
    if (tab.kind === 'window') return tab.title
    if (tab.kind === 'checklist' && tab.checklistItemId) {
      const idx = activeChecklistItems.findIndex(i => i.id === tab.checklistItemId)
      return idx >= 0 ? `체크리스트 #${idx + 1}` : tab.title
    }
    if (tab.kind === 'custom' && tab.customViewId) {
      const idx = customViews.findIndex(v => v.id === tab.customViewId)
      return idx >= 0 ? `추가 뷰 ${idx + 1}` : tab.title
    }
    return tab.title
  }

  function handleSelectViewerTab(tabId: string) {
    const target = viewerTabsRef.current.find(t => t.id === tabId)
    if (!target) return
    if (tabId === activeViewerTabIdRef.current) {
      cancelPendingViewTransition()
      selectViewerTabNow(tabId)
      return
    }
    setPendingViewerTabId(tabId)
    scheduleViewTransition(`${describeViewerTab(target)} 불러오는 중…`, () => {
      tabActionsRef.current.selectViewerTabNow(tabId)
    })
  }

  function handleCloseViewerTab(tabId: string) {
    const curTabs = viewerTabsRef.current
    const target = curTabs.find(t => t.id === tabId)
    if (!target) return
    if (curTabs.length <= 1 && target.kind === 'window') return
    if (tabId !== activeViewerTabIdRef.current) {
      if (pendingViewerTabId === tabId) cancelPendingViewTransition()
      closeViewerTabNow(tabId)
      return
    }
    const closedIdx = curTabs.findIndex(t => t.id === tabId)
    const remaining = curTabs.filter(t => t.id !== tabId)
    const nextLabel = remaining.length > 0 ? describeViewerTab(remaining[Math.max(0, closedIdx - 1)]) : 'Window 1'
    scheduleViewTransition(`${nextLabel} 복원 중…`, () => {
      tabActionsRef.current.closeViewerTabNow(tabId)
    })
  }

  function handleAddWindowTab(customTitle?: string) {
    scheduleViewTransition('새 Window 탭 여는 중…', () => {
      tabActionsRef.current.addWindowTabNow(customTitle)
    })
  }

  function handleRenameViewerTab(tabId: string, rawTitle: string) {
    const nextTitle = rawTitle.trim().slice(0, 60)
    if (!nextTitle) return
    const curTabs = viewerTabsRef.current
    const target = curTabs.find(t => t.id === tabId)
    if (!target || target.kind !== 'window' || target.title === nextTitle) return
    const nextTabs = curTabs.map(t =>
      t.id === tabId
        ? {
            ...t,
            title: nextTitle,
            ...(t.viewState ? { viewState: { ...t.viewState, caption: nextTitle } } : {}),
          }
        : t,
    )
    commitViewerTabs(nextTabs, activeViewerTabIdRef.current)
  }

  function handleReorderViewerTabs(fromTabId: string, toIndex: number) {
    const curTabs = viewerTabsRef.current
    const fromIdx = curTabs.findIndex(t => t.id === fromTabId)
    if (fromIdx < 0) return
    const clampedTo = Math.max(0, Math.min(curTabs.length - 1, toIndex))
    if (fromIdx === clampedTo) return
    const nextTabs = [...curTabs]
    const [moved] = nextTabs.splice(fromIdx, 1)
    nextTabs.splice(clampedTo, 0, moved)
    commitViewerTabs(nextTabs, activeViewerTabIdRef.current)
  }

  function handleInspectorTabChange(nextTab: InspectorTab) {
    setInspectorTab(nextTab)
    setInspectorWidthOverride('auto')
    if (nextTab === 'review') return
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)
    if (curTab && curTab.kind === 'window' && curTab.inspectorTab !== nextTab) {
      const nextTabs = curTabs.map(t => (t.id === curTab.id ? { ...t, inspectorTab: nextTab } : t))
      commitViewerTabs(nextTabs, curActiveId)
    }
  }

  function handleExitCtsOnly() {
    if (!ctsView.enabled) return
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)
    const isSavedCtsTab = Boolean(
      (curTab?.kind === 'checklist' && (curTab.checklistItemId?.startsWith('cts_') || ctsView.enabled))
      || (curTab?.kind === 'custom' && ctsView.enabled),
    )
    if (isSavedCtsTab) {
      handleEnterHardMacroTab()
      return
    }
    setCtsView(prev => (prev.enabled ? { ...prev, enabled: false } : prev))
    setInspectorWidthOverride('auto')
    if (curTab?.kind === 'window' && curTab.inspectorTab === 'cts') {
      const nextTabs = curTabs.map(t => (t.id === curTab.id ? { ...t, inspectorTab: 'layout' as InspectorTab } : t))
      commitViewerTabs(nextTabs, curTab.id)
      setInspectorTab('layout')
    }
  }

  function handleEnterHardMacroTab() {
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)
    setInspectorWidthOverride('auto')
    if (curTab && curTab.kind === 'window') {
      const nextTabs = curTabs.map(t => (t.id === curTab.id ? { ...t, inspectorTab: 'layout' as InspectorTab } : t))
      commitViewerTabs(nextTabs, curTab.id)
      setInspectorTab('layout')
      if (ctsView.enabled) setCtsView(prev => ({ ...prev, enabled: false }))
      return
    }
    const { tabs: flushedTabs } = flushActiveTabSnapshot(curTabs, curActiveId)
    const targetWin =
      flushedTabs.find(t => t.id === lastWindowTabIdRef.current && t.kind === 'window' && t.inspectorTab !== 'cts')
      || flushedTabs.find(t => t.kind === 'window' && t.inspectorTab !== 'cts')
      || flushedTabs.find(t => t.id === lastWindowTabIdRef.current && t.kind === 'window')
      || flushedTabs.find(t => t.kind === 'window')

    if (targetWin) {
      const nextTabs = flushedTabs.map(t => (t.id === targetWin.id ? { ...t, inspectorTab: 'layout' as InspectorTab } : t))
      commitViewerTabs(nextTabs, targetWin.id)
      activateWindowTab(targetWin, { overrideInspectorTab: 'layout', overrideCtsEnabled: false })
    } else {
      const newWin: ViewerTabRecord = {
        id: `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        kind: 'window',
        title: allocateNextWindowTitle(flushedTabs),
        viewState: buildDefaultHardMacroView(),
        inspectorTab: 'layout',
        ctsPanelTab: 'overview',
      }
      const nextTabs = [newWin, ...flushedTabs]
      commitViewerTabs(nextTabs, newWin.id)
      activateWindowTab(newWin, { overrideInspectorTab: 'layout', overrideCtsEnabled: false })
    }
  }

  function handleEnterCtsTab() {
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const curTab = curTabs.find(t => t.id === curActiveId)
    setInspectorWidthOverride('auto')

    if (curTab && curTab.kind === 'checklist' && curTab.checklistItemId) {
      const list = resolvedChecklistViews[curTab.checklistItemId] || []
      const curView = list.find(v => v.id === curTab.checklistViewId) || list[0]
      const isCtsChecklistItem = curTab.checklistItemId.startsWith('cts_') || Boolean(curView?.cts?.enabled) || ctsView.enabled
      if (isCtsChecklistItem) {
        setInspectorTab('cts')
        if (ctsPackStore && !ctsView.enabled) handleCtsViewChange({ ...ctsView, enabled: true })
        return
      }
    }
    if (curTab && curTab.kind === 'custom' && curTab.customViewId) {
      const curCustom = customViews.find(v => v.id === curTab.customViewId)
      if (curCustom?.cts?.enabled || ctsView.enabled) {
        setInspectorTab('cts')
        if (ctsPackStore && !ctsView.enabled) handleCtsViewChange({ ...ctsView, enabled: true })
        return
      }
    }
    if (curTab && curTab.kind === 'window') {
      const nextTabs = curTabs.map(t => (t.id === curTab.id ? { ...t, inspectorTab: 'cts' as InspectorTab } : t))
      commitViewerTabs(nextTabs, curTab.id)
      setInspectorTab('cts')
      if (ctsPackStore && !ctsView.enabled) handleCtsViewChange({ ...ctsView, enabled: true })
      return
    }

    const { tabs: flushedTabs } = flushActiveTabSnapshot(curTabs, curActiveId)
    const targetWin =
      flushedTabs.find(t => t.id === lastWindowTabIdRef.current && t.kind === 'window' && t.inspectorTab === 'cts')
      || flushedTabs.find(t => t.kind === 'window' && t.inspectorTab === 'cts')
      || flushedTabs.find(t => t.id === lastWindowTabIdRef.current && t.kind === 'window')
      || flushedTabs.find(t => t.kind === 'window')
    const enableCts = Boolean(ctsPackStore)

    if (targetWin) {
      const nextTabs = flushedTabs.map(t => (t.id === targetWin.id ? { ...t, inspectorTab: 'cts' as InspectorTab } : t))
      commitViewerTabs(nextTabs, targetWin.id)
      activateWindowTab(targetWin, { overrideInspectorTab: 'cts', overrideCtsEnabled: enableCts })
    } else {
      const newWin: ViewerTabRecord = {
        id: `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        kind: 'window',
        title: allocateNextWindowTitle(flushedTabs),
        viewState: buildDefaultHardMacroView(),
        inspectorTab: 'cts',
        ctsPanelTab: 'overview',
      }
      const nextTabs = [newWin, ...flushedTabs]
      commitViewerTabs(nextTabs, newWin.id)
      activateWindowTab(newWin, { overrideInspectorTab: 'cts', overrideCtsEnabled: enableCts })
    }
  }

  function handleToolChange(nextTool: CanvasTool) {
    if (nextTool === 'pin' && isCurrentTabWindow()) return
    setTool(nextTool)
    if (nextTool === 'sandbox' && ctsView.enabled) {
      handleExitCtsOnly()
    }
  }

  function openPublishDialog() {
    flushActiveViewToState()
    setPublishOpen(true)
  }

  function buildCurrentViewConfig(newId: string, caption: string, fallbackLayers?: ChecklistViewConfig['layers']): ChecklistViewConfig {
    const curCanvas = canvasHandleRef.current?.getViewState()
    const rules = extractGroupRulesFromLayers(moduleLayers, true)
    return {
      id: newId,
      caption,
      colorBy,
      layers: curCanvas ? { ...curCanvas.layers } : { ...(fallbackLayers || { cellOutline: true, density: false, halo: true, notches: true, labels: true, pins: true, pinLabels: false, datapaths: false, reviewPins: false, diffOverlay: false }) },
      densityMap: curCanvas?.densityMap ?? 'off',
      moduleLayers: moduleLayers.map(l => ({ ...l })),
      ...(rules.length ? { groupRules: rules } : {}),
      selectedModule,
      selectedInst,
      selectedBistGroup,
      highlightAhb: highlightAhbOnCanvas,
      zoom: curCanvas?.zoom ?? 1,
      panX: curCanvas?.panX ?? 0,
      panY: curCanvas?.panY ?? 0,
      cellOpacity: curCanvas?.cellOpacity ?? 1.0,
      cellBlurStrength: curCanvas?.cellBlurStrength ?? 1.0,
      cellLabelMode: curCanvas?.cellLabelMode ?? 'auto',
      groupPillOffsets: normalizeOffsetMap(curCanvas?.groupPillOffsets),
      groupFlowArcOffsets: normalizeOffsetMap(curCanvas?.groupFlowArcOffsets),
      cts: withCtsNames(ctsView),
    }
  }

  function suggestCustomViewCaption(nextIdx: number): string {
    const curCanvas = canvasHandleRef.current?.getViewState()
    const curZoom = Math.round((curCanvas?.zoom ?? 1) * 100)
    const zoomTag = curZoom !== 100 ? ` (${curZoom}%)` : ''
    if (ctsView.enabled) {
      const modeLabel: Record<typeof ctsView.colorBy, string> = {
        depth: 'CTS Clock Depth 분포',
        bound: 'CTS Bound 이탈 확인',
        latency: 'CTS Sink Latency 분포',
        skew: 'CTS Sink Skew 분포',
        slew: 'CTS Slew 분포',
        clock: 'CTS Clock Domain 분포',
      }
      const routeTag = ctsView.routeColorBy === 'metal' && (ctsView.showTrunkRoutes || ctsView.showLeafRoutes) ? ' · Metal 배선' : ''
      return `${modeLabel[ctsView.colorBy] || 'CTS Clock Tree'}${routeTag}${zoomTag}`
    }
    if (moduleLayers.length > 0) {
      const names = moduleLayers.slice(0, 2).map(l => l.path.split('/').pop() || l.path).join(', ')
      const extra = moduleLayers.length > 2 ? ` 외 ${moduleLayers.length - 2}` : ''
      return `Instance 배치 · ${names}${extra}${zoomTag}`
    }
    const activeDensity = normalizeDensityMapMode(curCanvas?.densityMap)
    if (activeDensity !== 'off') {
      return `${DENSITY_MAP_META[activeDensity].shortLabel}${zoomTag}`
    }
    if (highlightAhbOnCanvas) return `AHB Access Memory 배치${zoomTag}`
    if (colorBy === 'bist') return `Memory BIST Group 배치${zoomTag}`
    return `Floorplan 뷰 #${nextIdx}${zoomTag}`
  }

  function handleSelectChecklistView(
    itemId: string,
    viewId: string,
    itemNumber: number,
    itemTitle: string,
    opts?: { skipHardMacroSnapshot?: boolean; matchAnyItemTab?: boolean },
  ) {
    const { tabs: flushedTabs, checklistViews: flushedChk } = flushActiveTabSnapshot(
      viewerTabsRef.current,
      activeViewerTabIdRef.current,
      { skipWindowSnapshot: Boolean(opts?.skipHardMacroSnapshot) },
    )
    const hadSavedView = Boolean(flushedChk[itemId]?.length)
    const list = hadSavedView
      ? flushedChk[itemId]
      : (resolvedChecklistViews[itemId] || [buildDefaultViewForItem(itemId, itemTitle)])
    if (!hadSavedView) {
      setChecklistViews(prev => ({ ...prev, [itemId]: list }))
    }

    let existingTab = flushedTabs.find(t => t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === viewId)
    if (!existingTab && opts?.matchAnyItemTab) {
      existingTab = flushedTabs.find(t => t.kind === 'checklist' && t.checklistItemId === itemId)
    }
    const targetViewId = existingTab?.checklistViewId || viewId
    const target = list.find(v => v.id === targetViewId) || list[0]

    pendingCellPackDefaultRef.current = !hadSavedView && !cellPackStore && Boolean(detail?.cell_pack) && itemId === CMU_CHECKLIST_ITEM_ID
      ? { itemId, viewId: target.id, itemTitle }
      : null

    let nextTabs = flushedTabs
    let targetTabId: string
    if (existingTab) {
      targetTabId = existingTab.id
      if (existingTab.checklistViewId !== target.id) {
        nextTabs = flushedTabs.map(t => (t.id === existingTab!.id ? { ...t, checklistViewId: target.id } : t))
      }
    } else {
      targetTabId = `chk:${itemId}:${target.id}`
      const newTab: ViewerTabRecord = {
        id: targetTabId,
        kind: 'checklist',
        title: target.caption || itemTitle,
        checklistItemId: itemId,
        checklistViewId: target.id,
        inspectorTab: 'review',
        ctsPanelTab: 'overview',
      }
      let insertIdx = -1
      for (let i = flushedTabs.length - 1; i >= 0; i--) {
        if (flushedTabs[i].kind === 'checklist' && flushedTabs[i].checklistItemId === itemId) {
          insertIdx = i + 1
          break
        }
      }
      nextTabs = insertIdx >= 0
        ? [...flushedTabs.slice(0, insertIdx), newTab, ...flushedTabs.slice(insertIdx)]
        : [...flushedTabs, newTab]
    }

    commitViewerTabs(nextTabs, targetTabId)
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId: target.id, itemNumber, itemTitle })
    setInspectorTab('review')
    setInspectorWidthOverride('auto')
    const itemIdx = activeChecklistItems.findIndex(i => i.id === itemId)
    if (itemIdx >= 0) setWizardStep(itemIdx)
    applyViewConfigToViewer(target)
    const tabObj = nextTabs.find(t => t.id === targetTabId)
    setCtsPanelTab(tabObj?.ctsPanelTab || 'overview')
  }

  function handleAddChecklistView(itemId: string, itemNumber: number, itemTitle: string) {
    if (itemId === BIST_CHECKLIST_ITEM_ID) return
    const { tabs: flushedTabs, checklistViews: flushedChk } = flushActiveTabSnapshot(
      viewerTabsRef.current,
      activeViewerTabIdRef.current,
    )
    const existing = flushedChk[itemId]?.length
      ? flushedChk[itemId]
      : (resolvedChecklistViews[itemId] || [buildDefaultViewForItem(itemId, itemTitle)])
    const baseCaption = existing[0]?.caption?.replace(/\s*#\d+$/, '') || itemTitle
    const newId = `v-${Date.now().toString(36)}`
    const newView = buildCurrentViewConfig(newId, `${baseCaption} #${existing.length + 1}`, existing[existing.length - 1]?.layers)
    const nextList = [...existing, newView]
    setChecklistViews(prev => ({ ...prev, [itemId]: nextList }))

    const newTabId = `chk:${itemId}:${newId}`
    const newTab: ViewerTabRecord = {
      id: newTabId,
      kind: 'checklist',
      title: newView.caption,
      checklistItemId: itemId,
      checklistViewId: newId,
      inspectorTab: 'review',
      ctsPanelTab,
    }
    let insertIdx = -1
    for (let i = flushedTabs.length - 1; i >= 0; i--) {
      if (flushedTabs[i].kind === 'checklist' && flushedTabs[i].checklistItemId === itemId) {
        insertIdx = i + 1
        break
      }
    }
    const nextTabs = insertIdx >= 0
      ? [...flushedTabs.slice(0, insertIdx), newTab, ...flushedTabs.slice(insertIdx)]
      : [...flushedTabs, newTab]

    commitViewerTabs(nextTabs, newTabId)
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId: newId, itemNumber, itemTitle })
    setInspectorTab('review')
    const itemIdx = activeChecklistItems.findIndex(i => i.id === itemId)
    if (itemIdx >= 0) setWizardStep(itemIdx)
    setNotice(`'${itemTitle}' 항목에 Cell 뷰어 뷰 #${nextList.length}을 추가했습니다. 도면을 원하는 위치로 맞추면 자동 저장됩니다.`)
  }

  function handleRemoveChecklistView(itemId: string, viewId: string) {
    const existing = resolvedChecklistViews[itemId] || []
    if (existing.length <= 1) return
    const nextList = existing.filter(v => v.id !== viewId)
    setChecklistViews(prev => ({ ...prev, [itemId]: nextList }))

    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const removedIdx = curTabs.findIndex(t => t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === viewId)
    const wasActiveRemoved = removedIdx >= 0 && curTabs[removedIdx].id === curActiveId
    const remaining = curTabs.filter(t => !(t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === viewId))

    if (activeChecklistView?.itemId === itemId && activeChecklistView.viewId === viewId) {
      const fallback = nextList[0]
      const existingFallbackTab = remaining.find(t => t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === fallback.id)
      let nextTabs = remaining
      let nextActiveId: string
      if (existingFallbackTab) {
        nextActiveId = existingFallbackTab.id
      } else {
        nextActiveId = `chk:${itemId}:${fallback.id}`
        const fbTab: ViewerTabRecord = {
          id: nextActiveId,
          kind: 'checklist',
          title: fallback.caption || activeChecklistView.itemTitle,
          checklistItemId: itemId,
          checklistViewId: fallback.id,
          inspectorTab: 'review',
          ctsPanelTab: 'overview',
        }
        nextTabs = removedIdx >= 0
          ? [...remaining.slice(0, removedIdx), fbTab, ...remaining.slice(removedIdx)]
          : [...remaining, fbTab]
      }
      commitViewerTabs(nextTabs, nextActiveId)
      setActiveChecklistView(prev => prev ? { ...prev, viewId: fallback.id } : null)
      applyViewConfigToViewer(fallback)
    } else if (removedIdx >= 0 && !wasActiveRemoved) {
      commitViewerTabs(remaining, curActiveId)
    }
  }

  function handleUpdateChecklistViewCaption(itemId: string, viewId: string, caption: string) {
    const existing = resolvedChecklistViews[itemId] || []
    setChecklistViews(prev => ({
      ...prev,
      [itemId]: existing.map(v => v.id === viewId ? { ...v, caption } : v),
    }))
  }

  function handleResetChecklistView(itemId: string, viewId: string, itemNumber: number, itemTitle: string) {
    const existing = resolvedChecklistViews[itemId] || []
    const def = buildDefaultViewForItem(itemId, itemTitle, viewId)
    const nextList = existing.map(v => v.id === viewId ? def : v)
    setChecklistViews(prev => ({ ...prev, [itemId]: nextList }))
    const curTabs = viewerTabsRef.current
    const existingTab = curTabs.find(t => t.kind === 'checklist' && t.checklistItemId === itemId && t.checklistViewId === viewId)
    if (existingTab) {
      commitViewerTabs(curTabs, existingTab.id)
    } else {
      const tabId = `chk:${itemId}:${viewId}`
      commitViewerTabs([...curTabs, {
        id: tabId,
        kind: 'checklist',
        title: def.caption || itemTitle,
        checklistItemId: itemId,
        checklistViewId: viewId,
        inspectorTab: 'review',
        ctsPanelTab: 'overview',
      }], tabId)
    }
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId, itemNumber, itemTitle })
    setInspectorTab('review')
    const itemIdx = activeChecklistItems.findIndex(i => i.id === itemId)
    if (itemIdx >= 0) setWizardStep(itemIdx)
    applyViewConfigToViewer(def)
  }

  function handleAddCustomView(explicitCaption?: string): ChecklistViewConfig | null {
    if (customViews.length >= 16) return null
    const { tabs: flushedTabs, customViews: flushedCustom } = flushActiveTabSnapshot(
      viewerTabsRef.current,
      activeViewerTabIdRef.current,
    )
    const newId = `cv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    const caption = (explicitCaption || '').trim() || suggestCustomViewCaption(flushedCustom.length + 1)
    const newView = buildCurrentViewConfig(newId, caption)
    setCustomViews([...flushedCustom, newView])
    const newTabId = `custom:${newId}`
    const newTab: ViewerTabRecord = {
      id: newTabId,
      kind: 'custom',
      title: caption,
      customViewId: newId,
      inspectorTab: 'review',
      ctsPanelTab,
    }
    commitViewerTabs([...flushedTabs, newTab], newTabId)
    setActiveChecklistView(null)
    setActiveCustomViewId(newId)
    setInspectorTab('review')
    setInspectorWidthOverride('auto')
    setWizardStep('summary')
    setNotice(`Confluence Floorplan 추가 뷰 '${caption}'을 추가했습니다. 도면 변경은 자동 반영됩니다.`)
    return newView
  }

  function handleSelectCustomView(viewId: string) {
    const { tabs: flushedTabs, customViews: flushedCustom } = flushActiveTabSnapshot(
      viewerTabsRef.current,
      activeViewerTabIdRef.current,
    )
    const target = flushedCustom.find(v => v.id === viewId)
    if (!target) return
    const existingTab = flushedTabs.find(t => t.kind === 'custom' && t.customViewId === viewId)
    let nextTabs = flushedTabs
    let targetTabId: string
    if (existingTab) {
      targetTabId = existingTab.id
    } else {
      targetTabId = `custom:${target.id}`
      nextTabs = [...flushedTabs, {
        id: targetTabId,
        kind: 'custom',
        title: target.caption,
        customViewId: target.id,
        inspectorTab: 'review',
        ctsPanelTab: 'overview',
      }]
    }
    commitViewerTabs(nextTabs, targetTabId)
    setActiveChecklistView(null)
    setActiveCustomViewId(target.id)
    setInspectorTab('review')
    setInspectorWidthOverride('auto')
    setWizardStep('summary')
    applyViewConfigToViewer(target)
    const tabObj = nextTabs.find(t => t.id === targetTabId)
    setCtsPanelTab(tabObj?.ctsPanelTab || 'overview')
  }

  function handleRemoveCustomView(viewId: string) {
    const nextCustoms = customViews.filter(v => v.id !== viewId)
    setCustomViews(nextCustoms)
    const curTabs = viewerTabsRef.current
    const curActiveId = activeViewerTabIdRef.current
    const removedIdx = curTabs.findIndex(t => t.kind === 'custom' && t.customViewId === viewId)
    const remaining = curTabs.filter(t => !(t.kind === 'custom' && t.customViewId === viewId))
    if (activeCustomViewId === viewId || (removedIdx >= 0 && curTabs[removedIdx].id === curActiveId)) {
      setActiveCustomViewId(null)
      if (remaining.length === 0) {
        const freshWin: ViewerTabRecord = {
          ...createInitialWindowTab('layout'),
          viewState: buildDefaultHardMacroView(),
        }
        commitViewerTabs([freshWin], freshWin.id)
        activateWindowTab(freshWin)
      } else {
        const neighbor = remaining[Math.max(0, (removedIdx >= 0 ? removedIdx : 1) - 1)]
        commitViewerTabs(remaining, neighbor.id)
        activateViewerTabRecord(neighbor, remaining, checklistViews, nextCustoms)
      }
    } else if (removedIdx >= 0) {
      commitViewerTabs(remaining, curActiveId)
    }
  }

  function handleUpdateCustomViewCaption(viewId: string, caption: string) {
    setCustomViews(prev => prev.map(v => v.id === viewId ? { ...v, caption } : v))
  }

  // Live two-way sync: page-level Cell Viewer edits automatically update active checklist view or custom view
  useEffect(() => {
    if (suppressViewSyncRef.current) return
    const nextRules = extractGroupRulesFromLayers(moduleLayers, true)
    const nextCts = withCtsNames(ctsView)
    if (activeChecklistView) {
      const { itemId, viewId, itemTitle } = activeChecklistView
      setChecklistViews(prev => {
        const baseList = prev[itemId]?.length ? prev[itemId] : [buildDefaultViewForItem(itemId, itemTitle)]
        let changed = false
        const nextList = baseList.map(v => {
          if (v.id !== viewId) return v
          changed = true
          return {
            ...v,
            colorBy,
            highlightAhb: highlightAhbOnCanvas,
            moduleLayers: moduleLayers.map(l => ({ ...l })),
            groupRules: nextRules.length ? nextRules : (v.moduleLayers.length === 0 ? v.groupRules : undefined),
            selectedModule,
            selectedInst,
            selectedBistGroup,
            cts: nextCts,
          }
        })
        return changed ? { ...prev, [itemId]: nextList } : prev
      })
    } else if (activeCustomViewId) {
      setCustomViews(prev => prev.map(v => v.id === activeCustomViewId ? {
        ...v,
        colorBy,
        highlightAhb: highlightAhbOnCanvas,
        moduleLayers: moduleLayers.map(l => ({ ...l })),
        groupRules: nextRules.length ? nextRules : v.groupRules,
        selectedModule,
        selectedInst,
        selectedBistGroup,
        cts: nextCts,
      } : v))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sync live viewer edits into active view only
  }, [colorBy, highlightAhbOnCanvas, moduleLayers, selectedModule, selectedInst, selectedBistGroup, ctsView])

  const handleCanvasViewStateChange = useCallback((st: CanvasViewState) => {
    if (suppressViewSyncRef.current) return
    if (activeChecklistView) {
      const { itemId, viewId, itemTitle } = activeChecklistView
      setChecklistViews(prev => {
        const baseList = prev[itemId]?.length ? prev[itemId] : [buildDefaultViewForItem(itemId, itemTitle)]
        return {
          ...prev,
          [itemId]: baseList.map(v => v.id === viewId ? {
            ...v,
            layers: { ...st.layers },
            densityMap: st.densityMap ?? 'off',
            zoom: st.zoom,
            panX: st.panX,
            panY: st.panY,
            cellOpacity: st.cellOpacity,
            cellBlurStrength: st.cellBlurStrength,
            cellLabelMode: st.cellLabelMode,
            groupPillOffsets: normalizeOffsetMap(st.groupPillOffsets),
            groupFlowArcOffsets: normalizeOffsetMap(st.groupFlowArcOffsets),
          } : v),
        }
      })
    } else if (activeCustomViewId) {
      setCustomViews(prev => prev.map(v => v.id === activeCustomViewId ? {
        ...v,
        layers: { ...st.layers },
        densityMap: st.densityMap ?? 'off',
        zoom: st.zoom,
        panX: st.panX,
        panY: st.panY,
        cellOpacity: st.cellOpacity,
        cellBlurStrength: st.cellBlurStrength,
        cellLabelMode: st.cellLabelMode,
        groupPillOffsets: normalizeOffsetMap(st.groupPillOffsets),
        groupFlowArcOffsets: normalizeOffsetMap(st.groupFlowArcOffsets),
      } : v))
    }
  }, [activeChecklistView, activeCustomViewId, buildDefaultViewForItem])

  useEffect(() => {
    if (!publishOpen) {
      offscreenCaptureGenRef.current += 1
      offscreenHostRef.current?.setJob(null)
    }
  }, [publishOpen])

  useEffect(() => () => {
    offscreenCaptureGenRef.current += 1
    offscreenHostRef.current?.setJob(null)
  }, [detail?.scene])

  // Quietly auto-capture every custom Floorplan view + included checklist view on an isolated offscreen canvas
  const handleCaptureAllChecklistViews = useCallback(async (
    includedItemIds: Set<string>,
    onProgress?: (done: number, total: number, label: string) => void,
    customViewsOverride?: ChecklistViewConfig[],
    isCancelled?: () => boolean,
  ): Promise<CapturedCanvasSnapshot[]> => {
    const liveHandle = canvasHandleRef.current
    const host = offscreenHostRef.current
    if (!liveHandle || !host) return []

    const waitFrames = (n: number) => new Promise<void>(resolve => {
      let left = n
      const step = () => {
        left -= 1
        if (left <= 0) resolve()
        else requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })

    // Read current live viewer state (read-only; never mutates the visible canvas or page state)
    const prevCanvas = liveHandle.getViewState()
    const rawStageSize = liveHandle.getStageSize()
    const captureStageSize = {
      w: Math.max(640, Math.round(rawStageSize.w || 1000)),
      h: Math.max(400, Math.round(rawStageSize.h || 640)),
    }
    const liveRulers = liveHandle.getRulers()
    const prevPage = {
      colorBy,
      highlightAhbOnCanvas,
      moduleLayers: moduleLayers.map(l => ({ ...l })),
      selectedModule,
      selectedInst,
      selectedBistGroup,
      ctsView: { ...ctsView },
    }

    // Flush any pending (debounced) live edits into the active view before building capture jobs
    const mergeLiveIntoView = (cfg: ChecklistViewConfig): ChecklistViewConfig => ({
      ...cfg,
      colorBy: prevPage.colorBy,
      highlightAhb: prevPage.highlightAhbOnCanvas,
      moduleLayers: prevPage.moduleLayers.map(l => ({ ...l })),
      selectedModule: prevPage.selectedModule,
      selectedInst: prevPage.selectedInst,
      selectedBistGroup: prevPage.selectedBistGroup,
      cts: { ...prevPage.ctsView },
      layers: { ...prevCanvas.layers },
      densityMap: prevCanvas.densityMap ?? 'off',
      zoom: prevCanvas.zoom,
      panX: prevCanvas.panX,
      panY: prevCanvas.panY,
      cellOpacity: prevCanvas.cellOpacity,
      cellBlurStrength: prevCanvas.cellBlurStrength,
      cellLabelMode: prevCanvas.cellLabelMode,
      groupPillOffsets: normalizeOffsetMap(prevCanvas.groupPillOffsets),
      groupFlowArcOffsets: normalizeOffsetMap(prevCanvas.groupFlowArcOffsets),
    })

    const jobs: { itemId: string | null; viewIdx: number; cfg: ChecklistViewConfig }[] = []
    const activeCustoms = customViewsOverride ?? customViews
    activeCustoms.forEach((cfg, idx) => {
      const effectiveCfg = activeCustomViewId === cfg.id ? mergeLiveIntoView(cfg) : cfg
      if (jobs.length < 30) jobs.push({ itemId: null, viewIdx: idx, cfg: effectiveCfg })
    })
    for (const item of activeChecklistTpl) {
      if (!item.active || !includedItemIds.has(item.id)) continue
      const views = resolvedChecklistViews[item.id] || [buildDefaultViewForItem(item.id, item.title)]
      views.forEach((cfg, idx) => {
        const effectiveCfg = activeChecklistView?.itemId === item.id && activeChecklistView.viewId === cfg.id
          ? mergeLiveIntoView(cfg)
          : cfg
        if (jobs.length < 30) jobs.push({ itemId: item.id, viewIdx: idx, cfg: effectiveCfg })
      })
    }
    if (jobs.length === 0) return []

    const captured: CapturedCanvasSnapshot[] = []
    let firstCaptureError: Error | null = null
    const sessionGen = ++offscreenCaptureGenRef.current
    const aborted = () => offscreenCaptureGenRef.current !== sessionGen || Boolean(isCancelled?.())

    try {
      for (let i = 0; i < jobs.length; i++) {
        if (aborted()) break
        const { itemId, viewIdx, cfg } = jobs[i]
        onProgress?.(i, jobs.length, cfg.caption)
        host.setJob({
          stageSize: captureStageSize,
          rulers: liveRulers,
          colorBy: cfg.colorBy === 'bist' ? 'bist' : 'kind',
          highlightAhbOnCanvas: Boolean(cfg.highlightAhb),
          moduleLayers: cfg.moduleLayers || [],
          selectedModule: cfg.selectedModule || '',
          selectedInst: cfg.selectedInst || '',
          selectedBistGroup: cfg.selectedBistGroup || '',
          ctsView: cfg.cts ? { ...DEFAULT_CTS_VIEW_STATE, ...cfg.cts } : { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
          viewState: {
            layers: cfg.layers as Record<CanvasLayerKey, boolean>,
            densityMap: cfg.densityMap !== undefined ? normalizeDensityMapMode(cfg.densityMap) : (cfg.layers?.density ? 'cell_fc' : 'off'),
            zoom: cfg.zoom ?? 1,
            panX: cfg.panX ?? 0,
            panY: cfg.panY ?? 0,
            cellOpacity: cfg.cellOpacity ?? 1.0,
            cellBlurStrength: cfg.cellBlurStrength ?? 1.0,
            cellLabelMode: cfg.cellLabelMode ?? 'auto',
            groupPillOffsets: normalizeOffsetMap(cfg.groupPillOffsets),
            groupFlowArcOffsets: normalizeOffsetMap(cfg.groupFlowArcOffsets),
          },
        })

        // Wait for the offscreen canvas to mount & commit WebGL2 / SVG layers
        let mountTries = 0
        while (!host.getCanvasHandle() && mountTries++ < 12 && !aborted()) {
          await waitFrames(1)
        }
        if (aborted()) break
        await waitFrames(2)

        // If this view triggered cold remote cell-pack chunk/coverage fetches, wait briefly for them to decode
        if (cellPackStore?.hasPendingLoads) {
          const deadline = performance.now() + 1500
          while (cellPackStore.hasPendingLoads && performance.now() < deadline && !aborted()) {
            await waitFrames(1)
          }
          if (!aborted()) await waitFrames(2)
        }
        if (aborted()) break

        const offscreenHandle = host.getCanvasHandle()
        if (!offscreenHandle) continue

        const fname = itemId
          ? `fp_chk_${itemId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)}_${String(viewIdx + 1).padStart(2, '0')}.png`
          : `fp_view_${String(viewIdx + 1).padStart(2, '0')}.png`
        try {
          const snap = await offscreenHandle.capture({
            filename: fname,
            caption: cfg.caption,
            checklistItemId: itemId,
          })
          if (aborted()) break
          if (snap && snap.content_base64) captured.push(snap)
        } catch (err) {
          if (!firstCaptureError) {
            firstCaptureError = err instanceof Error ? err : new Error(String(err))
          }
        }
        onProgress?.(i + 1, jobs.length, cfg.caption)
      }
      if (!aborted() && jobs.length > 0 && captured.length === 0 && firstCaptureError) {
        throw firstCaptureError
      }
    } finally {
      if (offscreenCaptureGenRef.current === sessionGen) {
        host.setJob(null)
      }
    }
    return captured
  }, [
    activeChecklistTpl,
    activeChecklistView,
    activeCustomViewId,
    buildDefaultViewForItem,
    cellPackStore,
    checklistViews,
    colorBy,
    ctsView,
    customViews,
    highlightAhbOnCanvas,
    moduleLayers,
    resolvedChecklistViews,
    selectedBistGroup,
    selectedInst,
    selectedModule,
  ])

  // Prune any open checklist tabs whose item was deactivated from the checklist template
  useEffect(() => {
    if (!activeChecklistItems.length) return
    const validIds = new Set(activeChecklistItems.map(i => i.id))
    const curTabs = viewerTabsRef.current
    if (!curTabs.some(t => t.kind === 'checklist' && t.checklistItemId && !validIds.has(t.checklistItemId))) return
    const remaining = curTabs.filter(t => t.kind !== 'checklist' || !t.checklistItemId || validIds.has(t.checklistItemId))
    const curActiveId = activeViewerTabIdRef.current
    if (remaining.some(t => t.id === curActiveId)) {
      commitViewerTabs(remaining, curActiveId)
      return
    }
    if (remaining.length === 0) {
      const freshWin: ViewerTabRecord = {
        ...createInitialWindowTab('layout'),
        viewState: buildDefaultHardMacroView(),
      }
      commitViewerTabs([freshWin], freshWin.id)
      activateWindowTab(freshWin)
    } else {
      const fallback = remaining[0]
      commitViewerTabs(remaining, fallback.id)
      activateViewerTabRecord(fallback, remaining, checklistViews, customViews)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only reconcile when active template items change
  }, [activeChecklistItems])

  const viewerTabItems = useMemo<ViewerTabItem[]>(() => {
    const activeItemIndexById = new Map(activeChecklistItems.map((it, idx) => [it.id, idx]))
    return viewerTabs.map(t => {
      const isThisActive = t.id === activeViewerTabId
      if (t.kind === 'window') {
        const ctsOn = isThisActive ? ctsView.enabled : Boolean(t.viewState?.cts?.enabled)
        const modeHint = ctsOn ? ' · CTS' : t.inspectorTab === 'metrics' ? ' · Area/LVT' : ''
        return {
          id: t.id,
          kind: 'window',
          label: t.title,
          title: `${t.title}${modeHint} · 조회 전용`,
          ctsActive: ctsOn,
          closable: viewerTabs.length > 1,
          renameable: true,
        }
      }
      if (t.kind === 'checklist' && t.checklistItemId) {
        const itemIdx = activeItemIndexById.get(t.checklistItemId)
        const item = itemIdx !== undefined ? activeChecklistItems[itemIdx] : null
        const views = item ? (resolvedChecklistViews[item.id] || []) : []
        const vIdx = Math.max(0, views.findIndex(v => v.id === t.checklistViewId))
        const viewObj = views[vIdx] || views[0]
        const badge = itemIdx !== undefined ? `#${itemIdx + 1}` : '#'
        const label = viewObj?.caption || item?.title || t.title
        const subBadge = views.length > 1 ? `${vIdx + 1}/${views.length}` : undefined
        return {
          id: t.id,
          kind: 'checklist',
          badge,
          label,
          subBadge,
          title: `${badge} ${label}${subBadge ? ` (뷰 ${subBadge})` : ''} · 체크리스트 자동 반영`,
          closable: true,
          renameable: false,
        }
      }
      const cIdx = customViews.findIndex(v => v.id === t.customViewId)
      const cv = cIdx >= 0 ? customViews[cIdx] : null
      const badge = cIdx >= 0 ? `추가 ${cIdx + 1}` : '추가'
      const label = cv?.caption || t.title
      return {
        id: t.id,
        kind: 'custom',
        badge,
        label,
        title: `${badge} · ${label} · Confluence 자동 반영`,
        closable: true,
        renameable: false,
      }
    })
  }, [viewerTabs, activeViewerTabId, activeChecklistItems, resolvedChecklistViews, customViews, ctsView.enabled])

  const activeChecklistBanner = useMemo(() => {
    if (activeChecklistView) {
      const list = resolvedChecklistViews[activeChecklistView.itemId] || []
      const idx = Math.max(0, list.findIndex(v => v.id === activeChecklistView.viewId))
      const cur = list[idx]
      const liveItemIdx = activeChecklistItems.findIndex(i => i.id === activeChecklistView.itemId)
      const displayNum = liveItemIdx >= 0 ? liveItemIdx + 1 : activeChecklistView.itemNumber
      return {
        badgeLabel: `#${displayNum}`,
        itemTitle: activeChecklistView.itemTitle,
        viewIndex: idx,
        viewCount: list.length,
        viewCaption: cur?.caption || activeChecklistView.itemTitle,
      }
    }
    if (activeCustomViewId) {
      const idx = customViews.findIndex(v => v.id === activeCustomViewId)
      if (idx >= 0) {
        return {
          badgeLabel: `추가 뷰 ${idx + 1}`,
          itemTitle: 'Confluence Floorplan 추가 뷰',
          viewIndex: idx,
          viewCount: customViews.length,
          viewCaption: customViews[idx].caption || `Floorplan 뷰 #${idx + 1}`,
        }
      }
    }
    return null
  }, [activeChecklistView, activeChecklistItems, activeCustomViewId, customViews, resolvedChecklistViews])

  const isWindowTabActive = useMemo(() => {
    const activeTab = viewerTabs.find(t => t.id === activeViewerTabId)
    return activeTab ? activeTab.kind === 'window' : (!activeChecklistView && !activeCustomViewId)
  }, [viewerTabs, activeViewerTabId, activeChecklistView, activeCustomViewId])

  const openWindowTabCount = useMemo(
    () => viewerTabs.filter(t => t.kind === 'window').length,
    [viewerTabs],
  )

  const splitLayout = useMemo(() => computeSplitLayout(splitRoot), [splitRoot])
  const paneCount = splitLayout.leaves.length
  const isSplit = paneCount > 1
  const showTopPlannerWorkspace = Boolean(
    !isSplit &&
    project &&
    (areaProjectId || atlas.demo) &&
    (blankTopSpec !== null || (activeIsTop && topReviewMode === 'planner' && Boolean(detail?.scene))),
  )
  const paneOrderById = useMemo(
    () => new Map(splitLayout.leaves.map(l => [l.paneId, l.orderIndex + 1])),
    [splitLayout.leaves],
  )
  const focusedPaneIdRef = useRef(focusedPaneId)
  focusedPaneIdRef.current = focusedPaneId
  const splitRootRef = useRef(splitRoot)
  splitRootRef.current = splitRoot

  const isSecondaryFocused = isSplit && focusedPaneId !== PRIMARY_PANE_ID && focusedSecondaryBinding?.paneId === focusedPaneId
  const activeFocusedInspectorTab: InspectorTab = isSecondaryFocused ? focusedSecondaryBinding.inspectorTab : inspectorTab
  const activeFocusedCtsPanelTab: CtsPanelTab = isSecondaryFocused ? focusedSecondaryBinding.ctsPanelTab : ctsPanelTab
  const activeFocusedCtsPackStore = isSecondaryFocused ? focusedSecondaryBinding.ctsPackStore : ctsPackStore
  const isCtsPanelActive = activeFocusedInspectorTab === 'cts' && Boolean(activeFocusedCtsPackStore)
  const isAutoWideInspector = isCtsPanelActive && (activeFocusedCtsPanelTab === 'sinks' || activeFocusedCtsPanelTab === 'tree')

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(min-width: 2560px)')
    const onChange = () => setIsUltraWideViewport(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    if (!workspaceGridEl) return
    const sync = () => {
      const w = workspaceGridEl.clientWidth
      if (w > 0) setGridContainerWidth(prev => (prev === w ? prev : w))
    }
    sync()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', sync)
      return () => window.removeEventListener('resize', sync)
    }
    const ro = new ResizeObserver(sync)
    ro.observe(workspaceGridEl)
    return () => ro.disconnect()
  }, [workspaceGridEl])

  const computeMaxInspectorWidth = useCallback((containerWidth: number | null) => {
    const fallbackContainer = typeof window !== 'undefined' ? window.innerWidth - 104 : 1600
    const width = containerWidth && containerWidth > 0 ? containerWidth : fallbackContainer
    const available = Math.floor(width - INSPECTOR_RESIZER_TRACK_WIDTH - INSPECTOR_MIN_CANVAS_WIDTH)
    return Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, available))
  }, [])

  const maxInspectorWidth = computeMaxInspectorWidth(gridContainerWidth)
  const presetBaseWidth = isUltraWideViewport ? 540 : 430
  const presetWideWidth = isUltraWideViewport ? 660 : 540
  const autoWideActive = isCtsPanelActive && (
    inspectorWidthOverride === 'wide'
      ? true
      : inspectorWidthOverride === 'narrow'
        ? false
        : isAutoWideInspector
  )
  const autoTargetInspectorWidth = autoWideActive ? presetWideWidth : presetBaseWidth
  const desiredInspectorWidth = customInspectorWidth ?? autoTargetInspectorWidth
  const effectiveInspectorWidth = Math.round(
    Math.max(INSPECTOR_MIN_WIDTH, Math.min(maxInspectorWidth, desiredInspectorWidth)),
  )
  const isInspectorWide = customInspectorWidth !== null
    ? effectiveInspectorWidth > presetBaseWidth + 20
    : autoWideActive

  const stopInspectorResize = useCallback((cancel: boolean) => {
    const current = inspectorDragRef.current
    if (!current) return
    inspectorDragRef.current = null
    if (inspectorDragFrameRef.current) {
      cancelAnimationFrame(inspectorDragFrameRef.current)
      inspectorDragFrameRef.current = 0
    }
    document.documentElement.classList.remove('fp-inspector-pointer-resizing')
    setInspectorResizing(false)
    if (cancel) {
      setCustomInspectorWidth(current.previousCustomWidth)
    } else {
      setCustomInspectorWidth(current.nextWidth)
      writeStoredInspectorWidth(current.nextWidth)
    }
    if (current.target.hasPointerCapture(current.id)) {
      current.target.releasePointerCapture(current.id)
    }
  }, [])

  useEffect(() => () => stopInspectorResize(true), [stopInspectorResize])

  const handleInspectorResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || inspectorDragRef.current) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    event.currentTarget.focus({ preventScroll: true })
    inspectorDragRef.current = {
      id: event.pointerId,
      startX: event.clientX,
      startWidth: effectiveInspectorWidth,
      previousCustomWidth: customInspectorWidth,
      nextWidth: effectiveInspectorWidth,
      target: event.currentTarget,
    }
    document.documentElement.classList.add('fp-inspector-pointer-resizing')
    setInspectorResizing(true)
  }, [customInspectorWidth, effectiveInspectorWidth])

  const handleInspectorResizePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const current = inspectorDragRef.current
    if (!current || current.id !== event.pointerId) return
    const liveMax = computeMaxInspectorWidth(workspaceGridEl?.clientWidth ?? gridContainerWidth)
    const rawNext = current.startWidth + (current.startX - event.clientX)
    current.nextWidth = Math.round(Math.max(INSPECTOR_MIN_WIDTH, Math.min(liveMax, rawNext)))
    if (!inspectorDragFrameRef.current) {
      inspectorDragFrameRef.current = requestAnimationFrame(() => {
        inspectorDragFrameRef.current = 0
        if (inspectorDragRef.current) {
          setCustomInspectorWidth(inspectorDragRef.current.nextWidth)
        }
      })
    }
  }, [computeMaxInspectorWidth, gridContainerWidth, workspaceGridEl])

  const handleInspectorResizePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (inspectorDragRef.current?.id === event.pointerId) stopInspectorResize(false)
  }, [stopInspectorResize])

  const handleInspectorResizePointerCancel = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (inspectorDragRef.current?.id === event.pointerId) stopInspectorResize(true)
  }, [stopInspectorResize])

  const handleInspectorResizeLostCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (inspectorDragRef.current?.id === event.pointerId) stopInspectorResize(true)
  }, [stopInspectorResize])

  const handleInspectorResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && inspectorDragRef.current) {
      event.preventDefault()
      stopInspectorResize(true)
      return
    }
    const step = event.shiftKey ? 32 : 12
    const next = event.key === 'Home'
      ? INSPECTOR_MIN_WIDTH
      : event.key === 'End'
        ? maxInspectorWidth
        : event.key === 'ArrowLeft'
          ? effectiveInspectorWidth + step
          : event.key === 'ArrowRight'
            ? effectiveInspectorWidth - step
            : null
    if (next === null) return
    event.preventDefault()
    const clamped = Math.round(Math.max(INSPECTOR_MIN_WIDTH, Math.min(maxInspectorWidth, next)))
    setCustomInspectorWidth(clamped)
    writeStoredInspectorWidth(clamped)
  }, [effectiveInspectorWidth, maxInspectorWidth, stopInspectorResize])

  const handleInspectorResizeDoubleClick = useCallback(() => {
    setCustomInspectorWidth(null)
    writeStoredInspectorWidth(null)
    setInspectorWidthOverride('auto')
  }, [])

  const canWrite = Boolean(project?.can_write ?? true)
  const [vtSplitLlp, setVtSplitLlp] = useState<boolean>(false)
  const [blockTargetOverrides, setBlockTargetOverrides] = useState<Record<string, number | null>>({})
  const primaryProjectKey = workspace?.project_id || areaProjectId || project?.id || 'demo'
  const primaryTargetOverrideKey = selectedBlockId ? `${primaryProjectKey}::${selectedBlockId}` : ''
  const primaryTargetLvtPct: number | null =
    primaryTargetOverrideKey && Object.prototype.hasOwnProperty.call(blockTargetOverrides, primaryTargetOverrideKey)
      ? (blockTargetOverrides[primaryTargetOverrideKey] ?? null)
      : (workspace?.block_settings?.[selectedBlockId]?.target_lvt_pct ?? null)

  const handleSaveBlockTargetLvt = useCallback(async (targetProjId: string, targetBlkId: string, nextVal: number | null) => {
    if (!targetProjId || !targetBlkId) return
    const saved = await floorplanRequest<{ block_id: string; target_lvt_pct: number | null }>(
      auth.request,
      atlas.demo,
      atlas.catalog,
      `/projects/${encodeURIComponent(targetProjId)}/block-settings`,
      { block_id: targetBlkId, target_lvt_pct: nextVal },
    )
    const normalized = saved?.target_lvt_pct ?? null
    const key = `${targetProjId}::${targetBlkId}`
    setBlockTargetOverrides(prev => ({ ...prev, [key]: normalized }))
    setWorkspace(prev => (
      prev && prev.project_id === targetProjId
        ? {
            ...prev,
            block_settings: {
              ...(prev.block_settings || {}),
              [targetBlkId]: { target_lvt_pct: normalized },
            },
          }
        : prev
    ))
  }, [auth.request, atlas.demo, atlas.catalog])

  const handleSavePrimaryTargetLvt = useCallback(async (nextVal: number | null) => {
    if (!selectedBlockId || !canWrite) return
    await handleSaveBlockTargetLvt(primaryProjectKey, selectedBlockId, nextVal)
  }, [canWrite, handleSaveBlockTargetLvt, primaryProjectKey, selectedBlockId])

  const ahbHighlightInsts = useMemo(
    () => (highlightAhbOnCanvas ? new Set(ahbSramList.map(e => e.inst_name).filter(Boolean)) : undefined),
    [highlightAhbOnCanvas, ahbSramList],
  )

  const boundEffectiveMacros = useMemo(
    () => (detail?.scene ? evaluateSandboxState(detail.scene, overrides).effectiveMacros : []),
    [detail?.scene, overrides],
  )

  const boundAnalyses = useMemo(() => {
    const map = new Map<string, BoundContainmentSummary>()
    if (!detail?.scene || !userBounds.length) return map
    // touch boundCovRev so decoded coverage rasters trigger exact recalculation
    void boundCovRev
    for (const ub of userBounds) {
      map.set(
        ub.id,
        evaluateBoundContainment(ub, {
          scene: detail.scene,
          cellPackStore,
          effectiveMacros: boundEffectiveMacros,
        }),
      )
    }
    return map
  }, [detail?.scene, userBounds, cellPackStore, boundEffectiveMacros, boundCovRev])

  useEffect(() => {
    if (!cellPackStore || !boundAnalyses.size) return
    const missing = new Set<number>()
    for (const an of boundAnalyses.values()) {
      for (const nid of an.needsCoverageNodeIds) missing.add(nid)
    }
    if (!missing.size) return
    cellPackStore.ensureCoverage(Array.from(missing), () => setBoundCovRev(n => n + 1))
  }, [cellPackStore, boundAnalyses])

  const userBoundsSummary = useMemo<ConfluenceUserBoundSummary[]>(
    () =>
      userBounds.map(ub => {
        const an = boundAnalyses.get(ub.id)
        return {
          id: ub.id,
          name: ub.name,
          inside_pct: an ? an.insidePct : null,
          total_cells: an ? an.totalCells : 0,
          outside_cells: an ? an.estimatedOutsideCells : 0,
          outside_macros: an ? an.outsideMacros : [],
        }
      }),
    [userBounds, boundAnalyses],
  )

  const handleEnsureBoundsLayerOn = useCallback(() => {
    const h = canvasHandleRef.current
    if (!h) return
    const cur = h.getViewState()
    if (!cur.layers.bounds) {
      h.applyViewState({ layers: { ...cur.layers, bounds: true } })
    }
  }, [])

  const handleFocusUserBound = useCallback((bound: UserFloorplanBound) => {
    const h = canvasHandleRef.current
    if (!h) return
    const [bx0, by0, bx1, by1] = boundBbox(bound)
    const cx = (bx0 + bx1) * 0.5
    const cy = (by0 + by1) * 0.5
    const curZoom = h.getViewState().zoom
    h.focusPoint(cx, cy, Math.max(1.15, curZoom))
  }, [])

  const handleBoundDrawModeChange = useCallback((active: boolean) => {
    setBoundDrawMode(active)
    if (active) {
      setTool('inspect')
      handleEnsureBoundsLayerOn()
    }
  }, [handleEnsureBoundsLayerOn])

  const handleFinishDrawBound = useCallback((bbox: [number, number, number, number]) => {
    setBoundDrawMode(false)
    const [bx0, by0, bx1, by1] = bbox
    const existingNames = new Set(userBounds.map(b => b.name))
    const cmuTargets = detail?.scene
      ? detectTopCmuTargets({
          treeRoots: cellPackStore?.treeRoots,
          hierSeparator: cellPackStore?.index.hier_separator,
          scene: detail.scene,
          blockName: selectedBlock?.name,
          designName: cellPackStore?.index.design_name || detail.scene.design_name,
        })
      : []
    const primaryCmu = cmuTargets[0]
    const baseRoot = primaryCmu
      ? (primaryCmu.groupName || primaryCmu.path).split('/')[0].replace(/[^A-Za-z0-9_]/g, '_')
      : 'CMU'
    let idx = 1
    let name = `BND_${baseRoot || 'CMU'}`
    while (existingNames.has(name)) {
      idx++
      name = `BND_${baseRoot || 'CMU'}_${idx}`
    }
    const memberPatterns = primaryCmu
      ? [primaryCmu.isMacro ? primaryCmu.path : `${primaryCmu.groupName || primaryCmu.path}/*`]
      : []
    const points = rectToPolygon(bx0, by0, bx1, by1)
    const color = pickUserBoundColor(userBounds.map(b => b.color || '').filter(Boolean), userBounds.length)
    const newBound: UserFloorplanBound = {
      id: `ubnd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      source_tool: boundPreferredTool,
      bound_type: 'fence',
      points,
      member_patterns: memberPatterns,
      command: formatBoundCommand({
        name,
        source_tool: boundPreferredTool,
        bound_type: 'fence',
        points,
        member_patterns: memberPatterns,
      }),
      color,
      visible: true,
      note: '',
    }
    setUserBounds(prev => [...prev, newBound])
    setSelectedUserBoundId(newBound.id)
    handleEnsureBoundsLayerOn()
  }, [userBounds, detail?.scene, cellPackStore, selectedBlock?.name, boundPreferredTool, handleEnsureBoundsLayerOn])

  const handleUpdateUserBoundGeometry = useCallback((
    id: string,
    nextPoints: [number, number][],
    nextExtraPolygons?: [number, number][][],
  ) => {
    setUserBounds(prev =>
      prev.map(b => {
        if (b.id !== id) return b
        const updated: UserFloorplanBound = {
          ...b,
          points: nextPoints,
          ...(nextExtraPolygons?.length ? { extra_polygons: nextExtraPolygons } : { extra_polygons: undefined }),
        }
        return {
          ...updated,
          command: syncBoundCommandGeometry(updated),
        }
      }),
    )
  }, [])

  const handleHighlightBoundTargets = useCallback((nodePaths: string[], _boundName: string, color?: string) => {
    if (!nodePaths.length) return
    pendingCellPackDefaultRef.current = null
    setModuleLayers(prev => {
      const existing = new Set(prev.map(l => l.path))
      const added: ModuleLayer[] = []
      let ci = prev.length
      for (const p of nodePaths) {
        if (existing.has(p)) continue
        existing.add(p)
        added.push({
          path: p,
          color: color || MODULE_PALETTE[ci % MODULE_PALETTE.length],
        })
        ci++
      }
      return added.length ? [...prev, ...added] : prev
    })
    setSelectedModule(nodePaths[0])
  }, [])

  const catalogLoading = Boolean(atlas.loading && !atlas.catalog)
  const workspacePending = loading || Boolean(project && (areaProjectId || atlas.demo) && !workspace && !error)
  const detailPending = detailLoading || Boolean(selectedFpId && !error && (!detail || detail.fp_version.id !== selectedFpId))
  const cellBusy = cellPackLoading || cellPackStreaming || Boolean(cellPackStore?.hasPendingLoads)
  const ctsBusy = ctsPackLoading
  const viewTransitionBusy = Boolean(viewTransitionLabel)
  const isDbLoading = catalogLoading || workspacePending || detailPending || savingReview || cellBusy || ctsBusy || viewTransitionBusy
  const isStageBlockingLoading = Boolean(detail && detail.scene) && (detailPending || (loading && !selectedFpId))
  const isStageBackgroundLoading = Boolean(detail && detail.scene) && !isStageBlockingLoading && (savingReview || cellBusy || ctsBusy || viewTransitionBusy)
  const dbLoadingLabel = catalogLoading
    ? '카탈로그 불러오는 중…'
    : detailPending
      ? 'Floorplan DB 불러오는 중…'
      : workspacePending
        ? 'Floorplan 목록 불러오는 중…'
        : savingReview
          ? '리뷰 저장 중…'
          : cellBusy && ctsBusy
            ? 'DB 로딩 중 (Std-Cell · CTS)…'
            : cellBusy
              ? 'Std-Cell DB 불러오는 중…'
              : ctsBusy
                ? 'CTS DB 불러오는 중…'
                : viewTransitionLabel

  useLayoutEffect(() => {
    if (!isDbLoading) return
    document.documentElement.classList.add('fp-db-loading')
    return () => {
      document.documentElement.classList.remove('fp-db-loading')
    }
  }, [isDbLoading])

  const versionGroups = useMemo(
    () => groupVersionsByCatalog(workspace?.versions || []),
    [workspace?.versions],
  )
  const activeVersionGroup = useMemo(
    () => versionGroups.find(g => g.items.some(v => v.id === selectedFpId)) || versionGroups[0] || null,
    [versionGroups, selectedFpId],
  )
  const activeVersionRow = useMemo(
    () => (workspace?.versions || []).find(v => v.id === selectedFpId) || detail?.fp_version || null,
    [workspace?.versions, selectedFpId, detail?.fp_version],
  )
  const activeStep: DesignStep | null = useMemo(
    () => resolveVersionStage(activeVersionRow),
    [activeVersionRow],
  )
  const activeStageSpec = useMemo(
    () => (activeStep ? getStageSpec(activeVersionRow?.eco_num || activeStep) : null),
    [activeStep, activeVersionRow?.eco_num],
  )

  const compareOptions = useMemo(() => {
    const all = (workspace?.versions || []).filter(v => v.id !== selectedFpId)
    const sameGroupIds = new Set(
      activeVersionGroup && !activeVersionGroup.isLegacy
        ? activeVersionGroup.items.map(v => v.id)
        : [],
    )
    const sameVersion: typeof all = []
    const otherVersions: typeof all = []
    for (const v of all) {
      if (sameGroupIds.has(v.id)) sameVersion.push(v)
      else otherVersions.push(v)
    }
    return { sameVersion, otherVersions }
  }, [workspace?.versions, selectedFpId, activeVersionGroup])

  const compareKpiDelta = useMemo(() => {
    const curKpi = detail?.fp_version?.step_kpi
    const cmpKpi = detail?.compare_fp_version?.step_kpi
    if (!detail?.compare_fp_version || !curKpi || !cmpKpi) return null
    const cellDiff = curKpi.std_cell_count != null && cmpKpi.std_cell_count != null
      ? curKpi.std_cell_count - cmpKpi.std_cell_count
      : null
    const cellPct = cellDiff != null && cmpKpi.std_cell_count && cmpKpi.std_cell_count > 0
      ? Math.round((cellDiff / cmpKpi.std_cell_count) * 1000) / 10
      : null
    const peakDiff = curKpi.density_peak_pct != null && cmpKpi.density_peak_pct != null
      ? Math.round((curKpi.density_peak_pct - cmpKpi.density_peak_pct) * 10) / 10
      : null
    const skewDiff = curKpi.cts_worst_skew_ps != null && cmpKpi.cts_worst_skew_ps != null
      ? Math.round((curKpi.cts_worst_skew_ps - cmpKpi.cts_worst_skew_ps) * 10) / 10
      : null
    const cmpStage = resolveVersionStage(detail.compare_fp_version)
    const cmpLabel = cmpStage
      ? getStageSpec(detail.compare_fp_version.eco_num || cmpStage).label
      : detail.compare_fp_version.fp_ver
    if (cellDiff === null && peakDiff === null && skewDiff === null) return null
    return { cmpLabel, cellDiff, cellPct, peakDiff, skewDiff }
  }, [detail?.fp_version?.step_kpi, detail?.compare_fp_version])

  const syncUrlStep = useCallback((nextStep: DesignStep | null) => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    url.searchParams.delete('step')
    if (nextStep) url.searchParams.set('eco', nextStep)
    else url.searchParams.delete('eco')
    window.history.replaceState(null, '', url.pathname + url.search)
  }, [])

  const selectSnapshot = useCallback((nextId: string, nextStep: DesignStep | null, nativeVerId?: string | null) => {
    setSelectedFpId(nextId)
    setSelectedUploadId('')
    initialUrlStepRef.current = nextStep
    syncUrlStep(nextStep)
    if (nativeVerId && project && selectedBlock && atlas.scope.versionId !== nativeVerId) {
      void atlas.selectScope({ projectId: project.id, blockId: selectedBlock.id, versionId: nativeVerId })
    }
  }, [atlas, project, selectedBlock, syncUrlStep])

  const [isFullscreen, setIsFullscreen] = useState(false)
  const [floatingNavCollapsed, setFloatingNavCollapsed] = useState(false)
  const [floatingNavRightSpan, setFloatingNavRightSpan] = useState(0)
  const [floatingNavInteracting, setFloatingNavInteracting] = useState(false)
  const [floatingZOrder, setFloatingZOrder] = useState<readonly ('cts' | 'pt' | 'mod' | 'nav' | 'ai')[]>(['cts', 'pt', 'mod', 'nav', 'ai'])
  const [aiCommandCollapsed, setAiCommandCollapsed] = useState(true)
  const [aiFocusSignal, setAiFocusSignal] = useState(0)
  const [aiInteracting, setAiInteracting] = useState(false)
  const [aiStageBounds, setAiStageBounds] = useState({ w: 1000, h: 680, topInset: 85, bottomInset: 32 })
  const workspaceGridRef = useRef<HTMLDivElement>(null)
  const [fullscreenBounds, setFullscreenBounds] = useState({ w: 1280, h: 800, topInset: 85, bottomInset: 32 })

  const bringFloatingPanelToFront = useCallback((panel: 'cts' | 'pt' | 'mod' | 'nav' | 'ai') => {
    setFloatingZOrder(prev => (prev[prev.length - 1] === panel ? prev : [...prev.filter(p => p !== panel), panel]))
  }, [])

  const handleToggleAiCommandBar = useCallback(() => {
    setAiCommandCollapsed(prev => {
      const next = !prev
      if (!next) {
        bringFloatingPanelToFront('ai')
        setAiFocusSignal(s => s + 1)
      }
      return next
    })
  }, [bringFloatingPanelToFront])

  const handleOpenAndFocusAiCommandBar = useCallback(() => {
    setAiCommandCollapsed(false)
    bringFloatingPanelToFront('ai')
    setAiFocusSignal(s => s + 1)
  }, [bringFloatingPanelToFront])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        if (!detail?.scene || showTopPlannerWorkspace) return
        e.preventDefault()
        handleOpenAndFocusAiCommandBar()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [detail?.scene, showTopPlannerWorkspace, handleOpenAndFocusAiCommandBar])

  const handleToggleFullscreen = useCallback(() => {
    setIsFullscreen(v => {
      const next = !v
      if (next) bringFloatingPanelToFront('nav')
      return next
    })
  }, [bringFloatingPanelToFront])

  const handleToggleFloatingNav = useCallback(() => {
    setFloatingNavCollapsed(v => {
      const next = !v
      if (!next) bringFloatingPanelToFront('nav')
      return next
    })
  }, [bringFloatingPanelToFront])

  useLayoutEffect(() => {
    if (!isFullscreen) return
    document.documentElement.classList.add('fp-fullscreen-open')
    return () => {
      document.documentElement.classList.remove('fp-fullscreen-open')
    }
  }, [isFullscreen])

  useEffect(() => {
    if (isFullscreen && (!detail || !detail.scene)) {
      setIsFullscreen(false)
    }
  }, [isFullscreen, detail])

  useLayoutEffect(() => {
    if (!isFullscreen) {
      setFloatingNavRightSpan(0)
      setFloatingNavInteracting(false)
      return
    }
    const ws = workspaceGridRef.current
    if (!ws) return
    const sync = () => {
      const wsRect = ws.getBoundingClientRect()
      const w = Math.max(1, Math.round(wsRect.width))
      const h = Math.max(1, Math.round(wsRect.height))
      let topInset = isSplit ? 42 : 85
      let bottomInset = isSplit ? 0 : 32
      if (isSplit) {
        // In split mode, span all panes inside fp-split-host (below fp-split-bar)
        // instead of clamping to only the first pane's .fp-svg-stage.
        const hostEl = splitHostRef.current
        if (hostEl) {
          const hostRect = hostEl.getBoundingClientRect()
          if (hostRect.height > 0) {
            topInset = Math.max(0, Math.round(hostRect.top - wsRect.top))
            bottomInset = Math.max(0, Math.round(wsRect.bottom - hostRect.bottom))
          }
        }
      } else {
        const stageEl = ws.querySelector<HTMLElement>('.fp-svg-stage')
        if (stageEl) {
          const stRect = stageEl.getBoundingClientRect()
          if (stRect.height > 0) {
            topInset = Math.max(0, Math.round(stRect.top - wsRect.top))
            bottomInset = Math.max(0, Math.round(wsRect.bottom - stRect.bottom))
          }
        }
      }
      setFullscreenBounds(prev => (
        prev.w === w && prev.h === h && prev.topInset === topInset && prev.bottomInset === bottomInset
          ? prev
          : { w, h, topInset, bottomInset }
      ))
    }
    sync()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    ro?.observe(ws)
    const boundEl = isSplit ? splitHostRef.current : ws.querySelector<HTMLElement>('.fp-svg-stage')
    if (boundEl) ro?.observe(boundEl)
    window.addEventListener('resize', sync)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [isFullscreen, isSplit, detail?.scene])

  useLayoutEffect(() => {
    const host = splitWorkspaceRef.current
    if (!host) return
    const sync = () => {
      const hostRect = host.getBoundingClientRect()
      const w = Math.max(1, Math.round(hostRect.width))
      const h = Math.max(1, Math.round(hostRect.height))
      let topInset = isSplit ? 42 : 85
      let bottomInset = isSplit ? 0 : 32
      if (isSplit) {
        const inner = splitHostRef.current
        if (inner) {
          const ir = inner.getBoundingClientRect()
          if (ir.height > 0) {
            topInset = Math.max(0, Math.round(ir.top - hostRect.top))
            bottomInset = Math.max(0, Math.round(hostRect.bottom - ir.bottom))
          }
        }
      } else {
        const stageEl = host.querySelector<HTMLElement>('.fp-svg-stage')
        if (stageEl) {
          const stRect = stageEl.getBoundingClientRect()
          if (stRect.height > 0) {
            topInset = Math.max(0, Math.round(stRect.top - hostRect.top))
            bottomInset = Math.max(0, Math.round(hostRect.bottom - stRect.bottom))
          }
        }
      }
      setAiStageBounds(prev => (
        prev.w === w && prev.h === h && prev.topInset === topInset && prev.bottomInset === bottomInset
          ? prev
          : { w, h, topInset, bottomInset }
      ))
    }
    sync()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    ro?.observe(host)
    const innerBound = isSplit ? splitHostRef.current : host.querySelector<HTMLElement>('.fp-svg-stage')
    if (innerBound) ro?.observe(innerBound)
    window.addEventListener('resize', sync)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [isFullscreen, isSplit, detail?.scene, effectiveInspectorWidth])

  const primaryContextText = useMemo(() => {
    const parts: string[] = []
    if (project?.name) parts.push(project.name)
    if (selectedBlock?.name && selectedBlock.name.trim() !== project?.name?.trim()) {
      parts.push(selectedBlock.name)
    } else if (selectedBlock?.name) {
      parts.push(`${selectedBlock.name} (TOP)`)
    }
    if (activeStageSpec) parts.push(activeStageSpec.label)
    else if (detail?.fp_version?.fp_ver) parts.push(detail.fp_version.fp_ver)
    return parts.join(' · ')
  }, [project?.name, selectedBlock?.name, activeStageSpec, detail?.fp_version?.fp_ver])

  useLayoutEffect(() => {
    if (!isSplit || isFullscreen) return
    const measure = () => {
      const el = splitWorkspaceRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const topDoc = rect.top + window.scrollY
      const nextH = Math.max(580, Math.round(window.innerHeight - topDoc - 24))
      setSplitWorkspaceHeight(prev => (prev === nextH ? prev : nextH))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [isSplit, isFullscreen, detail?.scene, showStepProgression])

  const handleRegisterSecondaryController = useCallback((paneId: string, ctrl: SecondaryPaneController | null) => {
    if (ctrl) secondaryControllersRef.current.set(paneId, ctrl)
    else secondaryControllersRef.current.delete(paneId)
  }, [])

  const handleSecondaryInspectorBinding = useCallback((paneId: string, binding: SplitPaneInspectorBinding | null) => {
    if (!binding) {
      setFocusedSecondaryBinding(prev => (prev?.paneId === paneId ? null : prev))
      return
    }
    if (focusedPaneIdRef.current === paneId) {
      setFocusedSecondaryBinding(binding)
    }
  }, [])

  const focusPane = useCallback((paneId: string) => {
    setFocusedPaneId(prev => {
      if (prev === paneId) return prev
      if (paneId === PRIMARY_PANE_ID) setFocusedSecondaryBinding(null)
      return paneId
    })
  }, [])

  const broadcastCameraFromPane = useCallback((sourcePaneId: string, cam: CanvasCameraSnapshot) => {
    const allIds = listPaneIds(splitRootRef.current)
    for (const otherId of allIds) {
      if (otherId === sourcePaneId) continue
      if (otherId === PRIMARY_PANE_ID) {
        const handle = canvasHandleRef.current
        const sc = detail?.scene
        if (!handle || !sc) continue
        const [x0, y0, x1, y1] = sc.die_bbox
        const dw = Math.max(x1 - x0, 10)
        const dh = Math.max(y1 - y0, 10)
        const sameDie = Math.abs(cam.dieW - dw) / Math.max(1, cam.dieW) <= 0.05
          && Math.abs(cam.dieH - dh) / Math.max(1, cam.dieH) <= 0.05
        handle.setCamera({
          zoom: cam.zoom,
          panX: sameDie ? cam.panX : (cam.panX / Math.max(1, cam.dieW)) * dw,
          panY: sameDie ? cam.panY : (cam.panY / Math.max(1, cam.dieH)) * dh,
        })
      } else {
        const ctrl = secondaryControllersRef.current.get(otherId)
        const handle = ctrl?.getCanvasHandle()
        if (!ctrl || !handle) continue
        const { dieW, dieH } = ctrl.getSummary()
        const sameDie = Math.abs(cam.dieW - dieW) / Math.max(1, cam.dieW) <= 0.05
          && Math.abs(cam.dieH - dieH) / Math.max(1, cam.dieH) <= 0.05
        handle.setCamera({
          zoom: cam.zoom,
          panX: sameDie ? cam.panX : (cam.panX / Math.max(1, cam.dieW)) * dieW,
          panY: sameDie ? cam.panY : (cam.panY / Math.max(1, cam.dieH)) * dieH,
        })
      }
    }
  }, [detail?.scene])

  const handlePaneCameraChange = useCallback((sourcePaneId: string, cam: CanvasCameraSnapshot) => {
    if (!cameraSyncRef.current) return
    broadcastCameraFromPane(sourcePaneId, cam)
  }, [broadcastCameraFromPane])

  const handleToggleCameraSync = useCallback(() => {
    setCameraSync(prev => {
      const next = !prev
      if (next) {
        const srcId = focusedPaneIdRef.current
        if (srcId === PRIMARY_PANE_ID) {
          const vs = canvasHandleRef.current?.getViewState()
          const sc = detail?.scene
          if (vs && sc) {
            const [x0, y0, x1, y1] = sc.die_bbox
            broadcastCameraFromPane(srcId, {
              zoom: vs.zoom,
              panX: vs.panX,
              panY: vs.panY,
              dieW: Math.max(x1 - x0, 10),
              dieH: Math.max(y1 - y0, 10),
            })
          }
        } else {
          const ctrl = secondaryControllersRef.current.get(srcId)
          const vs = ctrl?.getCanvasHandle()?.getViewState()
          if (ctrl && vs) {
            const { dieW, dieH } = ctrl.getSummary()
            broadcastCameraFromPane(srcId, {
              zoom: vs.zoom,
              panX: vs.panX,
              panY: vs.panY,
              dieW,
              dieH,
            })
          }
        }
      }
      return next
    })
  }, [broadcastCameraFromPane, detail?.scene])

  const handleFitPane = useCallback((paneId: string) => {
    if (paneId === PRIMARY_PANE_ID) {
      canvasHandleRef.current?.setCamera({ zoom: 1, panX: 0, panY: 0 })
    } else {
      secondaryControllersRef.current.get(paneId)?.getCanvasHandle()?.setCamera({ zoom: 1, panX: 0, panY: 0 })
    }
  }, [])

  const handleFitAllPanes = useCallback(() => {
    canvasHandleRef.current?.setCamera({ zoom: 1, panX: 0, panY: 0 })
    for (const ctrl of secondaryControllersRef.current.values()) {
      ctrl.getCanvasHandle()?.setCamera({ zoom: 1, panX: 0, panY: 0 })
    }
  }, [])

  const handleSplitPane = useCallback((sourcePaneId: string, axis: SplitAxis, targetFpId?: string) => {
    const curRoot = splitRootRef.current
    if (countPanes(curRoot) >= MAX_SPLIT_PANES) return
    const fallbackSrc: PaneDbSource = {
      projectId,
      blockId: selectedBlockId,
      fpId: selectedFpId,
    }
    const baseDb: PaneDbSource = sourcePaneId === PRIMARY_PANE_ID
      ? fallbackSrc
      : (secondaryControllersRef.current.get(sourcePaneId)?.getSource() || secondaryPaneConfigs[sourcePaneId] || fallbackSrc)
    const sourceDb: PaneDbSource = targetFpId ? { ...baseDb, fpId: targetFpId } : baseDb
    const newPaneId = allocateNextPaneId(curRoot)
    setSecondaryPaneConfigs(prev => ({ ...prev, [newPaneId]: sourceDb }))
    setSplitRoot(prev => splitLeaf(prev, sourcePaneId, newPaneId, axis))
    setFocusedPaneId(newPaneId)
  }, [projectId, selectedBlockId, selectedFpId, secondaryPaneConfigs])

  // Apply queued initial view (densityMap / CTS / colorBy) on Primary pane right after DB detail loads
  useEffect(() => {
    const pending = pendingPrimaryViewRef.current
    if (!pending || !detail?.scene || !canvasHandleRef.current) return
    if (pending.fpId && detail.fp_version.id !== pending.fpId) return
    const v = pending.view
    if (v.densityMap === 'routing_density' && detail.routing_pack && !routingPackStore) return
    if (v.ctsEnabled && detail.cts_pack && !ctsPackStore) return

    pendingPrimaryViewRef.current = null
    if (v.colorBy) setColorBy(v.colorBy)
    if (v.ctsEnabled && ctsPackStore) {
      setActiveDensityMap('off')
      canvasHandleRef.current.applyViewState({ densityMap: 'off' })
      handleCtsViewChange({
        ...ctsView,
        enabled: true,
        ...(v.ctsColorBy ? { colorBy: v.ctsColorBy } : {}),
      })
    } else if (v.densityMap !== undefined) {
      const dm = v.densityMap
      if (dm !== 'off') {
        if (densityDeltaOn) setDensityDeltaOn(false)
        if (ctsView.enabled) handleCtsViewChange({ ...ctsView, enabled: false })
      }
      setActiveDensityMap(dm)
      canvasHandleRef.current.applyViewState({ densityMap: dm })
      let rLayerId: number | undefined
      if (dm === 'routing_density' && routingPackStore && v.routingLayer !== undefined) {
        if (typeof v.routingLayer === 'number') {
          rLayerId = v.routingLayer
        } else {
          const s = v.routingLayer.trim().toLowerCase()
          const hit = routingPackStore.index.layers.find(l => l.name.toLowerCase() === s || l.kind === s)
            || routingPackStore.index.layers.find(l => l.name.toLowerCase().includes(s))
          if (hit) rLayerId = hit.id
        }
      }
      canvasHandleRef.current.setHeatmapOptions({
        ...(v.vtMinLvtPct !== undefined ? { vtMinLvtPct: v.vtMinLvtPct } : {}),
        ...(rLayerId !== undefined ? { routingLayerId: rLayerId } : {}),
        ...(v.routingMinPct !== undefined ? { routingMinPct: v.routingMinPct } : {}),
      })
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.fp_version?.id, detail?.scene, detail?.routing_pack, detail?.cts_pack, routingPackStore, ctsPackStore, detailLoadSeq, primaryViewApplyTick])

  const handleApplyCompareLayout = useCallback((cfg: {
    layout: 'row' | 'col' | 'grid'
    cameraSync: boolean
    panes: PaneDbSource[]
  }) => {
    const specs = cfg.panes.slice(0, MAX_SPLIT_PANES)
    if (specs.length < 2) return
    const nonce = ++compareApplyNonceRef.current
    const primarySpec = specs[0]

    // Configure Primary pane DB + pending view
    if (primarySpec.initialView) {
      pendingPrimaryViewRef.current = { fpId: primarySpec.fpId || '', view: primarySpec.initialView }
    }
    const switchingProjOrBlock =
      (primarySpec.projectId && primarySpec.projectId !== projectId) ||
      (primarySpec.blockId && primarySpec.blockId !== selectedBlockId)
    if (switchingProjOrBlock) {
      if (primarySpec.fpId) promotedPrimaryFpIdRef.current = primarySpec.fpId
      if (primarySpec.projectId) setProjectId(primarySpec.projectId)
      if (primarySpec.blockId) setSelectedBlockId(primarySpec.blockId)
      if (primarySpec.fpId) setSelectedFpId(primarySpec.fpId)
      setCompareFpId('')
      setSelectedUploadId('')
      initialScopeVersionRef.current = ''
    } else if (primarySpec.fpId && primarySpec.fpId !== selectedFpId) {
      const row = (workspace?.versions || []).find(v => v.id === primarySpec.fpId)
      selectSnapshot(primarySpec.fpId, resolveVersionStage(row), row?.native_version_id || null)
    } else if (primarySpec.initialView) {
      setPrimaryViewApplyTick(t => t + 1)
    }

    // Build clean 2, 3, or 4-pane split tree
    const nextConfigs: Record<string, PaneDbSource> = {}
    let nextRoot: SplitNode
    if (specs.length === 2) {
      const axis: SplitAxis = cfg.layout === 'col' ? 'col' : 'row'
      nextRoot = splitLeaf(createSinglePaneTree(), PRIMARY_PANE_ID, 'pane-2', axis, 0.5)
      nextConfigs['pane-2'] = { ...specs[1], applyNonce: nonce }
    } else if (specs.length === 3) {
      const axis: SplitAxis = cfg.layout === 'col' ? 'col' : 'row'
      let root = splitLeaf(createSinglePaneTree(), PRIMARY_PANE_ID, 'pane-2', axis, 0.333)
      root = splitLeaf(root, 'pane-2', 'pane-3', axis, 0.5)
      nextRoot = root
      nextConfigs['pane-2'] = { ...specs[1], applyNonce: nonce }
      nextConfigs['pane-3'] = { ...specs[2], applyNonce: nonce }
    } else {
      // 4 panes -> 2x2 grid (top: pane-1 | pane-2, bottom: pane-3 | pane-4)
      let root = splitLeaf(createSinglePaneTree(), PRIMARY_PANE_ID, 'pane-3', 'col', 0.5)
      root = splitLeaf(root, PRIMARY_PANE_ID, 'pane-2', 'row', 0.5)
      root = splitLeaf(root, 'pane-3', 'pane-4', 'row', 0.5)
      nextRoot = root
      nextConfigs['pane-2'] = { ...specs[1], applyNonce: nonce }
      nextConfigs['pane-3'] = { ...specs[2], applyNonce: nonce }
      nextConfigs['pane-4'] = { ...specs[3], applyNonce: nonce }
    }

    setSecondaryPaneConfigs(nextConfigs)
    setSplitRoot(nextRoot)
    setFocusedPaneId(PRIMARY_PANE_ID)
    setFocusedSecondaryBinding(null)
    setCameraSync(cfg.cameraSync)
  }, [projectId, selectedBlockId, selectedFpId, workspace?.versions, selectSnapshot])

  const handleCloseSplitPane = useCallback((targetPaneId: string) => {
    const curRoot = splitRootRef.current
    const res = removeLeaf(curRoot, targetPaneId)
    if (!res) return
    if (targetPaneId !== PRIMARY_PANE_ID) {
      setSplitRoot(res.nextRoot)
      setSecondaryPaneConfigs(prev => {
        const next = { ...prev }
        delete next[targetPaneId]
        return next
      })
      if (focusedPaneIdRef.current === targetPaneId) {
        setFocusedPaneId(res.fallbackFocusId)
        if (res.fallbackFocusId === PRIMARY_PANE_ID) setFocusedSecondaryBinding(null)
      }
      if (countPanes(res.nextRoot) <= 1) setCameraSync(false)
      return
    }
    // Closing the primary pane: promote the surviving neighbor pane's DB into primary cleanly
    const promotedId = res.fallbackFocusId
    const promotedSrc = secondaryControllersRef.current.get(promotedId)?.getSource() || secondaryPaneConfigs[promotedId]
    const nextRoot = replaceLeafId(res.nextRoot, promotedId, PRIMARY_PANE_ID)
    setSplitRoot(nextRoot)
    setSecondaryPaneConfigs(prev => {
      const next = { ...prev }
      delete next[promotedId]
      return next
    })
    setFocusedPaneId(PRIMARY_PANE_ID)
    setFocusedSecondaryBinding(null)
    if (countPanes(nextRoot) <= 1) setCameraSync(false)
    if (promotedSrc) {
      promotedPrimaryFpIdRef.current = promotedSrc.fpId
      setProjectId(promotedSrc.projectId)
      setSelectedBlockId(promotedSrc.blockId)
      setSelectedFpId(promotedSrc.fpId)
      setCompareFpId('')
      setSelectedUploadId('')
      initialScopeVersionRef.current = ''
    }
  }, [secondaryPaneConfigs])

  const handleUnsplitAll = useCallback(() => {
    setSplitRoot(createSinglePaneTree())
    setSecondaryPaneConfigs({})
    setFocusedPaneId(PRIMARY_PANE_ID)
    setFocusedSecondaryBinding(null)
    setCameraSync(false)
  }, [])

  const handleSwapTwoPanes = useCallback(() => {
    const ids = listPaneIds(splitRootRef.current)
    if (ids.length !== 2) return
    setSplitRoot(prev => swapLeafIds(prev, ids[0], ids[1]))
  }, [])

  const handleSplitRatioChange = useCallback((branchId: string, nextRatio: number) => {
    setSplitRoot(prev => updateBranchRatio(prev, branchId, nextRatio))
  }, [])

  const openPaneContextMenu = useCallback((
    paneId: string,
    pos: { clientX: number; clientY: number },
    source: 'canvas' | 'tab' | 'header',
  ) => {
    focusPane(paneId)
    const paneNum = paneOrderById.get(paneId) || 1
    let paneLabel = `창 ${paneNum}`
    let summary = primaryContextText
    if (!isSplit && paneId === PRIMARY_PANE_ID) {
      const activeTab = viewerTabsRef.current.find(t => t.id === activeViewerTabIdRef.current)
      paneLabel = activeTab?.title || 'Window 1'
    } else if (paneId !== PRIMARY_PANE_ID) {
      const s = secondaryControllersRef.current.get(paneId)?.getSummary()
      paneLabel = s?.label || `창 ${paneNum}`
      summary = s?.contextText || ''
    }
    setContextMenu({
      paneId,
      paneLabel,
      contextSummary: summary,
      clientX: pos.clientX,
      clientY: pos.clientY,
      source,
    })
  }, [focusPane, isSplit, paneOrderById, primaryContextText])

  const primaryRect = splitLayout.leaves.find(l => l.paneId === PRIMARY_PANE_ID) || splitLayout.leaves[0]
  const secondaryLeaves = useMemo(
    () => splitLayout.leaves.filter(l => l.paneId !== PRIMARY_PANE_ID),
    [splitLayout.leaves],
  )

  const focusedPaneNumber = paneOrderById.get(focusedPaneId) || 1
  const focusedContextText = isSecondaryFocused
    ? focusedSecondaryBinding.contextText
    : primaryContextText

  const fullscreenContextLabel = useMemo(() => {
    if (isSplit) {
      return `${paneCount}분할 · 포커스 창 ${focusedPaneNumber}${focusedContextText ? ` (${focusedContextText})` : ''}`
    }
    const parts: string[] = []
    if (selectedBlock?.name) parts.push(selectedBlock.name)
    const verLabel = activeVersionGroup?.label || detail?.fp_version?.fp_ver
    if (verLabel) parts.push(verLabel)
    if (activeStep) parts.push(activeStep.toUpperCase())
    return parts.join(' · ')
  }, [isSplit, paneCount, focusedPaneNumber, focusedContextText, selectedBlock?.name, activeVersionGroup?.label, detail?.fp_version?.fp_ver, activeStep])

  const activeInspectorTabLabel =
    activeFocusedInspectorTab === 'cts'
      ? 'CTS · Clock'
      : activeFocusedInspectorTab === 'metrics'
        ? 'Area · LVT'
        : activeFocusedInspectorTab === 'review'
          ? '체크리스트'
          : 'Hard Macro'

  const floatingPanelZIndex = useMemo(() => ({
    mod: 13 + floatingZOrder.indexOf('mod'),
    cts: 13 + floatingZOrder.indexOf('cts'),
    pt: 13 + floatingZOrder.indexOf('pt'),
    nav: 13 + floatingZOrder.indexOf('nav'),
    ai: 13 + floatingZOrder.indexOf('ai'),
  }), [floatingZOrder])

  const aiCommandHostRef = useRef<FloorplanCommandHost | null>(null)
  const primaryPaneAccessor: PaneCommandAccessor = {
    paneId: PRIMARY_PANE_ID,
    paneNumber: paneOrderById.get(PRIMARY_PANE_ID) || 1,
    isPrimary: true,
    contextText: primaryContextText,
    scene: detail?.scene || null,
    metrics: detail?.metrics || null,
    cellPackStore,
    ctsPackStore,
    routingPackStore,
    canvasHandle: canvasHandleRef.current,
    activeDensityMap,
    colorBy,
    moduleLayers,
    selectedInst,
    selectedModule,
    ctsView,
    inspectorTab,
    ctsPanelTab,
    setDensityMap: next => setActiveDensityMap(next),
    setColorBy: next => setColorBy(next),
    setModuleLayers: next => setModuleLayers(next),
    setSelectedInst: next => setSelectedInst(next),
    setSelectedModule: next => setSelectedModule(next),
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
      blocks: (p.blocks || []).map(b => ({ id: b.area_id || b.id, name: b.name })),
    })),
    projectName: project?.name || '',
    blockName: selectedBlock?.name || '',
    isTop: activeIsTop,
    canWrite,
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
    showUserBoundViolations,
    selectedUserBoundId,
    reviewPins,
    checklistVerdicts,
    overallVerdict,
    summaryNote,
    wizardStep,
    viewerPresets: [...personalViewerPresets, ...sharedViewerPresets],
    floatingNavCollapsed,
    setDensityDeltaOn,
    setCompareFpId,
    switchPrimaryStep: fpId => {
      const row = (workspace?.versions || []).find(v => v.id === fpId)
      selectSnapshot(fpId, resolveVersionStage(row), row?.native_version_id || null)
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
    setSelectedUserBoundId,
    setShowUserBoundViolations,
    highlightBoundTargets: handleHighlightBoundTargets,
    setReviewPins,
    setChecklistVerdicts,
    setOverallVerdict,
    setSummaryNote,
    setWizardStep,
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
    saveReview: handleSaveReview,
    saveProposal: handleSaveProposal,
    setNotice,
  }

  const fsStageH = Math.max(360, fullscreenBounds.h - fullscreenBounds.topInset - fullscreenBounds.bottomInset)
  const floatingNavDefaultWidth = Math.min(680, Math.max(360, effectiveInspectorWidth || (fullscreenBounds.w >= 2560 ? 520 : 430)))
  const floatingNavDefaultHeight = Math.max(
    340,
    Math.min(Math.max(340, fsStageH - 124), Math.max(840, Math.round(fsStageH * 0.68))),
  )

  useEffect(() => {
    if (activeStep) syncUrlStep(activeStep)
  }, [activeStep, syncUrlStep])

  return (
    <main className={`fp-page${isDbLoading ? ' is-db-loading' : ''}`} aria-label="Floorplan 리뷰" aria-busy={isDbLoading || undefined}>
      <header className="fp-topbar">
        <div className="fp-topbar-main">
          <div className="fp-topbar-selectors">
            <label className="fp-select-field">
              <span>프로젝트</span>
              <select
                value={projectId}
                onChange={e => {
                  const nextPid = e.target.value
                  setProjectId(nextPid)
                  setSelectedFpId('')
                  setCompareFpId('')
                  setSelectedUploadId('')
                  initialScopeVersionRef.current = ''
                  if (nextPid && atlas.scope.projectId && atlas.scope.projectId !== nextPid) {
                    void atlas.selectScope({ projectId: nextPid, blockId: '', versionId: '' })
                  }
                }}
              >
                <option value="">프로젝트 선택</option>
                {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>

            <label className="fp-select-field">
              <span>대상 (TOP / Sub-block)</span>
              <select
                value={selectedBlockId}
                onChange={e => {
                  const nextBid = e.target.value
                  setSelectedBlockId(nextBid)
                  setSelectedFpId('')
                  setCompareFpId('')
                  setSelectedUploadId('')
                  initialScopeVersionRef.current = ''
                  const blkObj = blocks.find(b => (b.area_id || b.id) === nextBid)
                  if (project && blkObj) {
                    void atlas.selectScope({ projectId: project.id, blockId: blkObj.id, versionId: '' })
                  }
                }}
              >
                {blocks.map(b => {
                  const val = b.area_id || b.id
                  const fc = project && b.name.trim() === project.name.trim()
                  return <option key={b.id} value={val}>{b.name}{fc ? ' (TOP)' : ''}</option>
                })}
              </select>
            </label>

            <label className="fp-select-field">
              <span>버전 (NET_VER · REV · LAYOUT)</span>
              <select
                value={activeVersionGroup?.key || ''}
                onChange={e => {
                  const grp = versionGroups.find(g => g.key === e.target.value)
                  if (!grp) return
                  const nextRow = (activeStep && grp.stepsByKey[activeStep])
                    || grp.stepsByKey.cts
                    || grp.stepsByKey.chip_finish
                    || grp.stepsByKey.route_opt
                    || grp.stepsByKey.place
                    || grp.items[grp.items.length - 1]
                  if (nextRow) {
                    selectSnapshot(
                      nextRow.id,
                      resolveVersionStage(nextRow),
                      nextRow.native_version_id || grp.nativeVersionId,
                    )
                  }
                }}
                disabled={!versionGroups.length}
              >
                {!versionGroups.length && <option value="">수집된 버전 없음</option>}
                {versionGroups.map(g => {
                  const pnrCount = DESIGN_STEPS.filter(s => Boolean(g.stepsByKey[s.key])).length
                  const ecoCount = g.extraStages.length
                  const countText = g.isLegacy
                    ? ''
                    : ecoCount > 0
                      ? (pnrCount > 0 ? ` (${pnrCount}/7 PnR · +${ecoCount} ECO)` : ` (${ecoCount} ECO)`)
                      : ` (${pnrCount}/7)`
                  return (
                    <option key={g.key} value={g.key}>
                      {g.label}{countText}
                    </option>
                  )
                })}
              </select>
            </label>

            {(workspace?.versions.length || 0) > 1 && (
              <label className="fp-select-field">
                <span>비교 대상</span>
                <select value={compareFpId} onChange={e => setCompareFpId(e.target.value)}>
                  <option value="">비교 안 함</option>
                  {compareOptions.sameVersion.length > 0 && (
                    <optgroup label="같은 버전 · 다른 ECO / 단계">
                      {compareOptions.sameVersion.map(v => {
                        const vStage = resolveVersionStage(v)
                        const vLabel = vStage ? `${getStageSpec(v.eco_num || vStage).label} (${v.fp_ver})` : v.fp_ver
                        return <option key={v.id} value={v.id}>{vLabel}</option>
                      })}
                    </optgroup>
                  )}
                  {compareOptions.otherVersions.length > 0 && (
                    <optgroup label="다른 버전 · ECO">
                      {compareOptions.otherVersions.map(v => {
                        const vStage = resolveVersionStage(v)
                        const vEcoStage = normalizeDesignStep(v.eco_num)
                        const baseLabel = formatCatalogVersionLabel(v)
                        const vLabel = vStage && vStage !== vEcoStage
                          ? `${baseLabel} · ${getStageSpec(vStage).label}`
                          : baseLabel
                        return <option key={v.id} value={v.id}>{vLabel}</option>
                      })}
                    </optgroup>
                  )}
                </select>
              </label>
            )}
          </div>

          <div className="fp-topbar-actions">
            {isDbLoading && (
              <span className="fp-loading-pill" role="status" aria-live="polite">
                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                <span>{dbLoadingLabel}</span>
              </span>
            )}
            {/* [TEMP_ARTIFACT_FALLBACK] */}
            {workspace?.storage_mode === 'temp_tracking_fallback' && (
              <Badge variant="outline" title="di_design_artifact 테이블 생성 전까지 di_area_power_tracking_record 임시 저장 경로로 동작 중">
                임시 DB 우회 모드
              </Badge>
            )}
            {workspace && !showTopPlannerWorkspace && (
              <Button size="sm" variant="outline" onClick={() => openReuseDialog('project')} title="다른 프로젝트에서 체크리스트·뷰 설정 불러오기 또는 체크리스트·뷰어 프리셋 관리">
                <FolderInput size={14} />프리셋 · 재활용
              </Button>
            )}
            {(activeIsTop || blankTopSpec !== null) && project && (areaProjectId || atlas.demo) && (
              <div className="fp-top-mode-toggle" role="group" aria-label="TOP 뷰 모드 전환">
                <button
                  type="button"
                  className={`fp-top-mode-toggle-btn${showTopPlannerWorkspace ? ' is-active' : ''}`}
                  onClick={() => {
                    if (isSplit) handleUnsplitAll()
                    setTopReviewMode('planner')
                    if (!detail?.scene && !blankTopSpec) {
                      setBlankTopSpec({
                        dieW: Math.max(200, Number(blankTopDieWInput) || 3000),
                        dieH: Math.max(200, Number(blankTopDieHInput) || 2400),
                        populate: blankTopPopulateInput,
                      })
                    }
                  }}
                >
                  TOP 플래닝 · Bus/Util
                </button>
                <button
                  type="button"
                  className={`fp-top-mode-toggle-btn${!showTopPlannerWorkspace ? ' is-active' : ''}`}
                  onClick={() => {
                    setBlankTopSpec(null)
                    setTopReviewMode('viewer')
                  }}
                >
                  도면 · CTS · 체크리스트
                </button>
              </div>
            )}
            {!activeIsTop && blankTopSpec === null && project && (areaProjectId || atlas.demo) && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const topBlkObj = blocks.find(b => b.name.trim() === project.name.trim())
                  if (topBlkObj) {
                    const nextBid = topBlkObj.area_id || topBlkObj.id
                    setSelectedBlockId(nextBid)
                    setSelectedFpId('')
                    setCompareFpId('')
                    setSelectedUploadId('')
                    setTopReviewMode('planner')
                    void atlas.selectScope({ projectId: project.id, blockId: topBlkObj.id, versionId: '' })
                  } else {
                    if (isSplit) handleUnsplitAll()
                    setTopReviewMode('planner')
                    setBlankTopSpec({ dieW: 3000, dieH: 2400, populate: true })
                  }
                }}
                title="TOP 전용 Floorplan 플래닝 · 버스 연결 · Sub-block 리사이즈 검토 화면 열기"
              >
                TOP 전용 검토
              </Button>
            )}
            {detail && (
              <>
                {!showTopPlannerWorkspace && (
                  <Button
                    size="sm"
                    variant={aiCommandCollapsed ? 'outline' : 'secondary'}
                    onClick={handleToggleAiCommandBar}
                    title="Floorplan AI 자연어 커맨드 바 열기/접기 (Ctrl+K)"
                    aria-pressed={!aiCommandCollapsed}
                  >
                    <Sparkles size={14} />AI 커맨드
                  </Button>
                )}
                <Badge variant="outline">{activeIsTop ? 'TOP Full-chip' : 'Sub-block'}</Badge>
                {activeStageSpec && <Badge variant="secondary">{activeStageSpec.label}</Badge>}
                {!showTopPlannerWorkspace && (
                  <Button size="sm" onClick={openPublishDialog}>
                    <Share2 size={14} />Confluence 게시 · HTML 내보내기
                  </Button>
                )}
              </>
            )}
          </div>
        </div>

        {activeVersionGroup && !activeVersionGroup.isLegacy && (
          <nav className="fp-step-bar" aria-label="ECO 및 PnR 단계 선택">
            <span className="fp-step-bar-label">ECO / PnR</span>
            <ol className="fp-step-list">
              {activeVersionGroup.barStages.map((spec, idx) => {
                const row = activeVersionGroup.stepsByKey[spec.key]
                const isActive = Boolean(row && row.id === selectedFpId)
                const verdict = row?.overall_verdict || 'PENDING'
                const verdictClass = verdict === 'PASS'
                  ? 'is-pass'
                  : verdict === 'WARN'
                    ? 'is-warn'
                    : verdict === 'ACTION'
                      ? 'is-action'
                      : 'is-pending'
                const tip = row
                  ? `${spec.label} (${spec.titleKo}) · 판정 ${verdict}${row.has_cts_pack ? ' · CTS 포함' : ''}${row.tool_name ? ` · ${row.tool_name.toUpperCase()}` : ''}`
                  : `${spec.label} (${spec.titleKo}) · 미수집`
                return (
                  <li key={spec.key} className="fp-step-item">
                    {idx > 0 && <span className="fp-step-arrow" aria-hidden="true">›</span>}
                    <button
                      type="button"
                      className={`fp-step-pill ${spec.isEco ? 'is-eco ' : ''}${row ? 'is-ready' : 'is-missing'} ${isActive ? 'is-active' : ''}`}
                      disabled={!row}
                      aria-current={isActive ? 'step' : undefined}
                      title={tip}
                      onClick={() => {
                        if (row) selectSnapshot(row.id, spec.key, row.native_version_id || activeVersionGroup.nativeVersionId)
                      }}
                    >
                      {row && <span className={`fp-step-dot ${verdictClass}`} aria-hidden="true" />}
                      <span className="fp-step-name">{spec.label}</span>
                      {row?.has_cts_pack && spec.key !== 'cts' && <span className="fp-step-tag">CTS</span>}
                    </button>
                  </li>
                )
              })}
            </ol>

            <div className="fp-step-bar-tools">
              {compareKpiDelta && (
                <div className="fp-cmp-delta-strip" aria-label="비교 대상 대비 KPI 변화">
                  <span className="fp-cmp-delta-ref">vs {compareKpiDelta.cmpLabel}</span>
                  {compareKpiDelta.cellDiff !== null && (
                    <span className={`fp-cmp-delta-chip ${compareKpiDelta.cellDiff > 0 ? 'is-up' : compareKpiDelta.cellDiff < 0 ? 'is-down' : ''}`}>
                      Cell {compareKpiDelta.cellDiff >= 0 ? '+' : ''}{compareKpiDelta.cellDiff.toLocaleString()}
                      {compareKpiDelta.cellPct !== null ? ` (${compareKpiDelta.cellPct >= 0 ? '+' : ''}${compareKpiDelta.cellPct}%)` : ''}
                    </span>
                  )}
                  {compareKpiDelta.peakDiff !== null && (
                    <span className={`fp-cmp-delta-chip ${compareKpiDelta.peakDiff > 0 ? 'is-up' : compareKpiDelta.peakDiff < 0 ? 'is-down' : ''}`}>
                      Peak {compareKpiDelta.peakDiff >= 0 ? '+' : ''}{compareKpiDelta.peakDiff}%p
                    </span>
                  )}
                  {compareKpiDelta.skewDiff !== null && (
                    <span className={`fp-cmp-delta-chip ${compareKpiDelta.skewDiff > 0 ? 'is-up' : compareKpiDelta.skewDiff < 0 ? 'is-down' : ''}`}>
                      Skew {compareKpiDelta.skewDiff >= 0 ? '+' : ''}{compareKpiDelta.skewDiff}ps
                    </span>
                  )}
                </div>
              )}
              {(detail?.sibling_steps?.length || 0) > 1 && (
                <button
                  type="button"
                  className={`fp-step-prog-btn${showStepProgression ? ' is-active' : ''}`}
                  aria-expanded={showStepProgression}
                  onClick={() => setShowStepProgression(v => !v)}
                >
                  <TrendingUp size={13} aria-hidden="true" />
                  <span>단계 추이 ({detail?.sibling_steps?.length})</span>
                </button>
              )}
            </div>
          </nav>
        )}
      </header>

      {showStepProgression && detail && (detail.sibling_steps?.length || 0) > 0 && (
        <StepProgressionPanel
          versionLabel={activeVersionGroup?.label || detail.fp_version.fp_ver}
          steps={detail.sibling_steps || []}
          activeFpId={selectedFpId}
          compareFpId={compareFpId}
          onSelectStep={(fpId, step, nativeVerId) => selectSnapshot(fpId, step, nativeVerId || activeVersionGroup?.nativeVersionId)}
          onToggleCompare={fpId => setCompareFpId(fpId)}
          onClose={() => setShowStepProgression(false)}
        />
      )}

      {error && <div className="fp-error-banner" role="alert">{error}</div>}
      {notice && <div className="fp-notice-banner" role="status">{notice}</div>}

      {catalogLoading ? (
        <section className="fp-loading-state" role="status" aria-live="polite">
          <LoaderCircle size={30} className="spin" aria-hidden="true" />
          <h2>프로젝트 카탈로그를 불러오는 중…</h2>
          <p>접근 가능한 프로젝트와 Floorplan DB 목록을 확인하고 있습니다.</p>
        </section>
      ) : !project ? (
        <section className="fp-empty-state">
          <h2>프로젝트를 선택하세요</h2>
          <p>프로젝트와 블록을 선택하면 버전(NET_VER · Revision · ECO_NUM)별 도면, Cell Density, CTS, Memory BIST, Area·LVT 지표를 함께 검토할 수 있습니다.</p>
        </section>
      ) : !areaProjectId && !atlas.demo ? (
        <section className="fp-empty-state">
          <h2>Area/Power 워크스페이스 연결 필요</h2>
          <p>홈 또는 프로젝트 비교 탭에서 이 프로젝트를 Area/Power 카탈로그에 먼저 연결한 뒤 VWP에서 Floorplan 데이터를 업로드하세요.</p>
        </section>
      ) : showTopPlannerWorkspace ? (
        <TopFloorplanWorkspace
          areaProjectId={areaProjectId}
          projectName={project.name}
          processName={project.process}
          baseScene={activeIsTop ? (detail?.scene || null) : null}
          baseFpVersionId={activeIsTop ? (selectedFpId || null) : null}
          demo={atlas.demo}
          catalog={atlas.catalog}
          authRequest={auth.request}
          canWrite={canWrite}
          initialBlankSpec={blankTopSpec}
          onNotify={msg => { setError(''); setNotice(msg) }}
          onError={msg => setError(msg)}
        />
      ) : !isSplit && (!detail || !detail.scene) && (workspacePending || detailPending) ? (
        <section className="fp-loading-state" role="status" aria-live="polite">
          <LoaderCircle size={30} className="spin" aria-hidden="true" />
          <h2>{detailPending ? 'Floorplan DB를 불러오는 중…' : 'Floorplan 목록을 불러오는 중…'}</h2>
          <p>
            {detailPending
              ? '도면 · Hard Macro · 메타데이터를 DB에서 불러오고 있습니다. 대용량 블록은 첫 로드 시 시간이 걸릴 수 있습니다.'
              : '선택한 블록의 Floorplan 버전(ECO_NUM)을 조회하고 있습니다.'}
          </p>
        </section>
      ) : !isSplit && (!detail || !detail.scene) ? (
        <section className="fp-empty-state">
          {isTopBlock && (
            <div className="fp-top-blank-launch">
              <div className="fp-top-blank-launch-head">
                <h2>TOP DEF 없이 바로 TOP Floorplan 계획 시작하기 (What-if)</h2>
                <p>초기 칩 기획 단계에서 Die 크기를 정하고, Black-box 또는 이미 수집된 Sub-block DB를 갈아끼우며 AHB/AXI 포트 배치와 Utilization 변화를 즉시 검토할 수 있습니다.</p>
              </div>
              <div className="fp-top-blank-launch-controls">
                <label>
                  <span>Die W (µm)</span>
                  <input type="number" min={200} step={100} value={blankTopDieWInput} onChange={e => setBlankTopDieWInput(e.target.value)} />
                </label>
                <label>
                  <span>Die H (µm)</span>
                  <input type="number" min={200} step={100} value={blankTopDieHInput} onChange={e => setBlankTopDieHInput(e.target.value)} />
                </label>
                <label className="fp-top-check-row">
                  <input type="checkbox" checked={blankTopPopulateInput} onChange={e => setBlankTopPopulateInput(e.target.checked)} />
                  <span>프로젝트 Sub-block 자동 배치</span>
                </label>
                <Button
                  size="sm"
                  onClick={() => {
                    setTopReviewMode('planner')
                    setBlankTopSpec({
                      dieW: Math.max(200, Number(blankTopDieWInput) || 3000),
                      dieH: Math.max(200, Number(blankTopDieHInput) || 2400),
                      populate: blankTopPopulateInput,
                    })
                  }}
                >
                  TOP 플래닝 시작
                </Button>
              </div>
            </div>
          )}
          <Terminal size={24} />
          <h2>수집된 Floorplan 데이터가 없습니다</h2>
          <p>VWP 환경에서 로컬 DEF/LEF로부터 경량 SVG·메타데이터·익명 팩만 추출해 업로드하세요 (원본 DEF/LEF는 DB로 전송되지 않습니다). <code>--eco-num</code>에 <code>syn</code>~<code>chip_finish</code> 또는 <code>eco00</code>~<code>eco99</code>를 지정합니다.</p>
          <pre className="fp-cli-hint">
            {`python -m vwp.floorplan --project ${project.name} --block ${selectedBlock?.name || 'BLOCK'} \\\n  --net-ver NET_01 --revision rev1 --layout POST --eco-num place --register-version \\\n  --tool fc --scope-kind ${isTopBlock ? 'top' : 'subblock'} --def ./block.def.gz --lef ./macros.lef`}
          </pre>
        </section>
      ) : (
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
              <div className="fp-split-bar" role="toolbar" aria-label="분할 창 제어">
                <div className="fp-split-bar-left">
                  <span className="fp-split-count-pill">{paneCount}분할 비교</span>
                  <span className="fp-split-focus-label" title={focusedContextText}>
                    포커스: <strong>창 {focusedPaneNumber}</strong>
                    {focusedContextText ? ` · ${focusedContextText}` : ''}
                  </span>
                </div>
                <div className="fp-split-bar-actions">
                  <button
                    type="button"
                    className={`fp-split-bar-btn${cameraSync ? ' is-active' : ''}`}
                    aria-pressed={cameraSync}
                    title={cameraSync ? '줌·팬 동기화 끄기' : '모든 분할 창의 줌·팬 동기화 켜기'}
                    onClick={handleToggleCameraSync}
                  >
                    {cameraSync ? <Unlink2 size={13} aria-hidden="true" /> : <Link2 size={13} aria-hidden="true" />}
                    <span>줌·팬 동기화</span>
                  </button>
                  <button
                    type="button"
                    className="fp-split-bar-btn"
                    title="모든 분할 창 화면 맞춤"
                    onClick={handleFitAllPanes}
                  >
                    <Scan size={13} aria-hidden="true" />
                    <span>모두 맞춤</span>
                  </button>
                  {paneCount === 2 && (
                    <button
                      type="button"
                      className="fp-split-bar-btn"
                      title="분할 창 위치 바꾸기"
                      onClick={handleSwapTwoPanes}
                    >
                      <ArrowLeftRight size={13} aria-hidden="true" />
                      <span>위치 바꾸기</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`fp-split-bar-btn${isFullscreen ? ' is-active' : ''}`}
                    aria-pressed={isFullscreen}
                    title={isFullscreen ? '전체화면 종료 (Esc)' : '전체화면으로 비교하기'}
                    onClick={handleToggleFullscreen}
                  >
                    {isFullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
                    <span>{isFullscreen ? '전체화면 종료' : '전체화면'}</span>
                  </button>
                  <button
                    type="button"
                    className="fp-split-bar-btn is-danger"
                    title="모든 분할 창 닫고 단일 창으로 돌아가기"
                    onClick={handleUnsplitAll}
                  >
                    <X size={13} aria-hidden="true" />
                    <span>분할 해제</span>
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
                    paneNumber={paneOrderById.get(PRIMARY_PANE_ID) || 1}
                    isPrimary
                    isFocused={focusedPaneId === PRIMARY_PANE_ID}
                    paneCount={paneCount}
                    projects={projects}
                    projectId={projectId}
                    selectedBlockId={selectedBlockId}
                    workspace={workspace}
                    selectedFpId={selectedFpId}
                    loading={isDbLoading}
                    onFocus={() => focusPane(PRIMARY_PANE_ID)}
                    onChangeProject={nextPid => {
                      setProjectId(nextPid)
                      setSelectedFpId('')
                      setCompareFpId('')
                      setSelectedUploadId('')
                      initialScopeVersionRef.current = ''
                      if (nextPid && atlas.scope.projectId && atlas.scope.projectId !== nextPid) {
                        void atlas.selectScope({ projectId: nextPid, blockId: '', versionId: '' })
                      }
                    }}
                    onChangeBlock={nextBid => {
                      setSelectedBlockId(nextBid)
                      setSelectedFpId('')
                      setCompareFpId('')
                      setSelectedUploadId('')
                      initialScopeVersionRef.current = ''
                      const blkObj = blocks.find(b => (b.area_id || b.id) === nextBid)
                      if (project && blkObj) {
                        void atlas.selectScope({ projectId: project.id, blockId: blkObj.id, versionId: '' })
                      }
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
                {!detail?.scene ? (
                  <div className="fp-pane-empty">
                    {workspacePending || detailPending ? (
                      <>
                        <LoaderCircle size={22} className="spin" aria-hidden="true" />
                        <strong>{detailPending ? 'Floorplan DB를 불러오는 중…' : '버전 목록을 불러오는 중…'}</strong>
                      </>
                    ) : (
                      <>
                        <Terminal size={20} aria-hidden="true" />
                        <strong>수집된 Floorplan 데이터가 없습니다</strong>
                        <p>상단 선택바에서 다른 프로젝트 · 블록 · 버전을 선택하세요.</p>
                      </>
                    )}
                  </div>
                ) : (
                  <FloorplanCanvas
                    scene={detail.scene}
                    compareScene={detail.compare_scene}
                    metrics={detail.metrics}
                    cellPackStore={cellPackStore}
                    cellNamePackStore={cellNamePackStore}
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
                    vtSplitLlp={vtSplitLlp}
                    onVtSplitLlpChange={setVtSplitLlp}
                    ctsPackStore={ctsPackStore}
                    routingPackStore={routingPackStore}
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
                    viewerPresetSlot={
                      <ViewerPresetMenu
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
                    }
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
                      <div className="fp-split-tabbar-group" role="group" aria-label="창 분할">
                        <button
                          type="button"
                          className="fp-vtab-action-btn"
                          title="좌우 분할 (또는 캔버스·탭 우클릭)"
                          aria-label="좌우 분할"
                          onClick={() => handleSplitPane(PRIMARY_PANE_ID, 'row')}
                        >
                          <Columns2 size={13} aria-hidden="true" />
                          <span>좌우 분할</span>
                        </button>
                        <button
                          type="button"
                          className="fp-vtab-action-btn"
                          title="상하 분할 (또는 캔버스·탭 우클릭)"
                          aria-label="상하 분할"
                          onClick={() => handleSplitPane(PRIMARY_PANE_ID, 'col')}
                        >
                          <Rows2 size={13} aria-hidden="true" />
                          <span>상하 분할</span>
                        </button>
                      </div>
                    ) : undefined}
                    onViewStateChange={handleCanvasViewStateChange}
                    viewerTabs={viewerTabItems}
                    activeViewerTabId={activeViewerTabId}
                    pendingViewerTabId={pendingViewerTabId}
                    onSelectViewerTab={handleSelectViewerTab}
                    onCloseViewerTab={handleCloseViewerTab}
                    onAddWindowTab={handleAddWindowTab}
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
                    moduleLayers={moduleLayers}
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
                    boundAnalyses={boundAnalyses}
                    selectedUserBoundId={selectedUserBoundId}
                    onSelectUserBound={setSelectedUserBoundId}
                    showUserBoundViolations={showUserBoundViolations}
                    boundDrawMode={boundDrawMode}
                    onCancelBoundDrawMode={() => setBoundDrawMode(false)}
                    onFinishDrawBound={handleFinishDrawBound}
                    onUpdateUserBoundGeometry={handleUpdateUserBoundGeometry}
                    overrides={overrides}
                    onOverridesChange={setOverrides}
                    datapaths={datapaths}
                    reviewPins={reviewPins}
                    onAddPinAt={handleAddPinAt}
                    allowReviewTools={!isWindowTabActive}
                    canWrite={canWrite}
                    onlyChangedTcl={onlyChangedTcl}
                    onOnlyChangedTclChange={setOnlyChangedTcl}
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
                      demo={atlas.demo}
                      catalog={atlas.catalog}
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
                demo={atlas.demo}
                areaProjectId={areaProjectId || undefined}
                hasCtsPack={Boolean(isSecondaryFocused ? focusedSecondaryBinding.ctsPackStore : ctsPackStore)}
                hasRoutingPack={Boolean(routingPackStore)}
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
              aria-label="오른쪽 패널 너비 조절"
              aria-orientation="vertical"
              aria-valuemin={INSPECTOR_MIN_WIDTH}
              aria-valuemax={maxInspectorWidth}
              aria-valuenow={effectiveInspectorWidth}
              aria-valuetext={`${effectiveInspectorWidth}픽셀`}
              title="드래그로 오른쪽 패널 크기 조절 · 더블클릭하면 기본 너비로 복원"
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
            ariaLabel="Floorplan 플로팅 검토 패널"
            title={<span>검토 패널</span>}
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
            hideLabel="오른쪽 네비게이션바 숨기기 (한 줄로 접기)"
            hideTitle="숨기기 (한 줄로 접기)"
            expandLabel="오른쪽 네비게이션바 다시 보기"
            expandTitle="다시 보기 (클릭하여 펼치기 · 드래그로 이동)"
            resetLabel="검토 패널 위치·크기 초기화"
            onInteractingChange={setFloatingNavInteracting}
            onAnchoredRightSpanChange={setFloatingNavRightSpan}
          >
            <FloorplanInspector
              scene={isSecondaryFocused ? focusedSecondaryBinding.scene : (detail?.scene || null)}
              cellPackStore={isSecondaryFocused ? focusedSecondaryBinding.cellPackStore : cellPackStore}
              cellPackLoading={isSecondaryFocused ? focusedSecondaryBinding.cellPackLoading : cellBusy}
              cellNamePackStore={isSecondaryFocused ? focusedSecondaryBinding.cellNamePackStore : cellNamePackStore}
              cellKindFilter={isSecondaryFocused ? focusedSecondaryBinding.cellKindFilter : cellKindFilter}
              onCellKindFilterChange={isSecondaryFocused ? focusedSecondaryBinding.onCellKindFilterChange : setCellKindFilter}
              highlightedCell={isSecondaryFocused ? focusedSecondaryBinding.highlightedCell : highlightedCell}
              onFocusCell={
                isSecondaryFocused
                  ? focusedSecondaryBinding.onFocusCell
                  : cell => {
                      setHighlightedCell(cell)
                      if (cell) canvasHandleRef.current?.focusPoint(cell.x, cell.y, 6)
                    }
              }
              ctsPackStore={isSecondaryFocused ? focusedSecondaryBinding.ctsPackStore : ctsPackStore}
              ctsPackLoading={isSecondaryFocused ? focusedSecondaryBinding.ctsPackLoading : ctsBusy}
              ctsView={isSecondaryFocused ? focusedSecondaryBinding.ctsView : ctsView}
              onCtsViewChange={isSecondaryFocused ? focusedSecondaryBinding.onCtsViewChange : handleCtsViewChange}
              inspectorTab={isSecondaryFocused ? focusedSecondaryBinding.inspectorTab : inspectorTab}
              onInspectorTabChange={isSecondaryFocused ? focusedSecondaryBinding.onInspectorTabChange : handleInspectorTabChange}
              wizardStep={wizardStep}
              onWizardStepChange={setWizardStep}
              onEnterHardMacroTab={isSecondaryFocused ? focusedSecondaryBinding.onEnterHardMacroTab : handleEnterHardMacroTab}
              onEnterCtsTab={isSecondaryFocused ? focusedSecondaryBinding.onEnterCtsTab : handleEnterCtsTab}
              viewTransitionActive={isSecondaryFocused ? false : viewTransitionBusy}
              onScheduleViewTransition={isSecondaryFocused ? undefined : scheduleViewTransition}
              onCancelViewTransition={isSecondaryFocused ? undefined : cancelPendingViewTransition}
              ctsPanelTab={isSecondaryFocused ? focusedSecondaryBinding.ctsPanelTab : ctsPanelTab}
              onCtsPanelTabChange={isSecondaryFocused ? focusedSecondaryBinding.onCtsPanelTabChange : handleCtsPanelTabChange}
              ctsHoveredNodeId={isSecondaryFocused ? focusedSecondaryBinding.ctsHoveredNodeId : ctsHoveredNodeId}
              onCtsHoverNode={isSecondaryFocused ? focusedSecondaryBinding.onCtsHoverNode : setCtsHoveredNodeId}
              ctsHoveredSinkIdx={isSecondaryFocused ? focusedSecondaryBinding.ctsHoveredSinkIdx : ctsHoveredSinkIdx}
              onCtsHoverSink={isSecondaryFocused ? focusedSecondaryBinding.onCtsHoverSink : setCtsHoveredSinkIdx}
              inspectorWide={isInspectorWide}
              onToggleInspectorWide={isFullscreen ? undefined : () => {
                setCustomInspectorWidth(null)
                writeStoredInspectorWidth(null)
                setInspectorWidthOverride(isInspectorWide ? 'narrow' : 'wide')
              }}
              onFocusCtsPoint={
                isSecondaryFocused
                  ? focusedSecondaryBinding.onFocusCtsPoint
                  : (xUm, yUm) => canvasHandleRef.current?.focusPoint(xUm, yUm, 1.8)
              }
              onToggleAllInstances={isSecondaryFocused ? focusedSecondaryBinding.onToggleAllInstances : handleToggleAllInstances}
              isTop={isSecondaryFocused ? focusedSecondaryBinding.isTop : activeIsTop}
              selectedInst={isSecondaryFocused ? focusedSecondaryBinding.selectedInst : selectedInst}
              onSelectInst={isSecondaryFocused ? focusedSecondaryBinding.onSelectInst : setSelectedInst}
              selectedModule={isSecondaryFocused ? focusedSecondaryBinding.selectedModule : selectedModule}
              onSelectModule={isSecondaryFocused ? focusedSecondaryBinding.onSelectModule : handleSelectModule}
              onFocusModule={isSecondaryFocused ? focusedSecondaryBinding.onFocusModule : setSelectedModule}
              moduleLayers={isSecondaryFocused ? focusedSecondaryBinding.moduleLayers : moduleLayers}
              onModuleLayersChange={
                isSecondaryFocused
                  ? focusedSecondaryBinding.onModuleLayersChange
                  : next => { pendingCellPackDefaultRef.current = null; setModuleLayers(next) }
              }
              onToggleModuleLayer={isSecondaryFocused ? focusedSecondaryBinding.onToggleModuleLayer : toggleModuleLayer}
              onClearModuleLayers={
                isSecondaryFocused
                  ? focusedSecondaryBinding.onClearModuleLayers
                  : () => { pendingCellPackDefaultRef.current = null; setModuleLayers([]); setSelectedModule('') }
              }
              selectedSet={isSecondaryFocused ? focusedSecondaryBinding.selectedSet : selectedSet}
              overrides={isSecondaryFocused ? EMPTY_OVERRIDES_MAP : overrides}
              metrics={isSecondaryFocused ? focusedSecondaryBinding.metrics : (detail?.metrics || null)}
              activeDensityMap={isSecondaryFocused ? focusedSecondaryBinding.activeDensityMap : activeDensityMap}
              onToggleDensityMap={isSecondaryFocused ? focusedSecondaryBinding.onToggleDensityMap : handleToggleDensityMap}
              targetLvtPct={isSecondaryFocused ? focusedSecondaryBinding.targetLvtPct : primaryTargetLvtPct}
              canEditTargetLvt={isSecondaryFocused ? focusedSecondaryBinding.canEditTargetLvt : Boolean(canWrite && selectedBlockId)}
              onSaveTargetLvtPct={isSecondaryFocused ? focusedSecondaryBinding.onSaveTargetLvtPct : handleSavePrimaryTargetLvt}
              vtSplitLlp={isSecondaryFocused ? focusedSecondaryBinding.vtSplitLlp : vtSplitLlp}
              onVtSplitLlpChange={isSecondaryFocused ? focusedSecondaryBinding.onVtSplitLlpChange : setVtSplitLlp}
              availableUploads={isSecondaryFocused ? focusedSecondaryBinding.availableUploads : blockUploads}
              selectedUploadId={isSecondaryFocused ? focusedSecondaryBinding.selectedUploadId : selectedUploadId}
              onSelectUploadId={isSecondaryFocused ? focusedSecondaryBinding.onSelectUploadId : setSelectedUploadId}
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
              selectedUserBoundId={selectedUserBoundId}
              onSelectUserBound={setSelectedUserBoundId}
              onFocusUserBound={handleFocusUserBound}
              showUserBoundViolations={showUserBoundViolations}
              onShowUserBoundViolationsChange={setShowUserBoundViolations}
              boundDrawMode={boundDrawMode}
              onBoundDrawModeChange={handleBoundDrawModeChange}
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
              onOpenConfluence={openPublishDialog}
              detailLoadSeq={isSecondaryFocused ? focusedSecondaryBinding.detailLoadSeq : detailLoadSeq}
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
      )}

      <FloorplanContextMenu
        menu={contextMenu}
        paneCount={paneCount}
        isSplit={isSplit}
        cameraSync={cameraSync}
        canAddWindowTab={!isSplit}
        onClose={() => setContextMenu(null)}
        onSplit={handleSplitPane}
        onClosePane={handleCloseSplitPane}
        onUnsplitAll={handleUnsplitAll}
        onSwapPanes={paneCount === 2 ? handleSwapTwoPanes : undefined}
        onToggleCameraSync={handleToggleCameraSync}
        onFitPane={handleFitPane}
        onFitAllPanes={handleFitAllPanes}
        onAddWindowTab={!isSplit ? handleAddWindowTab : undefined}
      />

      {detail && detail.scene && (
        <OffscreenFloorplanCaptureHost
          hostRef={offscreenHostRef}
          scene={detail.scene}
          compareScene={detail.compare_scene}
          metrics={detail.metrics}
          cellPackStore={cellPackStore}
          ctsPackStore={ctsPackStore}
          routingPackStore={routingPackStore}
          targetLvtPct={primaryTargetLvtPct}
          vtSplitLlp={vtSplitLlp}
          ahbSramList={ahbSramList}
          userBounds={userBounds}
          boundAnalyses={boundAnalyses}
          showUserBoundViolations={showUserBoundViolations}
          overrides={overrides}
          datapaths={datapaths}
          reviewPins={reviewPins}
        />
      )}

      {detail && workspace && (
        <ConfluencePublishDialog
          open={publishOpen}
          onOpenChange={setPublishOpen}
          projectName={project?.name || ''}
          blockName={selectedBlock?.name || ''}
          blockId={selectedBlockId}
          fpVer={detail.fp_version.fp_ver}
          isTop={activeIsTop}
          projectConfluence={workspace.project_confluence}
          blockConfluence={workspace.block_confluence[selectedBlockId]}
          patStatus={workspace.confluence_pat}
          proposals={detail.proposals}
          extraAttachments={detail.attachments}
          publishes={detail.publishes}
          hasBist={Boolean(detail.scene?.bist_summary?.length)}
          hasDatapaths={datapaths.length > 0}
          hasMetrics={Boolean(detail.metrics)}
          overallVerdict={overallVerdict}
          onOverallVerdictChange={setOverallVerdict}
          summaryNote={summaryNote}
          onSummaryNoteChange={setSummaryNote}
          checklistTemplate={activeChecklistTpl}
          checklistVerdicts={checklistVerdicts}
          onChecklistVerdictsChange={setChecklistVerdicts}
          reviewPins={reviewPins}
          datapaths={datapaths}
          ahbSramList={ahbSramList}
          userBounds={userBounds}
          userBoundsSummary={userBoundsSummary}
          checklistViews={resolvedChecklistViews}
          customViews={customViews}
          onAddCustomView={handleAddCustomView}
          onRemoveCustomView={handleRemoveCustomView}
          onUpdateCustomViewCaption={handleUpdateCustomViewCaption}
          onCaptureAllChecklistViews={handleCaptureAllChecklistViews}
          activeInstancesSummary={activeInstancesSummary}
          ctsClocksSummary={ctsPackStore ? ctsPackStore.getOrderedClockSummaries() : []}
          siblingSteps={detail.sibling_steps || []}
          canWrite={canWrite}
          onSaveTargetConfig={async (scope, spaceKey, urlOrId) => {
            await floorplanRequest(auth.request, atlas.demo, atlas.catalog, `/projects/${encodeURIComponent(workspace.project_id)}/confluence-config`, {
              block_id: scope === 'block' ? selectedBlockId : null,
              space_key: spaceKey,
              parent_url_or_id: urlOrId,
            })
            await loadWorkspace()
          }}
          onSavePat={async token => {
            if (token === null) {
              await floorplanRequest(auth.request, atlas.demo, atlas.catalog, '/pat/remove', { expected_revision: workspace.confluence_pat.revision })
            } else {
              await floorplanRequest(auth.request, atlas.demo, atlas.catalog, '/pat', { token, expected_revision: workspace.confluence_pat.revision })
            }
            await loadWorkspace()
          }}
          onPreview={opts => floorplanRequest(auth.request, atlas.demo, atlas.catalog, `/versions/${encodeURIComponent(detail.fp_version.id)}/confluence-preview`, opts as unknown as Record<string, unknown>)}
          onPublish={async opts => {
            await floorplanRequest(auth.request, atlas.demo, atlas.catalog, `/versions/${encodeURIComponent(detail.fp_version.id)}/confluence-publish`, opts as unknown as Record<string, unknown>)
            await loadDetail(detail.fp_version.id, undefined, { forceReviewReset: true })
          }}
        />
      )}

      {workspace && (
        <ChecklistReuseDialog
          open={reuseOpen}
          onOpenChange={setReuseOpen}
          initialTab={reuseInitialTab}
          authRequest={auth.request}
          demo={atlas.demo}
          catalog={atlas.catalog}
          currentProjectId={workspace.project_id}
          currentProjectName={project?.name || workspace.project_name}
          currentBlockName={selectedBlock?.name || ''}
          isTop={activeIsTop}
          hasActiveVersion={Boolean(detail && detail.scene)}
          canWrite={canWrite}
          checklistTemplate={workspace.checklist_template}
          checklistVerdicts={checklistVerdicts}
          checklistViews={resolvedChecklistViews}
          customViews={customViews}
          ahbSramList={ahbSramList}
          scene={detail?.scene || null}
          cellPackStore={cellPackStore}
          ctsPackStore={ctsPackStore}
          onApplySettings={handleApplyReusedSettings}
          personalViewerPresets={personalViewerPresets}
          sharedViewerPresets={sharedViewerPresets}
          viewerPresetsLoading={viewerPresetsLoading}
          canManageSharedViewerPresets={canManageSharedViewerPresets}
          openWindowTabCount={openWindowTabCount}
          onRefreshViewerPresets={loadViewerPresets}
          onSaveViewerPreset={handleSaveViewerPreset}
          onDeleteViewerPreset={handleDeleteViewerPreset}
          onApplyViewerPreset={handleApplyViewerPreset}
          onCaptureViewerPresetDraft={captureViewerPresetDraft}
        />
      )}
    </main>
  )
}
