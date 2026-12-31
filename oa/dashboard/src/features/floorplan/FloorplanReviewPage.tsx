import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LoaderCircle, Terminal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { extractErrorMessage } from '@/lib/apiErrors'
import { isExplicitTopBlock, isProjectTopBlock, useAtlasScopedProject } from '@/features/atlas/atlasContext'
import { useShareLink } from '@/features/atlas/shareLinkContext'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { Toast } from '@/components/ui/toast'
import type { FloorplanStaScope } from './canvas/useFloorplanStaDb'
import type { CanvasHandle } from './FloorplanCanvas'
import type { InspectorTab } from './FloorplanInspector'
import type { FloorplanContextMenuState } from './FloorplanContextMenu'
import type { PaneDbSource, PaneInitialViewConfig, SecondaryPaneController, SplitPaneInspectorBinding, SplitPaneViewMode } from './FloorplanSplitPane'
import { PRIMARY_PANE_ID, computeSplitLayout, createSinglePaneTree, type SplitNode } from './splitLayout'
import type { ReuseDialogTab } from './ChecklistReuseDialog'
import { StepProgressionPanel } from './StepProgressionPanel'
import { rememberInspectorTab, rememberLayers, rememberedInspectorTab, rememberedLayers } from './page/viewMemory'
import type { CanvasViewState } from './canvas/types'
import { TopFloorplanWorkspace, type TopShareHandle } from './TopFloorplanWorkspace'
import { AutoPlacementDock } from './AutoPlacementDock'
import { normalizeDesignStep, type DesignStep } from './designSteps'
import { DEFAULT_CTS_VIEW_STATE, type CtsViewState } from './ctsPack'
import { DEFAULT_SCAN_VIEW_STATE, type ScanPanelTab, type ScanViewState } from './scanPack'
import { DEFAULT_PMK_VIEW_STATE, type PmkViewState } from './pmkPack'
import type { CellKindFilter } from './cellNamePack'
import type { ViewerPresetViewEntry } from './viewerPresets'
import { normalizeViewerCtsPanelTab, normalizeViewerInspectorTab } from './viewerPresets'
import { createInitialWindowTab, type ViewerTabRecord } from './page/pageHelpers'
import { buildDefaultHardMacroView } from './page/checklistViewDefaults'
import {
  floorplanRequest,
  type AhbSramEntry,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type DatapathFlow,
  type FloorplanVersionDetail,
  type FloorplanWorkspaceData,
  type MacroOverride,
  type ReviewPin,
} from './floorplanApi'
import './floorplan.css'
import { FloorplanTopbar } from './page/FloorplanTopbar'
import { FloorplanWorkspaceGridView } from './page/FloorplanWorkspaceGridView'
import { FloorplanReviewDialogs } from './page/FloorplanReviewDialogs'
import { useFloorplanVersionSession, type FloorplanVersionSessionCallbacks } from './page/useFloorplanVersionSession'
import { useBoundsAndBlockagesController } from './page/useBoundsAndBlockagesController'
import { useUtilAndMermaidController } from './page/useUtilAndMermaidController'
import { useViewerModeAndTabsController } from './page/useViewerModeAndTabsController'
import { useChecklistViewsController } from './page/useChecklistViewsController'
import { useViewerPresetsAndReuse } from './page/useViewerPresetsAndReuse'
import { FloorplanLanding, defaultBlockOf, porVersionOf, rememberFloorplanBlock } from './page/FloorplanLanding'
import { useSplitWorkspaceController } from './page/useSplitWorkspaceController'
import { usePpaFloorplanBridge } from './page/usePpaFloorplanBridge'
import { useSchematicAndTopBusState, useSchematicAndTopBusSync } from './page/useSchematicAndTopBusSync'
import { useAutoPlacementController } from './page/useAutoPlacementController'
import { useFloorplanCommandHost } from './page/useFloorplanCommandHost'
import { TOP_PLAN_WORK, useUnsavedReview } from './page/useUnsavedReview'
import { runAfterUnsavedCheck, setUnsavedWork } from '@/lib/unsavedWork'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export default function FloorplanReviewPage() {
  const { t } = useTranslation()
  const { atlas, projects, projectId, project, areaProjectId } = useAtlasScopedProject()
  const shareLink = useShareLink()
  const auth = useDashboardAuth(true)
  const navigateDashboard = useDashboardNavigation()
  const blocks = project?.blocks || []

  const initialUrlFpRef = useRef<string>(
    typeof window !== 'undefined' ? (new URLSearchParams(window.location.search).get('fp') || '') : '',
  )
  const initialUrlCmpRef = useRef<string>(
    typeof window !== 'undefined' ? (new URLSearchParams(window.location.search).get('cmp') || '') : '',
  )
  const initialUrlTopModeRef = useRef<'planner' | 'viewer' | null>(
    typeof window !== 'undefined'
      ? (() => {
          const m = new URLSearchParams(window.location.search).get('mode')
          return m === 'planner' || m === 'viewer' ? m : null
        })()
      : null,
  )
  const [activeTopPlanId, setActiveTopPlanId] = useState<string>(() =>
    typeof window !== 'undefined' ? (new URLSearchParams(window.location.search).get('plan') || '') : '',
  )
  const topShareHandleRef = useRef<TopShareHandle | null>(null)
  const [pendingTopShare, setPendingTopShare] = useState<Record<string, unknown> | null>(null)
  const [pendingViewerShare, setPendingViewerShare] = useState<Record<string, unknown> | null>(null)
  const suppressViewMemoryRef = useRef(false)

  const initialStaLinkRef = useRef<{ open: boolean; scenario?: string; check?: string; endpoint?: string } | null>(
    typeof window !== 'undefined'
      ? (() => {
          const sp = new URLSearchParams(window.location.search)
          if (sp.get('sta_open') !== '1' && !sp.get('sta_ep') && !sp.get('sta_scenario')) return null
          return {
            open: true,
            scenario: sp.get('sta_scenario') || undefined,
            check: sp.get('sta_check') || undefined,
            endpoint: sp.get('sta_ep') || undefined,
          }
        })()
      : null,
  )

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

  // The home button and browser back drop the block from the URL, which returns to the block picker.
  const previousScopeRef = useRef(atlas.scope)
  useEffect(() => {
    const previous = previousScopeRef.current
    previousScopeRef.current = atlas.scope
    const { projectId: nextProject, blockId: nextBlock } = atlas.scope
    if (previous.blockId && !nextBlock && (!nextProject || nextProject === previous.projectId)) setSelectedBlockId('')
  }, [atlas.scope.projectId, atlas.scope.blockId])
  // Never guess a block: without one from the URL or the user, the picker is shown.
  useEffect(() => {
    if (!blocks.length) { setSelectedBlockId(''); return }
    const scopedBlock = atlas.scope.blockId
      ? blocks.find(b => b.id === atlas.scope.blockId || b.area_id === atlas.scope.blockId)
      : null
    if (scopedBlock && selectedBlockId !== (scopedBlock.area_id || scopedBlock.id)) {
      setSelectedBlockId(scopedBlock.area_id || scopedBlock.id)
      return
    }
    if (selectedBlockId && !blocks.some(b => (b.area_id || b.id) === selectedBlockId)) {
      // A block opened by its catalog id follows its linked id once bound; anything unknown goes back to the picker.
      const named = blocks.find(b => b.id === selectedBlockId)
      setSelectedBlockId(named ? named.area_id || named.id : '')
    }
  }, [atlas.scope.blockId, blocks, selectedBlockId])

  const selectedBlock = blocks.find(b => (b.area_id || b.id) === selectedBlockId || b.id === selectedBlockId)
  const isTopBlock = isProjectTopBlock(project, selectedBlock)
  const isExplicitTop = isExplicitTopBlock(project, selectedBlock)
  const canWrite = Boolean(project?.can_write ?? true)
  const canSetTopBlock = Boolean(project && (canWrite || atlas.catalog?.can_manage_catalog))

  // Working review & dialog state
  const [savingReview, setSavingReview] = useState(false)
  const [notice, setNotice] = useState('')
  const [publishOpen, setPublishOpen] = useState(false)
  const [reuseOpen, setReuseOpen] = useState(false)
  const [reuseInitialTab, setReuseInitialTab] = useState<ReuseDialogTab>('project')
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(() => rememberedInspectorTab(auth.session?.user_id || ''))
  const [overrides, setOverrides] = useState<Map<string, MacroOverride>>(new Map())
  const [overallVerdict, setOverallVerdict] = useState<'PENDING' | 'PASS' | 'WARN' | 'ACTION'>('PENDING')
  const [summaryNote, setSummaryNote] = useState('')
  const [checklistVerdicts, setChecklistVerdicts] = useState<ChecklistVerdict[]>([])
  const [reviewPins, setReviewPins] = useState<ReviewPin[]>([])
  const [datapaths, setDatapaths] = useState<DatapathFlow[]>([])
  const [ahbSramList, setAhbSramList] = useState<AhbSramEntry[]>([])
  const [highlightAhbOnCanvas, setHighlightAhbOnCanvas] = useState(false)

  // Split-window layout state
  const [splitRoot, setSplitRoot] = useState<SplitNode>(() => createSinglePaneTree())
  const [primaryPaneMode, setPrimaryPaneMode] = useState<SplitPaneViewMode>('layout')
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
  const canvasHandleRef = useRef<CanvasHandle | null>(null)
  const pendingCellPackDefaultRef = useRef<{ itemId: string; viewId: string; itemTitle: string } | null>(null)
  const pendingPrimaryViewRef = useRef<{ fpId: string; view: PaneInitialViewConfig } | null>(null)
  const compareApplyNonceRef = useRef(0)
  const [primaryViewApplyTick, setPrimaryViewApplyTick] = useState(0)

  const splitLayout = useMemo(() => computeSplitLayout(splitRoot), [splitRoot])
  const paneCount = splitLayout.leaves.length
  const isSplit = paneCount > 1
  const paneOrderById = useMemo(
    () => new Map(splitLayout.leaves.map(l => [l.paneId, l.orderIndex + 1])),
    [splitLayout.leaves],
  )
  const focusedPaneIdRef = useRef(focusedPaneId)
  focusedPaneIdRef.current = focusedPaneId
  const splitRootRef = useRef(splitRoot)
  splitRootRef.current = splitRoot
  const isSecondaryFocused = isSplit && focusedPaneId !== PRIMARY_PANE_ID && focusedSecondaryBinding?.paneId === focusedPaneId

  const schematicState = useSchematicAndTopBusState()
  const sessionCallbacksRef = useRef<FloorplanVersionSessionCallbacks>({})

  const session = useFloorplanVersionSession({
    authRequest: auth.request,
    areaProjectId,
    projectId: project?.id,
    projectName: project?.name,
    processName: project?.process,
    selectedBlockId: selectedBlock?.area_id || '',
    selectedBlockName: selectedBlock?.name,
    isTopBlock,
    initialFpId: initialUrlFpRef.current,
    initialScopeVersionRef,
    initialUrlStepRef,
    porVersion: porVersionOf(selectedBlock),
    extraRoutingNeed: publishOpen,
    callbacks: {
      onBeforeDetailFetch: () => sessionCallbacksRef.current.onBeforeDetailFetch?.(),
      onResetVersionWorkingState: d => sessionCallbacksRef.current.onResetVersionWorkingState?.(d),
      onResetCtsUi: () => sessionCallbacksRef.current.onResetCtsUi?.(),
    },
  })

  const {
    workspace, setWorkspace, selectedFpId, setSelectedFpId, compareFpId, setCompareFpId,
    densityDeltaOn, setDensityDeltaOn, activeDensityMap, setActiveDensityMap, compareCellPackStore,
    selectedUploadId, setSelectedUploadId, detail, cellComposition, cellPackStore, cellPackLoading, cellPackStreaming,
    cellNamePackStore, pinPackStore, pmkPackStore, pmkPackLoading, setPmkPackRequested, pmkView, setPmkView,
    cellKindFilter, setCellKindFilter, highlightedCell, setHighlightedCell, ctsPackStore, ctsPackLoading,
    ctsView, setCtsView, ctsPanelTab, setCtsPanelTab, ctsHoveredNodeId, setCtsHoveredNodeId,
    ctsHoveredSinkIdx, setCtsHoveredSinkIdx, scanPackStore, scanPackLoading, scanView, setScanView,
    scanPanelTab, setScanPanelTab, routingPackStore, setRoutingPackRequested,
    workspaceLoading: loading, detailLoading, error, setError, detailLoadSeq,
    tool, setTool, selectedInst, setSelectedInst, selectedModule, setSelectedModule,
    selectedModules, setSelectedModules, moduleLayers, setModuleLayers, selectedSet, setSelectedSet,
    colorBy, setColorBy, selectedBistGroup, setSelectedBistGroup, vtSplitLlp, setVtSplitLlp,
    pendingFpIdRef: promotedPrimaryFpIdRef, loadWorkspace, loadDetail, blockUploads, activeIsTop,
    versionGroups, activeVersionGroup, activeStep, compareOptions, compareKpiDelta,
    contextText: primaryContextText,
  } = session

  const boundsCtrl = useBoundsAndBlockagesController({
    detail,
    overrides,
    selectedBlockName: selectedBlock?.name,
    cellPackStore,
    canvasHandleRef,
    pendingCellPackDefaultRef,
    setTool,
    setModuleLayers,
    setSelectedModule,
    setCellKindFilter,
  })

  const utilCtrl = useUtilAndMermaidController({
    detail,
    activeIsTop,
    tool,
    cellPackStore,
    cellNamePackStore,
    boundEffectiveMacros: boundsCtrl.boundEffectiveMacros,
    boundCovRev: boundsCtrl.boundCovRev,
    scheduleBoundCovRev: boundsCtrl.scheduleBoundCovRev,
    userBounds: boundsCtrl.userBounds,
    userBlockages: boundsCtrl.userBlockages,
    selectedModule,
    setSelectedModule,
    selectedModules,
    setSelectedModules,
    moduleLayers,
    setModuleLayers,
    setSelectedBistGroup,
    setColorBy,
    setInspectorTab,
    canvasHandleRef,
    pendingCellPackDefaultRef,
  })

  const catalogLoading = Boolean(atlas.loading && !atlas.catalog)
  const workspacePending = loading || Boolean(project && areaProjectId && selectedBlock?.area_id && !workspace && !error)
  const detailPending = detailLoading || Boolean(selectedFpId && !error && (!detail || detail.fp_version.id !== selectedFpId))

  const tabsCtrl = useViewerModeAndTabsController({
    authRequest: auth.request,
    atlasCatalog: atlas.catalog,
    project,
    projectId,
    areaProjectId,
    selectedBlockId,
    selectedBlockName: selectedBlock?.name,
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
    setModuleLayers: utilCtrl.handleModuleLayersStateChange,
    mermaidSource: utilCtrl.mermaidSource,
    setMermaidSource: utilCtrl.setMermaidSource,
    flowEdges: utilCtrl.flowEdges,
    setFlowEdges: utilCtrl.setFlowEdges,
    flowView: utilCtrl.flowView,
    setFlowView: utilCtrl.setFlowView,
    flowStepMode: utilCtrl.flowStepMode,
    setFlowStepMode: utilCtrl.setFlowStepMode,
    flowStepUnit: utilCtrl.flowStepUnit,
    setFlowStepUnit: utilCtrl.setFlowStepUnit,
    flowStep: utilCtrl.flowStep,
    setFlowStep: utilCtrl.setFlowStep,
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
    topBusColorMap: schematicState.topBusColorMap,
    isSplit,
    paneCount,
    focusedPaneId,
    paneOrderById,
    primaryPaneMode,
    isSecondaryFocused,
    focusedSecondaryBinding,
    splitHostRef,
    splitWorkspaceRef,
  })

  sessionCallbacksRef.current = {
    onBeforeDetailFetch: tabsCtrl.cancelPendingViewTransition,
    onResetVersionWorkingState: (d: FloorplanVersionDetail) => {
      setOverrides(new Map())
      setOverallVerdict(d.review.overall_verdict || 'PENDING')
      setSummaryNote(d.review.summary_note || '')
      setChecklistVerdicts(d.review.checklist || [])
      setReviewPins(d.review.review_pins || [])
      setDatapaths(d.review.datapaths || [])
      setAhbSramList(d.review.ahb_sram_list || [])
      setHighlightAhbOnCanvas(false)
      utilCtrl.resetUtilAndMermaidForVersion()
      boundsCtrl.resetBoundsAndBlockagesForVersion(d)
      tabsCtrl.resetViewerTabsForVersion(d)
    },
    onResetCtsUi: () => {
      setCtsPanelTab('overview')
      tabsCtrl.setInspectorWidthOverride('auto')
      setCtsHoveredNodeId(null)
    },
  }

  const checklistCtrl = useChecklistViewsController({
    flushActiveTabSnapshot: tabsCtrl.flushActiveTabSnapshot,
    viewerTabsRef: tabsCtrl.viewerTabsRef,
    activeViewerTabIdRef: tabsCtrl.activeViewerTabIdRef,
    resolvedChecklistViews: tabsCtrl.resolvedChecklistViews,
    buildDefaultViewForItem: tabsCtrl.buildDefaultViewForItem,
    setChecklistViews: tabsCtrl.setChecklistViews,
    pendingCellPackDefaultRef,
    cellPackStore,
    detail,
    commitViewerTabs: tabsCtrl.commitViewerTabs,
    setActiveCustomViewId: tabsCtrl.setActiveCustomViewId,
    setActiveChecklistView: tabsCtrl.setActiveChecklistView,
    setInspectorTab,
    setInspectorWidthOverride: tabsCtrl.setInspectorWidthOverride,
    activeChecklistItems: tabsCtrl.activeChecklistItems,
    setWizardStep: tabsCtrl.setWizardStep,
    applyViewConfigToViewer: tabsCtrl.applyViewConfigToViewer,
    setCtsPanelTab,
    buildCurrentViewConfig: tabsCtrl.buildCurrentViewConfig,
    ctsPanelTab,
    setNotice,
    activeChecklistView: tabsCtrl.activeChecklistView,
    customViews: tabsCtrl.customViews,
    suggestCustomViewCaption: tabsCtrl.suggestCustomViewCaption,
    setCustomViews: tabsCtrl.setCustomViews,
    activeCustomViewId: tabsCtrl.activeCustomViewId,
    activateWindowTab: tabsCtrl.activateWindowTab,
    activateViewerTabRecord: tabsCtrl.activateViewerTabRecord,
    checklistViews: tabsCtrl.checklistViews,
    suppressViewSyncRef: tabsCtrl.suppressViewSyncRef,
    moduleLayers,
    mermaidSource: utilCtrl.mermaidSource,
    flowEdges: utilCtrl.flowEdges,
    flowView: utilCtrl.flowView,
    flowStepMode: utilCtrl.flowStepMode,
    flowStepUnit: utilCtrl.flowStepUnit,
    flowStep: utilCtrl.flowStep,
    withCtsNames: tabsCtrl.withCtsNames,
    ctsView,
    colorBy,
    highlightAhbOnCanvas,
    selectedModule,
    selectedInst,
    selectedBistGroup,
    publishOpen,
    offscreenCaptureGenRef: tabsCtrl.offscreenCaptureGenRef,
    offscreenHostRef: tabsCtrl.offscreenHostRef,
    canvasHandleRef,
    activeChecklistTpl: tabsCtrl.activeChecklistTpl,
  })

  const presetsCtrl = useViewerPresetsAndReuse({
    workspace,
    setError,
    activeIsTop,
    checklistVerdicts,
    auth,
    setWorkspace,
    checklistViews: tabsCtrl.checklistViews,
    customViews: tabsCtrl.customViews,
    ahbSramList,
    detail,
    cellPackStore,
    ctsPackStore,
    setChecklistViews: tabsCtrl.setChecklistViews,
    setCustomViews: tabsCtrl.setCustomViews,
    activeViewerTabIdRef: tabsCtrl.activeViewerTabIdRef,
    viewerTabsRef: tabsCtrl.viewerTabsRef,
    lastWindowTabIdRef: tabsCtrl.lastWindowTabIdRef,
    commitViewerTabs: tabsCtrl.commitViewerTabs,
    activeChecklistView: tabsCtrl.activeChecklistView,
    setActiveChecklistView: tabsCtrl.setActiveChecklistView,
    applyViewConfigToViewer: tabsCtrl.applyViewConfigToViewer,
    activeCustomViewId: tabsCtrl.activeCustomViewId,
    activateViewerTabRecord: tabsCtrl.activateViewerTabRecord,
    setAhbSramList,
    selectedFpId,
    overallVerdict,
    summaryNote,
    reviewPins,
    datapaths,
    userBounds: boundsCtrl.userBounds,
    userBlockages: boundsCtrl.userBlockages,
    onReviewSaved: () => markShownReviewSaved(),
    loadWorkspace,
    setNotice,
    setReuseInitialTab,
    setReuseOpen,
    activeChecklistBanner: tabsCtrl.activeChecklistBanner,
    suggestCustomViewCaption: tabsCtrl.suggestCustomViewCaption,
    buildCurrentViewConfig: tabsCtrl.buildCurrentViewConfig,
    inspectorTabRef: tabsCtrl.inspectorTabRef,
    ctsPanelTab,
    project,
    selectedBlock,
    setSharedViewerPresets: tabsCtrl.setSharedViewerPresets,
    setPersonalViewerPresets: tabsCtrl.setPersonalViewerPresets,
    loadViewerPresets: tabsCtrl.loadViewerPresets,
    cancelPendingViewTransition: tabsCtrl.cancelPendingViewTransition,
    activateWindowTab: tabsCtrl.activateWindowTab,
    flushActiveTabSnapshot: tabsCtrl.flushActiveTabSnapshot,
  })

  const [primaryVtTargetDraft, setPrimaryVtTargetDraft] = useState<number | null>(null)
  const [blockTargetOverrides, setBlockTargetOverrides] = useState<Record<string, number | null>>({})
  const primaryProjectKey = workspace?.project_id || areaProjectId || project?.id || 'none'
  const primaryTargetOverrideKey = selectedBlockId ? `${primaryProjectKey}::${selectedBlockId}` : ''
  useEffect(() => {
    setPrimaryVtTargetDraft(null)
  }, [primaryProjectKey, selectedBlockId])
  const primaryTargetLvtPct: number | null =
    primaryTargetOverrideKey && Object.prototype.hasOwnProperty.call(blockTargetOverrides, primaryTargetOverrideKey)
      ? (blockTargetOverrides[primaryTargetOverrideKey] ?? null)
      : (workspace?.block_settings?.[selectedBlockId]?.target_lvt_pct ?? null)

  const handleSaveBlockTargetLvt = useCallback(async (targetProjId: string, targetBlkId: string, nextVal: number | null) => {
    if (!targetProjId || !targetBlkId) return
    const saved = await floorplanRequest<{ block_id: string; target_lvt_pct: number | null }>(
      auth.request,
      `/projects/${encodeURIComponent(targetProjId)}/block-settings`,
      { block_id: targetBlkId, target_lvt_pct: nextVal },
    )
    const normalized = saved?.target_lvt_pct ?? null
    const key = `${targetProjId}::${targetBlkId}`
    setBlockTargetOverrides(prev => ({ ...prev, [key]: normalized }))
    setWorkspace(prev => (
      prev && prev.project_id === targetProjId
        ? { ...prev, block_settings: { ...(prev.block_settings || {}), [targetBlkId]: { target_lvt_pct: normalized } } }
        : prev
    ))
  }, [auth.request, setWorkspace])

  const handleSavePrimaryTargetLvt = useCallback(async (nextVal: number | null) => {
    if (!selectedBlockId || !canWrite) return
    await handleSaveBlockTargetLvt(primaryProjectKey, selectedBlockId, nextVal)
    setPrimaryVtTargetDraft(null)
  }, [canWrite, handleSaveBlockTargetLvt, primaryProjectKey, selectedBlockId])

  const userId = auth.session?.user_id || ''
  const [initialLayers] = useState(() => rememberedLayers(userId))
  useEffect(() => {
    if (!suppressViewMemoryRef.current) rememberInspectorTab(userId, inspectorTab)
  }, [userId, inspectorTab])
  const { isCurrentTabWindow } = tabsCtrl
  const syncCanvasViewState = checklistCtrl.handleCanvasViewStateChange
  const handleCanvasViewStateChange = useCallback((view: CanvasViewState) => {
    syncCanvasViewState(view)
    // A checklist or custom tab keeps its own layers; only the free viewer's become the user's.
    // Do not overwrite the user's saved personal defaults while displaying a shared snapshot.
    if (isCurrentTabWindow() && !suppressViewMemoryRef.current) rememberLayers(userId, view)
  }, [syncCanvasViewState, isCurrentTabWindow, userId])
  // The URL owns the open block, so every switch goes through it. Only openHome leaves the viewer.
  const openScopeNow = useCallback((nextProjectId: string, blockId?: string) => {
    const nextProject = projects.find(p => p.id === nextProjectId)
    const nextBlock = nextProject && (blockId
      ? nextProject.blocks.find(b => b.area_id === blockId || b.id === blockId)
      : defaultBlockOf(userId, nextProject))
    if (!nextProject || !nextBlock) return
    suppressViewMemoryRef.current = false
    setSelectedFpId('')
    setCompareFpId('')
    setSelectedUploadId('')
    setActiveTopPlanId('')
    initialScopeVersionRef.current = ''
    initialUrlStepRef.current = null
    void atlas.selectScope({ projectId: nextProject.id, blockId: nextBlock.id, versionId: '' }).catch(() => undefined)
  }, [atlas.selectScope, projects, setCompareFpId, setSelectedFpId, setSelectedUploadId, userId])
  // These three return false while the unsaved-changes dialog is open; the switch follows the answer.
  const openScope = useCallback((nextProjectId: string, blockId?: string) =>
    runAfterUnsavedCheck(() => openScopeNow(nextProjectId, blockId)), [openScopeNow])
  const openHome = useCallback(() => runAfterUnsavedCheck(() => {
    suppressViewMemoryRef.current = false
    void atlas.selectScope({ projectId, blockId: '', versionId: '' }).catch(() => undefined)
  }), [atlas.selectScope, projectId])

  const syncUrlStep = useCallback((nextStep: DesignStep | null) => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (url.searchParams.get('page') !== 'floorplan') return
    url.searchParams.delete('step')
    if (nextStep) url.searchParams.set('eco', nextStep)
    else url.searchParams.delete('eco')
    // Through the router, so it can put this address back when a switch is cancelled.
    try { atlas.replaceRoute(url.pathname + url.search) } catch { /* ignore mid-transition */ }
  }, [atlas.replaceRoute])

  const selectSnapshotNow = useCallback((nextId: string, nextStep: DesignStep | null, nativeVerId?: string | null) => {
    suppressViewMemoryRef.current = false
    setSelectedFpId(nextId)
    setSelectedUploadId('')
    initialUrlStepRef.current = nextStep
    syncUrlStep(nextStep)
    if (nativeVerId && project && selectedBlock && atlas.scope.versionId !== nativeVerId) {
      void atlas.selectScope({ projectId: project.id, blockId: selectedBlock.id, versionId: nativeVerId })
    }
  }, [atlas, project, selectedBlock, setSelectedFpId, setSelectedUploadId, syncUrlStep])
  const selectSnapshot = useCallback((nextId: string, nextStep: DesignStep | null, nativeVerId?: string | null) =>
    runAfterUnsavedCheck(() => selectSnapshotNow(nextId, nextStep, nativeVerId), nextId === selectedFpId ? [] : undefined),
  [selectSnapshotNow, selectedFpId])

  useEffect(() => {
    if (activeStep) syncUrlStep(activeStep)
  }, [activeStep, syncUrlStep])

  // Apply URL params (`fp`, `cmp`, `mode`, `plan`) on initial load and route updates.
  const appliedFpRouteRef = useRef('')
  useEffect(() => {
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'floorplan') return
    if (appliedFpRouteRef.current === atlas.routeSearch) return
    appliedFpRouteRef.current = atlas.routeSearch
    const urlFp = sp.get('fp') || ''
    if (urlFp && urlFp !== selectedFpId) {
      promotedPrimaryFpIdRef.current = urlFp
      if (workspace?.versions.some(v => v.id === urlFp)) setSelectedFpId(urlFp)
    }
    const urlCmp = sp.get('cmp') || ''
    if (urlCmp) initialUrlCmpRef.current = urlCmp
    const urlMode = sp.get('mode')
    if (urlMode === 'planner' || urlMode === 'viewer') {
      initialUrlTopModeRef.current = urlMode
      tabsCtrl.setTopReviewMode(urlMode)
    }
    const urlPlan = sp.get('plan') || ''
    if (urlPlan) setActiveTopPlanId(urlPlan)
  }, [atlas.routeSearch, workspace?.versions])

  useEffect(() => {
    if (!workspace || !initialUrlCmpRef.current) return
    const wantedCmp = initialUrlCmpRef.current
    initialUrlCmpRef.current = ''
    if (workspace.versions.some(v => v.id === wantedCmp)) {
      setCompareFpId(wantedCmp)
    }
  }, [workspace, setCompareFpId])

  useEffect(() => {
    if (initialUrlTopModeRef.current && activeIsTop) {
      tabsCtrl.setTopReviewMode(initialUrlTopModeRef.current)
      initialUrlTopModeRef.current = null
    }
  }, [activeIsTop])

  // Keep Floorplan URL synced with `fp`, `cmp`, `mode`, and TOP `plan`.
  useEffect(() => {
    if (appliedFpRouteRef.current !== atlas.routeSearch) return
    if (workspacePending || promotedPrimaryFpIdRef.current || initialUrlCmpRef.current || initialUrlTopModeRef.current) return
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'floorplan') return
    if (!selectedBlock) return
    if (selectedFpId) sp.set('fp', selectedFpId)
    else if (!workspace || workspace.versions.length === 0) sp.delete('fp')
    if (compareFpId) sp.set('cmp', compareFpId)
    else sp.delete('cmp')
    if (activeIsTop || tabsCtrl.blankTopSpec !== null) {
      sp.set('mode', tabsCtrl.showTopPlannerWorkspace ? 'planner' : 'viewer')
    } else {
      sp.delete('mode')
    }
    if (tabsCtrl.showTopPlannerWorkspace && activeTopPlanId) sp.set('plan', activeTopPlanId)
    else if (!tabsCtrl.showTopPlannerWorkspace) sp.delete('plan')
    const href = `/?${sp.toString()}`
    if (href !== `/${atlas.routeSearch}`) {
      appliedFpRouteRef.current = `?${sp.toString()}`
      try { atlas.replaceRoute(href) } catch { /* ignore mid-transition */ }
    }
  }, [selectedBlock, workspace, workspacePending, selectedFpId, compareFpId, activeIsTop, tabsCtrl.blankTopSpec, tabsCtrl.showTopPlannerWorkspace, activeTopPlanId, atlas.routeSearch, atlas.replaceRoute])

  const splitCtrl = useSplitWorkspaceController({
    secondaryControllersRef,
    setFocusedSecondaryBinding,
    focusedPaneIdRef,
    setFocusedPaneId,
    splitRootRef,
    canvasHandleRef,
    detail,
    cameraSyncRef,
    setCameraSync,
    projectId,
    selectedBlockId,
    selectedFpId,
    secondaryPaneConfigs,
    setSecondaryPaneConfigs,
    setSplitRoot,
    setPrimaryPaneMode,
    ctsPackStore,
    setCtsView,
    pendingPrimaryViewRef,
    routingPackStore,
    setRoutingPackRequested,
    setColorBy,
    setActiveDensityMap,
    handleCtsViewChange: tabsCtrl.handleCtsViewChange,
    ctsView,
    densityDeltaOn,
    setDensityDeltaOn,
    detailLoadSeq,
    primaryViewApplyTick,
    compareApplyNonceRef,
    promotedPrimaryFpIdRef,
    openScope: openScopeNow,
    setSelectedFpId,
    setCompareFpId,
    setSelectedUploadId,
    initialScopeVersionRef,
    workspace,
    selectSnapshot: selectSnapshotNow,
    setPrimaryViewApplyTick,
    paneOrderById,
    primaryContextText,
    isSplit,
    viewerTabsRef: tabsCtrl.viewerTabsRef,
    activeViewerTabIdRef: tabsCtrl.activeViewerTabIdRef,
    setContextMenu,
    splitLayout,
    primaryPaneMode,
    ctsHoveredNodeId,
    setCtsHoveredNodeId,
    ctsHoveredSinkIdx,
    setCtsHoveredSinkIdx,
    openCtsPanelSubTab: tabsCtrl.openCtsPanelSubTab,
    selectedInst,
    setSelectedInst,
    setSelectedSet,
    highlightedCell,
    setHighlightedCell,
    overrides,
    schematicSyncOriginRef: schematicState.schematicSyncOriginRef,
    schematicExternalSelection: schematicState.schematicExternalSelection,
    setSchematicTraceOverlay: schematicState.setSchematicTraceOverlay,
  })

  const ppaCtrl = usePpaFloorplanBridge({
    authRequest: auth.request,
    selectedFpId,
    areaProjectId,
    selectedBlockId,
    detail,
    cellPackStore,
    cellNamePackStore,
    canvasHandleRef,
    handleSelectModule: utilCtrl.handleSelectModule,
    setSelectedModule,
    setModuleLayers: utilCtrl.handleModuleLayersStateChange,
    setInspectorTab,
    setNotice,
    setCompareFpId,
    handleApplyCompareLayout: splitCtrl.handleApplyCompareLayout,
  })

  useSchematicAndTopBusSync({
    selectedFpId,
    selectedInst,
    highlightedCell,
    schematicSyncOriginRef: schematicState.schematicSyncOriginRef,
    schematicExternalNonceRef: schematicState.schematicExternalNonceRef,
    setSchematicTraceOverlay: schematicState.setSchematicTraceOverlay,
    setSchematicExternalSelection: schematicState.setSchematicExternalSelection,
    showTopPlannerWorkspace: tabsCtrl.showTopPlannerWorkspace,
    detail,
    inspectorTab,
    wizardStep: tabsCtrl.wizardStep,
    activeChecklistView: tabsCtrl.activeChecklistView,
    selectedBlockName: selectedBlock?.name,
    topBusColorMap: schematicState.topBusColorMap,
    setModuleLayers: utilCtrl.handleModuleLayersStateChange,
    handleOpenTopBusSplit: splitCtrl.handleOpenTopBusSplit,
    handleCloseAutoTopBusSplit: splitCtrl.handleCloseAutoTopBusSplit,
  })

  const autoPlaceCtrl = useAutoPlacementController({
    authRequest: auth.request,
    selectedFpId,
    detail,
    canWrite,
    tool,
    setTool,
    overrides,
    setOverrides,
    userBlockages: boundsCtrl.userBlockages,
    selectedSet,
    setSelectedSet,
    setSelectedInst,
    canvasHandleRef,
    loadDetail,
    contextMenu,
    ctsPackStore,
    primaryPaneMode,
    secondaryControllersRef,
  })

  const ahbHighlightInsts = useMemo(
    () => (highlightAhbOnCanvas ? new Set(ahbSramList.map(e => e.inst_name).filter(Boolean)) : undefined),
    [highlightAhbOnCanvas, ahbSramList],
  )

  const handleSaveReview = async () => {
    if (!selectedFpId) return
    setSavingReview(true)
    setError(''); setNotice('')
    try {
      const flushed = tabsCtrl.buildFlushedViews()
      if (flushed.checklistViews !== tabsCtrl.checklistViews) tabsCtrl.setChecklistViews(flushed.checklistViews)
      if (flushed.customViews !== tabsCtrl.customViews) tabsCtrl.setCustomViews(flushed.customViews)
      await floorplanRequest(auth.request, `/versions/${encodeURIComponent(selectedFpId)}/review`, {
        overall_verdict: overallVerdict,
        summary_note: summaryNote,
        checklist: checklistVerdicts,
        review_pins: reviewPins,
        datapaths,
        ahb_sram_list: ahbSramList,
        user_bounds: boundsCtrl.userBounds,
        user_blockages: boundsCtrl.userBlockages,
        checklist_views: flushed.checklistViews,
        custom_views: flushed.customViews,
      })
      markReviewSaved()
      setNotice(t('Floorplan 리뷰 내용을 저장했습니다.'))
      await loadWorkspace()
    } catch (err) {
      setError(extractErrorMessage(err, t('리뷰를 저장하지 못했습니다.')))
      throw err
    } finally {
      setSavingReview(false)
    }
  }

  const { reviewDirty, movesDirty, markReviewSaved, markShownReviewSaved } = useUnsavedReview({
    content: [
      overallVerdict, summaryNote, checklistVerdicts, reviewPins, datapaths, ahbSramList,
      boundsCtrl.userBounds, boundsCtrl.userBlockages,
    ],
    checklistViews: tabsCtrl.checklistViews,
    customViews: tabsCtrl.customViews,
    overrides,
    loadSeq: detailLoadSeq,
    versionLabel: [selectedBlock?.name, detail?.fp_version.fp_ver].filter(Boolean).join(' '),
    scope: atlas.scope,
    canWrite,
    save: handleSaveReview,
  })
  // The planner reports its own plan while open. Once it closes, that plan has been saved or given up.
  useLayoutEffect(() => {
    if (!tabsCtrl.showTopPlannerWorkspace) setUnsavedWork(TOP_PLAN_WORK, null)
  }, [tabsCtrl.showTopPlannerWorkspace])
  const changeTopReviewMode = (mode: 'planner' | 'viewer') =>
    runAfterUnsavedCheck(() => tabsCtrl.setTopReviewMode(mode), mode === 'viewer' ? [TOP_PLAN_WORK] : [])

  const handleSaveChecklistTemplate = async (items: ChecklistTemplateItem[]) => {
    if (!workspace) return
    const body = activeIsTop
      ? { top_items: items, subblock_items: workspace.checklist_template.subblock_items }
      : { top_items: workspace.checklist_template.top_items, subblock_items: items }
    const saved = await floorplanRequest<FloorplanWorkspaceData['checklist_template']>(
      auth.request, `/projects/${encodeURIComponent(workspace.project_id)}/checklist-template`, body,
    )
    setWorkspace(prev => prev ? { ...prev, checklist_template: saved } : prev)
  }

  const handleSaveProposal = async (title: string, note: string) => {
    if (!selectedFpId || !overrides.size) return
    await floorplanRequest(auth.request, `/versions/${encodeURIComponent(selectedFpId)}/proposals`, {
      title,
      note,
      overrides: [...overrides.values()],
    })
    setOverrides(new Map())
    setNotice(t('Designer 배치 제안안 \'{{title}}\'을 저장했습니다.', { title }))
    await loadDetail(selectedFpId)
  }

  const handleAddPinAt = (xUm: number, yUm: number) => {
    if (tabsCtrl.isCurrentTabWindow()) return
    const nextNum = reviewPins.length + 1
    setReviewPins(prev => [
      ...prev,
      { id: `pin-${Date.now()}`, number: nextNum, x: xUm, y: yUm, severity: 'ACTION', title: t('리뷰 코멘트 #{{nextNum}}', { nextNum }), comment: '', resolved: false },
    ])
    setTool('inspect')
  }

  const openPublishDialog = () => {
    tabsCtrl.flushActiveViewToState()
    setPublishOpen(true)
  }

  const handleSetProjectTopBlock = useCallback(async (nextTopBlockId: string | null) => {
    if (!project) return
    setError(''); setNotice('')
    try {
      await auth.request(`/api/atlas/projects/${encodeURIComponent(project.id)}/top-block`, {
        top_block_id: nextTopBlockId,
      })
      await atlas.reload()
      if (nextTopBlockId) {
        const blkName = blocks.find(b => b.id === nextTopBlockId)?.name || nextTopBlockId
        setNotice(i18n.t('‘{{blkName}}’ 블록을 이 프로젝트의 TOP으로 지정했습니다.', { blkName }))
      } else {
        setNotice(i18n.t('별도 TOP 블록 지정을 해제했습니다. (기본: 프로젝트 이름과 같은 블록)'))
      }
    } catch (cause) {
      setError(extractErrorMessage(cause, String(cause)))
      throw cause
    }
  }, [atlas, auth, blocks, project, setError])

  const cellBusy = cellPackLoading || cellPackStreaming
  const ctsBusy = ctsPackLoading
  // Over a drawing, an error must not push the canvas down; without one it explains the empty page in place.
  const canvasReady = !!areaProjectId && (tabsCtrl.showTopPlannerWorkspace || isSplit || Boolean(detail?.scene))
  const isDbLoading = catalogLoading || workspacePending || detailPending || savingReview || cellPackLoading || ctsBusy || tabsCtrl.viewTransitionBusy
  const isStageBlockingLoading = Boolean(detail && detail.scene) && (detailPending || (loading && !selectedFpId))
  const isStageBackgroundLoading = Boolean(detail && detail.scene) && !isStageBlockingLoading && (savingReview || cellBusy || ctsBusy || tabsCtrl.viewTransitionBusy)
  const dbLoadingLabel = catalogLoading
    ? t('카탈로그 불러오는 중…')
    : detailPending
      ? t('Floorplan DB 불러오는 중…')
      : workspacePending
        ? t('Floorplan 목록 불러오는 중…')
        : savingReview
          ? t('리뷰 저장 중…')
          : cellBusy && ctsBusy
            ? t('DB 로딩 중 (Std-Cell · CTS)…')
            : cellBusy
              ? t('Std-Cell DB 불러오는 중…')
              : ctsBusy
                ? t('CTS DB 불러오는 중…')
                : tabsCtrl.viewTransitionLabel

  useLayoutEffect(() => {
    if (!isDbLoading) return
    document.documentElement.classList.add('fp-db-loading')
    return () => {
      document.documentElement.classList.remove('fp-db-loading')
    }
  }, [isDbLoading])

  const { aiCommandHostRef } = useFloorplanCommandHost({
    paneOrderById,
    selectedFpId,
    primaryContextText,
    detail,
    cellComposition,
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
    setModuleLayers: utilCtrl.handleModuleLayersStateChange,
    setSelectedInst,
    setSelectedModule,
    setSelectedModules: utilCtrl.handleSelectedModulesChange,
    setCellKindFilter,
    setPrimaryPaneMode,
    setHighlightedCell,
    handleCtsViewChange: tabsCtrl.handleCtsViewChange,
    handleInspectorTabChange: tabsCtrl.handleInspectorTabChange,
    handleCtsPanelTabChange: tabsCtrl.handleCtsPanelTabChange,
    splitLayout,
    secondaryControllersRef,
    projectId,
    selectedBlockId,
    projects,
    project,
    selectedBlock,
    activeIsTop,
    canWrite,
    auth,
    workspace,
    compareFpId,
    compareCellPackStore,
    densityDeltaOn,
    isFullscreen: tabsCtrl.isFullscreen,
    isSplit,
    cameraSync,
    focusedPaneId,
    viewerTabs: tabsCtrl.viewerTabs,
    activeViewerTabId: tabsCtrl.activeViewerTabId,
    tool,
    selectedBistGroup,
    selectedSet,
    highlightAhbOnCanvas,
    overrides,
    userBounds: boundsCtrl.userBounds,
    boundAnalyses: boundsCtrl.boundAnalyses,
    boundStdUtils: utilCtrl.boundStdUtils,
    stdUtilContext: utilCtrl.stdUtilContext,
    utilProbes: utilCtrl.utilProbes,
    utilProbeResults: utilCtrl.utilProbeResults,
    selectedUtilProbeId: utilCtrl.selectedUtilProbeId,
    instanceUtilPath: utilCtrl.instanceUtilPath,
    instanceUtilOptions: utilCtrl.instanceUtilOptions,
    instanceUtilResult: utilCtrl.instanceUtilResult,
    showInstanceTerritory: utilCtrl.showInstanceTerritory,
    showInstanceOutliers: utilCtrl.showInstanceOutliers,
    showUserBoundViolations: boundsCtrl.showUserBoundViolations,
    selectedUserBoundId: boundsCtrl.selectedUserBoundId,
    reviewPins,
    checklistVerdicts,
    activeChecklistItems: tabsCtrl.activeChecklistItems,
    resolvedChecklistViews: tabsCtrl.resolvedChecklistViews,
    checklistViews: tabsCtrl.checklistViews,
    activeChecklistView: tabsCtrl.activeChecklistView,
    customViews: tabsCtrl.customViews,
    activeCustomViewId: tabsCtrl.activeCustomViewId,
    overallVerdict,
    summaryNote,
    wizardStep: tabsCtrl.wizardStep,
    personalViewerPresets: tabsCtrl.personalViewerPresets,
    sharedViewerPresets: tabsCtrl.sharedViewerPresets,
    floatingNavCollapsed: tabsCtrl.floatingNavCollapsed,
    userBlockages: boundsCtrl.userBlockages,
    selectedBlockageId: boundsCtrl.selectedBlockageId,
    blockageDrawKind: boundsCtrl.blockageDrawKind,
    ahbSramList,
    datapaths,
    mermaidSource: utilCtrl.mermaidSource,
    flowEdges: utilCtrl.flowEdges,
    flowView: utilCtrl.flowView,
    flowStepMode: utilCtrl.flowStepMode,
    flowStepUnit: utilCtrl.flowStepUnit,
    flowStep: utilCtrl.flowStep,
    boundDrawMode: boundsCtrl.boundDrawMode,
    boundDrawFfOnly: boundsCtrl.boundDrawFfOnly,
    boundPreferredTool: boundsCtrl.boundPreferredTool,
    onlyChangedTcl: autoPlaceCtrl.onlyChangedTcl,
    cleanSlateTcl: autoPlaceCtrl.cleanSlateTcl,
    setCleanSlateTcl: autoPlaceCtrl.setCleanSlateTcl,
    autoPlacementJob: autoPlaceCtrl.activeAutoPlaceJob,
    selectedAutoPlacementCandidateId: autoPlaceCtrl.selectedAutoPlaceCandId,
    goldenPoolSummary: autoPlaceCtrl.goldenPoolSummary,
    miniDrcReport: autoPlaceCtrl.miniDrcReport,
    showMiniDrcOverlay: autoPlaceCtrl.showMiniDrcOverlay,
    setShowMiniDrcOverlay: autoPlaceCtrl.handleSetShowMiniDrcOverlayCmd,
    runAutoPlacement: autoPlaceCtrl.handleRunAutoPlacementCmd,
    selectAutoPlacementCandidate: autoPlaceCtrl.handleSelectAutoPlaceCandidateCmd,
    saveAutoPlacementDecision: autoPlaceCtrl.handleSaveAutoPlaceDecisionCmd,
    registerGoldenFp: autoPlaceCtrl.handleRegisterGoldenFpCmd,
    buildGoldenPlaybookLoo: autoPlaceCtrl.handleBuildGoldenPlaybookLooCmd,
    showStepProgression: tabsCtrl.showStepProgression,
    inspectorWidthOverride: tabsCtrl.inspectorWidthOverride,
    topReviewMode: tabsCtrl.topReviewMode,
    selectedUploadId,
    versionGroups,
    canManageSharedViewerPresets: tabsCtrl.canManageSharedViewerPresets,
    activeChecklistTpl: tabsCtrl.activeChecklistTpl,
    setDensityDeltaOn,
    setCompareFpId,
    selectSnapshot,
    setIsFullscreen: tabsCtrl.setIsFullscreen,
    bringFloatingPanelToFront: tabsCtrl.bringFloatingPanelToFront,
    setFloatingNavCollapsed: tabsCtrl.setFloatingNavCollapsed,
    handleToolChange: tabsCtrl.handleToolChange,
    handleSelectBistGroup: utilCtrl.handleSelectBistGroup,
    setSelectedSet,
    setHighlightAhbOnCanvas,
    setOverrides,
    setUserBounds: boundsCtrl.setUserBounds,
    setUtilProbes: utilCtrl.setUtilProbes,
    setSelectedUtilProbeId: utilCtrl.setSelectedUtilProbeId,
    onInspectInstanceUtil: utilCtrl.handleInspectInstanceUtil,
    onInstanceUtilOptionsChange: utilCtrl.handleInstanceUtilOptionsChange,
    setSelectedInstanceClusterId: utilCtrl.setSelectedInstanceClusterId,
    setShowInstanceTerritory: utilCtrl.setShowInstanceTerritory,
    setShowInstanceOutliers: utilCtrl.setShowInstanceOutliers,
    setSelectedUserBoundId: boundsCtrl.setSelectedUserBoundId,
    setShowUserBoundViolations: boundsCtrl.setShowUserBoundViolations,
    handleHighlightBoundTargets: boundsCtrl.handleHighlightBoundTargets,
    setUserBlockages: boundsCtrl.setUserBlockages,
    setSelectedBlockageId: boundsCtrl.setSelectedBlockageId,
    setBlockageDrawKind: boundsCtrl.setBlockageDrawKind,
    setAhbSramList,
    setDatapaths,
    handleApplyMermaidDataPath: utilCtrl.handleApplyMermaidDataPath,
    handleClearMermaidDataPath: utilCtrl.handleClearMermaidDataPath,
    setFlowView: utilCtrl.setFlowView,
    setFlowStepMode: utilCtrl.setFlowStepMode,
    setFlowStepUnit: utilCtrl.setFlowStepUnit,
    setFlowStep: utilCtrl.setFlowStep,
    setBoundDrawMode: boundsCtrl.setBoundDrawMode,
    setBoundDrawFfOnly: boundsCtrl.setBoundDrawFfOnly,
    setBoundPreferredTool: boundsCtrl.setBoundPreferredTool,
    setOnlyChangedTcl: autoPlaceCtrl.setOnlyChangedTcl,
    setShowStepProgression: tabsCtrl.setShowStepProgression,
    setInspectorWidthOverride: tabsCtrl.setInspectorWidthOverride,
    setTopReviewMode: changeTopReviewMode,
    unsavedChanges: { review: reviewDirty, movedMacros: movesDirty ? overrides.size : 0 },
    setSelectedUploadId,
    openReuseDialog: presetsCtrl.openReuseDialog,
    setReuseOpen,
    openScope,
    openHome,
    handleReorderViewerTabs: tabsCtrl.handleReorderViewerTabs,
    setSplitRoot,
    handleOpenCtsTreeSplit: splitCtrl.handleOpenCtsTreeSplit,
    handleOpenSchematicSplit: splitCtrl.handleOpenSchematicSplit,
    primarySchematicHandleRef: schematicState.primarySchematicHandleRef,
    handleTogglePaneViewMode: splitCtrl.handleTogglePaneViewMode,
    handleSavePrimaryTargetLvt,
    handleSetProjectTopBlock,
    setFavorite: atlas.setFavorite,
    isFavoriteProject: atlas.favoriteProjectIds.includes(project?.id || ''),
    isFavoriteBlock: atlas.projectPreferences.favorite_blocks.some(row => row.project_id === project?.id && row.block_id === selectedBlock?.id),
    handleSaveViewerPreset: presetsCtrl.handleSaveViewerPreset,
    handleDeleteViewerPreset: presetsCtrl.handleDeleteViewerPreset,
    handleSaveChecklistTemplate,
    setReviewPins,
    setChecklistVerdicts,
    setOverallVerdict,
    setSummaryNote,
    setWizardStep: tabsCtrl.setWizardStep,
    checklistActionsRef: checklistCtrl.checklistActionsRef,
    handleAddWindowTab: tabsCtrl.handleAddWindowTab,
    handleSelectViewerTab: tabsCtrl.handleSelectViewerTab,
    handleRenameViewerTab: tabsCtrl.handleRenameViewerTab,
    handleCloseViewerTab: tabsCtrl.handleCloseViewerTab,
    handleSplitPane: splitCtrl.handleSplitPane,
    handleApplyCompareLayout: splitCtrl.handleApplyCompareLayout,
    focusPane: splitCtrl.focusPane,
    handleCloseSplitPane: splitCtrl.handleCloseSplitPane,
    handleUnsplitAll: splitCtrl.handleUnsplitAll,
    handleSwapTwoPanes: splitCtrl.handleSwapTwoPanes,
    setCameraSync,
    handleApplyViewerPreset: presetsCtrl.handleApplyViewerPreset,
    openPublishDialog,
    copyShareLink: override => shareLink
      ? shareLink.copyShareLink(override?.title ? { title: override.title } : undefined)
      : Promise.resolve({ ok: false, error: t('공유 링크 기능을 사용할 수 없습니다.') }),
    handleSaveReview,
    handleSaveProposal,
    setNotice,
    ppaContext: ppaCtrl.ppaContext,
    handleHighlightPpaFindings: ppaCtrl.handleHighlightPpaFindings,
    handleOpenPpaSplitCompare: ppaCtrl.handleOpenPpaSplitCompare,
  })

  const openedProjectId = project?.id || ''
  const openedBlockId = selectedBlock?.id || ''
  useEffect(() => {
    if (openedProjectId && openedBlockId) rememberFloorplanBlock(userId, openedProjectId, openedBlockId)
  }, [userId, openedProjectId, openedBlockId])

  const primaryStaScope = useMemo<FloorplanStaScope | null>(() => {
    const bid = selectedBlock?.area_id || selectedBlockId
    if (!areaProjectId || !bid || !detail?.fp_version) return null
    const fpv = detail.fp_version
    const init = initialStaLinkRef.current
    return {
      projectId: areaProjectId,
      blockId: bid,
      versionId: fpv.area_version_id || null,
      netVer: fpv.linked_net_ver || fpv.net_ver || null,
      revision: fpv.linked_revision || fpv.revision || null,
      layout: fpv.linked_layout || fpv.layout || null,
      ecoNum: fpv.linked_eco_num || fpv.eco_num || null,
      designStage: String(fpv.design_stage || fpv.step || '') || null,
      initialOpen: Boolean(init?.open),
      initialScenario: init?.scenario,
      initialCheck: init?.check,
      initialEndpoint: init?.endpoint,
    }
  }, [areaProjectId, selectedBlock?.area_id, selectedBlockId, detail?.fp_version])

  const handleOpenTimingPage = useCallback(() => {
    if (!projectId) return
    const url = new URL(window.location.origin + '/')
    url.searchParams.set('page', 'timing')
    url.searchParams.set('project', projectId)
    if (selectedBlock?.id || selectedBlockId) {
      url.searchParams.set('block', selectedBlock?.id || selectedBlockId)
    }
    void navigateDashboard(url.pathname + url.search, auth.session?.user_id).catch(e => setError(String(e)))
  }, [projectId, selectedBlock?.id, selectedBlockId, navigateDashboard, auth.session?.user_id, setError])

  // Capture exact Floorplan / TOP Planning screen state for server-stored share links.
  useEffect(() => {
    if (!shareLink) return
    return shareLink.registerCollector('floorplan', () => {
      const sp = new URLSearchParams({ page: 'floorplan' })
      if (project?.id) sp.set('project', project.id)
      if (selectedBlock?.id) sp.set('block', selectedBlock.id)
      const nativeVerId = detail?.fp_version.native_version_id || activeVersionGroup?.nativeVersionId || atlas.scope.versionId || ''
      if (nativeVerId) sp.set('version', nativeVerId)
      if (activeStep) sp.set('eco', activeStep)
      if (selectedFpId) sp.set('fp', selectedFpId)
      if (compareFpId) sp.set('cmp', compareFpId)

      if (tabsCtrl.showTopPlannerWorkspace) {
        sp.set('mode', 'planner')
        const topSnap = topShareHandleRef.current?.captureState()
        if (topSnap?.planId) sp.set('plan', topSnap.planId)
        return {
          projectId: project?.id || null,
          blockId: selectedBlock?.id || null,
          versionId: nativeVerId || null,
          href: `/?${sp.toString()}`,
          hasUnsavedWork: Boolean(topSnap?.isDirty),
          state: {
            workspaceMode: 'top_planner',
            topState: topSnap || {},
          },
        }
      }

      if (activeIsTop) sp.set('mode', 'viewer')
      const curTabs = tabsCtrl.viewerTabsRef.current
      const curActiveId = tabsCtrl.activeViewerTabIdRef.current
      const curTab = curTabs.find(tab => tab.id === curActiveId)
      const winTabs = curTabs.filter(tab => tab.kind === 'window').slice(0, 12)
      let views: ViewerPresetViewEntry[] = []
      let activeViewIndex = 0
      if (curTab?.kind === 'window' && winTabs.length > 1) {
        views = winTabs.map((tab, idx) => {
          const isLive = tab.id === curActiveId
          const rawCfg = isLive ? tabsCtrl.buildCurrentViewConfig(tab.id, tab.title) : (tab.viewState ?? buildDefaultHardMacroView())
          return {
            title: tab.title.trim().slice(0, 60) || `Window ${idx + 1}`,
            inspector_tab: normalizeViewerInspectorTab(isLive ? tabsCtrl.inspectorTabRef.current : tab.inspectorTab),
            cts_panel_tab: normalizeViewerCtsPanelTab(isLive ? ctsPanelTab : tab.ctsPanelTab),
            config: rawCfg,
          }
        })
        activeViewIndex = Math.max(0, winTabs.findIndex(tab => tab.id === curActiveId))
      } else if (detail?.scene) {
        const title = curTab?.kind === 'window'
          ? curTab.title
          : (tabsCtrl.activeChecklistBanner?.viewCaption || 'Shared View')
        views = [{
          title: title.trim().slice(0, 60) || 'Shared View',
          inspector_tab: normalizeViewerInspectorTab(tabsCtrl.inspectorTabRef.current),
          cts_panel_tab: normalizeViewerCtsPanelTab(ctsPanelTab),
          config: tabsCtrl.buildCurrentViewConfig('share-1', title),
        }]
      }

      return {
        projectId: project?.id || null,
        blockId: selectedBlock?.id || null,
        versionId: nativeVerId || null,
        href: `/?${sp.toString()}`,
        hasUnsavedWork: reviewDirty || movesDirty,
        state: {
          workspaceMode: 'viewer',
          fpId: selectedFpId,
          compareFpId,
          densityDeltaOn,
          inspectorTab,
          ctsPanelTab,
          scanView,
          scanPanelTab,
          pmkView,
          cellKindFilter,
          vtSplitLlp,
          showStepProgression: tabsCtrl.showStepProgression,
          views,
          activeViewIndex,
        },
      }
    })
  }, [
    shareLink,
    project?.id,
    selectedBlock?.id,
    detail?.fp_version.native_version_id,
    detail?.scene,
    activeVersionGroup?.nativeVersionId,
    atlas.scope.versionId,
    activeStep,
    selectedFpId,
    compareFpId,
    densityDeltaOn,
    activeIsTop,
    tabsCtrl.showTopPlannerWorkspace,
    tabsCtrl.showStepProgression,
    tabsCtrl.activeChecklistBanner?.viewCaption,
    inspectorTab,
    ctsPanelTab,
    scanView,
    scanPanelTab,
    pmkView,
    cellKindFilter,
    vtSplitLlp,
    reviewDirty,
    movesDirty,
  ])

  // Receive pending share snapshot when navigating to Floorplan via `/?share=<id>`.
  useEffect(() => {
    if (!shareLink) return
    const shared = shareLink.consumePendingShare('floorplan')
    if (!shared) return
    const st = shared.state || {}
    if (st.workspaceMode === 'top_planner') {
      tabsCtrl.setTopReviewMode('planner')
      if (st.topState && typeof st.topState === 'object') {
        const ts = st.topState as Record<string, unknown>
        if (typeof ts.planId === 'string' && ts.planId) setActiveTopPlanId(ts.planId)
        setPendingTopShare(ts)
      }
      return
    }
    if (st.workspaceMode === 'viewer') {
      if (isTopBlock || activeIsTop) tabsCtrl.setTopReviewMode('viewer')
      const targetFp = typeof st.fpId === 'string' ? st.fpId : ''
      if (targetFp && targetFp !== selectedFpId) {
        promotedPrimaryFpIdRef.current = targetFp
        if (workspace?.versions.some(v => v.id === targetFp)) setSelectedFpId(targetFp)
      }
      setPendingViewerShare(st)
    }
  }, [shareLink, shareLink?.pendingShare, isTopBlock, activeIsTop, selectedFpId, workspace?.versions])

  // Apply Floorplan viewer share snapshot once target scene is loaded (without polluting user's localStorage).
  useEffect(() => {
    if (!pendingViewerShare || !detail?.scene) return
    const targetFp = typeof pendingViewerShare.fpId === 'string' ? pendingViewerShare.fpId : ''
    if (targetFp && detail.fp_version.id !== targetFp) return
    const st = pendingViewerShare
    setPendingViewerShare(null)
    suppressViewMemoryRef.current = true

    if (typeof st.compareFpId === 'string') setCompareFpId(st.compareFpId)
    if (typeof st.densityDeltaOn === 'boolean') setDensityDeltaOn(st.densityDeltaOn)
    if (typeof st.cellKindFilter === 'string') setCellKindFilter(st.cellKindFilter as CellKindFilter)
    if (typeof st.vtSplitLlp === 'boolean') setVtSplitLlp(st.vtSplitLlp)
    if (typeof st.showStepProgression === 'boolean') tabsCtrl.setShowStepProgression(st.showStepProgression)
    if (st.scanView && typeof st.scanView === 'object') {
      setScanView({ ...DEFAULT_SCAN_VIEW_STATE, ...(st.scanView as Partial<ScanViewState>) })
    }
    if (st.scanPanelTab === 'occ' || st.scanPanelTab === 'chains' || st.scanPanelTab === 'elements') {
      setScanPanelTab(st.scanPanelTab as ScanPanelTab)
    }
    if (st.pmkView && typeof st.pmkView === 'object') {
      const nextPmk = { ...DEFAULT_PMK_VIEW_STATE, ...(st.pmkView as Partial<PmkViewState>) }
      setPmkView(nextPmk)
      if (nextPmk.enabled) setPmkPackRequested(true)
    }

    const rawViews = Array.isArray(st.views) ? (st.views as ViewerPresetViewEntry[]) : []
    if (rawViews.length > 1) {
      tabsCtrl.cancelPendingViewTransition()
      const nowTag = Date.now().toString(36)
      const newWindows: ViewerTabRecord[] = rawViews.slice(0, 12).map((entry, idx) => {
        const title = (entry.title || `Window ${idx + 1}`).trim().slice(0, 60) || `Window ${idx + 1}`
        return {
          id: `win-share-${nowTag}-${idx}`,
          kind: 'window',
          title,
          viewState: { ...entry.config, caption: title },
          inspectorTab: normalizeViewerInspectorTab(entry.inspector_tab),
          ctsPanelTab: normalizeViewerCtsPanelTab(entry.cts_panel_tab),
        }
      })
      const activeIdx = typeof st.activeViewIndex === 'number'
        ? Math.max(0, Math.min(newWindows.length - 1, Math.floor(st.activeViewIndex)))
        : 0
      const targetWin = newWindows[activeIdx] || newWindows[0]
      tabsCtrl.commitViewerTabs(newWindows, targetWin.id)
      tabsCtrl.activateWindowTab(targetWin)
    } else if (rawViews.length === 1) {
      const entry = rawViews[0]
      const cfg: ChecklistViewConfig = {
        ...entry.config,
        cts: entry.config.cts ? { ...DEFAULT_CTS_VIEW_STATE, ...(entry.config.cts as Partial<CtsViewState>) } : undefined,
      }
      tabsCtrl.cancelPendingViewTransition()
      const firstWin = tabsCtrl.viewerTabsRef.current.find(tab => tab.kind === 'window') || createInitialWindowTab('layout')
      const updatedWin: ViewerTabRecord = {
        ...firstWin,
        title: (entry.title || firstWin.title).trim().slice(0, 60) || firstWin.title,
        viewState: cfg,
        inspectorTab: normalizeViewerInspectorTab(st.inspectorTab ?? entry.inspector_tab),
        ctsPanelTab: normalizeViewerCtsPanelTab(st.ctsPanelTab ?? entry.cts_panel_tab),
      }
      const nextTabs = tabsCtrl.viewerTabsRef.current.some(tab => tab.id === updatedWin.id)
        ? tabsCtrl.viewerTabsRef.current.map(tab => (tab.id === updatedWin.id ? updatedWin : tab))
        : [updatedWin, ...tabsCtrl.viewerTabsRef.current]
      tabsCtrl.commitViewerTabs(nextTabs, updatedWin.id)
      tabsCtrl.activateWindowTab(updatedWin)
    }

    if (st.inspectorTab === 'layout' || st.inspectorTab === 'cts' || st.inspectorTab === 'scan' || st.inspectorTab === 'metrics' || st.inspectorTab === 'review') {
      setInspectorTab(st.inspectorTab)
    }
    if (st.ctsPanelTab === 'overview' || st.ctsPanelTab === 'sinks' || st.ctsPanelTab === 'tree') {
      setCtsPanelTab(st.ctsPanelTab)
    }
  }, [pendingViewerShare, detail?.scene, detail?.fp_version.id])

  if (atlas.catalog && !selectedBlock && !atlas.block) {
    return (
      <main className="fp-page" aria-label={t('Floorplan 리뷰')}>
        <FloorplanLanding
          projects={projects}
          focusProjectId={atlas.scope.projectId}
          onOpen={(nextProject, nextBlock) => openScope(nextProject.id, nextBlock.id)}
        />
      </main>
    )
  }

  return (
    <main className={`fp-page${isDbLoading ? ' is-db-loading' : ''}`} aria-label={t('Floorplan 리뷰')} aria-busy={isDbLoading || undefined}>
      <FloorplanTopbar
        atlas={atlas}
        projects={projects}
        project={project}
        projectId={projectId}
        areaProjectId={areaProjectId}
        blocks={blocks}
        selectedBlock={selectedBlock}
        selectedBlockId={selectedBlockId}
        openScope={openScope}
        openHome={openHome}
        isExplicitTop={isExplicitTop}
        canSetTopBlock={canSetTopBlock}
        onSetTopBlock={handleSetProjectTopBlock}
        selectedFpId={selectedFpId}
        compareFpId={compareFpId}
        setCompareFpId={setCompareFpId}
        versionGroups={versionGroups}
        activeVersionGroup={activeVersionGroup}
        selectSnapshot={selectSnapshot}
        workspace={workspace}
        compareOptions={compareOptions}
        isDbLoading={isDbLoading}
        dbLoadingLabel={dbLoadingLabel}
        showTopPlannerWorkspace={tabsCtrl.showTopPlannerWorkspace}
        openReuseDialog={presetsCtrl.openReuseDialog}
        activeIsTop={activeIsTop}
        blankTopSpec={tabsCtrl.blankTopSpec}
        setBlankTopSpec={tabsCtrl.setBlankTopSpec}
        blankTopDieWInput={tabsCtrl.blankTopDieWInput}
        blankTopDieHInput={tabsCtrl.blankTopDieHInput}
        blankTopPopulateInput={tabsCtrl.blankTopPopulateInput}
        isSplit={isSplit}
        handleUnsplitAll={splitCtrl.handleUnsplitAll}
        setTopReviewMode={tabsCtrl.setTopReviewMode}
        detail={detail}
        openPublishDialog={openPublishDialog}
        onCopyShareLink={shareLink ? () => { void shareLink.copyShareLink() } : undefined}
        copyingShare={shareLink?.copying}
        justCopiedShare={shareLink?.justCopied}
        compareKpiDelta={compareKpiDelta}
        showStepProgression={tabsCtrl.showStepProgression}
        setShowStepProgression={tabsCtrl.setShowStepProgression}
      />

      {tabsCtrl.showStepProgression && detail && (detail.sibling_steps?.length || 0) > 0 && (
        <StepProgressionPanel
          versionLabel={activeVersionGroup?.label || detail.fp_version.fp_ver}
          steps={detail.sibling_steps || []}
          activeFpId={selectedFpId}
          compareFpId={compareFpId}
          onSelectStep={(fpId, step, nativeVerId) => selectSnapshot(fpId, step, nativeVerId || activeVersionGroup?.nativeVersionId)}
          onToggleCompare={fpId => setCompareFpId(fpId)}
          onClose={() => tabsCtrl.setShowStepProgression(false)}
        />
      )}

      {error && !canvasReady && <div className="fp-error-banner" role="alert">{error}</div>}
      <Toast tone="error" message={canvasReady ? error : ''} onDismiss={() => setError('')} />
      <Toast message={notice} onDismiss={() => setNotice('')} />

      {catalogLoading ? (
        <section className="fp-loading-state" role="status" aria-live="polite">
          <LoaderCircle size={30} className="spin" aria-hidden="true" />
          <h2>{t('프로젝트 카탈로그를 불러오는 중…')}</h2>
          <p>{t('접근 가능한 프로젝트와 Floorplan DB 목록을 확인하고 있습니다.')}</p>
        </section>
      ) : !project ? (
        <section className="fp-empty-state">
          <h2>{t('프로젝트를 선택하세요')}</h2>
          <p>{t('프로젝트와 블록을 선택하면 버전(NET_VER · Revision · ECO_NUM)별 도면, Cell Density, CTS, Memory BIST, Area·LVT 지표를 함께 검토할 수 있습니다.')}</p>
        </section>
      ) : !areaProjectId ? (
        <section className="fp-empty-state">
          <h2>{t('Area/Power 워크스페이스 연결 필요')}</h2>
          <p>{t('홈 또는 Area · Power 비교 화면에서 이 프로젝트를 Area/Power 카탈로그에 먼저 연결한 뒤 VWP에서 Floorplan 데이터를 업로드하세요.')}</p>
        </section>
      ) : tabsCtrl.showTopPlannerWorkspace ? (
        <TopFloorplanWorkspace
          areaProjectId={areaProjectId}
          projectName={project.name}
          processName={project.process}
          baseScene={activeIsTop ? (detail?.scene || null) : null}
          baseFpVersionId={activeIsTop ? (selectedFpId || null) : null}
          scope={atlas.scope}
          authRequest={auth.request}
          canWrite={canWrite}
          initialBlankSpec={tabsCtrl.blankTopSpec}
          initialPlanId={activeTopPlanId}
          onActivePlanIdChange={setActiveTopPlanId}
          shareHandleRef={topShareHandleRef}
          sharedState={pendingTopShare}
          onConsumeSharedState={() => setPendingTopShare(null)}
          onNotify={msg => { setError(''); setNotice(msg) }}
          onError={msg => setError(msg)}
        />
      ) : !isSplit && (!detail || !detail.scene) && (workspacePending || detailPending) ? (
        <section className="fp-loading-state" role="status" aria-live="polite">
          <LoaderCircle size={30} className="spin" aria-hidden="true" />
          <h2>{detailPending ? t('Floorplan DB를 불러오는 중…') : t('Floorplan 목록을 불러오는 중…')}</h2>
          <p>
            {detailPending
              ? t('도면 · Hard Macro · 메타데이터를 DB에서 불러오고 있습니다. 대용량 블록은 첫 로드 시 시간이 걸릴 수 있습니다.')
              : t('선택한 블록의 Floorplan 버전(ECO_NUM)을 조회하고 있습니다.')}
          </p>
        </section>
      ) : !isSplit && (!detail || !detail.scene) ? (
        <section className="fp-empty-state">
          {isTopBlock && (
            <div className="fp-top-blank-launch">
              <div className="fp-top-blank-launch-head">
                <h2>{t('TOP DEF 없이 바로 TOP Floorplan 계획 시작하기 (What-if)')}</h2>
                <p>{t('초기 칩 기획 단계에서 Die 크기를 정하고, Black-box 또는 이미 수집된 Sub-block DB를 갈아끼우며 AHB/AXI 포트 배치와 Utilization 변화를 즉시 검토할 수 있습니다.')}</p>
              </div>
              <div className="fp-top-blank-launch-controls">
                <label>
                  <span>Die W (µm)</span>
                  <input type="number" min={200} step={100} value={tabsCtrl.blankTopDieWInput} onChange={e => tabsCtrl.setBlankTopDieWInput(e.target.value)} />
                </label>
                <label>
                  <span>Die H (µm)</span>
                  <input type="number" min={200} step={100} value={tabsCtrl.blankTopDieHInput} onChange={e => tabsCtrl.setBlankTopDieHInput(e.target.value)} />
                </label>
                <label className="fp-top-check-row">
                  <input type="checkbox" checked={tabsCtrl.blankTopPopulateInput} onChange={e => tabsCtrl.setBlankTopPopulateInput(e.target.checked)} />
                  <span>{t('프로젝트 Sub-block 자동 배치')}</span>
                </label>
                <Button
                  size="sm"
                  onClick={() => {
                    tabsCtrl.setTopReviewMode('planner')
                    tabsCtrl.setBlankTopSpec({
                      dieW: Math.max(200, Number(tabsCtrl.blankTopDieWInput) || 3000),
                      dieH: Math.max(200, Number(tabsCtrl.blankTopDieHInput) || 2400),
                      populate: tabsCtrl.blankTopPopulateInput,
                    })
                  }}
                >
                  {t('TOP 플래닝 시작')}
                </Button>
              </div>
            </div>
          )}
          <Terminal size={24} />
          <h2>{t('수집된 Floorplan 데이터가 없습니다')}</h2>
          <p><Trans t={t} i18nKey="VWP 환경에서 로컬 DEF/LEF로부터 경량 SVG·메타데이터·익명 팩만 추출해 업로드하세요 (원본 DEF/LEF는 DB로 전송되지 않습니다). <code>--eco-num</code>에 <code2>syn</code2>~<code3>chip_finish</code3> 또는 <code4>eco00</code4>~<code5>eco99</code5>를 지정합니다." components={{ code: <code />, code2: <code />, code3: <code />, code4: <code />, code5: <code /> }} /></p>
          <pre className="fp-cli-hint">
            {`python -m vwp.floorplan --project ${project.name} --block ${selectedBlock?.name || 'BLOCK'} \\\n  --net-ver NET_01 --revision rev1 --layout POST --eco-num place --register-version \\\n  --tool fc --scope-kind ${isTopBlock ? 'top' : 'subblock'} --def ./block.def.gz --lef ./macros.lef`}
          </pre>
        </section>
      ) : (
        <FloorplanWorkspaceGridView
          workspaceGridRef={tabsCtrl.workspaceGridRef}
          setWorkspaceGridEl={tabsCtrl.setWorkspaceGridEl}
          isSplit={isSplit}
          isInspectorWide={tabsCtrl.isInspectorWide}
          isCtsPanelActive={tabsCtrl.isCtsPanelActive}
          inspectorResizing={tabsCtrl.inspectorResizing}
          splitResizing={splitResizing}
          isFullscreen={tabsCtrl.isFullscreen}
          floatingNavInteracting={tabsCtrl.floatingNavInteracting}
          aiInteracting={tabsCtrl.aiInteracting}
          effectiveInspectorWidth={tabsCtrl.effectiveInspectorWidth}
          splitWorkspaceRef={splitWorkspaceRef}
          splitWorkspaceHeight={tabsCtrl.splitWorkspaceHeight}
          paneCount={paneCount}
          focusedContextText={tabsCtrl.focusedContextText}
          focusedPaneNumber={tabsCtrl.focusedPaneNumber}
          cameraSync={cameraSync}
          handleToggleCameraSync={splitCtrl.handleToggleCameraSync}
          handleFitAllPanes={splitCtrl.handleFitAllPanes}
          handleSwapTwoPanes={splitCtrl.handleSwapTwoPanes}
          handleToggleFullscreen={tabsCtrl.handleToggleFullscreen}
          handleUnsplitAll={splitCtrl.handleUnsplitAll}
          splitHostRef={splitHostRef}
          focusedPaneId={focusedPaneId}
          primaryRect={splitCtrl.primaryRect}
          focusPane={splitCtrl.focusPane}
          primaryPaneNumber={splitCtrl.primaryPaneNumber}
          projects={projects}
          projectId={projectId}
          selectedBlockId={selectedBlockId}
          workspace={workspace}
          selectedFpId={selectedFpId}
          isDbLoading={isDbLoading}
          primaryPaneMode={primaryPaneMode}
          ctsPackStore={ctsPackStore}
          scanPackStore={scanPackStore}
          scanPackLoading={scanPackLoading}
          scanView={scanView}
          onScanViewChange={patch => setScanView(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }))}
          scanPanelTab={scanPanelTab}
          onScanPanelTabChange={setScanPanelTab}
          detail={detail}
          setPrimaryPaneMode={setPrimaryPaneMode}
          setSelectedUploadId={setSelectedUploadId}
          openScope={openScope}
          blocks={blocks}
          project={project}
          selectSnapshot={selectSnapshot}
          handleSplitPane={splitCtrl.handleSplitPane}
          handleCloseSplitPane={splitCtrl.handleCloseSplitPane}
          openPaneContextMenu={splitCtrl.openPaneContextMenu}
          ctsView={ctsView}
          handleCtsViewChange={tabsCtrl.handleCtsViewChange}
          openCtsPanelSubTab={tabsCtrl.openCtsPanelSubTab}
          ctsHoveredNodeId={ctsHoveredNodeId}
          setCtsHoveredNodeId={setCtsHoveredNodeId}
          ctsHoveredSinkIdx={ctsHoveredSinkIdx}
          setCtsHoveredSinkIdx={setCtsHoveredSinkIdx}
          secondaryControllersRef={secondaryControllersRef}
          canvasHandleRef={canvasHandleRef}
          ctsBusy={ctsBusy}
          detailPending={detailPending}
          workspacePending={workspacePending}
          cellPackStore={cellPackStore}
          cellNamePackStore={cellNamePackStore}
          pinPackStore={pinPackStore}
          pmkPackStore={pmkPackStore}
          pmkPackLoading={pmkPackLoading}
          pmkView={pmkView}
          setPmkView={setPmkView}
          cellKindFilter={cellKindFilter}
          highlightedCell={highlightedCell}
          setHighlightedCell={setHighlightedCell}
          compareCellPackStore={compareCellPackStore}
          densityDeltaOn={densityDeltaOn}
          setDensityDeltaOn={setDensityDeltaOn}
          setActiveDensityMap={setActiveDensityMap}
          primaryTargetLvtPct={primaryTargetLvtPct}
          primaryVtTargetDraft={primaryVtTargetDraft}
          setPrimaryVtTargetDraft={setPrimaryVtTargetDraft}
          canWrite={canWrite}
          handleSavePrimaryTargetLvt={handleSavePrimaryTargetLvt}
          vtSplitLlp={vtSplitLlp}
          setVtSplitLlp={setVtSplitLlp}
          routingPackStore={routingPackStore}
          setRoutingPackRequested={setRoutingPackRequested}
          compareFpId={compareFpId}
          auth={auth}
          isSecondaryFocused={isSecondaryFocused}
          ctsPanelTab={ctsPanelTab}
          floatingNavCollapsed={tabsCtrl.floatingNavCollapsed}
          personalViewerPresets={tabsCtrl.personalViewerPresets}
          sharedViewerPresets={tabsCtrl.sharedViewerPresets}
          viewerPresetsLoading={tabsCtrl.viewerPresetsLoading}
          canManageSharedViewerPresets={tabsCtrl.canManageSharedViewerPresets}
          openWindowTabCount={tabsCtrl.openWindowTabCount}
          isWindowTabActive={tabsCtrl.isWindowTabActive}
          handleSaveViewerPreset={presetsCtrl.handleSaveViewerPreset}
          handleApplyViewerPreset={presetsCtrl.handleApplyViewerPreset}
          handleDeleteViewerPreset={presetsCtrl.handleDeleteViewerPreset}
          openReuseDialog={presetsCtrl.openReuseDialog}
          isStageBlockingLoading={isStageBlockingLoading}
          isStageBackgroundLoading={isStageBackgroundLoading}
          dbLoadingLabel={dbLoadingLabel}
          handlePaneCameraChange={splitCtrl.handlePaneCameraChange}
          handleCanvasViewStateChange={handleCanvasViewStateChange}
          initialLayers={initialLayers}
          viewerTabItems={tabsCtrl.viewerTabItems}
          activeViewerTabId={tabsCtrl.activeViewerTabId}
          pendingViewerTabId={tabsCtrl.pendingViewerTabId}
          handleSelectViewerTab={tabsCtrl.handleSelectViewerTab}
          handleCloseViewerTab={tabsCtrl.handleCloseViewerTab}
          handleAddWindowTab={tabsCtrl.handleAddWindowTab}
          handleRenameViewerTab={tabsCtrl.handleRenameViewerTab}
          handleReorderViewerTabs={tabsCtrl.handleReorderViewerTabs}
          activeChecklistBanner={tabsCtrl.activeChecklistBanner}
          activeChecklistView={tabsCtrl.activeChecklistView}
          handleAddChecklistView={checklistCtrl.handleAddChecklistView}
          activeCustomViewId={tabsCtrl.activeCustomViewId}
          handleAddCustomView={checklistCtrl.handleAddCustomView}
          activeViewerTabIdRef={tabsCtrl.activeViewerTabIdRef}
          customViews={tabsCtrl.customViews}
          tool={tool}
          boundDrawMode={boundsCtrl.boundDrawMode}
          setBoundDrawMode={boundsCtrl.setBoundDrawMode}
          handleToolChange={tabsCtrl.handleToolChange}
          selectedInst={selectedInst}
          setSelectedInst={setSelectedInst}
          selectedModule={selectedModule}
          selectedModules={selectedModules}
          setSelectedModules={utilCtrl.handleSelectedModulesChange}
          moduleLayers={moduleLayers}
          mermaidSource={utilCtrl.mermaidSource}
          flowEdges={utilCtrl.flowEdges}
          flowView={utilCtrl.flowView}
          flowStepMode={utilCtrl.flowStepMode}
          flowStepUnit={utilCtrl.flowStepUnit}
          flowStep={utilCtrl.flowStep}
          onApplyMermaidDataPath={utilCtrl.handleApplyMermaidDataPath}
          onClearMermaidDataPath={utilCtrl.handleClearMermaidDataPath}
          onFlowViewChange={utilCtrl.setFlowView}
          onFlowStepModeChange={utilCtrl.setFlowStepMode}
          onFlowStepChange={utilCtrl.setFlowStep}
          toggleModuleLayer={utilCtrl.toggleModuleLayer}
          setSelectedModule={setSelectedModule}
          selectedBistGroup={selectedBistGroup}
          handleSelectBistGroup={utilCtrl.handleSelectBistGroup}
          selectedSet={selectedSet}
          setSelectedSet={setSelectedSet}
          colorBy={colorBy}
          setColorBy={setColorBy}
          ahbHighlightInsts={ahbHighlightInsts}
          userBounds={boundsCtrl.userBounds}
          boundAnalyses={boundsCtrl.boundAnalyses}
          boundStdUtils={utilCtrl.boundStdUtils}
          stdUtilContext={utilCtrl.stdUtilContext}
          utilProbes={utilCtrl.utilProbes}
          utilProbeResults={utilCtrl.utilProbeResults}
          setUtilProbes={utilCtrl.setUtilProbes}
          selectedUtilProbeId={utilCtrl.selectedUtilProbeId}
          setSelectedUtilProbeId={utilCtrl.setSelectedUtilProbeId}
          instanceUtilPath={utilCtrl.instanceUtilPath}
          instanceUtilResult={utilCtrl.instanceUtilResult}
          instanceUtilColor={utilCtrl.instanceUtilColor}
          instanceUtilOptions={utilCtrl.instanceUtilOptions}
          onInspectInstanceUtil={utilCtrl.handleInspectInstanceUtil}
          onInstanceUtilOptionsChange={utilCtrl.handleInstanceUtilOptionsChange}
          selectedInstanceClusterId={utilCtrl.selectedInstanceClusterId}
          setSelectedInstanceClusterId={utilCtrl.setSelectedInstanceClusterId}
          showInstanceTerritory={utilCtrl.showInstanceTerritory}
          setShowInstanceTerritory={utilCtrl.setShowInstanceTerritory}
          showInstanceOutliers={utilCtrl.showInstanceOutliers}
          setShowInstanceOutliers={utilCtrl.setShowInstanceOutliers}
          onFocusUtilBbox={utilCtrl.handleFocusUtilBbox}
          onFocusUtilPoint={utilCtrl.handleFocusUtilPoint}
          onPinClusterAsUtilProbe={utilCtrl.handlePinClusterAsUtilProbe}
          selectedUserBoundId={boundsCtrl.selectedUserBoundId}
          setSelectedUserBoundId={boundsCtrl.setSelectedUserBoundId}
          showUserBoundViolations={boundsCtrl.showUserBoundViolations}
          boundDrawFfOnly={boundsCtrl.boundDrawFfOnly}
          handleFinishDrawBound={boundsCtrl.handleFinishDrawBound}
          handleUpdateUserBoundGeometry={boundsCtrl.handleUpdateUserBoundGeometry}
          userBlockages={boundsCtrl.userBlockages}
          setUserBlockages={boundsCtrl.setUserBlockages}
          selectedBlockageId={boundsCtrl.selectedBlockageId}
          setSelectedBlockageId={boundsCtrl.setSelectedBlockageId}
          blockageDrawKind={boundsCtrl.blockageDrawKind}
          setBlockageDrawKind={boundsCtrl.setBlockageDrawKind}
          overrides={overrides}
          setOverrides={setOverrides}
          datapaths={datapaths}
          reviewPins={reviewPins}
          handleAddPinAt={handleAddPinAt}
          onlyChangedTcl={autoPlaceCtrl.onlyChangedTcl}
          setOnlyChangedTcl={autoPlaceCtrl.setOnlyChangedTcl}
          cleanSlateTcl={autoPlaceCtrl.cleanSlateTcl}
          setCleanSlateTcl={autoPlaceCtrl.setCleanSlateTcl}
          miniDrcViolations={autoPlaceCtrl.miniDrcReport?.violations ?? null}
          showMiniDrcOverlay={autoPlaceCtrl.showMiniDrcOverlay}
          miniDrcBadge={autoPlaceCtrl.miniDrcBadge}
          onOpenAutoPlacementDock={autoPlaceCtrl.handleOpenAutoPlacementDock}
          handleSaveProposal={handleSaveProposal}
          fullscreenContextLabel={tabsCtrl.fullscreenContextLabel}
          floatingNavRightSpan={tabsCtrl.floatingNavRightSpan}
          floatingPanelZIndex={tabsCtrl.floatingPanelZIndex}
          bringFloatingPanelToFront={tabsCtrl.bringFloatingPanelToFront}
          secondaryLeaves={splitCtrl.secondaryLeaves}
          secondaryPaneConfigs={secondaryPaneConfigs}
          handleRegisterSecondaryController={splitCtrl.handleRegisterSecondaryController}
          handleSecondaryInspectorBinding={splitCtrl.handleSecondaryInspectorBinding}
          setFloatingNavCollapsed={tabsCtrl.setFloatingNavCollapsed}
          blockTargetOverrides={blockTargetOverrides}
          handleSaveBlockTargetLvt={handleSaveBlockTargetLvt}
          primaryCtsLink={splitCtrl.primaryCtsLink}
          primarySchematicLink={splitCtrl.primarySchematicLink}
          primarySchematicHandleRef={schematicState.primarySchematicHandleRef}
          schematicTraceOverlay={schematicState.schematicTraceOverlay}
          handleOpenSchematicSplit={splitCtrl.handleOpenSchematicSplit}
          staScope={primaryStaScope}
          onOpenTimingPage={handleOpenTimingPage}
          splitLayout={splitLayout}
          handleSplitRatioChange={splitCtrl.handleSplitRatioChange}
          setSplitResizing={setSplitResizing}
          aiCommandHostRef={aiCommandHostRef}
          aiStageBounds={tabsCtrl.aiStageBounds}
          aiCommandCollapsed={tabsCtrl.aiCommandCollapsed}
          handleToggleAiCommandBar={tabsCtrl.handleToggleAiCommandBar}
          aiFocusSignal={tabsCtrl.aiFocusSignal}
          floatingZOrder={tabsCtrl.floatingZOrder}
          setAiInteracting={tabsCtrl.setAiInteracting}
          areaProjectId={areaProjectId}
          focusedSecondaryBinding={focusedSecondaryBinding}
          maxInspectorWidth={tabsCtrl.maxInspectorWidth}
          handleInspectorResizePointerDown={tabsCtrl.handleInspectorResizePointerDown}
          handleInspectorResizePointerMove={tabsCtrl.handleInspectorResizePointerMove}
          handleInspectorResizePointerUp={tabsCtrl.handleInspectorResizePointerUp}
          handleInspectorResizePointerCancel={tabsCtrl.handleInspectorResizePointerCancel}
          handleInspectorResizeLostCapture={tabsCtrl.handleInspectorResizeLostCapture}
          handleInspectorResizeKeyDown={tabsCtrl.handleInspectorResizeKeyDown}
          handleInspectorResizeDoubleClick={tabsCtrl.handleInspectorResizeDoubleClick}
          activeInspectorTabLabel={tabsCtrl.activeInspectorTabLabel}
          fullscreenBounds={tabsCtrl.fullscreenBounds}
          floatingNavDefaultWidth={tabsCtrl.floatingNavDefaultWidth}
          floatingNavDefaultHeight={tabsCtrl.floatingNavDefaultHeight}
          handleToggleFloatingNav={tabsCtrl.handleToggleFloatingNav}
          setFloatingNavInteracting={tabsCtrl.setFloatingNavInteracting}
          setFloatingNavRightSpan={tabsCtrl.setFloatingNavRightSpan}
          cellPackLoading={cellPackLoading}
          setCellKindFilter={setCellKindFilter}
          inspectorTab={inspectorTab}
          handleInspectorTabChange={tabsCtrl.handleInspectorTabChange}
          wizardStep={tabsCtrl.wizardStep}
          setWizardStep={tabsCtrl.setWizardStep}
          handleEnterHardMacroTab={tabsCtrl.handleEnterHardMacroTab}
          handleEnterCtsTab={tabsCtrl.handleEnterCtsTab}
          viewTransitionBusy={tabsCtrl.viewTransitionBusy}
          scheduleViewTransition={tabsCtrl.scheduleViewTransition}
          cancelPendingViewTransition={tabsCtrl.cancelPendingViewTransition}
          handleCtsPanelTabChange={tabsCtrl.handleCtsPanelTabChange}
          setCustomInspectorWidth={tabsCtrl.setCustomInspectorWidth}
          setInspectorWidthOverride={tabsCtrl.setInspectorWidthOverride}
          handleOpenCtsTreeSplit={splitCtrl.handleOpenCtsTreeSplit}
          handleToggleAllInstances={utilCtrl.handleToggleAllInstances}
          activeIsTop={activeIsTop}
          handleSelectModule={utilCtrl.handleSelectModule}
          pendingCellPackDefaultRef={pendingCellPackDefaultRef}
          setModuleLayers={utilCtrl.handleModuleLayersStateChange}
          handleFocusBlockage={boundsCtrl.handleFocusBlockage}
          handleEnsureHaloLayerOn={boundsCtrl.handleEnsureHaloLayerOn}
          activeDensityMap={activeDensityMap}
          handleToggleDensityMap={tabsCtrl.handleToggleDensityMap}
          blockUploads={blockUploads}
          selectedUploadId={selectedUploadId}
          overallVerdict={overallVerdict}
          setOverallVerdict={setOverallVerdict}
          summaryNote={summaryNote}
          setSummaryNote={setSummaryNote}
          activeChecklistTpl={tabsCtrl.activeChecklistTpl}
          handleSaveChecklistTemplate={handleSaveChecklistTemplate}
          checklistVerdicts={checklistVerdicts}
          setChecklistVerdicts={setChecklistVerdicts}
          setReviewPins={setReviewPins}
          ahbSramList={ahbSramList}
          setAhbSramList={setAhbSramList}
          highlightAhbOnCanvas={highlightAhbOnCanvas}
          setHighlightAhbOnCanvas={setHighlightAhbOnCanvas}
          selectedBlock={selectedBlock}
          setUserBounds={boundsCtrl.setUserBounds}
          handleFocusUserBound={boundsCtrl.handleFocusUserBound}
          setShowUserBoundViolations={boundsCtrl.setShowUserBoundViolations}
          handleBoundDrawModeChange={boundsCtrl.handleBoundDrawModeChange}
          setBoundDrawFfOnly={boundsCtrl.setBoundDrawFfOnly}
          boundPreferredTool={boundsCtrl.boundPreferredTool}
          setBoundPreferredTool={boundsCtrl.setBoundPreferredTool}
          handleEnsureBoundsLayerOn={boundsCtrl.handleEnsureBoundsLayerOn}
          handleHighlightBoundTargets={boundsCtrl.handleHighlightBoundTargets}
          resolvedChecklistViews={tabsCtrl.resolvedChecklistViews}
          handleSelectChecklistView={checklistCtrl.handleSelectChecklistView}
          handleRemoveChecklistView={checklistCtrl.handleRemoveChecklistView}
          handleUpdateChecklistViewCaption={checklistCtrl.handleUpdateChecklistViewCaption}
          handleResetChecklistView={checklistCtrl.handleResetChecklistView}
          handleSelectCustomView={checklistCtrl.handleSelectCustomView}
          handleRemoveCustomView={checklistCtrl.handleRemoveCustomView}
          handleUpdateCustomViewCaption={checklistCtrl.handleUpdateCustomViewCaption}
          handleSaveReview={handleSaveReview}
          reviewDirty={reviewDirty}
          openPublishDialog={openPublishDialog}
          detailLoadSeq={detailLoadSeq}
          onTopBusResolvedColors={schematicState.handleTopBusResolvedColors}
          cellComposition={cellComposition}
          ppaContext={ppaCtrl.ppaContext}
          onHighlightPpaFindings={ppaCtrl.handleHighlightPpaFindings}
          onOpenPpaSplitCompare={ppaCtrl.handleOpenPpaSplitCompare}
          onFocusPpaHier={ppaCtrl.handleFocusPpaHier}
        />
      )}

      <FloorplanReviewDialogs
        contextMenu={contextMenu}
        paneCount={paneCount}
        isSplit={isSplit}
        cameraSync={cameraSync}
        contextMenuMeta={autoPlaceCtrl.contextMenuMeta}
        setContextMenu={setContextMenu}
        handleContextOrientMacros={autoPlaceCtrl.handleContextOrientMacros}
        handleContextToggleLockMacros={autoPlaceCtrl.handleContextToggleLockMacros}
        handleContextResetMacros={autoPlaceCtrl.handleContextResetMacros}
        handleSplitPane={splitCtrl.handleSplitPane}
        handleOpenCtsTreeSplit={splitCtrl.handleOpenCtsTreeSplit}
        handleOpenSchematicSplit={splitCtrl.handleOpenSchematicSplit}
        handleTogglePaneViewMode={splitCtrl.handleTogglePaneViewMode}
        handleCloseSplitPane={splitCtrl.handleCloseSplitPane}
        handleUnsplitAll={splitCtrl.handleUnsplitAll}
        handleSwapTwoPanes={splitCtrl.handleSwapTwoPanes}
        handleToggleCameraSync={splitCtrl.handleToggleCameraSync}
        handleFitPane={splitCtrl.handleFitPane}
        handleFitAllPanes={splitCtrl.handleFitAllPanes}
        handleAddWindowTab={tabsCtrl.handleAddWindowTab}
        detail={detail}
        offscreenHostRef={tabsCtrl.offscreenHostRef}
        cellPackStore={cellPackStore}
        ctsPackStore={ctsPackStore}
        routingPackStore={routingPackStore}
        primaryTargetLvtPct={primaryTargetLvtPct}
        vtSplitLlp={vtSplitLlp}
        ahbSramList={ahbSramList}
        userBounds={boundsCtrl.userBounds}
        userBlockages={boundsCtrl.userBlockages}
        boundAnalyses={boundsCtrl.boundAnalyses}
        showUserBoundViolations={boundsCtrl.showUserBoundViolations}
        onReviewSaved={markShownReviewSaved}
        overrides={overrides}
        datapaths={datapaths}
        reviewPins={reviewPins}
        workspace={workspace}
        publishOpen={publishOpen}
        setPublishOpen={setPublishOpen}
        project={project}
        selectedBlock={selectedBlock}
        selectedBlockId={selectedBlockId}
        activeIsTop={activeIsTop}
        overallVerdict={overallVerdict}
        setOverallVerdict={setOverallVerdict}
        summaryNote={summaryNote}
        setSummaryNote={setSummaryNote}
        activeChecklistTpl={tabsCtrl.activeChecklistTpl}
        checklistVerdicts={checklistVerdicts}
        setChecklistVerdicts={setChecklistVerdicts}
        userBoundsSummary={boundsCtrl.userBoundsSummary}
        resolvedChecklistViews={tabsCtrl.resolvedChecklistViews}
        customViews={tabsCtrl.customViews}
        handleAddCustomView={checklistCtrl.handleAddCustomView}
        handleRemoveCustomView={checklistCtrl.handleRemoveCustomView}
        handleUpdateCustomViewCaption={checklistCtrl.handleUpdateCustomViewCaption}
        handleCaptureAllChecklistViews={checklistCtrl.handleCaptureAllChecklistViews}
        activeInstancesSummary={tabsCtrl.activeInstancesSummary}
        canWrite={canWrite}
        auth={auth}
        loadWorkspace={loadWorkspace}
        loadDetail={loadDetail}
        reuseOpen={reuseOpen}
        setReuseOpen={setReuseOpen}
        reuseInitialTab={reuseInitialTab}
        handleApplyReusedSettings={presetsCtrl.handleApplyReusedSettings}
        personalViewerPresets={tabsCtrl.personalViewerPresets}
        sharedViewerPresets={tabsCtrl.sharedViewerPresets}
        viewerPresetsLoading={tabsCtrl.viewerPresetsLoading}
        canManageSharedViewerPresets={tabsCtrl.canManageSharedViewerPresets}
        openWindowTabCount={tabsCtrl.openWindowTabCount}
        loadViewerPresets={tabsCtrl.loadViewerPresets}
        handleSaveViewerPreset={presetsCtrl.handleSaveViewerPreset}
        handleDeleteViewerPreset={presetsCtrl.handleDeleteViewerPreset}
        handleApplyViewerPreset={presetsCtrl.handleApplyViewerPreset}
        captureViewerPresetDraft={presetsCtrl.captureViewerPresetDraft}
      />
      {detail?.scene && selectedFpId && (
        <AutoPlacementDock
          open={autoPlaceCtrl.autoPlaceDockOpen}
          onClose={() => autoPlaceCtrl.setAutoPlaceDockOpen(false)}
          fpVersionId={selectedFpId}
          scene={detail.scene}
          overrides={overrides}
          userBlockages={boundsCtrl.userBlockages}
          canWrite={canWrite}
          authRequest={auth.request}
          activeTab={autoPlaceCtrl.autoPlaceDockTab}
          onActiveTabChange={autoPlaceCtrl.setAutoPlaceDockTab}
          drcReport={autoPlaceCtrl.miniDrcReport}
          drcRunning={autoPlaceCtrl.miniDrcRunning}
          drcConfig={autoPlaceCtrl.miniDrcConfig}
          onDrcConfigChange={autoPlaceCtrl.setMiniDrcConfig}
          showDrcOverlay={autoPlaceCtrl.showMiniDrcOverlay}
          onShowDrcOverlayChange={autoPlaceCtrl.setShowMiniDrcOverlay}
          activeJob={autoPlaceCtrl.activeAutoPlaceJob}
          onActiveJobChange={autoPlaceCtrl.setActiveAutoPlaceJob}
          selectedCandidateId={autoPlaceCtrl.selectedAutoPlaceCandId}
          onSelectCandidateId={autoPlaceCtrl.setSelectedAutoPlaceCandId}
          goldenPoolSummary={autoPlaceCtrl.goldenPoolSummary}
          onGoldenPoolSummaryChange={autoPlaceCtrl.setGoldenPoolSummary}
          onApplyCandidate={autoPlaceCtrl.handleApplyAutoPlaceCandidate}
          onFocusBbox={autoPlaceCtrl.handleFocusMiniDrcBbox}
          onDownloadCleanSlateTcl={autoPlaceCtrl.handleDownloadCleanSlateTcl}
          onProposalSaved={() => { if (selectedFpId) void loadDetail(selectedFpId) }}
        />
      )}
    </main>
  )
}
