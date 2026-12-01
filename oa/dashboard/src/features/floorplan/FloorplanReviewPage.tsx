import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { FolderInput, LoaderCircle, Share2, Terminal, TrendingUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { useAtlas } from '@/features/atlas/atlasContext'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { FloorplanCanvas, type CanvasHandle, type CanvasLayerKey, type CanvasTool, type CanvasViewState } from './FloorplanCanvas'
import { FloorplanInspector } from './FloorplanInspector'
import { ConfluencePublishDialog } from './ConfluencePublishDialog'
import { ChecklistReuseDialog, type ChecklistReuseApplyPayload } from './ChecklistReuseDialog'
import { CtsAnalyzerDock, type CtsDockTab } from './CtsAnalyzerDock'
import { StepProgressionPanel } from './StepProgressionPanel'
import { DENSITY_MAP_META, normalizeDensityMapMode } from './densityMap'
import {
  DESIGN_STEPS,
  formatCatalogVersionLabel,
  groupVersionsByCatalog,
  normalizeDesignStep,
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
  DEFAULT_CTS_VIEW_STATE,
  buildDemoCtsPackStore,
  loadCtsPackStore,
  type CtsPackStore,
  type CtsViewState,
} from './ctsPack'
import {
  floorplanRequest,
  normalizeOffsetMap,
  type AhbSramEntry,
  type CapturedCanvasSnapshot,
  type ChecklistTemplateItem,
  type ChecklistVerdict,
  type ChecklistViewConfig,
  type ColorBy,
  type ConfluenceInstanceSummary,
  type DatapathFlow,
  type FloorplanScene,
  type FloorplanVersionDetail,
  type FloorplanWorkspaceData,
  type MacroOverride,
  type ReviewPin,
} from './floorplanApi'
import './floorplan.css'

const EMPTY_SELECTED_SET = new Set<string>()
const NOOP = () => {}
const NOOP_ASYNC = async () => {}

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
  cellPackStore,
  ctsPackStore,
  ahbSramList,
  overrides,
  datapaths,
  reviewPins,
}: {
  hostRef: MutableRefObject<OffscreenCaptureHostHandle | null>
  scene: FloorplanScene
  compareScene: FloorplanScene | null
  cellPackStore: CellPackStore | null
  ctsPackStore: CtsPackStore | null
  ahbSramList: AhbSramEntry[]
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
        cellPackStore={cellPackStore}
        ctsPackStore={ctsPackStore}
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
      ? normalizeDesignStep(new URLSearchParams(window.location.search).get('step'))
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
  const [compareCellPackStore, setCompareCellPackStore] = useState<CellPackStore | null>(null)
  const [selectedUploadId, setSelectedUploadId] = useState('')
  const [detail, setDetail] = useState<FloorplanVersionDetail | null>(null)
  const [cellPackStore, setCellPackStore] = useState<CellPackStore | null>(null)
  const [ctsPackStore, setCtsPackStore] = useState<CtsPackStore | null>(null)
  const [ctsView, setCtsView] = useState<CtsViewState>(() => ({ ...DEFAULT_CTS_VIEW_STATE }))
  const [ctsDockOpen, setCtsDockOpen] = useState(false)
  const [ctsDockTab, setCtsDockTab] = useState<CtsDockTab>('sinks')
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
  const [checklistViews, setChecklistViews] = useState<Record<string, ChecklistViewConfig[]>>({})
  const [activeChecklistView, setActiveChecklistView] = useState<{ itemId: string; viewId: string; itemNumber: number; itemTitle: string } | null>(null)
  const [customViews, setCustomViews] = useState<ChecklistViewConfig[]>([])
  const [activeCustomViewId, setActiveCustomViewId] = useState<string | null>(null)
  const [onlyChangedTcl, setOnlyChangedTcl] = useState(false)
  const [publishOpen, setPublishOpen] = useState(false)
  const [reuseOpen, setReuseOpen] = useState(false)
  const [detailLoadSeq, setDetailLoadSeq] = useState(0)
  const canvasHandleRef = useRef<CanvasHandle | null>(null)
  const offscreenHostRef = useRef<OffscreenCaptureHostHandle | null>(null)
  const offscreenCaptureGenRef = useRef(0)
  const suppressViewSyncRef = useRef(false)
  const applyGenRef = useRef(0)
  const hardMacroViewSnapshotRef = useRef<ChecklistViewConfig | null>(null)
  const detailReqSeqRef = useRef(0)
  const viewTransitionGenRef = useRef(0)
  const viewTransitionRafsRef = useRef<number[]>([])
  const loadedFpIdRef = useRef('')
  const autoUploadIdRef = useRef('')

  const cancelPendingViewTransition = useCallback(() => {
    viewTransitionGenRef.current += 1
    for (const id of viewTransitionRafsRef.current) cancelAnimationFrame(id)
    viewTransitionRafsRef.current = []
    setViewTransitionLabel('')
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
          if (ws.versions.some(v => v.id === prev)) return prev
          const groups = groupVersionsByCatalog(ws.versions)
          const wantedVer = initialScopeVersionRef.current
          const wantedStep = initialUrlStepRef.current
          const targetGroup = (wantedVer
            ? groups.find(g => g.nativeVersionId === wantedVer || g.areaVersionId === wantedVer)
            : null) || groups[0]
          if (targetGroup) {
            if (wantedStep && targetGroup.stepsByKey[wantedStep]) {
              return targetGroup.stepsByKey[wantedStep]!.id
            }
            const preferredStep = targetGroup.stepsByKey.cts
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
        setColorBy(d.scene?.bist_summary.length ? 'bist' : 'kind')
        setSelectedBistGroup('')
        setOverallVerdict(d.review.overall_verdict || 'PENDING')
        setSummaryNote(d.review.summary_note || '')
        setChecklistVerdicts(d.review.checklist || [])
        setReviewPins(d.review.review_pins || [])
        setDatapaths(d.review.datapaths || [])
        setAhbSramList(d.review.ahb_sram_list || [])
        setChecklistViews(d.review.checklist_views || {})
        setCustomViews(d.review.custom_views || [])
        setHighlightAhbOnCanvas(false)
        setActiveChecklistView(null)
        setActiveCustomViewId(null)
        hardMacroViewSnapshotRef.current = null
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
  }, [auth.request, atlas.demo, atlas.catalog, compareFpId, selectedUploadId, project?.process, cancelPendingViewTransition])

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
  const activeChecklistTpl = activeIsTop
    ? (workspace?.checklist_template.top_items || [])
    : (workspace?.checklist_template.subblock_items || [])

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
          mergedViews[itemId] = list.map(cfg =>
            rebindViewConfigForTarget(cfg, targetIndex, ctsPackStore, { preserveCamera: payload.preserveCamera }, report),
          )
          report.viewItemsApplied += 1
          report.viewsApplied += list.length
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

        // Immediately reflect on live canvas if the currently active view was updated
        if (activeChecklistView && mergedViews[activeChecklistView.itemId]?.length) {
          const updatedList = mergedViews[activeChecklistView.itemId]
          const match = updatedList.find(v => v.id === activeChecklistView.viewId) || updatedList[0]
          if (match) {
            setActiveChecklistView(prev => prev ? { ...prev, viewId: match.id } : null)
            applyViewConfigToViewer(match)
          }
        } else if (activeCustomViewId && nextCustomViews.length) {
          const match = nextCustomViews.find(v => v.id === activeCustomViewId)
          if (match) applyViewConfigToViewer(match)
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
        checklist_views: nextChecklistViews,
        custom_views: nextCustomViews,
      })
      await loadWorkspace()
    }

    setNotice(`설정 재활용 완료 (${payload.sourceLabel}): ${formatRebindSummary(report)}`)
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

  function handleAddPinAt(xUm: number, yUm: number) {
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
    setCtsDockOpen(false)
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

  function addModuleLayer(path: string) {
    setModuleLayers(prev => {
      if (prev.some(l => l.path === path)) return prev
      const used = new Set(prev.map(l => l.color))
      const color = MODULE_PALETTE.find(c => !used.has(c)) || MODULE_PALETTE[prev.length % MODULE_PALETTE.length]
      return [...prev, { path, color }]
    })
  }

  function toggleModuleLayer(path: string) {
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
  }, [selectedFpId])

  const activeInstancesSummary = useMemo<ConfluenceInstanceSummary[]>(() => {
    if (!moduleLayers.length) return []
    const sep = cellPackStore?.index.hier_separator || '/'
    const macros = detail?.scene?.macros || []
    const grouped = new Map<string, { label: string; color: string; members: number; cellCount: number; areaUm2: number; macroSet: Set<string> }>()
    const order: string[] = []
    for (const layer of moduleLayers) {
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
  }, [moduleLayers, cellPackStore, detail?.scene])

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
    if (itemId === 'chk_bist_group_mem') {
      return {
        ...base,
        caption: 'Memory BIST Group 배치',
        colorBy: sc?.bist_summary?.length ? 'bist' : 'kind',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: true, labels: true, pins: false, datapaths: false, reviewPins: false, diffOverlay: false },
        highlightAhb: false,
      }
    }
    if (itemId === 'chk_cmu_clock_skew') {
      const cmuPaths = findMatchingInstancePaths(/(?:^|\/|_)(?:cmu|clk|clock|pll|cgm|rcc)(?:$|\/|_|\d)/i)
      const clkMacro = !cmuPaths.length
        ? sc?.macros.find(m => /(?:cmu|clk|clock|pll|osc)/i.test(m.inst_name) || /(?:cmu|clk|clock|pll|osc)/i.test(m.master))
        : undefined
      return {
        ...base,
        caption: 'CMU · Clock 배치',
        colorBy: 'kind',
        moduleLayers: cmuPaths.map((p, idx) => ({ path: p, color: MODULE_PALETTE[idx % MODULE_PALETTE.length] })),
        selectedInst: clkMacro?.inst_name || '',
        layers: { cellOutline: true, density: false, halo: false, bounds: false, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false },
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
  }, [detail?.scene, findMatchingInstancePaths])

  const resolvedChecklistViews = useMemo(() => {
    const out: Record<string, ChecklistViewConfig[]> = {}
    for (const item of activeChecklistTpl) {
      if (!item.active) continue
      const saved = checklistViews[item.id]
      out[item.id] = saved && saved.length > 0 ? saved : [buildDefaultViewForItem(item.id, item.title)]
    }
    return out
  }, [activeChecklistTpl, checklistViews, buildDefaultViewForItem])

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
      setCtsDockOpen(false)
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
    } else if (!checklistViews['chk_data_chain_mem']?.length && moduleLayers.length > 0) {
      const defItem = activeChecklistTpl.find(i => i.id === 'chk_data_chain_mem')
      const baseList = resolvedChecklistViews['chk_data_chain_mem'] || [
        buildDefaultViewForItem('chk_data_chain_mem', defItem?.title || 'Data chain · Memory & Instance 배치'),
      ]
      nextChecklistViews = {
        ...checklistViews,
        chk_data_chain_mem: baseList.map((v, idx) => (idx === 0 ? mergeLiveIntoViewConfig(v, liveCanvas) : v)),
      }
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
      setCtsDockTab('sinks')
      setCtsDockOpen(true)
    } else if (turningOff) {
      setCtsDockOpen(false)
    }
  }

  function buildDefaultHardMacroView(): ChecklistViewConfig {
    return {
      id: '__hard_macro__',
      caption: 'Hard Macro',
      colorBy: detail?.scene?.bist_summary?.length ? 'bist' : 'kind',
      layers: {
        cellOutline: true,
        density: false,
        halo: true,
        bounds: true,
        notches: true,
        labels: false,
        pins: true,
        datapaths: true,
        reviewPins: true,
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

  function captureHardMacroSnapshotIfNeeded() {
    if (activeChecklistView || activeCustomViewId || hardMacroViewSnapshotRef.current) return
    const cur = buildCurrentViewConfig('__hard_macro__', 'Hard Macro')
    hardMacroViewSnapshotRef.current = {
      ...cur,
      cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
    }
  }

  function handleExitCtsOnly() {
    if (!ctsView.enabled && !ctsDockOpen) return
    if (activeChecklistView) {
      const list = resolvedChecklistViews[activeChecklistView.itemId] || []
      const curView = list.find(v => v.id === activeChecklistView.viewId) || list[0]
      const isCtsChecklistItem = activeChecklistView.itemId.startsWith('cts_') || Boolean(curView?.cts?.enabled)
      if (isCtsChecklistItem) {
        flushActiveViewToState()
        setActiveChecklistView(null)
      }
    }
    if (activeCustomViewId) {
      const curCustom = customViews.find(v => v.id === activeCustomViewId)
      if (curCustom?.cts?.enabled) {
        flushActiveViewToState()
        setActiveCustomViewId(null)
      }
    }
    setCtsView(prev => (prev.enabled ? { ...prev, enabled: false } : prev))
    setCtsDockOpen(false)
  }

  function handleEnterHardMacroTab() {
    const hasActiveSavedView = Boolean(activeChecklistView || activeCustomViewId)
    const snapshot = hardMacroViewSnapshotRef.current
    if (!hasActiveSavedView && !snapshot && !ctsView.enabled && !ctsDockOpen) return
    if (hasActiveSavedView) {
      flushActiveViewToState()
      setActiveChecklistView(null)
      setActiveCustomViewId(null)
    }
    if (hasActiveSavedView || snapshot) {
      const restoreTarget = snapshot ?? buildDefaultHardMacroView()
      hardMacroViewSnapshotRef.current = null
      applyViewConfigToViewer({
        ...restoreTarget,
        cts: { ...DEFAULT_CTS_VIEW_STATE, enabled: false },
      })
      return
    }
    setCtsView(prev => (prev.enabled ? { ...prev, enabled: false } : prev))
    setCtsDockOpen(false)
  }

  function handleEnterCtsTab() {
    if (!ctsPackStore || ctsView.enabled) return
    if (activeChecklistView) {
      const list = resolvedChecklistViews[activeChecklistView.itemId] || []
      const curView = list.find(v => v.id === activeChecklistView.viewId) || list[0]
      const isCtsChecklistItem = activeChecklistView.itemId.startsWith('cts_') || Boolean(curView?.cts?.enabled)
      if (!isCtsChecklistItem) {
        flushActiveViewToState()
        setActiveChecklistView(null)
      }
    }
    if (activeCustomViewId) {
      const curCustom = customViews.find(v => v.id === activeCustomViewId)
      if (!curCustom?.cts?.enabled) {
        flushActiveViewToState()
        setActiveCustomViewId(null)
      }
    }
    handleCtsViewChange({ ...ctsView, enabled: true })
  }

  function handleToolChange(nextTool: CanvasTool) {
    setTool(nextTool)
    if (nextTool === 'sandbox' && (ctsView.enabled || ctsDockOpen)) {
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
      layers: curCanvas ? { ...curCanvas.layers } : { ...(fallbackLayers || { cellOutline: true, density: false, halo: true, notches: true, labels: true, pins: true, datapaths: false, reviewPins: false, diffOverlay: false }) },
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
    opts?: { skipHardMacroSnapshot?: boolean },
  ) {
    if (!opts?.skipHardMacroSnapshot) {
      captureHardMacroSnapshotIfNeeded()
    }
    const flushed = flushActiveViewToState()
    let list = flushed.checklistViews[itemId]?.length
      ? flushed.checklistViews[itemId]
      : (resolvedChecklistViews[itemId] || [buildDefaultViewForItem(itemId, itemTitle)])
    if (!flushed.checklistViews[itemId]?.length) {
      // Preserve any live Data Chain coloring done before first visiting Step 1 instead of blanking it
      if (itemId === 'chk_data_chain_mem' && moduleLayers.length > 0 && !activeChecklistView && !activeCustomViewId) {
        const liveCanvas = canvasHandleRef.current?.getViewState()
        list = [{
          ...list[0],
          moduleLayers: moduleLayers.map(l => ({ ...l })),
          selectedModule,
          ...(liveCanvas ? {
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
        }]
      }
      setChecklistViews(prev => ({ ...prev, [itemId]: list }))
    }
    const target = list.find(v => v.id === viewId) || list[0]
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId: target.id, itemNumber, itemTitle })
    applyViewConfigToViewer(target)
  }

  function handleAddChecklistView(itemId: string, itemNumber: number, itemTitle: string) {
    const flushed = flushActiveViewToState()
    const existing = flushed.checklistViews[itemId]?.length
      ? flushed.checklistViews[itemId]
      : (resolvedChecklistViews[itemId] || [buildDefaultViewForItem(itemId, itemTitle)])
    const baseCaption = existing[0]?.caption?.replace(/\s*#\d+$/, '') || itemTitle
    const newId = `v-${Date.now().toString(36)}`
    const newView = buildCurrentViewConfig(newId, `${baseCaption} #${existing.length + 1}`, existing[existing.length - 1]?.layers)
    const nextList = [...existing, newView]
    setChecklistViews(prev => ({ ...prev, [itemId]: nextList }))
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId: newId, itemNumber, itemTitle })
    setNotice(`'${itemTitle}' 항목에 Cell 뷰어 뷰 #${nextList.length}을 추가했습니다. 도면을 원하는 위치로 맞추면 자동 저장됩니다.`)
  }

  function handleRemoveChecklistView(itemId: string, viewId: string) {
    const existing = resolvedChecklistViews[itemId] || []
    if (existing.length <= 1) return
    const nextList = existing.filter(v => v.id !== viewId)
    setChecklistViews(prev => ({ ...prev, [itemId]: nextList }))
    if (activeChecklistView?.itemId === itemId && activeChecklistView.viewId === viewId) {
      const fallback = nextList[0]
      setActiveChecklistView(prev => prev ? { ...prev, viewId: fallback.id } : null)
      applyViewConfigToViewer(fallback)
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
    setActiveCustomViewId(null)
    setActiveChecklistView({ itemId, viewId, itemNumber, itemTitle })
    applyViewConfigToViewer(def)
  }

  function handleAddCustomView(explicitCaption?: string): ChecklistViewConfig | null {
    if (customViews.length >= 16) return null
    captureHardMacroSnapshotIfNeeded()
    const flushed = flushActiveViewToState()
    const newId = `cv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    const caption = (explicitCaption || '').trim() || suggestCustomViewCaption(flushed.customViews.length + 1)
    const newView = buildCurrentViewConfig(newId, caption)
    setCustomViews([...flushed.customViews, newView])
    setActiveChecklistView(null)
    setActiveCustomViewId(newId)
    setNotice(`Confluence Floorplan 추가 뷰 '${caption}'을 추가했습니다. 도면 변경은 자동 반영됩니다.`)
    return newView
  }

  function handleSelectCustomView(viewId: string) {
    captureHardMacroSnapshotIfNeeded()
    const flushed = flushActiveViewToState()
    const target = flushed.customViews.find(v => v.id === viewId)
    if (!target) return
    setActiveChecklistView(null)
    setActiveCustomViewId(target.id)
    applyViewConfigToViewer(target)
  }

  function handleRemoveCustomView(viewId: string) {
    setCustomViews(prev => prev.filter(v => v.id !== viewId))
    if (activeCustomViewId === viewId) setActiveCustomViewId(null)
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
        let effectiveCfg = cfg
        if (activeChecklistView?.itemId === item.id && activeChecklistView.viewId === cfg.id) {
          effectiveCfg = mergeLiveIntoView(cfg)
        } else if (
          !activeChecklistView &&
          !activeCustomViewId &&
          item.id === 'chk_data_chain_mem' &&
          idx === 0 &&
          !checklistViews[item.id]?.length &&
          prevPage.moduleLayers.length > 0
        ) {
          effectiveCfg = mergeLiveIntoView(cfg)
        }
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

  const activeChecklistBanner = useMemo(() => {
    if (activeChecklistView) {
      const list = resolvedChecklistViews[activeChecklistView.itemId] || []
      const idx = Math.max(0, list.findIndex(v => v.id === activeChecklistView.viewId))
      const cur = list[idx]
      return {
        badgeLabel: `#${activeChecklistView.itemNumber}`,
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
  }, [activeChecklistView, activeCustomViewId, customViews, resolvedChecklistViews])

  const canWrite = Boolean(project?.can_write ?? true)

  const ahbHighlightInsts = useMemo(
    () => (highlightAhbOnCanvas ? new Set(ahbSramList.map(e => e.inst_name).filter(Boolean)) : undefined),
    [highlightAhbOnCanvas, ahbSramList],
  )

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
    () => normalizeDesignStep(activeVersionRow?.design_stage || activeVersionRow?.step),
    [activeVersionRow],
  )

  const compareOptions = useMemo(() => {
    const all = (workspace?.versions || []).filter(v => v.id !== selectedFpId)
    const activeAreaVid = activeVersionGroup && !activeVersionGroup.isLegacy ? activeVersionGroup.areaVersionId : null
    const sameVersion: typeof all = []
    const otherVersions: typeof all = []
    for (const v of all) {
      if (activeAreaVid && v.area_version_id === activeAreaVid) sameVersion.push(v)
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
    const cmpStep = normalizeDesignStep(detail.compare_fp_version.design_stage || detail.compare_fp_version.step)
    const cmpLabel = cmpStep ? cmpStep.toUpperCase() : detail.compare_fp_version.fp_ver
    if (cellDiff === null && peakDiff === null && skewDiff === null) return null
    return { cmpLabel, cellDiff, cellPct, peakDiff, skewDiff }
  }, [detail?.fp_version?.step_kpi, detail?.compare_fp_version])

  const syncUrlStep = useCallback((nextStep: DesignStep | null) => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (nextStep) url.searchParams.set('step', nextStep)
    else url.searchParams.delete('step')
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
              <span>버전 (NET_VER · REV · ECO)</span>
              <select
                value={activeVersionGroup?.key || ''}
                onChange={e => {
                  const grp = versionGroups.find(g => g.key === e.target.value)
                  if (!grp) return
                  const nextRow = (activeStep && grp.stepsByKey[activeStep])
                    || grp.stepsByKey.cts
                    || grp.stepsByKey.route_opt
                    || grp.stepsByKey.place
                    || grp.items[grp.items.length - 1]
                  if (nextRow) {
                    selectSnapshot(
                      nextRow.id,
                      normalizeDesignStep(nextRow.design_stage || nextRow.step),
                      grp.nativeVersionId,
                    )
                  }
                }}
                disabled={!versionGroups.length}
              >
                {!versionGroups.length && <option value="">수집된 버전 없음</option>}
                {versionGroups.map(g => (
                  <option key={g.key} value={g.key}>
                    {g.label}{!g.isLegacy ? ` (${g.items.length}/7 steps)` : ''}
                  </option>
                ))}
              </select>
            </label>

            {(workspace?.versions.length || 0) > 1 && (
              <label className="fp-select-field">
                <span>비교 대상</span>
                <select value={compareFpId} onChange={e => setCompareFpId(e.target.value)}>
                  <option value="">비교 안 함</option>
                  {compareOptions.sameVersion.length > 0 && (
                    <optgroup label="같은 버전 · 다른 Step">
                      {compareOptions.sameVersion.map(v => {
                        const vStep = normalizeDesignStep(v.design_stage || v.step)
                        const vLabel = vStep ? `${vStep.toUpperCase()} (${v.fp_ver})` : v.fp_ver
                        return <option key={v.id} value={v.id}>{vLabel}</option>
                      })}
                    </optgroup>
                  )}
                  {compareOptions.otherVersions.length > 0 && (
                    <optgroup label="다른 버전 · Step">
                      {compareOptions.otherVersions.map(v => {
                        const vStep = normalizeDesignStep(v.design_stage || v.step)
                        const vLabel = vStep
                          ? `${formatCatalogVersionLabel(v)} · ${vStep.toUpperCase()}`
                          : v.fp_ver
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
            {workspace && (
              <Button size="sm" variant="outline" onClick={() => setReuseOpen(true)} title="다른 프로젝트에서 체크리스트·뷰 설정 불러오기 또는 프리셋 저장">
                <FolderInput size={14} />체크리스트 재활용
              </Button>
            )}
            {detail && (
              <>
                <Badge variant="outline">{activeIsTop ? 'TOP Full-chip' : 'Sub-block'}</Badge>
                {activeStep && <Badge variant="secondary">{activeStep.toUpperCase()}</Badge>}
                <Button size="sm" onClick={openPublishDialog}>
                  <Share2 size={14} />Confluence 게시 · HTML 내보내기
                </Button>
              </>
            )}
          </div>
        </div>

        {activeVersionGroup && !activeVersionGroup.isLegacy && (
          <nav className="fp-step-bar" aria-label="물리 PnR Step 선택">
            <span className="fp-step-bar-label">PnR Step</span>
            <ol className="fp-step-list">
              {DESIGN_STEPS.map((spec, idx) => {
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
                      className={`fp-step-pill ${row ? 'is-ready' : 'is-missing'} ${isActive ? 'is-active' : ''}`}
                      disabled={!row}
                      aria-current={isActive ? 'step' : undefined}
                      title={tip}
                      onClick={() => {
                        if (row) selectSnapshot(row.id, spec.key, activeVersionGroup.nativeVersionId)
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
                  <span>Step 추이 ({detail?.sibling_steps?.length})</span>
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
          onSelectStep={(fpId, step) => selectSnapshot(fpId, step, activeVersionGroup?.nativeVersionId)}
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
          <p>프로젝트와 블록을 선택하면 버전(NET_VER · Revision · ECO)의 7단계 물리 PnR step별 도면, Cell Density, CTS, Memory BIST, Area·LVT 지표를 함께 검토할 수 있습니다.</p>
        </section>
      ) : !areaProjectId && !atlas.demo ? (
        <section className="fp-empty-state">
          <h2>Area/Power 워크스페이스 연결 필요</h2>
          <p>홈 또는 프로젝트 비교 탭에서 이 프로젝트를 Area/Power 카탈로그에 먼저 연결한 뒤 VWP에서 Step 데이터를 업로드하세요.</p>
        </section>
      ) : (!detail || !detail.scene) && (workspacePending || detailPending) ? (
        <section className="fp-loading-state" role="status" aria-live="polite">
          <LoaderCircle size={30} className="spin" aria-hidden="true" />
          <h2>{detailPending ? 'Floorplan DB를 불러오는 중…' : 'Floorplan 목록을 불러오는 중…'}</h2>
          <p>
            {detailPending
              ? '도면 · Hard Macro · 메타데이터를 DB에서 불러오고 있습니다. 대용량 블록은 첫 로드 시 시간이 걸릴 수 있습니다.'
              : '선택한 블록의 Floorplan 버전(FP_VER)을 조회하고 있습니다.'}
          </p>
        </section>
      ) : !detail || !detail.scene ? (
        <section className="fp-empty-state">
          <Terminal size={24} />
          <h2>수집된 물리 Step 데이터가 없습니다</h2>
          <p>VWP 환경에서 로컬 DEF/LEF로부터 경량 SVG·메타데이터·익명 팩만 추출해 업로드하세요 (원본 DEF/LEF는 DB로 전송되지 않습니다).</p>
          <pre className="fp-cli-hint">
            {`python -m vwp.floorplan --project ${project.name} --block ${selectedBlock?.name || 'BLOCK'} \\\n  --net-ver NET_01 --revision rev1 --layout POST --eco-num ECO_01 --register-version \\\n  --step place --tool fc --scope-kind ${isTopBlock ? 'top' : 'subblock'} --def ./block.def.gz --lef ./macros.lef`}
          </pre>
        </section>
      ) : (
        <div className="fp-workspace-grid">
          <FloorplanCanvas
            scene={detail.scene}
            compareScene={detail.compare_scene}
            cellPackStore={cellPackStore}
            compareCellPackStore={compareCellPackStore}
            densityDeltaOn={densityDeltaOn}
            onDensityDeltaChange={setDensityDeltaOn}
            ctsPackStore={ctsPackStore}
            ctsView={ctsView}
            onCtsViewChange={handleCtsViewChange}
            ctsDockOpen={ctsDockOpen}
            ctsDockTab={ctsDockTab}
            onToggleCtsDock={tab => {
              const target = tab || ctsDockTab
              if (ctsDockOpen && ctsDockTab === target) {
                setCtsDockOpen(false)
              } else {
                setCtsDockTab(target)
                setCtsDockOpen(true)
              }
            }}
            onOpenCtsDockTab={tab => {
              setCtsDockTab(tab)
              setCtsDockOpen(true)
            }}
            ctsHoveredNodeId={ctsHoveredNodeId}
            ctsHoveredSinkIdx={ctsHoveredSinkIdx}
            onCtsHoverSink={setCtsHoveredSinkIdx}
            stageLoading={isStageBlockingLoading || isStageBackgroundLoading}
            stageLoadingMode={isStageBlockingLoading ? 'blocking' : 'background'}
            stageLoadingLabel={dbLoadingLabel}
            bottomDock={
              ctsPackStore && ctsView.enabled && ctsDockOpen ? (
                <CtsAnalyzerDock
                  store={ctsPackStore}
                  view={ctsView}
                  onViewChange={setCtsView}
                  dockTab={ctsDockTab}
                  onDockTabChange={setCtsDockTab}
                  hoveredNodeId={ctsHoveredNodeId}
                  onHoverNode={setCtsHoveredNodeId}
                  hoveredSinkIdx={ctsHoveredSinkIdx}
                  onHoverSink={setCtsHoveredSinkIdx}
                  onFocusNodeInLayout={(xUm, yUm) => canvasHandleRef.current?.focusPoint(xUm, yUm, 1.8)}
                  onClose={() => setCtsDockOpen(false)}
                />
              ) : null
            }
            canvasHandleRef={canvasHandleRef}
            onViewStateChange={handleCanvasViewStateChange}
            activeChecklistBanner={activeChecklistBanner}
            onAddActiveChecklistView={
              activeChecklistView
                ? () => handleAddChecklistView(activeChecklistView.itemId, activeChecklistView.itemNumber, activeChecklistView.itemTitle)
                : activeCustomViewId
                  ? () => { handleAddCustomView() }
                  : undefined
            }
            onClearChecklistView={() => {
              flushActiveViewToState()
              setActiveChecklistView(null)
              setActiveCustomViewId(null)
              hardMacroViewSnapshotRef.current = null
            }}
            onAddCustomView={() => { handleAddCustomView() }}
            customViewCount={customViews.length}
            tool={tool}
            onToolChange={handleToolChange}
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
            overrides={overrides}
            onOverridesChange={setOverrides}
            datapaths={datapaths}
            reviewPins={reviewPins}
            onAddPinAt={handleAddPinAt}
            canWrite={canWrite}
            onlyChangedTcl={onlyChangedTcl}
            onOnlyChangedTclChange={setOnlyChangedTcl}
            onSaveProposal={handleSaveProposal}
          />
          <FloorplanInspector
            scene={detail.scene}
            cellPackStore={cellPackStore}
            cellPackLoading={cellBusy}
            ctsPackStore={ctsPackStore}
            ctsPackLoading={ctsBusy}
            ctsView={ctsView}
            onCtsViewChange={handleCtsViewChange}
            onEnterHardMacroTab={handleEnterHardMacroTab}
            onEnterCtsTab={handleEnterCtsTab}
            viewTransitionActive={viewTransitionBusy}
            onScheduleViewTransition={scheduleViewTransition}
            onCancelViewTransition={cancelPendingViewTransition}
            ctsDockOpen={ctsDockOpen}
            onToggleCtsDock={() => {
              if (ctsDockOpen && ctsDockTab === 'sinks') setCtsDockOpen(false)
              else { setCtsDockTab('sinks'); setCtsDockOpen(true) }
            }}
            onFocusCtsPoint={(xUm, yUm) => canvasHandleRef.current?.focusPoint(xUm, yUm, 1.8)}
            onToggleAllInstances={handleToggleAllInstances}
            isTop={activeIsTop}
            selectedInst={selectedInst}
            onSelectInst={setSelectedInst}
            selectedModule={selectedModule}
            onSelectModule={handleSelectModule}
            onFocusModule={setSelectedModule}
            moduleLayers={moduleLayers}
            onModuleLayersChange={setModuleLayers}
            onToggleModuleLayer={toggleModuleLayer}
            onClearModuleLayers={() => { setModuleLayers([]); setSelectedModule('') }}
            selectedBistGroup={selectedBistGroup}
            onSelectBistGroup={handleSelectBistGroup}
            selectedSet={selectedSet}
            overrides={overrides}
            onOverridesChange={setOverrides}
            onEnsureSandboxMode={() => { if (tool !== 'sandbox') handleToolChange('sandbox') }}
            onLoadProposalOverrides={list => {
              setOverrides(new Map(list.map(ov => [ov.inst_name, ov])))
              handleToolChange('sandbox')
            }}
            onlyChangedTcl={onlyChangedTcl}
            proposals={detail.proposals}
            metrics={detail.metrics}
            availableUploads={blockUploads}
            selectedUploadId={selectedUploadId}
            onSelectUploadId={setSelectedUploadId}
            overallVerdict={overallVerdict}
            onOverallVerdictChange={setOverallVerdict}
            summaryNote={summaryNote}
            onSummaryNoteChange={setSummaryNote}
            checklistTemplate={activeChecklistTpl}
            checklistCopiedFrom={workspace?.checklist_template.copied_from}
            onSaveChecklistTemplate={handleSaveChecklistTemplate}
            onOpenChecklistReuse={() => setReuseOpen(true)}
            checklistVerdicts={checklistVerdicts}
            onChecklistVerdictsChange={setChecklistVerdicts}
            reviewPins={reviewPins}
            onReviewPinsChange={setReviewPins}
            datapaths={datapaths}
            onDatapathsChange={setDatapaths}
            ahbSramList={ahbSramList}
            onAhbSramListChange={setAhbSramList}
            highlightAhbOnCanvas={highlightAhbOnCanvas}
            onHighlightAhbOnCanvasChange={setHighlightAhbOnCanvas}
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
            detailLoadSeq={detailLoadSeq}
            canWrite={canWrite}
            demo={atlas.demo}
          />
        </div>
      )}

      {detail && detail.scene && (
        <OffscreenFloorplanCaptureHost
          hostRef={offscreenHostRef}
          scene={detail.scene}
          compareScene={detail.compare_scene}
          cellPackStore={cellPackStore}
          ctsPackStore={ctsPackStore}
          ahbSramList={ahbSramList}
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
          checklistViews={resolvedChecklistViews}
          customViews={customViews}
          onAddCustomView={handleAddCustomView}
          onRemoveCustomView={handleRemoveCustomView}
          onUpdateCustomViewCaption={handleUpdateCustomViewCaption}
          onCaptureAllChecklistViews={handleCaptureAllChecklistViews}
          activeInstancesSummary={activeInstancesSummary}
          ctsClocksSummary={ctsPackStore?.index.clocks || []}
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
        />
      )}
    </main>
  )
}
