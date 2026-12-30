import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react'
import { clamp, round2 } from '@/lib/math'
import type { AtlasCatalog, AtlasProject } from '@/features/atlas/atlasContext'
import type { CanvasHandle, CanvasLayerKey, CanvasTool, CanvasViewState, ViewerTabItem } from '../FloorplanCanvas'
import type { InspectorTab } from '../FloorplanInspector'
import type { SplitPaneInspectorBinding, SplitPaneViewMode } from '../FloorplanSplitPane'
import type { ViewerPreset, ViewerPresetsResponse } from '../viewerPresets'
import type { CtsPanelTab } from '../CtsAnalyzerDock'
import { DENSITY_MAP_META, normalizeDensityMapMode, type DensityMapMode } from '../densityMap'
import type { CatalogVersionGroup, DesignStep } from '../designSteps'
import { extractGroupRulesFromLayers } from '../checklistReuse'
import type { ModuleLayer } from '../moduleContours'
import { DEFAULT_FLOW_STEP_MODE, normalizeDataFlowEdges, type DataFlowEdge, type FlowStepMode, type FlowStepUnit, type FlowView } from '../mermaidDataPath'
import type { CellPackStore } from '../cellPack'
import { DEFAULT_CTS_VIEW_STATE, type CtsPackStore, type CtsViewState } from '../ctsPack'
import {
  BIST_CHECKLIST_ITEM_ID,
  floorplanRequest,
  normalizeOffsetMap,
  type ChecklistTemplateItem,
  type ChecklistViewConfig,
  type ColorBy,
  type ConfluenceInstanceSummary,
  type FloorplanVersionDetail,
  type FloorplanVersionSummary,
  type FloorplanWorkspaceData,
} from '../floorplanApi'
import {
  allocateNextWindowTitle,
  createInitialWindowTab,
  normalizeChecklistViewsMap,
  useMeasuredStageBounds,
  type ViewerTabRecord,
} from './pageHelpers'
import type { OffscreenCaptureHostHandle } from './OffscreenCaptureHost'
import {
  buildDefaultChecklistViewForItem,
  buildDefaultHardMacroView,
} from './checklistViewDefaults'
import { useInspectorResize } from './useInspectorResize'
import type { AuthRequestFn } from './useFloorplanPackLoaders'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export interface UseViewerModeAndTabsControllerParams {
  authRequest: AuthRequestFn
  atlasCatalog: AtlasCatalog | null
  project: AtlasProject | undefined
  projectId: string
  areaProjectId: string
  selectedBlockId: string
  selectedBlockName?: string
  isTopBlock: boolean
  activeIsTop: boolean
  selectedFpId: string
  workspace: FloorplanWorkspaceData | null
  detail: FloorplanVersionDetail | null
  workspacePending: boolean
  detailPending: boolean
  activeVersionGroup: CatalogVersionGroup<FloorplanVersionSummary> | undefined
  activeStep: DesignStep | null
  primaryContextText: string
  cellPackStore: CellPackStore | null
  ctsPackStore: CtsPackStore | null
  ctsView: CtsViewState
  setCtsView: Dispatch<SetStateAction<CtsViewState>>
  ctsPanelTab: CtsPanelTab
  setCtsPanelTab: Dispatch<SetStateAction<CtsPanelTab>>
  activeDensityMap: DensityMapMode
  setActiveDensityMap: Dispatch<SetStateAction<DensityMapMode>>
  densityDeltaOn: boolean
  setDensityDeltaOn: Dispatch<SetStateAction<boolean>>
  setTool: Dispatch<SetStateAction<CanvasTool>>
  setSelectedSet: Dispatch<SetStateAction<Set<string>>>
  colorBy: ColorBy
  setColorBy: Dispatch<SetStateAction<ColorBy>>
  highlightAhbOnCanvas: boolean
  setHighlightAhbOnCanvas: Dispatch<SetStateAction<boolean>>
  moduleLayers: ModuleLayer[]
  setModuleLayers: (action: ModuleLayer[] | ((prev: ModuleLayer[]) => ModuleLayer[])) => void
  mermaidSource: string
  setMermaidSource: Dispatch<SetStateAction<string>>
  flowEdges: DataFlowEdge[]
  setFlowEdges: Dispatch<SetStateAction<DataFlowEdge[]>>
  flowView: FlowView | null
  setFlowView: Dispatch<SetStateAction<FlowView | null>>
  flowStepMode: FlowStepMode
  setFlowStepMode: Dispatch<SetStateAction<FlowStepMode>>
  flowStepUnit: FlowStepUnit
  setFlowStepUnit: Dispatch<SetStateAction<FlowStepUnit>>
  flowStep: number
  setFlowStep: Dispatch<SetStateAction<number>>
  selectedModule: string
  setSelectedModule: Dispatch<SetStateAction<string>>
  selectedInst: string
  setSelectedInst: Dispatch<SetStateAction<string>>
  selectedBistGroup: string
  setSelectedBistGroup: Dispatch<SetStateAction<string>>
  inspectorTab: InspectorTab
  setInspectorTab: Dispatch<SetStateAction<InspectorTab>>
  canvasHandleRef: RefObject<CanvasHandle | null>
  pendingCellPackDefaultRef: MutableRefObject<{ itemId: string; viewId: string; itemTitle: string } | null>
  topBusColorMap: Record<string, string>
  isSplit: boolean
  paneCount: number
  focusedPaneId: string
  paneOrderById: Map<string, number>
  primaryPaneMode: SplitPaneViewMode
  isSecondaryFocused: boolean
  focusedSecondaryBinding: SplitPaneInspectorBinding | null
  splitHostRef: RefObject<HTMLDivElement | null>
  splitWorkspaceRef: RefObject<HTMLDivElement | null>
}

export function useViewerModeAndTabsController({
  authRequest,
  atlasCatalog,
  project,
  projectId,
  areaProjectId,
  selectedBlockId,
  selectedBlockName,
  isTopBlock,
  activeIsTop,
  selectedFpId,
  workspace,
  detail,
  workspacePending,
  detailPending,
  activeVersionGroup,
  activeStep,
  primaryContextText,
  cellPackStore,
  ctsPackStore,
  ctsView,
  setCtsView,
  ctsPanelTab,
  setCtsPanelTab,
  activeDensityMap,
  setActiveDensityMap,
  densityDeltaOn,
  setDensityDeltaOn,
  setTool,
  setSelectedSet,
  colorBy,
  setColorBy,
  highlightAhbOnCanvas,
  setHighlightAhbOnCanvas,
  moduleLayers,
  setModuleLayers,
  mermaidSource,
  setMermaidSource,
  flowEdges,
  setFlowEdges,
  flowView,
  setFlowView,
  flowStepMode,
  setFlowStepMode,
  flowStepUnit,
  setFlowStepUnit,
  flowStep,
  setFlowStep,
  selectedModule,
  setSelectedModule,
  selectedInst,
  setSelectedInst,
  selectedBistGroup,
  setSelectedBistGroup,
  inspectorTab,
  setInspectorTab,
  canvasHandleRef,
  pendingCellPackDefaultRef,
  topBusColorMap,
  isSplit,
  paneCount,
  focusedPaneId,
  paneOrderById,
  primaryPaneMode,
  isSecondaryFocused,
  focusedSecondaryBinding,
  splitHostRef,
  splitWorkspaceRef,
}: UseViewerModeAndTabsControllerParams) {
  const { t } = useTranslation()
  const [checklistViews, setChecklistViews] = useState<Record<string, ChecklistViewConfig[]>>({})
  const [activeChecklistView, setActiveChecklistView] = useState<{
    itemId: string
    viewId: string
    itemNumber: number
    itemTitle: string
  } | null>(null)
  const [customViews, setCustomViews] = useState<ChecklistViewConfig[]>([])
  const [activeCustomViewId, setActiveCustomViewId] = useState<string | null>(null)
  const [inspectorWidthOverride, setInspectorWidthOverride] = useState<'auto' | 'narrow' | 'wide'>('auto')
  const [wizardStep, setWizardStep] = useState<number | 'summary'>(0)
  const [viewerTabs, setViewerTabs] = useState<ViewerTabRecord[]>(() => [createInitialWindowTab('layout')])
  const [activeViewerTabId, setActiveViewerTabId] = useState<string>('win-1')
  const [pendingViewerTabId, setPendingViewerTabId] = useState<string | null>(null)
  const [viewTransitionLabel, setViewTransitionLabel] = useState('')

  const [personalViewerPresets, setPersonalViewerPresets] = useState<ViewerPreset[]>([])
  const [sharedViewerPresets, setSharedViewerPresets] = useState<ViewerPreset[]>([])
  const [canManageSharedViewerPresets, setCanManageSharedViewerPresets] = useState(false)
  const [viewerPresetsLoading, setViewerPresetsLoading] = useState(false)
  const viewerPresetsReqSeqRef = useRef(0)

  const [showStepProgression, setShowStepProgression] = useState(false)
  const [topReviewMode, setTopReviewMode] = useState<'planner' | 'viewer'>('planner')
  const [blankTopSpec, setBlankTopSpec] = useState<{ dieW: number; dieH: number; populate: boolean } | null>(null)
  const [blankTopDieWInput, setBlankTopDieWInput] = useState('3000')
  const [blankTopDieHInput, setBlankTopDieHInput] = useState('2400')
  const [blankTopPopulateInput, setBlankTopPopulateInput] = useState(true)

  const offscreenHostRef = useRef<OffscreenCaptureHostHandle | null>(null)
  const offscreenCaptureGenRef = useRef(0)
  const suppressViewSyncRef = useRef(false)
  const applyGenRef = useRef(0)
  const viewerTabsRef = useRef<ViewerTabRecord[]>(viewerTabs)
  const activeViewerTabIdRef = useRef<string>(activeViewerTabId)
  const lastWindowTabIdRef = useRef<string>('win-1')
  const inspectorTabRef = useRef<InspectorTab>(inspectorTab)
  inspectorTabRef.current = inspectorTab
  const viewTransitionGenRef = useRef(0)
  const viewTransitionRafsRef = useRef<number[]>([])

  useEffect(() => {
    setBlankTopSpec(null)
    if (isTopBlock) setTopReviewMode('planner')
  }, [projectId, selectedBlockId, isTopBlock])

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

  const resetViewerTabsForVersion = useCallback((d: FloorplanVersionDetail) => {
    setChecklistViews(normalizeChecklistViewsMap(d.review.checklist_views))
    setCustomViews(d.review.custom_views || [])
    setActiveChecklistView(null)
    setActiveCustomViewId(null)
    pendingCellPackDefaultRef.current = null
    const initialWin = createInitialWindowTab(inspectorTabRef.current)
    commitViewerTabs([initialWin], initialWin.id)
    lastWindowTabIdRef.current = initialWin.id
    setPendingViewerTabId(null)
  }, [commitViewerTabs, pendingCellPackDefaultRef])

  useEffect(() => {
    setActiveChecklistView(null)
    setActiveCustomViewId(null)
    const initialWin = createInitialWindowTab(inspectorTabRef.current)
    commitViewerTabs([initialWin], initialWin.id)
    lastWindowTabIdRef.current = initialWin.id
    setPendingViewerTabId(null)
  }, [selectedFpId, commitViewerTabs])

  const loadViewerPresets = useCallback(async (signal?: AbortSignal) => {
    const reqSeq = ++viewerPresetsReqSeqRef.current
    setViewerPresetsLoading(true)
    try {
      const res = await floorplanRequest<ViewerPresetsResponse>(
        authRequest, '/viewer-presets', undefined, signal,
      )
      if (signal?.aborted || viewerPresetsReqSeqRef.current !== reqSeq) return
      setPersonalViewerPresets(res.personal || [])
      setSharedViewerPresets(res.shared || [])
      setCanManageSharedViewerPresets(Boolean(res.can_manage_shared))
    } catch {
      // Non-fatal background fetch; user sees feedback if they explicitly save/refresh
    } finally {
      if (viewerPresetsReqSeqRef.current === reqSeq) setViewerPresetsLoading(false)
    }
  }, [authRequest])

  useEffect(() => {
    if (!atlasCatalog) return
    const ctrl = new AbortController()
    void loadViewerPresets(ctrl.signal)
    return () => ctrl.abort()
  }, [atlasCatalog, loadViewerPresets])

  const activeChecklistTpl: ChecklistTemplateItem[] = activeIsTop
    ? (workspace?.checklist_template.top_items || [])
    : (workspace?.checklist_template.subblock_items || [])
  const activeChecklistItems = useMemo(
    () => activeChecklistTpl.filter(i => i.active),
    [activeChecklistTpl],
  )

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
          label: layer.groupId ? (layer.groupName || t('그룹')) : layer.path,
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
        path: k.startsWith('grp:') ? t('{{label}} ({{count}}개)', { label: e.label, count: e.members }) : e.label,
        color: e.color,
        cell_count: e.cellCount,
        area_um2: round2(e.areaUm2),
        macro_count: e.macroSet.size,
      }
    })
  }, [summaryModuleLayers, cellPackStore, detail?.scene, t])

  const buildDefaultViewForItem = useCallback(
    (itemId: string, itemTitle: string, viewId = 'v1'): ChecklistViewConfig =>
      buildDefaultChecklistViewForItem({
        itemId,
        itemTitle,
        viewId,
        cellPackStore,
        scene: detail?.scene,
        blockName: selectedBlockName,
        topBusColorByName: topBusColorMap,
      }),
    [cellPackStore, detail?.scene, selectedBlockName, topBusColorMap],
  )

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
  }, [cellPackStore, activeChecklistView, buildDefaultViewForItem, pendingCellPackDefaultRef, setModuleLayers])

  const applyViewConfigToViewer = useCallback((cfg: ChecklistViewConfig) => {
    const gen = ++applyGenRef.current
    suppressViewSyncRef.current = true
    setTool('inspect')
    setSelectedSet(new Set())
    setColorBy(cfg.colorBy === 'bist' ? 'bist' : 'kind')
    setHighlightAhbOnCanvas(Boolean(cfg.highlightAhb))
    setModuleLayers(cfg.moduleLayers || [])
    setMermaidSource(typeof cfg.mermaidSource === 'string' ? cfg.mermaidSource : '')
    setFlowEdges(normalizeDataFlowEdges(cfg.flowEdges))
    setFlowView(cfg.flowView ?? null)
    setFlowStepMode(cfg.flowStepMode ?? DEFAULT_FLOW_STEP_MODE)
    setFlowStepUnit(cfg.flowStepUnit ?? 'stage')
    setFlowStep(cfg.flowStep ?? 1)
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
      cellOpacity: 1.0,
      cellBlurStrength: 1.0,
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
  }, [
    canvasHandleRef,
    setColorBy,
    setCtsView,
    setFlowEdges,
    setFlowView,
    setHighlightAhbOnCanvas,
    setMermaidSource,
    setModuleLayers,
    setSelectedBistGroup,
    setSelectedInst,
    setSelectedModule,
    setSelectedSet,
    setTool,
  ])

  const withCtsNames = useCallback((view: CtsViewState): CtsViewState => {
    const clockName = view.clockId !== null && view.clockId !== undefined
      ? (ctsPackStore?.clockById.get(view.clockId)?.name ?? view.clockName ?? null)
      : null
    const boundName = view.selectedBoundId !== null && view.selectedBoundId !== undefined
      ? (ctsPackStore?.index.bounds.find(b => b.id === view.selectedBoundId)?.name ?? view.boundName ?? null)
      : null
    const longestPathClockIds = Array.isArray(view.longestPathClockIds) ? view.longestPathClockIds : []
    const longestPathClockNames = longestPathClockIds.length > 0
      ? longestPathClockIds
        .map(id => ctsPackStore?.clockById.get(id)?.name)
        .filter((nm): nm is string => Boolean(nm))
      : (view.longestPathClockNames || [])
    return {
      ...view,
      clockName,
      boundName,
      longestPathClockIds,
      longestPathClockNames,
      showLongestPathGenPoints: view.showLongestPathGenPoints !== false,
      showLongestPathSinks: view.showLongestPathSinks !== false,
    }
  }, [ctsPackStore])

  function mergeLiveIntoViewConfig(cfg: ChecklistViewConfig, liveCanvas: CanvasViewState | undefined): ChecklistViewConfig {
    const nextRules = extractGroupRulesFromLayers(moduleLayers, true)
    return {
      ...cfg,
      colorBy,
      highlightAhb: highlightAhbOnCanvas,
      moduleLayers: moduleLayers.map(l => ({ ...l })),
      groupRules: nextRules.length ? nextRules : (cfg.moduleLayers.length === 0 ? cfg.groupRules : undefined),
      ...(mermaidSource.trim() ? { mermaidSource } : { mermaidSource: undefined }),
      ...(flowEdges.length > 0 ? { flowEdges } : { flowEdges: undefined }),
      flowView: flowView ?? undefined,
      ...(flowEdges.length > 0 ? { flowStepMode, flowStepUnit, flowStep } : { flowStepMode: undefined, flowStepUnit: undefined, flowStep: undefined }),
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
        cellOpacity: 1.0,
        cellBlurStrength: 1.0,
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
      ...(mermaidSource.trim() ? { mermaidSource } : {}),
      ...(flowEdges.length > 0 ? { flowEdges } : {}),
      ...(flowView ? { flowView } : {}),
      ...(flowEdges.length > 0 ? { flowStepMode, flowStepUnit, flowStep } : {}),
      selectedModule,
      selectedInst,
      selectedBistGroup,
      highlightAhb: highlightAhbOnCanvas,
      zoom: curCanvas?.zoom ?? 1,
      panX: curCanvas?.panX ?? 0,
      panY: curCanvas?.panY ?? 0,
      cellOpacity: 1.0,
      cellBlurStrength: 1.0,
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
        depth: t('CTS Clock Depth 분포'),
        subtree: t('CTS Subtree (Branch) 분포'),
        icg: t('CTS ICG 도메인 분포'),
        bound: t('CTS Bound 이탈 확인'),
        latency: t('CTS Sink Latency 분포'),
        skew: t('CTS Sink Skew 분포'),
        slew: t('CTS Slew 분포'),
        clock: t('CTS Clock Domain 분포'),
      }
      const routeTag = ctsView.routeColorBy === 'metal' && (ctsView.showTrunkRoutes || ctsView.showLeafRoutes) ? ` ${t('· Metal 배선')}` : ''
      return `${modeLabel[ctsView.colorBy] || 'CTS Clock Tree'}${routeTag}${zoomTag}`
    }
    if (moduleLayers.length > 0) {
      const names = moduleLayers.slice(0, 2).map(l => l.path.split('/').pop() || l.path).join(', ')
      const extra = moduleLayers.length > 2 ? ` ${t('외 {{excludedNameCount}}', { excludedNameCount: moduleLayers.length - 2 })}` : ''
      return t('Instance 배치 · {{names}}{{extra}}{{zoomTag}}', { names, extra, zoomTag })
    }
    const activeDensity = normalizeDensityMapMode(curCanvas?.densityMap)
    if (activeDensity !== 'off') {
      return `${DENSITY_MAP_META[activeDensity].shortLabel}${zoomTag}`
    }
    if (highlightAhbOnCanvas) return t('AHB Access Memory 배치{{zoomTag}}', { zoomTag })
    if (colorBy === 'bist') return t('Memory BIST Group 배치{{zoomTag}}', { zoomTag })
    return t('Floorplan 뷰 #{{nextIdx}}{{zoomTag}}', { nextIdx, zoomTag })
  }

  // Fullscreen, Floating Legend Panel & AI Command Bar UI State
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [floatingNavCollapsed, setFloatingNavCollapsed] = useState(false)
  const [floatingNavRightSpan, setFloatingNavRightSpan] = useState(0)
  const [floatingNavInteracting, setFloatingNavInteracting] = useState(false)
  const [floatingZOrder, setFloatingZOrder] = useState<readonly ('cts' | 'pt' | 'mod' | 'nav' | 'ai')[]>(['cts', 'pt', 'mod', 'nav', 'ai'])
  const [aiCommandCollapsed, setAiCommandCollapsed] = useState(true)
  const [aiFocusSignal, setAiFocusSignal] = useState(0)
  const [aiInteracting, setAiInteracting] = useState(false)
  const [splitWorkspaceHeight, setSplitWorkspaceHeight] = useState(720)
  const workspaceGridRef = useRef<HTMLDivElement>(null)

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

  const showTopPlannerWorkspace = Boolean(
    !isSplit &&
    project &&
    areaProjectId &&
    (blankTopSpec !== null || (activeIsTop && topReviewMode === 'planner' && Boolean(detail?.scene))),
  )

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
    if (!isFullscreen) {
      setFloatingNavRightSpan(0)
      setFloatingNavInteracting(false)
      return
    }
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
  }, [isSplit, isFullscreen, detail?.scene, showStepProgression, splitWorkspaceRef])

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
    const baseCts = baseCfg.cts || DEFAULT_CTS_VIEW_STATE
    const smartColorBy = (
      opts?.overrideCtsEnabled === true
      && !baseCts.enabled
      && baseCts.colorBy === 'depth'
      && ctsPackStore
    )
      ? ctsPackStore.getRecommendedColorMode()
      : baseCts.colorBy
    const effectiveCfg = opts?.overrideCtsEnabled !== undefined
      ? {
          ...baseCfg,
          cts: { ...baseCts, enabled: opts.overrideCtsEnabled, colorBy: smartColorBy },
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
    const normalizedTitle = typeof customTitle === 'string' ? customTitle.trim().slice(0, 60) : ''
    const title = normalizedTitle || allocateNextWindowTitle(flushedTabs)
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
      return idx >= 0 ? t('체크리스트 #{{idx}}', { idx: idx + 1 }) : tab.title
    }
    if (tab.kind === 'custom' && tab.customViewId) {
      const idx = customViews.findIndex(v => v.id === tab.customViewId)
      return idx >= 0 ? t('추가 뷰 {{idx}}', { idx: idx + 1 }) : tab.title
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
    scheduleViewTransition(t('{{target}} 불러오는 중…', { target: describeViewerTab(target) }), () => {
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
    scheduleViewTransition(t('{{nextLabel}} 복원 중…', { nextLabel }), () => {
      tabActionsRef.current.closeViewerTabNow(tabId)
    })
  }

  function handleAddWindowTab(customTitle?: string) {
    const nextTitle = typeof customTitle === 'string' ? customTitle : undefined
    scheduleViewTransition(t('새 Window 탭 여는 중…'), () => {
      tabActionsRef.current.addWindowTabNow(nextTitle)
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
    const clampedTo = clamp(toIndex, 0, curTabs.length - 1)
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
      if (ctsPackStore && !ctsView.enabled) {
        const nextColorBy = ctsView.colorBy === 'depth' ? ctsPackStore.getRecommendedColorMode() : ctsView.colorBy
        handleCtsViewChange({ ...ctsView, enabled: true, colorBy: nextColorBy })
      }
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

  function isCurrentTabWindow(): boolean {
    const tab = viewerTabsRef.current.find(t => t.id === activeViewerTabIdRef.current)
    return tab ? tab.kind === 'window' : (!activeChecklistView && !activeCustomViewId)
  }

  function handleToolChange(nextTool: CanvasTool) {
    if (nextTool === 'pin' && isCurrentTabWindow()) return
    setTool(nextTool)
    if (nextTool === 'sandbox' && ctsView.enabled) {
      handleExitCtsOnly()
    }
  }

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
          title: i18n.t('{{title}}{{modeHint}} · 조회 전용', { title: t.title, modeHint }),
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
          title: i18n.t('{{badge}} {{label}}{{subBadge}} · 체크리스트 자동 반영', { badge, label, subBadge: subBadge ? ` ${i18n.t('(뷰 {{subBadge}})', { subBadge })}` : '' }),
          closable: true,
          renameable: false,
        }
      }
      const cIdx = customViews.findIndex(v => v.id === t.customViewId)
      const cv = cIdx >= 0 ? customViews[cIdx] : null
      const badge = cIdx >= 0 ? i18n.t('추가 {{cIdx}}', { cIdx: cIdx + 1 }) : i18n.t('추가')
      const label = cv?.caption || t.title
      return {
        id: t.id,
        kind: 'custom',
        badge,
        label,
        title: i18n.t('{{badge}} · {{label}} · Confluence 자동 반영', { badge, label }),
        closable: true,
        renameable: false,
      }
    })
  }, [viewerTabs, activeViewerTabId, activeChecklistItems, resolvedChecklistViews, customViews, ctsView.enabled, t])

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
          badgeLabel: t('추가 뷰 {{idx}}', { idx: idx + 1 }),
          itemTitle: t('Confluence Floorplan 추가 뷰'),
          viewIndex: idx,
          viewCount: customViews.length,
          viewCaption: customViews[idx].caption || t('Floorplan 뷰 #{{idx}}', { idx: idx + 1 }),
        }
      }
    }
    return null
  }, [activeChecklistView, activeChecklistItems, activeCustomViewId, customViews, resolvedChecklistViews, t])

  const isWindowTabActive = useMemo(() => {
    const activeTab = viewerTabs.find(t => t.id === activeViewerTabId)
    return activeTab ? activeTab.kind === 'window' : (!activeChecklistView && !activeCustomViewId)
  }, [viewerTabs, activeViewerTabId, activeChecklistView, activeCustomViewId])

  const openWindowTabCount = useMemo(
    () => viewerTabs.filter(t => t.kind === 'window').length,
    [viewerTabs],
  )

  const activeFocusedInspectorTab: InspectorTab = isSecondaryFocused && focusedSecondaryBinding
    ? focusedSecondaryBinding.inspectorTab
    : inspectorTab
  const activeFocusedCtsPanelTab: CtsPanelTab = isSecondaryFocused && focusedSecondaryBinding
    ? focusedSecondaryBinding.ctsPanelTab
    : ctsPanelTab
  const activeFocusedCtsPackStore = isSecondaryFocused && focusedSecondaryBinding
    ? focusedSecondaryBinding.ctsPackStore
    : ctsPackStore
  const isCtsPanelActive = activeFocusedInspectorTab === 'cts' && Boolean(activeFocusedCtsPackStore)
  const isAutoWideInspector = isCtsPanelActive && (activeFocusedCtsPanelTab === 'sinks' || activeFocusedCtsPanelTab === 'tree')

  const inspectorResize = useInspectorResize({
    isCtsPanelActive,
    isAutoWideInspector,
    inspectorWidthOverride,
    setInspectorWidthOverride,
  })

  const fullscreenBounds = useMeasuredStageBounds(
    workspaceGridRef,
    splitHostRef,
    isSplit,
    { w: 1280, h: 800, topInset: 85, bottomInset: 32 },
    isFullscreen,
    [showTopPlannerWorkspace, workspacePending, detailPending, primaryPaneMode, detail?.scene],
  )

  const aiStageBounds = useMeasuredStageBounds(
    splitWorkspaceRef,
    splitHostRef,
    isSplit,
    { w: 1000, h: 680, topInset: 85, bottomInset: 32 },
    true,
    [isFullscreen, showTopPlannerWorkspace, workspacePending, detailPending, primaryPaneMode, detail?.scene, inspectorResize.effectiveInspectorWidth],
  )

  const focusedPaneNumber = paneOrderById.get(focusedPaneId) || 1
  const focusedContextText = isSecondaryFocused && focusedSecondaryBinding
    ? focusedSecondaryBinding.contextText
    : primaryContextText

  const fullscreenContextLabel = useMemo(() => {
    if (isSplit) {
      return t('{{count}}분할 · 포커스 창 {{focusedPaneNumber}}{{focusedContextText}}', { count: paneCount, focusedPaneNumber, focusedContextText: focusedContextText ? ` (${focusedContextText})` : '' })
    }
    const parts: string[] = []
    if (selectedBlockName) parts.push(selectedBlockName)
    const verLabel = activeVersionGroup?.label || detail?.fp_version?.fp_ver
    if (verLabel) parts.push(verLabel)
    if (activeStep) parts.push(activeStep.toUpperCase())
    return parts.join(' · ')
  }, [isSplit, paneCount, focusedPaneNumber, focusedContextText, selectedBlockName, activeVersionGroup?.label, detail?.fp_version?.fp_ver, activeStep, t])

  const activeInspectorTabLabel: string =
    activeFocusedInspectorTab === 'cts'
      ? 'CTS · Clock'
      : activeFocusedInspectorTab === 'metrics'
        ? 'Area · LVT'
        : activeFocusedInspectorTab === 'review'
          ? t('체크리스트')
          : 'Hard Macro'

  const floatingPanelZIndex = useMemo(() => ({
    mod: 13 + floatingZOrder.indexOf('mod'),
    cts: 13 + floatingZOrder.indexOf('cts'),
    pt: 13 + floatingZOrder.indexOf('pt'),
    nav: 13 + floatingZOrder.indexOf('nav'),
    ai: 13 + floatingZOrder.indexOf('ai'),
  }), [floatingZOrder])

  const fsStageH = Math.max(360, fullscreenBounds.h - fullscreenBounds.topInset - fullscreenBounds.bottomInset)
  const floatingNavDefaultWidth = clamp(
    inspectorResize.effectiveInspectorWidth || (fullscreenBounds.w >= 2560 ? 520 : 430),
    360,
    680,
  )
  const floatingNavDefaultHeight = Math.max(
    340,
    Math.min(Math.max(340, fsStageH - 124), Math.max(840, Math.round(fsStageH * 0.68))),
  )

  return {
    checklistViews,
    setChecklistViews,
    activeChecklistView,
    setActiveChecklistView,
    customViews,
    setCustomViews,
    activeCustomViewId,
    setActiveCustomViewId,
    inspectorWidthOverride,
    setInspectorWidthOverride,
    wizardStep,
    setWizardStep,
    viewerTabs,
    activeViewerTabId,
    pendingViewerTabId,
    viewTransitionLabel,
    viewTransitionBusy: Boolean(viewTransitionLabel),
    personalViewerPresets,
    setPersonalViewerPresets,
    sharedViewerPresets,
    setSharedViewerPresets,
    canManageSharedViewerPresets,
    viewerPresetsLoading,
    loadViewerPresets,
    showStepProgression,
    setShowStepProgression,
    topReviewMode,
    setTopReviewMode,
    blankTopSpec,
    setBlankTopSpec,
    blankTopDieWInput,
    setBlankTopDieWInput,
    blankTopDieHInput,
    setBlankTopDieHInput,
    blankTopPopulateInput,
    setBlankTopPopulateInput,
    showTopPlannerWorkspace,
    offscreenHostRef,
    offscreenCaptureGenRef,
    suppressViewSyncRef,
    viewerTabsRef,
    activeViewerTabIdRef,
    lastWindowTabIdRef,
    inspectorTabRef,
    commitViewerTabs,
    cancelPendingViewTransition,
    scheduleViewTransition,
    resetViewerTabsForVersion,
    activeChecklistTpl,
    activeChecklistItems,
    activeInstancesSummary,
    buildDefaultViewForItem,
    resolvedChecklistViews,
    applyViewConfigToViewer,
    withCtsNames,
    buildFlushedViews,
    flushActiveViewToState,
    buildCurrentViewConfig,
    suggestCustomViewCaption,
    handleCtsViewChange,
    handleToggleDensityMap,
    handleCtsPanelTabChange,
    openCtsPanelSubTab,
    flushActiveTabSnapshot,
    activateWindowTab,
    activateViewerTabRecord,
    handleSelectViewerTab,
    handleCloseViewerTab,
    handleAddWindowTab,
    handleRenameViewerTab,
    handleReorderViewerTabs,
    handleInspectorTabChange,
    handleEnterHardMacroTab,
    handleEnterCtsTab,
    handleToolChange,
    isCurrentTabWindow,
    viewerTabItems,
    activeChecklistBanner,
    isWindowTabActive,
    openWindowTabCount,
    isFullscreen,
    setIsFullscreen,
    floatingNavCollapsed,
    setFloatingNavCollapsed,
    floatingNavRightSpan,
    setFloatingNavRightSpan,
    floatingNavInteracting,
    setFloatingNavInteracting,
    floatingZOrder,
    aiCommandCollapsed,
    aiFocusSignal,
    aiInteracting,
    setAiInteracting,
    splitWorkspaceHeight,
    workspaceGridRef,
    bringFloatingPanelToFront,
    handleToggleAiCommandBar,
    handleToggleFullscreen,
    handleToggleFloatingNav,
    isCtsPanelActive,
    fullscreenBounds,
    aiStageBounds,
    focusedPaneNumber,
    focusedContextText,
    fullscreenContextLabel,
    activeInspectorTabLabel,
    floatingPanelZIndex,
    floatingNavDefaultWidth,
    floatingNavDefaultHeight,
    ...inspectorResize,
  }
}
