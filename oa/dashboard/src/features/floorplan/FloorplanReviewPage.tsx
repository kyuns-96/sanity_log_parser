import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LoaderCircle, Terminal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { isExplicitTopBlock, isProjectTopBlock, useAtlasScopedProject } from '@/features/atlas/atlasContext'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { type CanvasHandle, type CanvasLayerKey, type CanvasTool, type CanvasViewState, type ViewerTabItem } from './FloorplanCanvas'
import { type InspectorTab } from './FloorplanInspector'
import { type FloorplanContextMacroInfo, type FloorplanContextMenuState } from './FloorplanContextMenu'
import { type PaneDbSource, type PaneInitialViewConfig, type SecondaryPaneController, type SplitPaneInspectorBinding, type SplitPaneViewMode } from './FloorplanSplitPane'
import type { FloorplanExternalSelectionSignal, SchematicPhysicalOverlayState, SchematicTraceHandle } from './schematicTraceApi'
import { PRIMARY_PANE_ID, computeSplitLayout, createSinglePaneTree, type SplitNode } from './splitLayout'
import { type ReuseDialogTab } from './ChecklistReuseDialog'
import { type ViewerPreset, type ViewerPresetsResponse } from './viewerPresets'
import { type CtsPanelTab } from './CtsAnalyzerDock'
import { StepProgressionPanel } from './StepProgressionPanel'
import { TopFloorplanWorkspace } from './TopFloorplanWorkspace'
import { AutoPlacementDock, type AutoPlacementDockTab } from './AutoPlacementDock'
import {
  saveAutoPlacementDecision,
  submitAutoPlacementJob,
  type AutoPlacementCandidate,
  type AutoPlacementJobRecord,
} from './autoPlacementApi'
import { DEFAULT_MINI_DRC_CONFIG, useMiniDrcWorker } from './drc/useMiniDrcWorker'
import type { MiniDrcConfig } from './drc/miniDrcEngine'
import { DENSITY_MAP_META, normalizeDensityMapMode, type DensityMapMode } from './densityMap'
import { getStageSpec, groupVersionsByCatalog, normalizeDesignStep, pickLatestStageVersion, resolveVersionStage, type DesignStep } from './designSteps'
import { extractGroupRulesFromLayers } from './checklistReuse'
import { MODULE_PALETTE, type ModuleLayer } from './moduleContours'
import { normalizeDataFlowEdges, type DataFlowEdge, type FlowView } from './mermaidDataPath'
import { type CellPackStore } from './cellPack'
import { type CellKindFilter, type CellNamePackStore, type ResolvedCellNameEntry } from './cellNamePack'
import { type PinPackStore } from './pinPack'
import { DEFAULT_PMK_VIEW_STATE, type PmkPackStore, type PmkViewState } from './pmkPack'
import { type RoutingPackStore } from './routingPack'
import { DEFAULT_CTS_VIEW_STATE, type CtsPackStore, type CtsViewState } from './ctsPack'
import { DEFAULT_SCAN_VIEW_STATE, type ScanPackStore, type ScanPanelTab, type ScanViewState } from './scanPack'
import { AHB_CHECKLIST_ITEM_ID, BIST_CHECKLIST_ITEM_ID, applyMacroOrientOp, detectTopCmuTargets, evaluateSandboxState, floorplanRequest, normalizeOffsetMap, orientBoxInPlace, type AhbSramEntry, type BlockageKind, type ChecklistTemplateItem, type ChecklistVerdict, type ChecklistViewConfig, type ColorBy, type ConfluenceInstanceSummary, type ConfluenceUserBoundSummary, type DatapathFlow, type EditableBlockage, type FloorplanPpaContext, type FloorplanVersionDetail, type FloorplanWorkspaceData, type MacroOrientOp, type MacroOverride, type Orient, type ReviewPin } from './floorplanApi'
import {
  allBoundPolygons,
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
import { blockageBbox, resolveEffectiveBlockages } from './canvas/blockageModel'
import {
  DEFAULT_INSTANCE_UTIL_OPTIONS,
  buildStdUtilContext,
  computeInstanceStdUtilization,
  computeRegionStdUtilization,
  pickUtilProbeColor,
  type InstanceUtilCluster,
  type InstanceUtilOptions,
  type RegionStdUtilResult,
  type UtilProbeRegion,
} from './stdUtilization'
import './floorplan.css'
import { allocateNextWindowTitle, createInitialWindowTab, normalizeChecklistViewsMap, useMeasuredStageBounds, type ViewerTabRecord } from './page/pageHelpers'
import { type OffscreenCaptureHostHandle } from './page/OffscreenCaptureHost'
import {
  buildDefaultChecklistViewForItem,
  buildDefaultHardMacroView,
} from './page/checklistViewDefaults'
import { useInspectorResize } from './page/useInspectorResize'
import { FloorplanTopbar } from './page/FloorplanTopbar'
import { useViewerPresetsAndReuse } from './page/useViewerPresetsAndReuse'
import { useFloorplanPackLoaders } from './page/useFloorplanPackLoaders'
import { useChecklistViewsController } from './page/useChecklistViewsController'
import { FloorplanLanding, rememberFloorplanBlock } from './page/FloorplanLanding'
import { useSplitWorkspaceController } from './page/useSplitWorkspaceController'
import { useFloorplanCommandHost } from './page/useFloorplanCommandHost'
import { FloorplanWorkspaceGridView } from './page/FloorplanWorkspaceGridView'
import { FloorplanReviewDialogs } from './page/FloorplanReviewDialogs'

export default function FloorplanReviewPage() {
  const { atlas, projects, projectId, setProjectId, project, areaProjectId } = useAtlasScopedProject()
  const auth = useDashboardAuth(true)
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
  const initialUrlComparisonRef = useRef<string>(
    typeof window !== 'undefined'
      ? (new URLSearchParams(window.location.search).get('comparison') || '').trim()
      : '',
  )
  const initialUrlHierRef = useRef<string>(
    typeof window !== 'undefined'
      ? (new URLSearchParams(window.location.search).get('hier') || '').trim()
      : '',
  )
  const initialScopeVersionRef = useRef<string>(atlas.scope.versionId || '')
  useEffect(() => {
    if (atlas.scope.versionId) initialScopeVersionRef.current = atlas.scope.versionId
  }, [atlas.scope.versionId])
  // Going back to a URL without a block returns to the block picker.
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
      // Commands name a block by its catalog id; anything unknown goes back to the picker.
      const named = blocks.find(b => b.id === selectedBlockId)
      setSelectedBlockId(named ? named.area_id || named.id : '')
    }
  }, [atlas.scope.blockId, blocks, selectedBlockId])

  const selectedBlock = blocks.find(b => (b.area_id || b.id) === selectedBlockId || b.id === selectedBlockId)
  const isTopBlock = isProjectTopBlock(project, selectedBlock)
  const isExplicitTop = isExplicitTopBlock(project, selectedBlock)

  const [workspace, setWorkspace] = useState<FloorplanWorkspaceData | null>(null)
  const [selectedFpId, setSelectedFpId] = useState('')
  const [compareFpId, setCompareFpId] = useState('')
  const [showStepProgression, setShowStepProgression] = useState(false)
  const [densityDeltaOn, setDensityDeltaOn] = useState(false)
  const [activeDensityMap, setActiveDensityMap] = useState<DensityMapMode>('off')
  const [compareCellPackStore, setCompareCellPackStore] = useState<CellPackStore | null>(null)
  const [selectedUploadId, setSelectedUploadId] = useState('')
  const [detail, setDetail] = useState<FloorplanVersionDetail | null>(null)
  const [ppaContext, setPpaContext] = useState<FloorplanPpaContext | null>(null)
  const [cellPackStore, setCellPackStore] = useState<CellPackStore | null>(null)
  const [cellNamePackStore, setCellNamePackStore] = useState<CellNamePackStore | null>(null)
  const [pinPackStore, setPinPackStore] = useState<PinPackStore | null>(null)
  const [pmkPackStore, setPmkPackStore] = useState<PmkPackStore | null>(null)
  const [pmkPackLoading, setPmkPackLoading] = useState(false)
  const [pmkPackRequested, setPmkPackRequested] = useState(false)
  const [pmkView, setPmkView] = useState<PmkViewState>(() => ({ ...DEFAULT_PMK_VIEW_STATE }))
  const [cellKindFilter, setCellKindFilter] = useState<CellKindFilter>('all')
  const [highlightedCell, setHighlightedCell] = useState<ResolvedCellNameEntry | null>(null)
  const [ctsPackStore, setCtsPackStore] = useState<CtsPackStore | null>(null)
  const [scanPackStore, setScanPackStore] = useState<ScanPackStore | null>(null)
  const [scanPackLoading, setScanPackLoading] = useState(false)
  const [scanView, setScanView] = useState<ScanViewState>(() => ({ ...DEFAULT_SCAN_VIEW_STATE }))
  const [scanPanelTab, setScanPanelTab] = useState<ScanPanelTab>('occ')
  const [routingPackStore, setRoutingPackStore] = useState<RoutingPackStore | null>(null)
  const [routingPackRequested, setRoutingPackRequested] = useState(false)
  const [ctsView, setCtsView] = useState<CtsViewState>(() => ({ ...DEFAULT_CTS_VIEW_STATE }))
  const [ctsPanelTab, setCtsPanelTab] = useState<CtsPanelTab>('overview')
  const [inspectorWidthOverride, setInspectorWidthOverride] = useState<'auto' | 'narrow' | 'wide'>('auto')
  const [ctsHoveredNodeId, setCtsHoveredNodeId] = useState<number | null>(null)
  const [ctsHoveredSinkIdx, setCtsHoveredSinkIdx] = useState<number | null>(null)
  const [schematicTraceOverlay, setSchematicTraceOverlay] = useState<SchematicPhysicalOverlayState | null>(null)
  const [schematicExternalSelection, setSchematicExternalSelection] = useState<FloorplanExternalSelectionSignal | null>(null)
  const primarySchematicHandleRef = useRef<SchematicTraceHandle | null>(null)
  const schematicSyncOriginRef = useRef<{ name: string; ts: number } | null>(null)
  const schematicExternalNonceRef = useRef(0)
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
  const [selectedModules, setSelectedModules] = useState<string[]>([])
  const [moduleLayers, setModuleLayers] = useState<ModuleLayer[]>([])
  const [mermaidSource, setMermaidSource] = useState('')
  const [flowEdges, setFlowEdges] = useState<DataFlowEdge[]>([])
  const [flowView, setFlowView] = useState<FlowView | null>(null)
  const selectedModulesRef = useRef<string[]>(selectedModules)
  selectedModulesRef.current = selectedModules
  const moduleLayersRef = useRef<ModuleLayer[]>(moduleLayers)
  moduleLayersRef.current = moduleLayers
  const mermaidSourceRef = useRef<string>(mermaidSource)
  mermaidSourceRef.current = mermaidSource
  const flowEdgesRef = useRef<DataFlowEdge[]>(flowEdges)
  flowEdgesRef.current = flowEdges
  const flowViewRef = useRef<FlowView | null>(flowView)
  flowViewRef.current = flowView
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
  const [showUserBoundViolations, setShowUserBoundViolations] = useState(false)
  const [boundDrawMode, setBoundDrawMode] = useState(false)
  const [boundDrawFfOnly, setBoundDrawFfOnly] = useState(false)
  const [boundPreferredTool, setBoundPreferredTool] = useState<BoundSourceTool>('fusion_compiler')
  const [boundCovRev, setBoundCovRev] = useState(0)
  const boundCovRevTimerRef = useRef<number | null>(null)
  const scheduleBoundCovRev = useCallback(() => {
    if (typeof window === 'undefined') {
      setBoundCovRev(n => n + 1)
      return
    }
    if (boundCovRevTimerRef.current !== null) return
    boundCovRevTimerRef.current = window.setTimeout(() => {
      boundCovRevTimerRef.current = null
      setBoundCovRev(n => n + 1)
    }, 220)
  }, [])
  useEffect(() => () => {
    if (boundCovRevTimerRef.current !== null) {
      window.clearTimeout(boundCovRevTimerRef.current)
      boundCovRevTimerRef.current = null
    }
  }, [])
  const [userBlockages, setUserBlockages] = useState<EditableBlockage[]>([])
  const [selectedBlockageId, setSelectedBlockageId] = useState<string | null>(null)
  const [blockageDrawKind, setBlockageDrawKind] = useState<BlockageKind | null>(null)
  const [utilProbes, setUtilProbes] = useState<UtilProbeRegion[]>([])
  const [selectedUtilProbeId, setSelectedUtilProbeId] = useState<string | null>(null)
  const [instanceUtilPath, setInstanceUtilPath] = useState<string | null>(null)
  const [instanceUtilOptions, setInstanceUtilOptions] = useState<InstanceUtilOptions>(DEFAULT_INSTANCE_UTIL_OPTIONS)
  const [selectedInstanceClusterId, setSelectedInstanceClusterId] = useState<number | null>(null)
  const [showInstanceTerritory, setShowInstanceTerritory] = useState(false)
  const [showInstanceOutliers, setShowInstanceOutliers] = useState(false)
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
  const [cleanSlateTcl, setCleanSlateTcl] = useState(false)
  const [autoPlaceDockOpen, setAutoPlaceDockOpen] = useState(false)
  const [autoPlaceDockTab, setAutoPlaceDockTab] = useState<AutoPlacementDockTab>('candidates')
  const [showMiniDrcOverlay, setShowMiniDrcOverlay] = useState(false)
  const [miniDrcConfig, setMiniDrcConfig] = useState<MiniDrcConfig>(DEFAULT_MINI_DRC_CONFIG)
  const [activeAutoPlaceJob, setActiveAutoPlaceJob] = useState<AutoPlacementJobRecord | null>(null)
  const [selectedAutoPlaceCandId, setSelectedAutoPlaceCandId] = useState<string | null>(null)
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
  const workspaceReqSeqRef = useRef(0)
  const viewerPresetsReqSeqRef = useRef(0)
  const pendingCellPackDefaultRef = useRef<{ itemId: string; viewId: string; itemTitle: string } | null>(null)
  const promotedPrimaryFpIdRef = useRef('')
  const pendingPrimaryViewRef = useRef<{ fpId: string; view: PaneInitialViewConfig } | null>(null)
  const compareApplyNonceRef = useRef(0)
  const [primaryViewApplyTick, setPrimaryViewApplyTick] = useState(0)

  // Split-window state (nested binary tree up to 4 panes, focus-linked inspector, camera sync, right-click menu)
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
    if (!areaProjectId || !selectedBlockId) {
      workspaceReqSeqRef.current += 1
      setWorkspace(null); setDetail(null); setLoading(false); setSelectedFpId(''); setCompareFpId('')
      return
    }
    const reqSeq = ++workspaceReqSeqRef.current
    setLoading(true); setError('')
    try {
      const targetProj = areaProjectId
      const qs = `?block_id=${encodeURIComponent(selectedBlockId)}`
      const ws = await floorplanRequest<FloorplanWorkspaceData>(auth.request, `/projects/${encodeURIComponent(targetProj)}/workspace${qs}`, undefined, signal)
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
            const latestMatch = pickLatestStageVersion(exactVerMatches)
            if (latestMatch) return latestMatch.id
          }
          const targetGroup = (wantedVer
            ? groups.find(g => g.items.some(v => v.native_version_id === wantedVer || v.area_version_id === wantedVer))
            : null) || groups[0]
          if (targetGroup) {
            if (wantedStep && targetGroup.stepsByKey[wantedStep]) {
              return targetGroup.stepsByKey[wantedStep]!.id
            }
            const preferredStep = pickLatestStageVersion(targetGroup.items)
            if (preferredStep) return preferredStep.id
          }
          return ws.versions[0].id
        })
      } else {
        setSelectedFpId('')
        setDetail(null)
      }
    } catch (err) {
      if (!signal?.aborted && workspaceReqSeqRef.current === reqSeq) {
        setError(err instanceof Error ? err.message : 'Floorplan 현황을 불러오지 못했습니다.')
      }
    } finally {
      if (workspaceReqSeqRef.current === reqSeq) setLoading(false)
    }
  }, [areaProjectId, auth.request, project?.id, selectedBlockId])

  useEffect(() => {
    const ctrl = new AbortController()
    void loadWorkspace(ctrl.signal)
    return () => ctrl.abort()
  }, [loadWorkspace])

  const loadViewerPresets = useCallback(async (signal?: AbortSignal) => {
    const reqSeq = ++viewerPresetsReqSeqRef.current
    setViewerPresetsLoading(true)
    try {
      const res = await floorplanRequest<ViewerPresetsResponse>(
        auth.request, '/viewer-presets', undefined, signal,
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
  }, [auth.request])

  useEffect(() => {
    if (!atlas.catalog) return
    const ctrl = new AbortController()
    void loadViewerPresets(ctrl.signal)
    return () => ctrl.abort()
  }, [atlas.catalog, loadViewerPresets])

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
      const d = await floorplanRequest<FloorplanVersionDetail>(auth.request, `/versions/${encodeURIComponent(fpId)}${qs}`, undefined, signal)
      if (signal?.aborted || detailReqSeqRef.current !== reqSeq) return
      const preserveReviewState = !opts?.forceReviewReset && loadedFpIdRef.current === fpId
      loadedFpIdRef.current = fpId
      setDetail(d)
      if (d.scene) {
        if (d.cell_pack) setCellPackLoading(true)
        if (d.cts_pack) setCtsPackLoading(true)
      }
      if (!preserveReviewState) {
        setOverrides(new Map())
        setSelectedInst('')
        setSelectedModule('')
        setSelectedModules([])
        setModuleLayers([])
        setMermaidSource('')
        setFlowEdges([])
        setFlowView(null)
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
        setUserBlockages(d.review.user_blockages || [])
        setSelectedBlockageId(null)
        setBlockageDrawKind(null)
        setUtilProbes([])
        setSelectedUtilProbeId(null)
        setInstanceUtilPath(null)
        setSelectedInstanceClusterId(null)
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
      if (detailReqSeqRef.current === reqSeq) {
        setDetailLoading(false)
      }
    }
  }, [auth.request, compareFpId, selectedUploadId, project?.process, cancelPendingViewTransition, commitViewerTabs])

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
      setDetailLoading(false)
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

  const activeIsTop = detail ? (detail.fp_version.scope_kind === 'top' || isTopBlock) : isTopBlock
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
      await floorplanRequest(auth.request, `/versions/${encodeURIComponent(selectedFpId)}/review`, {
        overall_verdict: overallVerdict,
        summary_note: summaryNote,
        checklist: checklistVerdicts,
        review_pins: reviewPins,
        datapaths,
        ahb_sram_list: ahbSramList,
        user_bounds: userBounds,
        user_blockages: userBlockages,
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
      auth.request, `/projects/${encodeURIComponent(workspace.project_id)}/checklist-template`, body,
    )
    setWorkspace(prev => prev ? { ...prev, checklist_template: saved } : prev)
  }

  async function handleSaveProposal(title: string, note: string) {
    if (!selectedFpId || !overrides.size) return
    await floorplanRequest(auth.request, `/versions/${encodeURIComponent(selectedFpId)}/proposals`, {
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

  useFloorplanPackLoaders({
    detail,
    setCellPackLoading,
    setCellPackStore,
    auth,
    cellPackStore,
    setCellPackStreaming,
    setHighlightedCell,
    setCellKindFilter,
    setCellNamePackStore,
    setPinPackStore,
    pmkView,
    setPmkView,
    pmkPackRequested,
    setPmkPackRequested,
    setPmkPackLoading,
    setPmkPackStore,
    compareFpId,
    selectedFpId,
    setDensityDeltaOn,
    densityDeltaOn,
    setCompareCellPackStore,
    setCtsView,
    setCtsPanelTab,
    setInspectorWidthOverride,
    setCtsHoveredNodeId,
    setCtsPackLoading,
    setCtsPackStore,
    setScanView,
    setScanPackLoading,
    setScanPackStore,
    setRoutingPackRequested,
    routingPackRequested,
    activeDensityMap,
    publishOpen,
    setRoutingPackStore,
  })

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
      moduleLayersRef.current = rest
      setModuleLayers(rest)
      if (selectedModulesRef.current.includes(path)) {
        const nextSel = selectedModulesRef.current.filter(p => p !== path)
        selectedModulesRef.current = nextSel
        setSelectedModules(nextSel)
      }
      if (selectedModule === path) setSelectedModule('')
      if (instanceUtilPath === path) {
        setInstanceUtilPath(null)
        setSelectedInstanceClusterId(null)
      }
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
    const ht = cellNamePackStore?.hierTree
    if (ht) {
      const hid = ht.findIdByPath(path)
      if (hid >= 0) {
        addModuleLayer(ht.getPath(hid))
        return
      }
    }
    const region = detail?.scene?.module_regions.find(mr => mr.hier_path === path || path.startsWith(mr.hier_path + '/'))
    if (region) addModuleLayer(region.hier_path)
  }

  // Load PPA comparison/triage/tracking context for the active fp_version
  useEffect(() => {
    if (!selectedFpId) {
      setPpaContext(null)
      return
    }
    const ctrl = new AbortController()
    const compParam = initialUrlComparisonRef.current
      ? `?comparison_id=${encodeURIComponent(initialUrlComparisonRef.current)}`
      : ''
    auth.request<FloorplanPpaContext>(
      `/api/floorplan/versions/${encodeURIComponent(selectedFpId)}/ppa-context${compParam}`,
      undefined,
      false,
      ctrl.signal,
    )
      .then(ctx => {
        if (!ctrl.signal.aborted) setPpaContext(ctx)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setPpaContext(null)
      })
    return () => ctrl.abort()
  }, [auth.request, selectedFpId])

  function resolveSpatialHierPath(rawPath: string): { resolvedPath: string | null; bbox: [number, number, number, number] | null; rolledUp: boolean } {
    const rootPrefix = (detail?.metrics?.root_path || ppaContext?.root_delta?.root_path || '').replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
    const parts = rawPath.split(' + ').map(p => p.trim()).filter(Boolean)
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    let firstResolved: string | null = null
    let rolledUp = false
    const includeBox = (b: [number, number, number, number]) => {
      if (b[0] < x0) x0 = b[0]
      if (b[1] < y0) y0 = b[1]
      if (b[2] > x1) x1 = b[2]
      if (b[3] > y1) y1 = b[3]
    }
    for (const part of parts) {
      let clean = part.replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
      if (rootPrefix && clean.startsWith(rootPrefix + '/')) clean = clean.slice(rootPrefix.length + 1)
      let matchedExact = false
      if (cellPackStore) {
        const directHit = cellPackStore.treeByPath.get(clean)
        if (directHit) {
          if (!firstResolved) firstResolved = directHit.node.path
          const anchor = cellPackStore.anchorForPath(directHit.node.path)
          if (anchor?.bbox) includeBox(anchor.bbox)
          matchedExact = true
        }
      }
      if (!matchedExact && cellNamePackStore?.hierTree) {
        const ht = cellNamePackStore.hierTree
        const hid = ht.findIdByPath(clean)
        if (hid >= 0) {
          if (!firstResolved) firstResolved = ht.getPath(hid)
          includeBox(ht.getBboxUm(hid))
          matchedExact = true
        }
      }
      if (!matchedExact && cellPackStore) {
        let probe = clean
        let depthDiff = 0
        while (probe) {
          const hit = cellPackStore.treeByPath.get(probe)
          if (hit) {
            if (!firstResolved) firstResolved = hit.node.path
            if (depthDiff > 0) rolledUp = true
            const anchor = cellPackStore.anchorForPath(hit.node.path)
            if (anchor?.bbox) includeBox(anchor.bbox)
            break
          }
          const slash = probe.lastIndexOf('/')
          if (slash <= 0) break
          probe = probe.slice(0, slash)
          depthDiff += 1
        }
      }
      // Also match hard macros / SRAMs under this hierarchy prefix
      for (const m of detail?.scene?.macros || []) {
        const inst = m.inst_name.replace(/\\/g, '').replace(/^\/+|\/+$/g, '')
        if (inst === clean || inst.startsWith(clean + '/') || (m.hier_prefix && (m.hier_prefix === clean || m.hier_prefix.startsWith(clean + '/')))) {
          includeBox([m.llx, m.lly, m.llx + m.width, m.lly + m.height])
          if (!firstResolved) firstResolved = clean
        }
      }
    }
    return {
      resolvedPath: firstResolved,
      bbox: Number.isFinite(x0) && Number.isFinite(x1) && x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null,
      rolledUp,
    }
  }

  function handleFocusPpaHier(rawPath: string) {
    if (!rawPath) return
    const { resolvedPath, bbox, rolledUp } = resolveSpatialHierPath(rawPath)
    if (resolvedPath) {
      handleSelectModule(resolvedPath)
      if (rolledUp) {
        setNotice(`경로 "${rawPath}"는 cell_pack 깊이보다 깊어 상위 모듈 "${resolvedPath}" 기준으로 표시했습니다.`)
      }
    } else {
      setSelectedModule(rawPath)
    }
    if (bbox) {
      canvasHandleRef.current?.focusBbox(bbox, 0.25)
    }
  }

  function handleHighlightPpaFindings(verdicts: string[] = ['unexpected', 'needs_review']) {
    const findings = (ppaContext?.triage?.findings || []).filter(f => verdicts.includes(f.verdict))
    if (!findings.length) {
      setNotice('하이라이트할 PPA 이상치 항목이 없습니다.')
      return
    }
    const layersByPath = new Map<string, ModuleLayer>()
    for (const f of findings) {
      const target = f.current_path || f.baseline_path || ''
      if (!target) continue
      const { resolvedPath } = resolveSpatialHierPath(target)
      if (!resolvedPath) continue
      const color = f.verdict === 'unexpected' ? '#dc2626' : '#d97706'
      if (!layersByPath.has(resolvedPath) || f.verdict === 'unexpected') {
        layersByPath.set(resolvedPath, { path: resolvedPath, color })
      }
    }
    const nextLayers = [...layersByPath.values()]
    if (!nextLayers.length) {
      setNotice('이상치 경로를 현재 도면 계층에서 찾지 못했습니다.')
      return
    }
    setModuleLayers(nextLayers)
    setSelectedModule('')
    setNotice(`PPA 이상치 ${nextLayers.length}개 모듈을 도면에 하이라이트했습니다.`)
  }

  function handleOpenPpaSplitCompare() {
    const baseFpId = ppaContext?.baseline_fp_version_id
    if (!baseFpId || !selectedFpId) {
      setNotice('기준 버전에 대응하는 Floorplan 도면이 없습니다.')
      return
    }
    setCompareFpId(baseFpId)
    handleApplyCompareLayout({
      layout: 'row',
      cameraSync: true,
      panes: [
        { projectId: areaProjectId, blockId: selectedBlockId, fpId: selectedFpId },
        { projectId: areaProjectId, blockId: selectedBlockId, fpId: baseFpId },
      ],
    })
  }

  // Deep-link arrival from Area/Power (?hier=...) -> auto-focus once scene + cellPack settle
  useEffect(() => {
    const pendingHier = initialUrlHierRef.current
    if (!pendingHier || !detail?.scene) return
    if (detail.cell_pack && !cellPackStore) return
    initialUrlHierRef.current = ''
    setInspectorTab('metrics')
    window.setTimeout(() => {
      handleFocusPpaHier(pendingHier)
    }, 80)
  }, [detail, cellPackStore, ppaContext])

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

  const [topBusColorMap, setTopBusColorMap] = useState<Record<string, string>>({})
  const handleTopBusResolvedColors = useCallback((nextMap: Record<string, string>) => {
    setTopBusColorMap(prev => {
      const prevKeys = Object.keys(prev)
      const nextKeys = Object.keys(nextMap)
      if (prevKeys.length === nextKeys.length && nextKeys.every(k => prev[k] === nextMap[k])) {
        return prev
      }
      return nextMap
    })
  }, [])

  const buildDefaultViewForItem = useCallback(
    (itemId: string, itemTitle: string, viewId = 'v1'): ChecklistViewConfig =>
      buildDefaultChecklistViewForItem({
        itemId,
        itemTitle,
        viewId,
        cellPackStore,
        scene: detail?.scene,
        blockName: selectedBlock?.name,
        topBusColorByName: topBusColorMap,
      }),
    [cellPackStore, detail?.scene, selectedBlock?.name, topBusColorMap],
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
  }, [cellPackStore, activeChecklistView, buildDefaultViewForItem])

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
  }, [])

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
    const nextTitle = typeof customTitle === 'string' ? customTitle : undefined
    scheduleViewTransition('새 Window 탭 여는 중…', () => {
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
      ...(mermaidSource.trim() ? { mermaidSource } : {}),
      ...(flowEdges.length > 0 ? { flowEdges } : {}),
      ...(flowView ? { flowView } : {}),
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
        depth: 'CTS Clock Depth 분포',
        subtree: 'CTS Subtree (Branch) 분포',
        icg: 'CTS ICG 도메인 분포',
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

  const {
    checklistActionsRef,
    handleCanvasViewStateChange,
    handleAddChecklistView,
    handleAddCustomView,
    handleSelectChecklistView,
    handleRemoveChecklistView,
    handleUpdateChecklistViewCaption,
    handleResetChecklistView,
    handleSelectCustomView,
    handleRemoveCustomView,
    handleUpdateCustomViewCaption,
    handleCaptureAllChecklistViews,
  } = useChecklistViewsController({
    flushActiveTabSnapshot,
    viewerTabsRef,
    activeViewerTabIdRef,
    resolvedChecklistViews,
    buildDefaultViewForItem,
    setChecklistViews,
    pendingCellPackDefaultRef,
    cellPackStore,
    detail,
    commitViewerTabs,
    setActiveCustomViewId,
    setActiveChecklistView,
    setInspectorTab,
    setInspectorWidthOverride,
    activeChecklistItems,
    setWizardStep,
    applyViewConfigToViewer,
    setCtsPanelTab,
    buildCurrentViewConfig,
    ctsPanelTab,
    setNotice,
    activeChecklistView,
    customViews,
    suggestCustomViewCaption,
    setCustomViews,
    activeCustomViewId,
    activateWindowTab,
    activateViewerTabRecord,
    checklistViews,
    suppressViewSyncRef,
    moduleLayers,
    mermaidSource,
    flowEdges,
    flowView,
    withCtsNames,
    ctsView,
    colorBy,
    highlightAhbOnCanvas,
    selectedModule,
    selectedInst,
    selectedBistGroup,
    publishOpen,
    offscreenCaptureGenRef,
    offscreenHostRef,
    canvasHandleRef,
    activeChecklistTpl,
  })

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

  const {
    openReuseDialog,
    handleSaveViewerPreset,
    handleDeleteViewerPreset,
    handleApplyViewerPreset,
    handleApplyReusedSettings,
    captureViewerPresetDraft,
  } = useViewerPresetsAndReuse({
    workspace,
    setError,
    activeIsTop,
    checklistVerdicts,
    auth,
    setWorkspace,
    checklistViews,
    customViews,
    ahbSramList,
    detail,
    cellPackStore,
    ctsPackStore,
    setChecklistViews,
    setCustomViews,
    activeViewerTabIdRef,
    viewerTabsRef,
    lastWindowTabIdRef,
    commitViewerTabs,
    activeChecklistView,
    setActiveChecklistView,
    applyViewConfigToViewer,
    activeCustomViewId,
    activateViewerTabRecord,
    setAhbSramList,
    selectedFpId,
    overallVerdict,
    summaryNote,
    reviewPins,
    datapaths,
    userBounds,
    loadWorkspace,
    setNotice,
    setReuseInitialTab,
    setReuseOpen,
    activeChecklistBanner,
    suggestCustomViewCaption,
    buildCurrentViewConfig,
    inspectorTabRef,
    ctsPanelTab,
    project,
    selectedBlock,
    setSharedViewerPresets,
    setPersonalViewerPresets,
    loadViewerPresets,
    cancelPendingViewTransition,
    activateWindowTab,
    flushActiveTabSnapshot,
  })

  const splitLayout = useMemo(() => computeSplitLayout(splitRoot), [splitRoot])
  const paneCount = splitLayout.leaves.length
  const isSplit = paneCount > 1
  const showTopPlannerWorkspace = Boolean(
    !isSplit &&
    project &&
    areaProjectId &&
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

  const {
    setCustomInspectorWidth,
    inspectorResizing,
    setWorkspaceGridEl,
    maxInspectorWidth,
    effectiveInspectorWidth,
    isInspectorWide,
    handleInspectorResizePointerDown,
    handleInspectorResizePointerMove,
    handleInspectorResizePointerUp,
    handleInspectorResizePointerCancel,
    handleInspectorResizeLostCapture,
    handleInspectorResizeKeyDown,
    handleInspectorResizeDoubleClick,
  } = useInspectorResize({
    isCtsPanelActive,
    isAutoWideInspector,
    inspectorWidthOverride,
    setInspectorWidthOverride,
  })

  const canWrite = Boolean(project?.can_write ?? true)
  const [vtSplitLlp, setVtSplitLlp] = useState<boolean>(false)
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
        ? {
            ...prev,
            block_settings: {
              ...(prev.block_settings || {}),
              [targetBlkId]: { target_lvt_pct: normalized },
            },
          }
        : prev
    ))
  }, [auth.request])

  const handleSavePrimaryTargetLvt = useCallback(async (nextVal: number | null) => {
    if (!selectedBlockId || !canWrite) return
    await handleSaveBlockTargetLvt(primaryProjectKey, selectedBlockId, nextVal)
    setPrimaryVtTargetDraft(null)
  }, [canWrite, handleSaveBlockTargetLvt, primaryProjectKey, selectedBlockId])

  const ahbHighlightInsts = useMemo(
    () => (highlightAhbOnCanvas ? new Set(ahbSramList.map(e => e.inst_name).filter(Boolean)) : undefined),
    [highlightAhbOnCanvas, ahbSramList],
  )

  const boundEffectiveMacros = useMemo(
    () => (detail?.scene ? evaluateSandboxState(detail.scene, overrides).effectiveMacros : []),
    [detail?.scene, overrides],
  )

  const effectiveBlockagesForUtil = useMemo(
    () => (detail?.scene ? resolveEffectiveBlockages(detail.scene.regions, userBlockages).active : []),
    [detail?.scene, userBlockages],
  )

  const needStdUtilSat = Boolean(
    tool === 'util'
    || utilProbes.length > 0
    || userBounds.length > 0,
  )

  const needStdUtilContext = Boolean(
    detail?.scene && (
      needStdUtilSat
      || Boolean(instanceUtilPath)
    ),
  )

  const stdUtilContext = useMemo(() => {
    if (!detail?.scene || !needStdUtilContext) return null
    void boundCovRev
    return buildStdUtilContext({
      scene: detail.scene,
      cellPackStore,
      effectiveMacros: boundEffectiveMacros,
      effectiveBlockages: effectiveBlockagesForUtil,
      includeSat: needStdUtilSat,
    })
  }, [detail?.scene, needStdUtilContext, needStdUtilSat, cellPackStore, boundEffectiveMacros, effectiveBlockagesForUtil, boundCovRev])

  useEffect(() => {
    if (!cellPackStore || !stdUtilContext?.missingCoverageNodeIds.length) return
    cellPackStore.ensureCoverage(stdUtilContext.missingCoverageNodeIds, scheduleBoundCovRev)
  }, [cellPackStore, stdUtilContext, scheduleBoundCovRev])

  const boundStdUtils = useMemo(() => {
    const map = new Map<string, RegionStdUtilResult>()
    if (!stdUtilContext || !userBounds.length) return map
    for (const ub of userBounds) {
      map.set(
        ub.id,
        computeRegionStdUtilization(stdUtilContext, allBoundPolygons(ub), {
          cellPackStore,
          topN: 0,
          computePeak: false,
        }),
      )
    }
    return map
  }, [stdUtilContext, userBounds, cellPackStore])

  const utilProbeResults = useMemo(() => {
    const map = new Map<string, RegionStdUtilResult>()
    if (!stdUtilContext || !utilProbes.length) return map
    for (const p of utilProbes) {
      map.set(
        p.id,
        computeRegionStdUtilization(stdUtilContext, [p.points], {
          cellPackStore,
          topN: 5,
          computePeak: true,
        }),
      )
    }
    return map
  }, [stdUtilContext, utilProbes, cellPackStore])

  const instanceUtilResult = useMemo(() => {
    if (!detail?.scene || !stdUtilContext || !instanceUtilPath) return null
    void boundCovRev
    return computeInstanceStdUtilization({
      ctx: stdUtilContext,
      scene: detail.scene,
      path: instanceUtilPath,
      cellPackStore,
      options: instanceUtilOptions,
    })
  }, [detail?.scene, stdUtilContext, instanceUtilPath, cellPackStore, instanceUtilOptions, boundCovRev])

  useEffect(() => {
    if (!cellPackStore || !instanceUtilResult?.missingCoverageNodeIds.length) return
    cellPackStore.ensureCoverage(instanceUtilResult.missingCoverageNodeIds, scheduleBoundCovRev)
  }, [cellPackStore, instanceUtilResult, scheduleBoundCovRev])

  const instanceUtilColor = useMemo(() => {
    if (!instanceUtilPath) return undefined
    const matchedLayer = moduleLayers.find(l => l.path === instanceUtilPath)
    return matchedLayer?.color || '#0284c7'
  }, [instanceUtilPath, moduleLayers])

  const handleInspectInstanceUtil = useCallback((path: string | null) => {
    setInstanceUtilPath(path)
    setSelectedInstanceClusterId(null)
    if (path) {
      setInspectorTab('layout')
    }
  }, [])

  const handleSelectedModulesChange = useCallback((action: string[] | ((prev: string[]) => string[])) => {
    const prev = selectedModulesRef.current
    const next = typeof action === 'function' ? action(prev) : action
    selectedModulesRef.current = next
    setSelectedModules(next)
    if (activeIsTop) return
    const prevSet = new Set(prev)
    const added = next.filter(p => !prevSet.has(p))
    if (added.length > 0) {
      // Automatically open STD Utilization for the newly selected module (preserves pre-unified default UX)
      setInstanceUtilPath(added[added.length - 1])
      setSelectedInstanceClusterId(null)
    } else if (next.length === 1 && prev.length !== 1) {
      setInstanceUtilPath(next[0])
      setSelectedInstanceClusterId(null)
    } else if (next.length === 0) {
      setInstanceUtilPath(cur => {
        if (!cur) return null
        return moduleLayersRef.current.some(l => l.path === cur) ? cur : null
      })
    } else {
      setInstanceUtilPath(cur => {
        if (!cur) return next[next.length - 1] ?? null
        if (next.includes(cur) || moduleLayersRef.current.some(l => l.path === cur)) return cur
        return next[next.length - 1] ?? null
      })
    }
  }, [activeIsTop])

  const handleModuleLayersStateChange = useCallback((action: ModuleLayer[] | ((prev: ModuleLayer[]) => ModuleLayer[])) => {
    const prev = moduleLayersRef.current
    const next = typeof action === 'function' ? action(prev) : action
    moduleLayersRef.current = next
    setModuleLayers(next)
    if (prev.length > 0 && next.length === 0 && selectedModulesRef.current.length === 0) {
      setInstanceUtilPath(null)
      setSelectedInstanceClusterId(null)
    }
  }, [])

  const handleApplyMermaidDataPath = useCallback((payload: {
    mermaidSource: string
    moduleLayers: ModuleLayer[]
    flowEdges: DataFlowEdge[]
    flowView?: FlowView | null
    enableDatapathsLayer?: boolean
  }) => {
    pendingCellPackDefaultRef.current = null
    mermaidSourceRef.current = payload.mermaidSource
    flowEdgesRef.current = payload.flowEdges
    setMermaidSource(payload.mermaidSource)
    setFlowEdges(payload.flowEdges)
    if (payload.flowView !== undefined) {
      flowViewRef.current = payload.flowView
      setFlowView(payload.flowView)
    }
    handleModuleLayersStateChange(payload.moduleLayers)
    if (payload.enableDatapathsLayer !== false && canvasHandleRef.current) {
      const cur = canvasHandleRef.current.getViewState()
      if (!cur.layers.datapaths) {
        canvasHandleRef.current.applyViewState({ layers: { ...cur.layers, datapaths: true } })
      }
    }
  }, [handleModuleLayersStateChange])

  const handleClearMermaidDataPath = useCallback((opts?: { clearLayers?: boolean }) => {
    mermaidSourceRef.current = ''
    flowEdgesRef.current = []
    flowViewRef.current = null
    setMermaidSource('')
    setFlowEdges([])
    setFlowView(null)
    if (opts?.clearLayers) {
      handleModuleLayersStateChange([])
    }
  }, [handleModuleLayersStateChange])

  const handleInstanceUtilOptionsChange = useCallback((patch: Partial<InstanceUtilOptions>) => {
    setInstanceUtilOptions(prev => ({ ...prev, ...patch }))
    setSelectedInstanceClusterId(null)
  }, [])

  const handleFocusUtilBbox = useCallback((bbox: [number, number, number, number]) => {
    canvasHandleRef.current?.focusBbox(bbox, 0.16)
  }, [])

  const handleFocusUtilPoint = useCallback((x: number, y: number) => {
    canvasHandleRef.current?.focusPoint(x, y, 8)
  }, [])

  const handlePinClusterAsUtilProbe = useCallback((cl: InstanceUtilCluster, instName: string) => {
    const poly = cl.outlinePolygons[0]?.length >= 3
      ? cl.outlinePolygons[0]
      : rectToPolygon(cl.bbox[0], cl.bbox[1], cl.bbox[2], cl.bbox[3])
    const isRect = cl.outlinePolygons.length === 1 && poly.length === 4 && instanceUtilOptions.territoryMode === 'bbox'
    const id = `uprobe-cl-${Date.now()}-${cl.clusterId}`
    setUtilProbes(prev => [
      ...prev,
      {
        id,
        label: `${instName} #${cl.rank}`,
        shape: isRect ? 'rect' : 'polygon',
        points: poly,
        color: pickUtilProbeColor(prev),
        visible: true,
        source: 'instance_cluster',
      },
    ])
    setSelectedUtilProbeId(id)
  }, [instanceUtilOptions.territoryMode])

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
    const missingCov = new Set<number>()
    const missingChunksByKey = new Map<string, typeof boundAnalyses extends Map<string, infer V> ? V extends { needsChunks: (infer C)[] } ? C : never : never>()
    for (const an of boundAnalyses.values()) {
      for (const nid of an.needsCoverageNodeIds) missingCov.add(nid)
      for (const ch of an.needsChunks) {
        if (!missingChunksByKey.has(ch.key)) missingChunksByKey.set(ch.key, ch)
      }
    }
    if (missingCov.size) {
      cellPackStore.ensureCoverage(Array.from(missingCov), scheduleBoundCovRev)
    }
    if (missingChunksByKey.size) {
      cellPackStore.ensureVisibleChunks(Array.from(missingChunksByKey.values()), scheduleBoundCovRev)
    }
  }, [cellPackStore, boundAnalyses, scheduleBoundCovRev])

  const userBoundsSummary = useMemo<ConfluenceUserBoundSummary[]>(
    () =>
      userBounds.map(ub => {
        const an = boundAnalyses.get(ub.id)
        return {
          id: ub.id,
          name: ub.name,
          ff_only: Boolean(ub.ff_only),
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

  const handleEnsureHaloLayerOn = useCallback(() => {
    const h = canvasHandleRef.current
    if (!h) return
    const cur = h.getViewState()
    if (!cur.layers.halo) {
      h.applyViewState({ layers: { ...cur.layers, halo: true } })
    }
  }, [])

  const handleFocusBlockage = useCallback((blk: EditableBlockage) => {
    const h = canvasHandleRef.current
    if (!h) return
    const [bx0, by0, bx1, by1] = blockageBbox(blk.points)
    const cx = (bx0 + bx1) * 0.5
    const cy = (by0 + by1) * 0.5
    const curZoom = h.getViewState().zoom
    h.focusPoint(cx, cy, Math.max(1.15, curZoom))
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
    const ffSuffix = boundDrawFfOnly ? '_FF' : ''
    let name = `BND_${baseRoot || 'CMU'}${ffSuffix}`
    while (existingNames.has(name)) {
      idx++
      name = `BND_${baseRoot || 'CMU'}${ffSuffix}_${idx}`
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
      ...(boundDrawFfOnly ? { ff_only: true } : {}),
      command: formatBoundCommand({
        name,
        source_tool: boundPreferredTool,
        bound_type: 'fence',
        points,
        member_patterns: memberPatterns,
        ff_only: boundDrawFfOnly,
      }),
      color,
      visible: true,
      note: '',
    }
    setUserBounds(prev => [...prev, newBound])
    setSelectedUserBoundId(newBound.id)
    handleEnsureBoundsLayerOn()
  }, [userBounds, detail?.scene, cellPackStore, selectedBlock?.name, boundPreferredTool, boundDrawFfOnly, handleEnsureBoundsLayerOn])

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

  const handleHighlightBoundTargets = useCallback((nodePaths: string[], _boundName: string, color?: string, ffOnly?: boolean) => {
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
    if (ffOnly && cellPackStore?.hasCellKinds) {
      setCellKindFilter('seq')
    } else if (!ffOnly) {
      setCellKindFilter(prev => (prev === 'seq' ? 'all' : prev))
    }
  }, [cellPackStore])

  const catalogLoading = Boolean(atlas.loading && !atlas.catalog)
  const workspacePending = loading || Boolean(project && areaProjectId && selectedBlockId && !workspace && !error)
  const detailPending = detailLoading || Boolean(selectedFpId && !error && (!detail || detail.fp_version.id !== selectedFpId))
  const cellBusy = cellPackLoading || cellPackStreaming
  const ctsBusy = ctsPackLoading
  const viewTransitionBusy = Boolean(viewTransitionLabel)
  const isDbLoading = catalogLoading || workspacePending || detailPending || savingReview || cellPackLoading || ctsBusy || viewTransitionBusy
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
    [isFullscreen, showTopPlannerWorkspace, workspacePending, detailPending, primaryPaneMode, detail?.scene, effectiveInspectorWidth],
  )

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

  const {
    handleOpenCtsTreeSplit,
    handleOpenSchematicSplit,
    handleOpenTopBusSplit,
    handleCloseAutoTopBusSplit,
    handleTogglePaneViewMode,
    handleSplitPane,
    handleApplyCompareLayout,
    focusPane,
    handleCloseSplitPane,
    handleUnsplitAll,
    handleSwapTwoPanes,
    handleToggleCameraSync,
    handleFitAllPanes,
    primaryRect,
    primaryPaneNumber,
    openPaneContextMenu,
    handlePaneCameraChange,
    secondaryLeaves,
    handleRegisterSecondaryController,
    handleSecondaryInspectorBinding,
    primaryCtsLink,
    primarySchematicLink,
    handleSplitRatioChange,
    handleFitPane,
  } = useSplitWorkspaceController({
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
    handleCtsViewChange,
    ctsView,
    densityDeltaOn,
    setDensityDeltaOn,
    detailLoadSeq,
    primaryViewApplyTick,
    compareApplyNonceRef,
    promotedPrimaryFpIdRef,
    setProjectId,
    setSelectedBlockId,
    setSelectedFpId,
    setCompareFpId,
    setSelectedUploadId,
    initialScopeVersionRef,
    workspace,
    selectSnapshot,
    setPrimaryViewApplyTick,
    paneOrderById,
    primaryContextText,
    isSplit,
    viewerTabsRef,
    activeViewerTabIdRef,
    setContextMenu,
    splitLayout,
    primaryPaneMode,
    ctsHoveredNodeId,
    setCtsHoveredNodeId,
    ctsHoveredSinkIdx,
    setCtsHoveredSinkIdx,
    openCtsPanelSubTab,
    selectedInst,
    setSelectedInst,
    setSelectedSet,
    highlightedCell,
    setHighlightedCell,
    overrides,
    schematicSyncOriginRef,
    schematicExternalSelection,
    setSchematicTraceOverlay,
  })

  // Floorplan -> Schematic bidirectional selection sync (suppressed when originating from Schematic click)
  useEffect(() => {
    setSchematicTraceOverlay(null)
    setSchematicExternalSelection(null)
  }, [selectedFpId])

  useEffect(() => {
    if (!selectedInst) return
    const origin = schematicSyncOriginRef.current
    if (origin && origin.name === selectedInst && Date.now() - origin.ts < 600) {
      return
    }
    setSchematicExternalSelection({
      target: selectedInst,
      kind: 'macro',
      nonce: ++schematicExternalNonceRef.current,
    })
  }, [selectedInst])

  useEffect(() => {
    const cellPath = highlightedCell?.fullPath
    if (!cellPath) return
    const origin = schematicSyncOriginRef.current
    if (origin && origin.name === cellPath && Date.now() - origin.ts < 600) {
      return
    }
    setSchematicExternalSelection({
      target: cellPath,
      kind: 'cell',
      nonce: ++schematicExternalNonceRef.current,
    })
  }, [highlightedCell?.fullPath])

  // Auto-open 2-pane split (TOP Bus with current block selected + AHB Memory view) on checklist #4 (chk_async_ahb_sram)
  const isAhbChecklistActive = Boolean(
    !showTopPlannerWorkspace
    && detail?.scene
    && inspectorTab === 'review'
    && wizardStep !== 'summary'
    && activeChecklistView?.itemId === AHB_CHECKLIST_ITEM_ID,
  )
  const prevAhbChecklistActiveRef = useRef(false)
  useEffect(() => {
    const wasActive = prevAhbChecklistActiveRef.current
    prevAhbChecklistActiveRef.current = isAhbChecklistActive
    if (isAhbChecklistActive && !wasActive) {
      handleOpenTopBusSplit({
        targetBlockName: selectedBlock?.name || '',
        targetDesignName: detail?.fp_version.design_name || '',
        autoManaged: true,
      })
    } else if (!isAhbChecklistActive && wasActive) {
      handleCloseAutoTopBusSplit()
    }
  }, [
    isAhbChecklistActive,
    handleOpenTopBusSplit,
    handleCloseAutoTopBusSplit,
    selectedBlock?.name,
    detail?.fp_version.design_name,
  ])

  // Sync block bus-instance highlight colors to match resolved TOP Bus wire colors when viewing checklist #4
  useEffect(() => {
    if (!isAhbChecklistActive) return
    const keys = Object.keys(topBusColorMap)
    if (keys.length === 0) return
    setModuleLayers(prev => {
      let changed = false
      const next = prev.map(l => {
        if (!l.groupId?.startsWith('bus:')) return l
        const busName = l.groupId.slice(4)
        const targetColor = topBusColorMap[busName]
        if (!targetColor || l.color === targetColor) return l
        changed = true
        return { ...l, color: targetColor }
      })
      return changed ? next : prev
    })
  }, [isAhbChecklistActive, topBusColorMap])

  const contextMenuMeta = useMemo(() => {
    if (!contextMenu) {
      return {
        hasCtsPack: false,
        hasConnectivityPack: false,
        viewMode: 'layout' as SplitPaneViewMode,
        macroContext: null as FloorplanContextMacroInfo | null,
      }
    }
    const buildMacroContext = (
      scene: FloorplanVersionDetail['scene'] | null | undefined,
      ovMap: Map<string, MacroOverride>,
      selSet: Set<string>,
      writable: boolean,
    ): FloorplanContextMacroInfo | null => {
      if (!contextMenu.macroInst || !scene) return null
      const { effectiveMacros } = evaluateSandboxState(scene, ovMap)
      const byInst = new Map(effectiveMacros.map(m => [m.inst_name, m]))
      const lead = byInst.get(contextMenu.macroInst)
      if (!lead) return null
      const targetInsts = selSet.has(lead.inst_name) && selSet.size > 1
        ? [...selSet].filter(n => byInst.has(n))
        : [lead.inst_name]
      const targetMacros = targetInsts.map(n => byInst.get(n)!).filter(Boolean)
      const unlockedCount = targetMacros.filter(m => !m.locked).length
      const allLocked = targetMacros.length > 0 && targetMacros.every(m => m.locked)
      const anyChanged = targetMacros.some(m => m.changed)
      const firstOri = targetMacros[0]?.orient ?? lead.orient
      const sharedOrient = targetMacros.every(m => m.orient === firstOri) ? firstOri : null
      return {
        instName: lead.inst_name,
        master: lead.master,
        kind: lead.kind,
        orient: lead.orient,
        targetInsts,
        unlockedCount,
        allLocked,
        anyChanged,
        sharedOrient,
        canWrite: writable,
      }
    }
    if (contextMenu.paneId === PRIMARY_PANE_ID) {
      return {
        hasCtsPack: Boolean(ctsPackStore || detail?.cts_pack),
        hasConnectivityPack: Boolean(detail?.connectivity_pack),
        viewMode: primaryPaneMode,
        macroContext: buildMacroContext(detail?.scene, overrides, selectedSet, canWrite),
      }
    }
    const ctrl = secondaryControllersRef.current.get(contextMenu.paneId)
    const acc = ctrl?.getCommandAccessor()
    return {
      hasCtsPack: Boolean(acc?.ctsPackStore),
      hasConnectivityPack: Boolean(acc?.hasConnectivityPack),
      viewMode: ctrl?.getViewMode() || 'layout',
      macroContext: buildMacroContext(acc?.scene, new Map(), new Set(), false),
    }
  }, [canWrite, contextMenu, ctsPackStore, detail?.connectivity_pack, detail?.cts_pack, detail?.scene, overrides, primaryPaneMode, selectedSet])

  const handleContextOrientMacros = useCallback((
    paneId: string,
    targets: string[],
    op: MacroOrientOp,
    explicitOrient?: Orient,
  ) => {
    if (paneId !== PRIMARY_PANE_ID || !canWrite || !detail?.scene || targets.length === 0) return
    const { effectiveMacros } = evaluateSandboxState(detail.scene, overrides)
    const byInst = new Map(effectiveMacros.map(m => [m.inst_name, m]))
    const next = new Map(overrides)
    let changed = 0
    for (const inst of targets) {
      const cur = byInst.get(inst)
      if (!cur || cur.locked) continue
      const nextOrient = applyMacroOrientOp(cur.orient, op, explicitOrient)
      if (nextOrient === cur.orient) continue
      const oriented = orientBoxInPlace(cur.llx, cur.lly, cur.width, cur.height, cur.orient, nextOrient)
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: oriented.llx,
        lly: oriented.lly,
        orient: oriented.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: cur.locked,
        ...(prevOv?.unplaced ? { unplaced: true } : {}),
      })
      changed += 1
    }
    if (changed === 0) return
    setTool('sandbox')
    setSelectedSet(new Set(targets))
    setSelectedInst(targets[0] || '')
    setOverrides(next)
  }, [canWrite, detail?.scene, overrides])

  const handleContextToggleLockMacros = useCallback((paneId: string, targets: string[]) => {
    if (paneId !== PRIMARY_PANE_ID || !canWrite || !detail?.scene || targets.length === 0) return
    const { effectiveMacros } = evaluateSandboxState(detail.scene, overrides)
    const byInst = new Map(effectiveMacros.map(m => [m.inst_name, m]))
    const resolved = targets.map(t => byInst.get(t)).filter((m): m is NonNullable<typeof m> => Boolean(m))
    if (!resolved.length) return
    const targetLocked = !resolved.every(m => m.locked)
    const next = new Map(overrides)
    for (const cur of resolved) {
      const prevOv = next.get(cur.inst_name)
      next.set(cur.inst_name, {
        inst_name: cur.inst_name,
        llx: cur.llx,
        lly: cur.lly,
        orient: cur.orient,
        halo_um: prevOv?.halo_um ?? cur.halo_um,
        locked: targetLocked,
        ...(prevOv?.unplaced ? { unplaced: true } : {}),
      })
    }
    setTool('sandbox')
    setSelectedSet(new Set(targets))
    setSelectedInst(targets[0] || '')
    setOverrides(next)
  }, [canWrite, detail?.scene, overrides])

  const handleContextResetMacros = useCallback((paneId: string, targets: string[]) => {
    if (paneId !== PRIMARY_PANE_ID || !canWrite || targets.length === 0) return
    const next = new Map(overrides)
    let removed = 0
    for (const inst of targets) {
      if (next.delete(inst)) removed += 1
    }
    if (removed === 0) return
    setOverrides(next)
  }, [canWrite, overrides])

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

  const canSetTopBlock = Boolean(project && (canWrite || atlas.catalog?.can_manage_catalog))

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
        setNotice(`‘${blkName}’ 블록을 이 프로젝트의 TOP으로 지정했습니다.`)
      } else {
        setNotice('별도 TOP 블록 지정을 해제했습니다. (기본: 프로젝트 이름과 같은 블록)')
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      throw cause
    }
  }, [atlas, auth, blocks, project])

  const { report: miniDrcReport, running: miniDrcRunning } = useMiniDrcWorker(
    detail?.scene ?? null,
    overrides,
    userBlockages,
    miniDrcConfig,
    Boolean(detail?.scene && (autoPlaceDockOpen || showMiniDrcOverlay || tool === 'sandbox')),
  )

  const handleApplyAutoPlaceCandidate = useCallback((cand: AutoPlacementCandidate) => {
    const sc = detail?.scene
    if (!sc || !cand.macro_placements?.length) return
    const next = new Map<string, MacroOverride>(overrides)
    for (const mp of cand.macro_placements) {
      const existing = next.get(mp.inst_name)
      if (existing?.locked) continue
      next.set(mp.inst_name, {
        inst_name: mp.inst_name,
        llx: mp.x,
        lly: mp.y,
        orient: mp.orient,
        halo_um: mp.halo_um,
        locked: mp.locked,
        unplaced: false,
      })
    }
    setOverrides(next)
    setTool('sandbox')
  }, [detail?.scene, overrides])

  const handleOpenAutoPlacementDock = useCallback((tab: AutoPlacementDockTab = 'candidates') => {
    setAutoPlaceDockTab(tab)
    setAutoPlaceDockOpen(true)
  }, [])

  const handleFocusMiniDrcBbox = useCallback((bbox: [number, number, number, number]) => {
    canvasHandleRef.current?.focusBbox(bbox, 0.25)
  }, [])

  const handleDownloadCleanSlateTcl = useCallback((format: 'innovus' | 'icc2', cs: boolean) => {
    canvasHandleRef.current?.exportSandboxTcl(format, false, cs)
  }, [])

  const handleRunAutoPlacementCmd = useCallback(async (opts: {
    mode?: 'top_partition' | 'macro_place' | 'clean_slate_re_floorplan'
    ignoreExistingCells?: boolean
    targetUtil?: number
    haloUm?: number
    channelUm?: number
    pdnSnap?: boolean
    enableGwtw?: boolean
    applyBest?: boolean
  }) => {
    if (!selectedFpId || !detail?.scene) return { ok: false, detail: '활성 Floorplan 버전이 없습니다.' }
    const locked = detail.scene.macros
      .map(m => {
        const ov = overrides.get(m.inst_name)
        if (!ov?.locked || ov.unplaced) return null
        return { inst_name: m.inst_name, llx: ov.llx, lly: ov.lly, orient: ov.orient, halo_um: ov.halo_um ?? m.halo_um }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
    const job = await submitAutoPlacementJob(auth.request, selectedFpId, {
      mode: opts.mode || 'clean_slate_re_floorplan',
      ignore_existing_cells: opts.ignoreExistingCells ?? true,
      locked_macros: locked,
      target_util: opts.targetUtil ?? 0.65,
      halo_um: opts.haloUm ?? 3.0,
      channel_um: opts.channelUm ?? 20.0,
      pdn_snap: opts.pdnSnap ?? true,
      enable_llm_review: true,
      enable_gwtw: Boolean(opts.enableGwtw),
      run_inline: true,
    })
    setActiveAutoPlaceJob(job)
    setAutoPlaceDockTab('candidates')
    setAutoPlaceDockOpen(true)
    const cands = job.result?.candidates ?? []
    if (cands.length > 0) {
      const recId = job.result?.llm_review_summary?.recommended_candidate_id || cands[0].candidate_id
      const chosen = cands.find(c => c.candidate_id === recId) || cands[0]
      setSelectedAutoPlaceCandId(chosen.candidate_id)
      if (opts.applyBest !== false) handleApplyAutoPlaceCandidate(chosen)
      return { ok: true, detail: `자동 배치 완료 (${cands.length}개 후보안 · 추천: ${chosen.label})` }
    }
    return { ok: true, detail: `자동 배치 작업(${job.job_id.slice(0, 8)}) 제출됨` }
  }, [auth.request, detail?.scene, handleApplyAutoPlaceCandidate, overrides, selectedFpId])

  const handleSaveAutoPlaceDecisionCmd = useCallback(async (opts: {
    title?: string
    approvalReason?: string
    applicabilityConditions?: string
    isCorpusEnabled?: boolean
  }) => {
    if (!selectedFpId || !detail?.scene) return { ok: false, detail: '활성 Floorplan 버전이 없습니다.' }
    const ovList = detail.scene.macros.map(m => overrides.get(m.inst_name) ?? {
      inst_name: m.inst_name, llx: m.llx, lly: m.lly, orient: m.orient, halo_um: m.halo_um, locked: false, unplaced: false,
    })
    const saved = await saveAutoPlacementDecision(auth.request, selectedFpId, {
      job_id: activeAutoPlaceJob?.job_id ?? null,
      selected_candidate_id: selectedAutoPlaceCandId ?? '',
      title: (opts.title || '').trim() || 'AI 확정 배치안',
      overrides: ovList,
      approval_reason: (opts.approvalReason || '').trim(),
      applicability_conditions: (opts.applicabilityConditions || '').trim(),
      is_corpus_enabled: opts.isCorpusEnabled ?? true,
      create_proposal: true,
    })
    void loadDetail(selectedFpId)
    return { ok: true, detail: `배치 확정안 저장 완료 (${saved.is_corpus_enabled ? '코퍼스 등록됨' : '이력 저장'})` }
  }, [activeAutoPlaceJob?.job_id, auth.request, detail?.scene, loadDetail, overrides, selectedAutoPlaceCandId, selectedFpId])

  const miniDrcBadge = miniDrcReport
    ? { errors: miniDrcReport.errorCount, warnings: miniDrcReport.warningCount }
    : null

  const {
    aiCommandHostRef,
  } = useFloorplanCommandHost({
    paneOrderById,
    selectedFpId,
    primaryContextText,
    detail,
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
    setModuleLayers: handleModuleLayersStateChange,
    setSelectedInst,
    setSelectedModule,
    setSelectedModules: handleSelectedModulesChange,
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
    boundDrawMode,
    boundDrawFfOnly,
    boundPreferredTool,
    onlyChangedTcl,
    cleanSlateTcl,
    setCleanSlateTcl,
    autoPlacementJob: activeAutoPlaceJob,
    selectedAutoPlacementCandidateId: selectedAutoPlaceCandId,
    miniDrcReport,
    showMiniDrcOverlay,
    setShowMiniDrcOverlay: (on, openDock) => {
      setShowMiniDrcOverlay(on)
      if (openDock) {
        setAutoPlaceDockTab('drc')
        setAutoPlaceDockOpen(true)
      }
    },
    runAutoPlacement: handleRunAutoPlacementCmd,
    selectAutoPlacementCandidate: opts => {
      const cands = activeAutoPlaceJob?.result?.candidates ?? []
      if (!cands.length) return { ok: false, detail: '선택할 자동 배치 후보안이 없습니다.' }
      const target = opts.candidateId
        ? cands.find(c => c.candidate_id === opts.candidateId)
        : opts.index !== undefined
          ? cands[Math.max(0, Math.min(cands.length - 1, opts.index - 1))]
          : cands[0]
      if (!target) return { ok: false, detail: `후보안 '${opts.candidateId || opts.index}'을 찾지 못했습니다.` }
      setSelectedAutoPlaceCandId(target.candidate_id)
      if (opts.apply !== false) handleApplyAutoPlaceCandidate(target)
      return { ok: true, detail: `후보안 '${target.label}' 선택${opts.apply !== false ? ' 및 샌드박스 적용' : ''}` }
    },
    saveAutoPlacementDecision: handleSaveAutoPlaceDecisionCmd,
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
    onInspectInstanceUtil: handleInspectInstanceUtil,
    onInstanceUtilOptionsChange: handleInstanceUtilOptionsChange,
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
    setProjectId,
    setSelectedBlockId,
    setSelectedFpId,
    initialScopeVersionRef,
    initialUrlStepRef,
    handleReorderViewerTabs,
    setSplitRoot,
    handleOpenCtsTreeSplit,
    handleOpenSchematicSplit,
    primarySchematicHandleRef,
    handleTogglePaneViewMode,
    handleSavePrimaryTargetLvt,
    handleSetProjectTopBlock,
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
    handleSaveReview,
    handleSaveProposal,
    setNotice,
    ppaContext,
    handleHighlightPpaFindings,
    handleOpenPpaSplitCompare,
  })
  const fsStageH = Math.max(360, fullscreenBounds.h - fullscreenBounds.topInset - fullscreenBounds.bottomInset)
  const floatingNavDefaultWidth = Math.min(680, Math.max(360, effectiveInspectorWidth || (fullscreenBounds.w >= 2560 ? 520 : 430)))
  const floatingNavDefaultHeight = Math.max(
    340,
    Math.min(Math.max(340, fsStageH - 124), Math.max(840, Math.round(fsStageH * 0.68))),
  )

  useEffect(() => {
    if (activeStep) syncUrlStep(activeStep)
  }, [activeStep, syncUrlStep])

  const userId = auth.session?.user_id || ''
  const openedProjectId = project?.id || ''
  const openedBlockId = selectedBlock?.id || ''
  useEffect(() => {
    if (openedProjectId && openedBlockId) rememberFloorplanBlock(userId, openedProjectId, openedBlockId)
  }, [userId, openedProjectId, openedBlockId])

  if (atlas.catalog && !selectedBlock && !atlas.block) {
    return (
      <main className="fp-page" aria-label="Floorplan 리뷰">
        <FloorplanLanding
          projects={projects}
          focusProjectId={atlas.scope.projectId}
          defaultProjectId={atlas.defaultProjectId}
          onOpen={(nextProject, nextBlock) => {
            setSelectedFpId('')
            setCompareFpId('')
            setSelectedUploadId('')
            initialScopeVersionRef.current = ''
            initialUrlStepRef.current = null
            void atlas.selectScope({ projectId: nextProject.id, blockId: nextBlock.id, versionId: '' })
          }}
        />
      </main>
    )
  }

  return (
    <main className={`fp-page${isDbLoading ? ' is-db-loading' : ''}`} aria-label="Floorplan 리뷰" aria-busy={isDbLoading || undefined}>
      <FloorplanTopbar
        atlas={atlas}
        projects={projects}
        project={project}
        projectId={projectId}
        setProjectId={setProjectId}
        areaProjectId={areaProjectId}
        blocks={blocks}
        selectedBlock={selectedBlock}
        selectedBlockId={selectedBlockId}
        setSelectedBlockId={setSelectedBlockId}
        isExplicitTop={isExplicitTop}
        canSetTopBlock={canSetTopBlock}
        onSetTopBlock={handleSetProjectTopBlock}
        setSelectedFpId={setSelectedFpId}
        selectedFpId={selectedFpId}
        compareFpId={compareFpId}
        setCompareFpId={setCompareFpId}
        setSelectedUploadId={setSelectedUploadId}
        initialScopeVersionRef={initialScopeVersionRef}
        initialUrlStepRef={initialUrlStepRef}
        versionGroups={versionGroups}
        activeVersionGroup={activeVersionGroup}
        selectSnapshot={selectSnapshot}
        workspace={workspace}
        compareOptions={compareOptions}
        isDbLoading={isDbLoading}
        dbLoadingLabel={dbLoadingLabel}
        showTopPlannerWorkspace={showTopPlannerWorkspace}
        openReuseDialog={openReuseDialog}
        activeIsTop={activeIsTop}
        blankTopSpec={blankTopSpec}
        setBlankTopSpec={setBlankTopSpec}
        blankTopDieWInput={blankTopDieWInput}
        blankTopDieHInput={blankTopDieHInput}
        blankTopPopulateInput={blankTopPopulateInput}
        isSplit={isSplit}
        handleUnsplitAll={handleUnsplitAll}
        setTopReviewMode={setTopReviewMode}
        detail={detail}
        openPublishDialog={openPublishDialog}
        compareKpiDelta={compareKpiDelta}
        showStepProgression={showStepProgression}
        setShowStepProgression={setShowStepProgression}
      />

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
      ) : !areaProjectId ? (
        <section className="fp-empty-state">
          <h2>Area/Power 워크스페이스 연결 필요</h2>
          <p>홈 또는 Area · Power 비교 화면에서 이 프로젝트를 Area/Power 카탈로그에 먼저 연결한 뒤 VWP에서 Floorplan 데이터를 업로드하세요.</p>
        </section>
      ) : showTopPlannerWorkspace ? (
        <TopFloorplanWorkspace
          areaProjectId={areaProjectId}
          projectName={project.name}
          processName={project.process}
          baseScene={activeIsTop ? (detail?.scene || null) : null}
          baseFpVersionId={activeIsTop ? (selectedFpId || null) : null}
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
        <FloorplanWorkspaceGridView
          workspaceGridRef={workspaceGridRef}
          setWorkspaceGridEl={setWorkspaceGridEl}
          isSplit={isSplit}
          isInspectorWide={isInspectorWide}
          isCtsPanelActive={isCtsPanelActive}
          inspectorResizing={inspectorResizing}
          splitResizing={splitResizing}
          isFullscreen={isFullscreen}
          floatingNavInteracting={floatingNavInteracting}
          aiInteracting={aiInteracting}
          effectiveInspectorWidth={effectiveInspectorWidth}
          splitWorkspaceRef={splitWorkspaceRef}
          splitWorkspaceHeight={splitWorkspaceHeight}
          paneCount={paneCount}
          focusedContextText={focusedContextText}
          focusedPaneNumber={focusedPaneNumber}
          cameraSync={cameraSync}
          handleToggleCameraSync={handleToggleCameraSync}
          handleFitAllPanes={handleFitAllPanes}
          handleSwapTwoPanes={handleSwapTwoPanes}
          handleToggleFullscreen={handleToggleFullscreen}
          handleUnsplitAll={handleUnsplitAll}
          splitHostRef={splitHostRef}
          focusedPaneId={focusedPaneId}
          primaryRect={primaryRect}
          focusPane={focusPane}
          primaryPaneNumber={primaryPaneNumber}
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
          setProjectId={setProjectId}
          setSelectedFpId={setSelectedFpId}
          setCompareFpId={setCompareFpId}
          setSelectedUploadId={setSelectedUploadId}
          initialScopeVersionRef={initialScopeVersionRef}
          initialUrlStepRef={initialUrlStepRef}
          atlas={atlas}
          setSelectedBlockId={setSelectedBlockId}
          blocks={blocks}
          project={project}
          selectSnapshot={selectSnapshot}
          handleSplitPane={handleSplitPane}
          handleCloseSplitPane={handleCloseSplitPane}
          openPaneContextMenu={openPaneContextMenu}
          ctsView={ctsView}
          handleCtsViewChange={handleCtsViewChange}
          openCtsPanelSubTab={openCtsPanelSubTab}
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
          floatingNavCollapsed={floatingNavCollapsed}
          personalViewerPresets={personalViewerPresets}
          sharedViewerPresets={sharedViewerPresets}
          viewerPresetsLoading={viewerPresetsLoading}
          canManageSharedViewerPresets={canManageSharedViewerPresets}
          openWindowTabCount={openWindowTabCount}
          isWindowTabActive={isWindowTabActive}
          handleSaveViewerPreset={handleSaveViewerPreset}
          handleApplyViewerPreset={handleApplyViewerPreset}
          handleDeleteViewerPreset={handleDeleteViewerPreset}
          openReuseDialog={openReuseDialog}
          isStageBlockingLoading={isStageBlockingLoading}
          isStageBackgroundLoading={isStageBackgroundLoading}
          dbLoadingLabel={dbLoadingLabel}
          handlePaneCameraChange={handlePaneCameraChange}
          handleCanvasViewStateChange={handleCanvasViewStateChange}
          viewerTabItems={viewerTabItems}
          activeViewerTabId={activeViewerTabId}
          pendingViewerTabId={pendingViewerTabId}
          handleSelectViewerTab={handleSelectViewerTab}
          handleCloseViewerTab={handleCloseViewerTab}
          handleAddWindowTab={handleAddWindowTab}
          handleRenameViewerTab={handleRenameViewerTab}
          handleReorderViewerTabs={handleReorderViewerTabs}
          activeChecklistBanner={activeChecklistBanner}
          activeChecklistView={activeChecklistView}
          handleAddChecklistView={handleAddChecklistView}
          activeCustomViewId={activeCustomViewId}
          handleAddCustomView={handleAddCustomView}
          activeViewerTabIdRef={activeViewerTabIdRef}
          customViews={customViews}
          tool={tool}
          boundDrawMode={boundDrawMode}
          setBoundDrawMode={setBoundDrawMode}
          handleToolChange={handleToolChange}
          selectedInst={selectedInst}
          setSelectedInst={setSelectedInst}
          selectedModule={selectedModule}
          selectedModules={selectedModules}
          setSelectedModules={handleSelectedModulesChange}
          moduleLayers={moduleLayers}
          mermaidSource={mermaidSource}
          flowEdges={flowEdges}
          flowView={flowView}
          onApplyMermaidDataPath={handleApplyMermaidDataPath}
          onClearMermaidDataPath={handleClearMermaidDataPath}
          onFlowViewChange={setFlowView}
          toggleModuleLayer={toggleModuleLayer}
          setSelectedModule={setSelectedModule}
          selectedBistGroup={selectedBistGroup}
          handleSelectBistGroup={handleSelectBistGroup}
          selectedSet={selectedSet}
          setSelectedSet={setSelectedSet}
          colorBy={colorBy}
          setColorBy={setColorBy}
          ahbHighlightInsts={ahbHighlightInsts}
          userBounds={userBounds}
          boundAnalyses={boundAnalyses}
          boundStdUtils={boundStdUtils}
          stdUtilContext={stdUtilContext}
          utilProbes={utilProbes}
          utilProbeResults={utilProbeResults}
          setUtilProbes={setUtilProbes}
          selectedUtilProbeId={selectedUtilProbeId}
          setSelectedUtilProbeId={setSelectedUtilProbeId}
          instanceUtilPath={instanceUtilPath}
          instanceUtilResult={instanceUtilResult}
          instanceUtilColor={instanceUtilColor}
          instanceUtilOptions={instanceUtilOptions}
          onInspectInstanceUtil={handleInspectInstanceUtil}
          onInstanceUtilOptionsChange={handleInstanceUtilOptionsChange}
          selectedInstanceClusterId={selectedInstanceClusterId}
          setSelectedInstanceClusterId={setSelectedInstanceClusterId}
          showInstanceTerritory={showInstanceTerritory}
          setShowInstanceTerritory={setShowInstanceTerritory}
          showInstanceOutliers={showInstanceOutliers}
          setShowInstanceOutliers={setShowInstanceOutliers}
          onFocusUtilBbox={handleFocusUtilBbox}
          onFocusUtilPoint={handleFocusUtilPoint}
          onPinClusterAsUtilProbe={handlePinClusterAsUtilProbe}
          selectedUserBoundId={selectedUserBoundId}
          setSelectedUserBoundId={setSelectedUserBoundId}
          showUserBoundViolations={showUserBoundViolations}
          boundDrawFfOnly={boundDrawFfOnly}
          handleFinishDrawBound={handleFinishDrawBound}
          handleUpdateUserBoundGeometry={handleUpdateUserBoundGeometry}
          userBlockages={userBlockages}
          setUserBlockages={setUserBlockages}
          selectedBlockageId={selectedBlockageId}
          setSelectedBlockageId={setSelectedBlockageId}
          blockageDrawKind={blockageDrawKind}
          setBlockageDrawKind={setBlockageDrawKind}
          overrides={overrides}
          setOverrides={setOverrides}
          datapaths={datapaths}
          reviewPins={reviewPins}
          handleAddPinAt={handleAddPinAt}
          onlyChangedTcl={onlyChangedTcl}
          setOnlyChangedTcl={setOnlyChangedTcl}
          cleanSlateTcl={cleanSlateTcl}
          setCleanSlateTcl={setCleanSlateTcl}
          miniDrcViolations={miniDrcReport?.violations ?? null}
          showMiniDrcOverlay={showMiniDrcOverlay}
          miniDrcBadge={miniDrcBadge}
          onOpenAutoPlacementDock={handleOpenAutoPlacementDock}
          handleSaveProposal={handleSaveProposal}
          fullscreenContextLabel={fullscreenContextLabel}
          floatingNavRightSpan={floatingNavRightSpan}
          floatingPanelZIndex={floatingPanelZIndex}
          bringFloatingPanelToFront={bringFloatingPanelToFront}
          secondaryLeaves={secondaryLeaves}
          secondaryPaneConfigs={secondaryPaneConfigs}
          handleRegisterSecondaryController={handleRegisterSecondaryController}
          handleSecondaryInspectorBinding={handleSecondaryInspectorBinding}
          setFloatingNavCollapsed={setFloatingNavCollapsed}
          blockTargetOverrides={blockTargetOverrides}
          handleSaveBlockTargetLvt={handleSaveBlockTargetLvt}
          primaryCtsLink={primaryCtsLink}
          primarySchematicLink={primarySchematicLink}
          primarySchematicHandleRef={primarySchematicHandleRef}
          schematicTraceOverlay={schematicTraceOverlay}
          handleOpenSchematicSplit={handleOpenSchematicSplit}
          splitLayout={splitLayout}
          handleSplitRatioChange={handleSplitRatioChange}
          setSplitResizing={setSplitResizing}
          aiCommandHostRef={aiCommandHostRef}
          aiStageBounds={aiStageBounds}
          aiCommandCollapsed={aiCommandCollapsed}
          handleToggleAiCommandBar={handleToggleAiCommandBar}
          aiFocusSignal={aiFocusSignal}
          floatingZOrder={floatingZOrder}
          setAiInteracting={setAiInteracting}
          areaProjectId={areaProjectId}
          focusedSecondaryBinding={focusedSecondaryBinding}
          maxInspectorWidth={maxInspectorWidth}
          handleInspectorResizePointerDown={handleInspectorResizePointerDown}
          handleInspectorResizePointerMove={handleInspectorResizePointerMove}
          handleInspectorResizePointerUp={handleInspectorResizePointerUp}
          handleInspectorResizePointerCancel={handleInspectorResizePointerCancel}
          handleInspectorResizeLostCapture={handleInspectorResizeLostCapture}
          handleInspectorResizeKeyDown={handleInspectorResizeKeyDown}
          handleInspectorResizeDoubleClick={handleInspectorResizeDoubleClick}
          activeInspectorTabLabel={activeInspectorTabLabel}
          fullscreenBounds={fullscreenBounds}
          floatingNavDefaultWidth={floatingNavDefaultWidth}
          floatingNavDefaultHeight={floatingNavDefaultHeight}
          handleToggleFloatingNav={handleToggleFloatingNav}
          setFloatingNavInteracting={setFloatingNavInteracting}
          setFloatingNavRightSpan={setFloatingNavRightSpan}
          cellPackLoading={cellPackLoading}
          setCellKindFilter={setCellKindFilter}
          inspectorTab={inspectorTab}
          handleInspectorTabChange={handleInspectorTabChange}
          wizardStep={wizardStep}
          setWizardStep={setWizardStep}
          handleEnterHardMacroTab={handleEnterHardMacroTab}
          handleEnterCtsTab={handleEnterCtsTab}
          viewTransitionBusy={viewTransitionBusy}
          scheduleViewTransition={scheduleViewTransition}
          cancelPendingViewTransition={cancelPendingViewTransition}
          handleCtsPanelTabChange={handleCtsPanelTabChange}
          setCustomInspectorWidth={setCustomInspectorWidth}
          setInspectorWidthOverride={setInspectorWidthOverride}
          handleOpenCtsTreeSplit={handleOpenCtsTreeSplit}
          handleToggleAllInstances={handleToggleAllInstances}
          activeIsTop={activeIsTop}
          handleSelectModule={handleSelectModule}
          pendingCellPackDefaultRef={pendingCellPackDefaultRef}
          setModuleLayers={handleModuleLayersStateChange}
          handleFocusBlockage={handleFocusBlockage}
          handleEnsureHaloLayerOn={handleEnsureHaloLayerOn}
          activeDensityMap={activeDensityMap}
          handleToggleDensityMap={handleToggleDensityMap}
          blockUploads={blockUploads}
          selectedUploadId={selectedUploadId}
          overallVerdict={overallVerdict}
          setOverallVerdict={setOverallVerdict}
          summaryNote={summaryNote}
          setSummaryNote={setSummaryNote}
          activeChecklistTpl={activeChecklistTpl}
          handleSaveChecklistTemplate={handleSaveChecklistTemplate}
          checklistVerdicts={checklistVerdicts}
          setChecklistVerdicts={setChecklistVerdicts}
          setReviewPins={setReviewPins}
          ahbSramList={ahbSramList}
          setAhbSramList={setAhbSramList}
          highlightAhbOnCanvas={highlightAhbOnCanvas}
          setHighlightAhbOnCanvas={setHighlightAhbOnCanvas}
          selectedBlock={selectedBlock}
          setUserBounds={setUserBounds}
          handleFocusUserBound={handleFocusUserBound}
          setShowUserBoundViolations={setShowUserBoundViolations}
          handleBoundDrawModeChange={handleBoundDrawModeChange}
          setBoundDrawFfOnly={setBoundDrawFfOnly}
          boundPreferredTool={boundPreferredTool}
          setBoundPreferredTool={setBoundPreferredTool}
          handleEnsureBoundsLayerOn={handleEnsureBoundsLayerOn}
          handleHighlightBoundTargets={handleHighlightBoundTargets}
          resolvedChecklistViews={resolvedChecklistViews}
          handleSelectChecklistView={handleSelectChecklistView}
          handleRemoveChecklistView={handleRemoveChecklistView}
          handleUpdateChecklistViewCaption={handleUpdateChecklistViewCaption}
          handleResetChecklistView={handleResetChecklistView}
          handleSelectCustomView={handleSelectCustomView}
          handleRemoveCustomView={handleRemoveCustomView}
          handleUpdateCustomViewCaption={handleUpdateCustomViewCaption}
          handleSaveReview={handleSaveReview}
          openPublishDialog={openPublishDialog}
          detailLoadSeq={detailLoadSeq}
          onTopBusResolvedColors={handleTopBusResolvedColors}
          ppaContext={ppaContext}
          onHighlightPpaFindings={handleHighlightPpaFindings}
          onOpenPpaSplitCompare={handleOpenPpaSplitCompare}
          onFocusPpaHier={handleFocusPpaHier}
        />
      )}

      <FloorplanReviewDialogs
        contextMenu={contextMenu}
        paneCount={paneCount}
        isSplit={isSplit}
        cameraSync={cameraSync}
        contextMenuMeta={contextMenuMeta}
        setContextMenu={setContextMenu}
        handleContextOrientMacros={handleContextOrientMacros}
        handleContextToggleLockMacros={handleContextToggleLockMacros}
        handleContextResetMacros={handleContextResetMacros}
        handleSplitPane={handleSplitPane}
        handleOpenCtsTreeSplit={handleOpenCtsTreeSplit}
        handleOpenSchematicSplit={handleOpenSchematicSplit}
        handleTogglePaneViewMode={handleTogglePaneViewMode}
        handleCloseSplitPane={handleCloseSplitPane}
        handleUnsplitAll={handleUnsplitAll}
        handleSwapTwoPanes={handleSwapTwoPanes}
        handleToggleCameraSync={handleToggleCameraSync}
        handleFitPane={handleFitPane}
        handleFitAllPanes={handleFitAllPanes}
        handleAddWindowTab={handleAddWindowTab}
        detail={detail}
        offscreenHostRef={offscreenHostRef}
        cellPackStore={cellPackStore}
        ctsPackStore={ctsPackStore}
        routingPackStore={routingPackStore}
        primaryTargetLvtPct={primaryTargetLvtPct}
        vtSplitLlp={vtSplitLlp}
        ahbSramList={ahbSramList}
        userBounds={userBounds}
        userBlockages={userBlockages}
        boundAnalyses={boundAnalyses}
        showUserBoundViolations={showUserBoundViolations}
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
        activeChecklistTpl={activeChecklistTpl}
        checklistVerdicts={checklistVerdicts}
        setChecklistVerdicts={setChecklistVerdicts}
        userBoundsSummary={userBoundsSummary}
        resolvedChecklistViews={resolvedChecklistViews}
        customViews={customViews}
        handleAddCustomView={handleAddCustomView}
        handleRemoveCustomView={handleRemoveCustomView}
        handleUpdateCustomViewCaption={handleUpdateCustomViewCaption}
        handleCaptureAllChecklistViews={handleCaptureAllChecklistViews}
        activeInstancesSummary={activeInstancesSummary}
        canWrite={canWrite}
        auth={auth}
        loadWorkspace={loadWorkspace}
        loadDetail={loadDetail}
        reuseOpen={reuseOpen}
        setReuseOpen={setReuseOpen}
        reuseInitialTab={reuseInitialTab}
        handleApplyReusedSettings={handleApplyReusedSettings}
        personalViewerPresets={personalViewerPresets}
        sharedViewerPresets={sharedViewerPresets}
        viewerPresetsLoading={viewerPresetsLoading}
        canManageSharedViewerPresets={canManageSharedViewerPresets}
        openWindowTabCount={openWindowTabCount}
        loadViewerPresets={loadViewerPresets}
        handleSaveViewerPreset={handleSaveViewerPreset}
        handleDeleteViewerPreset={handleDeleteViewerPreset}
        handleApplyViewerPreset={handleApplyViewerPreset}
        captureViewerPresetDraft={captureViewerPresetDraft}
      />
      {detail?.scene && selectedFpId && (
        <AutoPlacementDock
          open={autoPlaceDockOpen}
          onClose={() => setAutoPlaceDockOpen(false)}
          fpVersionId={selectedFpId}
          scene={detail.scene}
          overrides={overrides}
          userBlockages={userBlockages}
          canWrite={canWrite}
          authRequest={auth.request}
          activeTab={autoPlaceDockTab}
          onActiveTabChange={setAutoPlaceDockTab}
          drcReport={miniDrcReport}
          drcRunning={miniDrcRunning}
          drcConfig={miniDrcConfig}
          onDrcConfigChange={setMiniDrcConfig}
          showDrcOverlay={showMiniDrcOverlay}
          onShowDrcOverlayChange={setShowMiniDrcOverlay}
          activeJob={activeAutoPlaceJob}
          onActiveJobChange={setActiveAutoPlaceJob}
          selectedCandidateId={selectedAutoPlaceCandId}
          onSelectCandidateId={setSelectedAutoPlaceCandId}
          onApplyCandidate={handleApplyAutoPlaceCandidate}
          onFocusBbox={handleFocusMiniDrcBbox}
          onDownloadCleanSlateTcl={handleDownloadCleanSlateTcl}
          onProposalSaved={() => { if (selectedFpId) void loadDetail(selectedFpId) }}
        />
      )}
    </main>
  )
}
