import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MutableRefObject } from 'react'
import { LoaderCircle } from 'lucide-react'
import { extractErrorMessage } from '@/lib/apiErrors'
import type { ResponseFormat } from '@/lib/fetchJson'
import { clamp, round1, round2 } from '@/lib/math'
import { runAfterUnsavedCheck, setUnsavedWork } from '@/lib/unsavedWork'
import { useShareLink } from '@/features/atlas/shareLinkContext'
import { TOP_PLAN_WORK } from './page/useUnsavedReview'
import { floorplanRequest, type FloorplanScene } from './floorplanApi'
import { TopFloorplanCanvas } from './TopFloorplanCanvas'
import { TopFloorplanInspector, type TopInspectorTab } from './TopFloorplanInspector'
import { TopAiCommandBar } from './TopAiCommandBar'
import { TopVisioExportDialog } from './TopVisioExportDialog'
import { TopVisioImportDialog } from './TopVisioImportDialog'
import { TopAutoPartitionDialog } from './TopAutoPartitionDialog'
import { TopDrawingView } from './TopDrawingView'
import { applyDrawing, type TopDrawing } from './topDrawing'
import { useTopDrawing } from './useTopDrawing'
import {
  runTopAutoPartition,
  type AutoPlacementCandidate,
  type AutoPlacementJobResult,
} from './autoPlacementApi'
import {
  DEFAULT_TOP_VISIO_EXPORT_OPTIONS,
  exportTopPlanToVisio,
  type TopVisioApplyMode,
  type TopVisioExportOptions,
} from './topVisio'
import type { TopCommandHost } from './topCommandEngine'
import type { RulerItem } from './rulerGeometry'
import {
  DEFAULT_TOP_CANVAS_LAYERS,
  type TopCanvasLayers,
  type TopCanvasTool,
} from './topCanvasHelpers'
import { useInspectorResize } from './page/useInspectorResize'
import { INSPECTOR_MIN_WIDTH } from './page/pageHelpers'
import {
  TOP_SUBBLOCK_PALETTE,
  buildBlankTopPlan,
  buildTopPlanFromScene,
  type TopBusLink,
  type TopBusProtocol,
  type TopCatalogData,
  type TopFloorplanPlan,
  type TopSubblockEntry,
} from './topFloorplan'
import { useTopSelectionSet, useTopSubblockBundles } from './useTopSubblockBundles'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

export interface TopShareSnapshot {
  planId: string
  selectedInst: string
  selectedBusId: string
  protocolFilter: TopBusProtocol | 'ALL'
  focusConnectedOnly: boolean
  inspectorTab: TopInspectorTab
  topTool: TopCanvasTool
  topLayers: TopCanvasLayers
  snapEnabled: boolean
  snapGrid: number
  isDirty: boolean
}

export interface TopShareHandle {
  captureState: () => TopShareSnapshot
}

interface TopFloorplanWorkspaceProps {
  areaProjectId: string
  projectName: string
  processName?: string | null
  baseScene: FloorplanScene | null
  baseFpVersionId: string | null
  scope: { projectId: string; blockId: string }
  authRequest: <T>(path: string, body?: Record<string, unknown> | string, plain?: ResponseFormat, signal?: AbortSignal) => Promise<T>
  canWrite: boolean
  initialBlankSpec?: { dieW: number; dieH: number; populate: boolean } | null
  initialPlanId?: string
  onActivePlanIdChange?: (planId: string) => void
  shareHandleRef?: MutableRefObject<TopShareHandle | null>
  sharedState?: Record<string, unknown> | null
  onConsumeSharedState?: () => void
  onNotify?: (msg: string) => void
  onError?: (msg: string) => void
}

const MAX_HISTORY = 40

export function TopFloorplanWorkspace({
  areaProjectId,
  projectName,
  processName,
  baseScene,
  baseFpVersionId,
  scope,
  authRequest,
  canWrite,
  initialBlankSpec,
  initialPlanId,
  onActivePlanIdChange,
  shareHandleRef,
  sharedState,
  onConsumeSharedState,
  onNotify,
  onError,
}: TopFloorplanWorkspaceProps) {
  const { t } = useTranslation()
  const shareLink = useShareLink()
  const [topCatalog, setTopCatalog] = useState<TopCatalogData | null>(null)
  const [catalogLoading, setCatalogLoading] = useState(true)
  const [loadedCatalogKey, setLoadedCatalogKey] = useState('')
  const [plan, setPlan] = useState<TopFloorplanPlan | null>(null)
  const planRef = useRef<TopFloorplanPlan | null>(plan)
  planRef.current = plan
  const [historyPast, setHistoryPast] = useState<TopFloorplanPlan[]>([])
  const [historyFuture, setHistoryFuture] = useState<TopFloorplanPlan[]>([])
  const [isDirty, setIsDirty] = useState(false)
  const [savingPlan, setSavingPlan] = useState(false)
  const [visioExportOpen, setVisioExportOpen] = useState(false)
  const [visioExportInitialOpts, setVisioExportInitialOpts] = useState<Partial<TopVisioExportOptions> | null>(null)
  const [visioExporting, setVisioExporting] = useState(false)
  const [visioImportOpen, setVisioImportOpen] = useState(false)
  const [visioImportInitialMode, setVisioImportInitialMode] = useState<TopVisioApplyMode>('replace')
  const [autoPartOpen, setAutoPartOpen] = useState(false)
  const [autoPartResult, setAutoPartResult] = useState<AutoPlacementJobResult | null>(null)
  const autoPartResultRef = useRef<AutoPlacementJobResult | null>(null)
  autoPartResultRef.current = autoPartResult

  const [loadingBundleFpId, setLoadingBundleFpId] = useState('')
  const {
    bundlesByFpId,
    pendingAutoHydrateRef,
    fetchSubblockBundle,
    prepareAutoBoundPlan,
    resolvedBuses,
    macroLayoutsByInst,
  } = useTopSubblockBundles({
    plan,
    setPlan,
    planRef,
    authRequest,
    processName,
    onLoadingFpIdChange: setLoadingBundleFpId,
  })
  const { selectedInst, selectedSet, setSelectedInst, handleSelectedSetChange } = useTopSelectionSet()

  const [topTool, setTopTool] = useState<TopCanvasTool>('inspect')
  const [topLayers, setTopLayers] = useState<TopCanvasLayers>(DEFAULT_TOP_CANVAS_LAYERS)
  const [snapEnabled, setSnapEnabled] = useState(true)
  const [snapGrid, setSnapGrid] = useState<number>(10)
  const [rulers, setRulers] = useState<RulerItem[]>([])
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [fitSeq, setFitSeq] = useState(0)
  const triggerFit = useCallback(() => setFitSeq(s => s + 1), [])

  const [selectedBusId, setSelectedBusId] = useState('')
  const [hoveredBusId, setHoveredBusId] = useState('')
  const [focusConnectedOnly, setFocusConnectedOnly] = useState(true)
  const [protocolFilter, setProtocolFilter] = useState<TopBusProtocol | 'ALL'>('ALL')
  const [inspectorTab, setInspectorTab] = useState<TopInspectorTab>('subblocks')
  const [focusTarget, setFocusTarget] = useState<{ x: number; y: number; seq: number } | null>(null)
  const focusSeqRef = useRef(0)
  const triggerFocusPoint = useCallback((x: number, y: number) => {
    focusSeqRef.current += 1
    setFocusTarget({ x, y, seq: focusSeqRef.current })
  }, [])

  const [inspectorWidthOverride, setInspectorWidthOverride] = useState<'auto' | 'narrow' | 'wide'>('auto')
  const {
    inspectorResizing,
    setWorkspaceGridEl,
    maxInspectorWidth,
    effectiveInspectorWidth,
    handleInspectorResizePointerDown,
    handleInspectorResizePointerMove,
    handleInspectorResizePointerUp,
    handleInspectorResizePointerCancel,
    handleInspectorResizeLostCapture,
    handleInspectorResizeKeyDown,
    handleInspectorResizeDoubleClick,
  } = useInspectorResize({
    isCtsPanelActive: false,
    isAutoWideInspector: false,
    inspectorWidthOverride,
    setInspectorWidthOverride,
  })

  const initializedKeyRef = useRef('')
  const workspaceRef = useRef<HTMLDivElement | null>(null)
  const setWorkspaceRefs = useCallback((el: HTMLDivElement | null) => {
    workspaceRef.current = el
    setWorkspaceGridEl(el)
  }, [setWorkspaceGridEl])
  const [workspaceSize, setWorkspaceSize] = useState({ w: 1280, h: 720 })
  const topCommandHostRef = useRef<TopCommandHost | null>(null)

  useEffect(() => {
    const el = workspaceRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.round(rect.width)
      const h = Math.round(rect.height)
      if (w > 0 && h > 0) {
        setWorkspaceSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }))
      }
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [plan !== null])

  const loadTopCatalog = useCallback(
    async (signal?: AbortSignal): Promise<TopCatalogData | null> => {
      if (!areaProjectId) return null
      const pid = areaProjectId
      const catKey = `${pid}::${processName || ''}`
      setCatalogLoading(true)
      try {
        const qs = processName ? `?process=${encodeURIComponent(processName)}` : ''
        const data = await floorplanRequest<TopCatalogData>(
          authRequest,
          `/projects/${encodeURIComponent(pid)}/top-catalog${qs}`,
          undefined,
          signal,
        )
        if (!signal?.aborted) setTopCatalog(data)
        return data
      } catch (err) {
        if (!signal?.aborted) {
          setTopCatalog(null)
          onError?.(extractErrorMessage(err, i18n.t('TOP 카탈로그 조회 실패')))
        }
        return null
      } finally {
        if (!signal?.aborted) {
          setLoadedCatalogKey(catKey)
          setCatalogLoading(false)
        }
      }
    },
    [areaProjectId, authRequest, processName, onError],
  )

  useEffect(() => {
    const ctrl = new AbortController()
    void loadTopCatalog(ctrl.signal)
    return () => ctrl.abort()
  }, [loadTopCatalog])

  // Initialize active plan when catalog or baseScene loads
  useEffect(() => {
    const expectedCatKey = `${areaProjectId}::${processName || ''}`
    if (catalogLoading || loadedCatalogKey !== expectedCatKey) return
    const initKey = `${areaProjectId}::${baseFpVersionId || 'blank'}::${initialBlankSpec ? `${initialBlankSpec.dieW}x${initialBlankSpec.dieH}x${initialBlankSpec.populate ? 1 : 0}` : ''}`
    if (initializedKeyRef.current === initKey && planRef.current) return
    initializedKeyRef.current = initKey

    let initial: TopFloorplanPlan
    const wantedPlan = initialPlanId && topCatalog?.top_plans.length
      ? topCatalog.top_plans.find(tp => tp.id === initialPlanId)
      : undefined
    if (wantedPlan) {
      pendingAutoHydrateRef.current.clear()
      initial = { ...wantedPlan }
    } else if (initialBlankSpec && !baseScene) {
      initial = prepareAutoBoundPlan(
        buildBlankTopPlan(projectName, initialBlankSpec.dieW, initialBlankSpec.dieH, topCatalog, initialBlankSpec.populate),
        'blank',
      )
    } else if (baseFpVersionId && topCatalog?.top_plans.length) {
      const savedForBase = topCatalog.top_plans.find(tp => tp.base_fp_version_id === baseFpVersionId)
      if (savedForBase) {
        pendingAutoHydrateRef.current.clear()
        initial = { ...savedForBase }
      } else if (baseScene) {
        initial = prepareAutoBoundPlan(buildTopPlanFromScene(baseScene, baseFpVersionId, topCatalog), 'scene')
      } else {
        initial = prepareAutoBoundPlan(buildBlankTopPlan(projectName, 3000, 2400, topCatalog, true), 'blank')
      }
    } else if (!baseScene && topCatalog?.top_plans.length) {
      pendingAutoHydrateRef.current.clear()
      initial = { ...topCatalog.top_plans[0] }
    } else if (baseScene) {
      initial = prepareAutoBoundPlan(buildTopPlanFromScene(baseScene, baseFpVersionId, topCatalog), 'scene')
    } else {
      initial = prepareAutoBoundPlan(buildBlankTopPlan(projectName, 3000, 2400, topCatalog, true), 'blank')
    }

    planRef.current = initial
    setPlan(initial)
    setHistoryPast([])
    setHistoryFuture([])
    setIsDirty(false)
    setSelectedInst(initial.subblocks[0]?.inst_name || '')
    setSelectedBusId('')
    setFocusTarget(null)
  }, [catalogLoading, loadedCatalogKey, areaProjectId, processName, baseFpVersionId, baseScene, topCatalog, projectName, initialBlankSpec, initialPlanId, prepareAutoBoundPlan, pendingAutoHydrateRef, setSelectedInst])

  useEffect(() => {
    onActivePlanIdChange?.(plan?.id || '')
  }, [plan?.id, onActivePlanIdChange])

  useEffect(() => {
    if (!shareHandleRef) return
    shareHandleRef.current = {
      captureState: () => ({
        planId: planRef.current?.id || '',
        selectedInst,
        selectedBusId,
        protocolFilter,
        focusConnectedOnly,
        inspectorTab,
        topTool,
        topLayers,
        snapEnabled,
        snapGrid,
        isDirty,
      }),
    }
    return () => { shareHandleRef.current = null }
  }, [shareHandleRef, selectedInst, selectedBusId, protocolFilter, focusConnectedOnly, inspectorTab, topTool, topLayers, snapEnabled, snapGrid, isDirty])

  useEffect(() => {
    if (!sharedState || catalogLoading || !planRef.current) return
    const wantedId = typeof sharedState.planId === 'string' ? sharedState.planId : ''
    if (wantedId && topCatalog?.top_plans.length) {
      const hit = topCatalog.top_plans.find(tp => tp.id === wantedId)
      if (hit && planRef.current.id !== hit.id) {
        pendingAutoHydrateRef.current.clear()
        const loaded = { ...hit }
        planRef.current = loaded
        setPlan(loaded)
        setHistoryPast([])
        setHistoryFuture([])
        setIsDirty(false)
      }
    }
    if (typeof sharedState.selectedInst === 'string') setSelectedInst(sharedState.selectedInst)
    if (typeof sharedState.selectedBusId === 'string') setSelectedBusId(sharedState.selectedBusId)
    if (typeof sharedState.protocolFilter === 'string') setProtocolFilter(sharedState.protocolFilter as TopBusProtocol | 'ALL')
    if (typeof sharedState.focusConnectedOnly === 'boolean') setFocusConnectedOnly(sharedState.focusConnectedOnly)
    if (sharedState.inspectorTab === 'subblocks' || sharedState.inspectorTab === 'buses' || sharedState.inspectorTab === 'summary') {
      setInspectorTab(sharedState.inspectorTab)
    }
    if (sharedState.topTool === 'inspect' || sharedState.topTool === 'place' || sharedState.topTool === 'polygon' || sharedState.topTool === 'bus' || sharedState.topTool === 'ruler') {
      setTopTool(sharedState.topTool)
    }
    if (sharedState.topLayers && typeof sharedState.topLayers === 'object' && !Array.isArray(sharedState.topLayers)) {
      setTopLayers(prev => ({ ...prev, ...(sharedState.topLayers as Partial<TopCanvasLayers>) }))
    }
    if (typeof sharedState.snapEnabled === 'boolean') setSnapEnabled(sharedState.snapEnabled)
    if (typeof sharedState.snapGrid === 'number' && Number.isFinite(sharedState.snapGrid)) setSnapGrid(sharedState.snapGrid)
    onConsumeSharedState?.()
  }, [sharedState, catalogLoading, topCatalog, onConsumeSharedState, pendingAutoHydrateRef, setSelectedInst])

  const dropModifiedAutoHydrateTargets = useCallback((prev: TopFloorplanPlan | null, next: TopFloorplanPlan) => {
    if (pendingAutoHydrateRef.current.size === 0 || !prev) return
    const prevByInst = new Map(prev.subblocks.map(s => [s.inst_name, s]))
    for (const sb of next.subblocks) {
      const pending = pendingAutoHydrateRef.current.get(sb.inst_name)
      if (!pending) continue
      const oldSb = prevByInst.get(sb.inst_name)
      if (
        !oldSb ||
        sb.mode !== 'real_db' ||
        sb.bound_fp_version_id !== pending.fpVersionId ||
        sb.width !== oldSb.width ||
        sb.height !== oldSb.height ||
        sb.polygon !== oldSb.polygon
      ) {
        pendingAutoHydrateRef.current.delete(sb.inst_name)
      }
    }
  }, [])

  const previewPlanChange = useCallback((next: TopFloorplanPlan) => {
    dropModifiedAutoHydrateTargets(planRef.current, next)
    planRef.current = next
    setPlan(next)
  }, [dropModifiedAutoHydrateTargets])

  const commitPlanChange = useCallback((next: TopFloorplanPlan) => {
    const prev = planRef.current
    dropModifiedAutoHydrateTargets(prev, next)
    planRef.current = next
    setPlan(cur => {
      const base = cur ?? prev
      if (base && base !== next) {
        setHistoryPast(h => [...h.slice(-(MAX_HISTORY - 1)), base])
        setHistoryFuture([])
      }
      return next
    })
    setIsDirty(true)
  }, [dropModifiedAutoHydrateTargets])

  const handleUndo = useCallback(() => {
    setHistoryPast(past => {
      const cur = planRef.current
      if (past.length === 0 || !cur) return past
      const previous = past[past.length - 1]
      setHistoryFuture(fut => [cur, ...fut.slice(0, MAX_HISTORY - 1)])
      pendingAutoHydrateRef.current.clear()
      planRef.current = previous
      setPlan(previous)
      setIsDirty(true)
      return past.slice(0, -1)
    })
  }, [])

  const handleRedo = useCallback(() => {
    setHistoryFuture(fut => {
      const cur = planRef.current
      if (fut.length === 0 || !cur) return fut
      const next = fut[0]
      setHistoryPast(past => [...past.slice(-(MAX_HISTORY - 1)), cur])
      pendingAutoHydrateRef.current.clear()
      planRef.current = next
      setPlan(next)
      setIsDirty(true)
      return fut.slice(1)
    })
  }, [])

  const handleSwapSubblockToRealDb = useCallback(
    async (instName: string, blockId: string, blockName: string, fpVersionId: string) => {
      if (!planRef.current) return
      try {
        const bundle = await fetchSubblockBundle(fpVersionId)
        const latestPlan = planRef.current
        if (!latestPlan) return
        pendingAutoHydrateRef.current.delete(instName)
        const origW = Math.max(40, round1(bundle.die_bbox[2] - bundle.die_bbox[0]))
        const origH = Math.max(40, round1(bundle.die_bbox[3] - bundle.die_bbox[1]))
        const shiftedPoly: [number, number][] | null = bundle.die_polygon && bundle.die_polygon.length >= 3
          ? bundle.die_polygon.map(([px, py]) => [
              round2(px - bundle.die_bbox[0]),
              round2(py - bundle.die_bbox[1]),
            ])
          : null
        const stdArea = Number(bundle.stats?.std_cell_area_um2 || bundle.area_summary?.logic_area || 0)
        const hasBundleMacroStat = Boolean(
          (bundle.stats && 'macro_area_um2' in bundle.stats) ||
          bundle.area_summary?.sram_area !== undefined,
        )
        const macArea = Number(bundle.stats?.macro_area_um2 ?? bundle.area_summary?.sram_area ?? 0)
        const areaSource: 'fp_db' | 'area_db' | 'manual' = bundle.stats?.std_cell_area_um2
          ? 'fp_db'
          : bundle.area_summary?.logic_area
            ? 'area_db'
            : 'manual'

        const nextSubblocks = latestPlan.subblocks.map(sb => {
          if (sb.inst_name !== instName) return sb
          return {
            ...sb,
            mode: 'real_db' as const,
            master: bundle.design_name || blockName || sb.master,
            bound_block_id: blockId,
            bound_block_name: blockName,
            bound_fp_version_id: bundle.fp_version_id,
            bound_fp_ver: bundle.fp_ver,
            bound_area_upload_id: bundle.area_summary?.id ?? sb.bound_area_upload_id ?? null,
            orig_db_width: origW,
            orig_db_height: origH,
            width: origW,
            height: origH,
            core_margin_um: 0,
            polygon: shiftedPoly,
            est_std_area_um2: stdArea > 0 ? stdArea : sb.est_std_area_um2,
            est_macro_area_um2: hasBundleMacroStat || macArea > 0 ? macArea : sb.est_macro_area_um2,
            area_source: areaSource,
          }
        })
        commitPlanChange({ ...latestPlan, subblocks: nextSubblocks })
        onNotify?.(i18n.t('{{instName}}을(를) 실제 DB [{{blockName}} · {{fpVer}}]로 교체했습니다 (내부 매크로 {{macroCount}}개 · 포트 {{pinCount}}개).', { instName, blockName, fpVer: bundle.fp_ver, macroCount: bundle.macros.length, pinCount: bundle.pins.length }))
      } catch (err) {
        onError?.(extractErrorMessage(err, i18n.t('실제 Sub-block DB 로드 실패')))
      }
    },
    [fetchSubblockBundle, commitPlanChange, onNotify, onError],
  )

  const handleSwitchSubblockToBlackbox = useCallback(
    (instName: string) => {
      const latestPlan = planRef.current
      if (!latestPlan) return
      pendingAutoHydrateRef.current.delete(instName)
      const nextSubblocks = latestPlan.subblocks.map(sb => {
        if (sb.inst_name !== instName) return sb
        return {
          ...sb,
          mode: 'blackbox' as const,
          bound_fp_version_id: null,
          bound_fp_ver: null,
          orig_db_width: null,
          orig_db_height: null,
          area_source: sb.area_source === 'fp_db' ? ('manual' as const) : sb.area_source,
        }
      })
      commitPlanChange({ ...latestPlan, subblocks: nextSubblocks })
    },
    [commitPlanChange],
  )

  const handleSavePlan = useCallback(async (override?: { title?: string; note?: string }) => {
    const curPlan = planRef.current
    if (!curPlan) return false
    setSavingPlan(true)
    try {
      if (!areaProjectId) {
        onError?.(i18n.t('프로젝트 연결 정보가 없어 TOP 계획을 저장할 수 없습니다.'))
        return false
      }
      const pid = areaProjectId
      const body = {
        plan_id: curPlan.id || null,
        base_fp_version_id: curPlan.base_fp_version_id || null,
        title: (override?.title ?? curPlan.title).trim() || `${projectName || 'SOC_TOP'} TOP Plan`,
        note: override?.note ?? curPlan.note ?? '',
        die_width_um: curPlan.die_width_um,
        die_height_um: curPlan.die_height_um,
        die_polygon: curPlan.die_polygon || null,
        target_util_pct: curPlan.target_util_pct,
        subblocks: curPlan.subblocks,
        bus_links: curPlan.bus_links,
        top_pins: curPlan.top_pins,
        pads: curPlan.pads ?? [],
        drawing: curPlan.drawing ?? null,
        keep_drawing: Boolean(curPlan.has_drawing && !curPlan.drawing),
      }
      const response = await floorplanRequest<TopFloorplanPlan>(
        authRequest,
        `/projects/${encodeURIComponent(pid)}/top-plans`,
        body,
      )
      const saved = { ...response, drawing: curPlan.drawing }
      pendingAutoHydrateRef.current.clear()
      planRef.current = saved
      setPlan(saved)
      setIsDirty(false)
      await loadTopCatalog()
      onNotify?.(i18n.t('TOP Floorplan 계획 "{{title}}"을(를) 저장했습니다.', { title: saved.title }))
      return true
    } catch (err) {
      onError?.(extractErrorMessage(err, i18n.t('TOP 계획 저장 실패')))
      return false
    } finally {
      setSavingPlan(false)
    }
  }, [areaProjectId, projectName, authRequest, loadTopCatalog, onNotify, onError])

  const handleDeletePlan = useCallback(
    async (planId: string) => {
      try {
        await floorplanRequest(
          authRequest,
          `/top-plans/${encodeURIComponent(planId)}/delete`,
          {},
        )
        const updatedCat = await loadTopCatalog()
        let nextPlan: TopFloorplanPlan
        if (updatedCat?.top_plans[0]) {
          pendingAutoHydrateRef.current.clear()
          nextPlan = { ...updatedCat.top_plans[0] }
        } else if (baseScene) {
          nextPlan = prepareAutoBoundPlan(buildTopPlanFromScene(baseScene, baseFpVersionId, updatedCat), 'scene')
        } else {
          nextPlan = prepareAutoBoundPlan(buildBlankTopPlan(projectName, 3000, 2400, updatedCat, true), 'blank')
        }
        planRef.current = nextPlan
        setPlan(nextPlan)
        setIsDirty(false)
        onNotify?.(i18n.t('저장된 TOP 계획을 삭제했습니다.'))
      } catch (err) {
        onError?.(extractErrorMessage(err, i18n.t('TOP 계획 삭제 실패')))
      }
    },
    [authRequest, loadTopCatalog, baseScene, baseFpVersionId, projectName, prepareAutoBoundPlan, onNotify, onError],
  )

  const openSavedPlan = useCallback(
    (planId: string) => {
      const found = topCatalog?.top_plans.find(tp => tp.id === planId)
      if (!found) return
      pendingAutoHydrateRef.current.clear()
      const next = { ...found }
      planRef.current = next
      setPlan(next)
      setHistoryPast([])
      setHistoryFuture([])
      setIsDirty(false)
      setSelectedInst(found.subblocks[0]?.inst_name || '')
      setSelectedBusId('')
      setFocusTarget(null)
    },
    [topCatalog],
  )

  /** False while the unsaved-changes dialog is open; the plan opens after the answer. */
  const handleSelectSavedPlan = useCallback(
    (planId: string) => runAfterUnsavedCheck(() => openSavedPlan(planId), [TOP_PLAN_WORK]),
    [openSavedPlan],
  )
  // No cleanup: the page clears this when it closes the planner, and a page hidden by navigation keeps its plan.
  useLayoutEffect(() => {
    setUnsavedWork(TOP_PLAN_WORK, isDirty && plan ? {
      label: i18n.t('TOP 계획 ‘{{title}}’', { title: plan.title }),
      scope,
      save: canWrite ? async () => { if (!(await handleSavePlan())) throw new Error(i18n.t('TOP 계획을 저장하지 못했습니다.')) } : undefined,
      discard: () => setIsDirty(false),
    } : null)
  })

  const handleCreateBlankPlan = useCallback(
    (dieW: number, dieH: number, populate: boolean) => {
      const next = prepareAutoBoundPlan(
        buildBlankTopPlan(projectName, dieW, dieH, topCatalog, populate),
        'blank',
      )
      commitPlanChange(next)
      setSelectedInst(next.subblocks[0]?.inst_name || '')
      setSelectedBusId('')
      setFocusTarget(null)
      onNotify?.(i18n.t('새 백지 TOP What-if ({{dieW}}×{{dieH}} µm) 계획을 생성했습니다.', { dieW, dieH }))
    },
    [projectName, topCatalog, prepareAutoBoundPlan, commitPlanChange, onNotify],
  )

  const handleResetFromBaseDef = useCallback(() => {
    if (!baseScene) return
    const fresh = prepareAutoBoundPlan(
      buildTopPlanFromScene(baseScene, baseFpVersionId, topCatalog),
      'scene',
    )
    commitPlanChange(fresh)
    setSelectedInst(fresh.subblocks[0]?.inst_name || '')
    setSelectedBusId('')
    setFocusTarget(null)
    onNotify?.(i18n.t('현재 TOP DEF 기준으로 레이아웃과 버스 연결을 초기화했습니다.'))
  }, [baseScene, baseFpVersionId, topCatalog, prepareAutoBoundPlan, commitPlanChange, onNotify, setSelectedInst])

  const handleOpenVisioExport = useCallback((initialOpts?: Partial<TopVisioExportOptions> | null) => {
    setVisioExportInitialOpts(initialOpts ? { ...initialOpts } : null)
    setVisioExportOpen(true)
  }, [])

  const handleExecuteVisioExport = useCallback(async (opts: TopVisioExportOptions) => {
    const curPlan = planRef.current
    if (!curPlan) return
    if (!areaProjectId) {
      onError?.(i18n.t('프로젝트 연결 정보가 없어 Visio(.vsdx)로 내보낼 수 없습니다.'))
      return
    }
    setVisioExporting(true)
    try {
      const filename = await exportTopPlanToVisio({
        authRequest,
        areaProjectId,
        projectName,
        plan: curPlan,
        resolvedBuses,
        macroLayoutsByInst,
        options: opts,
      })
      setVisioExportOpen(false)
      onNotify?.(i18n.t('Visio 도면 "{{filename}}"을(를) 다운로드했습니다.', { filename }))
    } catch (err) {
      onError?.(extractErrorMessage(err, i18n.t('Visio(.vsdx) 내보내기 실패')))
    } finally {
      setVisioExporting(false)
    }
  }, [areaProjectId, authRequest, projectName, resolvedBuses, macroLayoutsByInst, onNotify, onError])

  const handleOpenVisioImport = useCallback((mode: TopVisioApplyMode = 'replace') => {
    setVisioImportInitialMode(mode)
    setVisioImportOpen(true)
  }, [])

  const handleApplyVisioImport = useCallback((nextPlan: TopFloorplanPlan, summary: string) => {
    pendingAutoHydrateRef.current.clear()
    commitPlanChange(nextPlan)
    setSelectedInst(nextPlan.subblocks[0]?.inst_name || '')
    setSelectedBusId('')
    setFocusTarget(null)
    triggerFit()
    onNotify?.(summary)
  }, [commitPlanChange, pendingAutoHydrateRef, setSelectedInst, triggerFit, onNotify])

  const handlePlanDrawing = useCallback((planId: string, drawing: TopDrawing | null) => {
    const attach = (p: TopFloorplanPlan | null) => (p?.id === planId ? { ...p, drawing, has_drawing: Boolean(drawing) } : p)
    planRef.current = attach(planRef.current)
    setPlan(attach)
  }, [])
  const drawing = useTopDrawing({ plan, authRequest, areaProjectId, onPlanDrawing: handlePlanDrawing, onError })

  const handleApplyDrawing = useCallback((keepBlocks: boolean) => {
    const now = drawing.latest()
    const cur = planRef.current
    if (!now || !cur) return { ok: false, detail: i18n.t('정리할 도면이 없습니다.') }
    const res = applyDrawing(now.drawing, now.state, cur, keepBlocks)
    if ('error' in res) {
      onError?.(res.error)
      return { ok: false, detail: res.error }
    }
    drawing.settle(res.plan.drawing ?? now.drawing)
    drawing.close()
    handleApplyVisioImport(res.plan, res.summary)
    return { ok: true, detail: res.summary }
  }, [drawing, handleApplyVisioImport, onError])

  const handleApplyTopPartitionCandidate = useCallback((cand: AutoPlacementCandidate) => {
    const cur = planRef.current
    if (!cur || !cand.sub_block_polygons?.length) return
    const nextSubblocks: TopSubblockEntry[] = cand.sub_block_polygons.map((sb, idx) => {
      const [bx0, by0, bx1, by1] = sb.bbox
      const w = Math.max(10, round2(bx1 - bx0))
      const h = Math.max(10, round2(by1 - by0))
      const localPoly: [number, number][] | null = sb.polygon && sb.polygon.length > 4
        ? sb.polygon.map(([px, py]) => [round2(px - bx0), round2(py - by0)])
        : null
      const customPins = (sb.boundary_pins || []).map(bp => ({
        name: bp.bus_name,
        direction: 'INOUT' as const,
        x: round2(bp.x_um - bx0),
        y: round2(bp.y_um - by0),
        side: (bp.edge === 'left' ? 'L' : bp.edge === 'right' ? 'R' : bp.edge === 'top' ? 'T' : 'B') as 'L' | 'R' | 'B' | 'T',
      }))
      return {
        id: `auto_${sb.block_id}_${idx}`,
        inst_name: sb.name,
        master: sb.name,
        kind: 'subblock',
        mode: 'blackbox',
        llx: round2(bx0),
        lly: round2(by0),
        width: w,
        height: h,
        orient: 'N',
        halo_um: [2, 2, 2, 2],
        core_margin_um: 5,
        polygon: localPoly,
        color: TOP_SUBBLOCK_PALETTE[idx % TOP_SUBBLOCK_PALETTE.length],
        locked: false,
        est_std_area_um2: sb.std_area_um2,
        est_macro_area_um2: sb.macro_area_um2,
        area_source: 'manual',
        target_util_pct: Math.round(sb.utilization_pct),
        custom_pins: customPins,
        note: `Auto-partition (${cand.label}): ${sb.is_rectilinear_l ? 'L-shape' : 'Rect'}, recycled ${sb.recycled_area_um2.toFixed(0)}um²`,
      }
    })
    const sbNameById = new Map(cand.sub_block_polygons.map(s => [s.block_id, s.name]))
    const seenPairs = new Set<string>()
    const nextBuses: TopBusLink[] = []
    for (const sb of cand.sub_block_polygons) {
      for (const bp of sb.boundary_pins || []) {
        const peerName = sbNameById.get(bp.peer_block)
        if (!peerName || peerName === sb.name) continue
        const pairKey = [sb.name, peerName].sort().join('::') + `::${bp.bus_name}`
        if (seenPairs.has(pairKey)) continue
        seenPairs.add(pairKey)
        nextBuses.push({
          id: `auto_bus_${nextBuses.length + 1}`,
          bus_name: bp.bus_name,
          protocol: 'DATA',
          src_inst: sb.name,
          dst_inst: peerName,
          bit_width: bp.bit_width || 32,
          source: 'manual',
          note: `Auto-aligned facing edge (${bp.edge})`,
        })
      }
    }
    const nextPlan: TopFloorplanPlan = {
      ...cur,
      subblocks: nextSubblocks,
      bus_links: nextBuses.length > 0 ? nextBuses : cur.bus_links,
    }
    commitPlanChange(nextPlan)
    setSelectedInst(nextSubblocks[0]?.inst_name || '')
    triggerFit()
    onNotify?.(i18n.t('TOP 자동 파티셔닝 \'{{label}}\' 적용 ({{count}}개 Sub-block, 여백 재활용 {{recycledAreaPct}}%)', { label: cand.label, count: nextSubblocks.length, recycledAreaPct: cand.proxy_metrics.recycled_area_pct.toFixed(1) }))
  }, [commitPlanChange, triggerFit, onNotify])

  const handleRunTopAutoPartitionCmd = useCallback(async (opts?: {
    targetSubblockCount?: number
    targetUtil?: number
    channelUm?: number
    wispBeta?: number
    applyBest?: boolean
  }) => {
    const cur = planRef.current
    if (!cur) return { ok: false, detail: i18n.t('활성 TOP 계획이 없습니다.') }
    const res = await runTopAutoPartition(authRequest, areaProjectId, {
      base_fp_version_id: cur.base_fp_version_id || baseFpVersionId || null,
      die_width_um: cur.die_width_um,
      die_height_um: cur.die_height_um,
      subblocks: cur.subblocks.map(sb => ({
        name: sb.inst_name || sb.bound_block_name || sb.master,
        width_um: sb.width,
        height_um: sb.height,
        area_um2: sb.width * sb.height,
      })),
      bus_links: cur.bus_links.map(bl => ({
        src_block: bl.src_inst,
        dst_block: bl.dst_inst,
        bit_width: bl.bit_width || 32,
      })),
      target_subblock_count: opts?.targetSubblockCount || clamp(cur.subblocks.length || 4, 2, 8),
      target_util: opts?.targetUtil ?? 0.68,
      channel_um: opts?.channelUm ?? 20,
      wisp_alpha: Math.max(0, 1 - (opts?.wispBeta ?? 0.95)),
      wisp_beta: opts?.wispBeta ?? 0.95,
      candidate_count: 3,
    })
    setAutoPartResult(res)
    if (opts?.applyBest !== false && res.candidates?.[0]) {
      handleApplyTopPartitionCandidate(res.candidates[0])
    } else {
      setAutoPartOpen(true)
    }
    return { ok: true, detail: i18n.t('TOP 자동 파티셔닝 완료 ({{count}}개 후보안 생성)', { count: res.candidates.length }), result: res }
  }, [areaProjectId, authRequest, baseFpVersionId, handleApplyTopPartitionCandidate])

  topCommandHostRef.current = {
    getPlan: () => planRef.current,
    getCatalog: () => topCatalog,
    getBundlesByFpId: () => bundlesByFpId,
    getMacroLayoutsByInst: () => macroLayoutsByInst,
    getResolvedBuses: () => resolvedBuses,
    getUiState: () => ({
      selectedInst,
      selectedInsts: Array.from(selectedSet),
      selectedBusId,
      protocolFilter,
      focusConnectedOnly,
      inspectorTab,
      activeTool: topTool,
      layers: topLayers,
      snapEnabled,
      snapGridUm: snapGrid,
      rulerCount: rulers.length,
      isFullscreen,
      isDirty,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
      canWrite,
      hasBaseDef: Boolean(baseScene),
      projectName,
      areaProjectId,
    }),
    setSelectedInst,
    setSelectedInsts: (insts: string[]) => {
      handleSelectedSetChange(new Set(insts), insts[0] || '')
    },
    setFocusPoint: triggerFocusPoint,
    setProtocolFilter,
    setFocusConnectedOnly,
    setInspectorTab,
    setTopView: opts => {
      if (opts.tool) setTopTool(opts.tool)
      if (opts.layers) setTopLayers(prev => ({ ...prev, ...opts.layers }))
      if (typeof opts.snapEnabled === 'boolean') setSnapEnabled(opts.snapEnabled)
      if (typeof opts.snapGridUm === 'number') setSnapGrid(opts.snapGridUm)
      if (typeof opts.fullscreen === 'boolean') setIsFullscreen(opts.fullscreen)
      if (opts.fit) triggerFit()
    },
    addRuler: (x1: number, y1: number, x2: number, y2: number) => {
      setRulers(prev => [
        ...prev,
        {
          id: `top_r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          x1,
          y1,
          x2,
          y2,
          autoChop: true,
          channelsOnly: false,
        },
      ])
    },
    clearRulers: () => setRulers([]),
    commitPlanChange,
    undo: handleUndo,
    redo: handleRedo,
    swapSubblockToRealDb: handleSwapSubblockToRealDb,
    switchSubblockToBlackbox: handleSwitchSubblockToBlackbox,
    savePlan: handleSavePlan,
    deletePlan: handleDeletePlan,
    selectSavedPlan: handleSelectSavedPlan,
    createBlankPlan: handleCreateBlankPlan,
    resetFromBaseDef: handleResetFromBaseDef,
    runAutoPartition: handleRunTopAutoPartitionCmd,
    selectPartitionCandidate: opts => {
      const cands = autoPartResultRef.current?.candidates ?? []
      if (!cands.length) return { ok: false, detail: t('선택할 TOP 파티셔닝 후보안이 없습니다.') }
      const target = opts.candidateId
        ? cands.find(c => c.candidate_id === opts.candidateId)
        : opts.index !== undefined
          ? cands[clamp(opts.index - 1, 0, cands.length - 1)]
          : cands[0]
      if (!target) return { ok: false, detail: t('후보안 \'{{candidateId}}\'을 찾지 못했습니다.', { candidateId: opts.candidateId || opts.index }) }
      if (opts.apply !== false) handleApplyTopPartitionCandidate(target)
      return { ok: true, detail: t('TOP 후보안 \'{{label}}\' 적용', { label: target.label }) }
    },
    getPartitionResult: () => autoPartResultRef.current,
    exportVisio: async opts => {
      if (opts?.openDialog) {
        handleOpenVisioExport(opts)
        return
      }
      await handleExecuteVisioExport({
        ...DEFAULT_TOP_VISIO_EXPORT_OPTIONS,
        leafNamesOnly: topLayers.leafNames,
        ...(opts || {}),
      })
    },
    openVisioImport: mode => handleOpenVisioImport(mode ?? 'replace'),
    copyShareLink: override => shareLink
      ? shareLink.copyShareLink(override?.title ? { title: override.title } : undefined)
      : Promise.resolve({ ok: false, error: t('공유 링크 기능을 사용할 수 없습니다.') }),
    getDrawingDigest: drawing.digest,
    runDrawing: async cmd => (cmd.op === 'apply' ? handleApplyDrawing(cmd.keepBlocks ?? false) : drawing.run(cmd)),
    notify: msg => onNotify?.(msg),
    error: msg => onError?.(msg),
  }

  if (catalogLoading && !plan) {
    return (
      <section className="fp-loading-state" role="status" aria-live="polite">
        <LoaderCircle size={28} className="spin" aria-hidden="true" />
        <h2>{t('TOP Floorplan 워크스페이스를 준비하는 중…')}</h2>
        <p>{t('프로젝트 하위 블록의 Floorplan DB · Area/Power 면적 · 저장된 TOP 계획을 불러오고 있습니다.')}</p>
      </section>
    )
  }

  if (!plan) return null

  return (
    <div
      ref={setWorkspaceRefs}
      data-shortcut-screen={drawing.open ? 'floorplan-drawing' : 'floorplan-top'}
      className={`fp-top-workspace${isFullscreen ? ' is-fullscreen' : ''}${inspectorResizing ? ' is-inspector-resizing' : ''}`}
      style={{ '--fp-inspector-width': `${effectiveInspectorWidth}px` } as CSSProperties}
    >
      {drawing.open && drawing.session ? (
        <TopDrawingView session={drawing.session} plan={plan} onApply={handleApplyDrawing} onClose={drawing.close} />
      ) : (<>
      <TopFloorplanCanvas
        plan={plan}
        bundlesByFpId={bundlesByFpId}
        macroLayoutsByInst={macroLayoutsByInst}
        resolvedBuses={resolvedBuses}
        selectedInst={selectedInst}
        onSelectInst={setSelectedInst}
        selectedSet={selectedSet}
        onSelectedSetChange={handleSelectedSetChange}
        selectedBusId={selectedBusId}
        onSelectBusId={bid => {
          setSelectedBusId(bid)
          if (bid) setInspectorTab('buses')
        }}
        hoveredBusId={hoveredBusId}
        onHoverBusId={setHoveredBusId}
        focusConnectedOnly={focusConnectedOnly}
        onToggleFocusConnectedOnly={() => setFocusConnectedOnly(v => !v)}
        protocolFilter={protocolFilter}
        tool={topTool}
        onToolChange={setTopTool}
        layers={topLayers}
        onLayersChange={setTopLayers}
        snapEnabled={snapEnabled}
        onSnapEnabledChange={setSnapEnabled}
        snapGrid={snapGrid}
        onSnapGridChange={setSnapGrid}
        rulers={rulers}
        onRulersChange={setRulers}
        isFullscreen={isFullscreen}
        onToggleFullscreen={() => setIsFullscreen(v => !v)}
        canWrite={canWrite}
        isDirty={isDirty}
        savingPlan={savingPlan}
        onSavePlan={() => handleSavePlan()}
        onPreviewPlanChange={previewPlanChange}
        onCommitPlanChange={commitPlanChange}
        canUndo={historyPast.length > 0}
        canRedo={historyFuture.length > 0}
        onUndo={handleUndo}
        onRedo={handleRedo}
        focusTarget={focusTarget}
        fitSeq={fitSeq}
        onOpenVisioExport={() => handleOpenVisioExport({ leafNamesOnly: topLayers.leafNames })}
        onNotify={onNotify}
      />
      {!isFullscreen && (
        <div
          className="fp-inspector-resizer"
          role="separator"
          tabIndex={0}
          aria-label={t('오른쪽 패널 너비 조절')}
          aria-orientation="vertical"
          aria-valuemin={INSPECTOR_MIN_WIDTH}
          aria-valuemax={maxInspectorWidth}
          aria-valuenow={effectiveInspectorWidth}
          aria-valuetext={t('{{width}}픽셀', { width: effectiveInspectorWidth })}
          title={t('드래그로 오른쪽 패널 크기 조절 · 더블클릭하면 기본 너비로 복원')}
          onPointerDown={handleInspectorResizePointerDown}
          onPointerMove={handleInspectorResizePointerMove}
          onPointerUp={handleInspectorResizePointerUp}
          onPointerCancel={handleInspectorResizePointerCancel}
          onLostPointerCapture={handleInspectorResizeLostCapture}
          onKeyDown={handleInspectorResizeKeyDown}
          onDoubleClick={handleInspectorResizeDoubleClick}
        />
      )}
      {!isFullscreen && (
        <TopFloorplanInspector
          plan={plan}
          catalog={topCatalog}
          bundlesByFpId={bundlesByFpId}
          macroLayoutsByInst={macroLayoutsByInst}
          loadingBundleFpId={loadingBundleFpId}
          resolvedBuses={resolvedBuses}
          selectedInst={selectedInst}
          onSelectInst={setSelectedInst}
          selectedBusId={selectedBusId}
          onSelectBusId={setSelectedBusId}
          hoveredBusId={hoveredBusId}
          onHoverBusId={setHoveredBusId}
          focusConnectedOnly={focusConnectedOnly}
          onToggleFocusConnectedOnly={() => setFocusConnectedOnly(v => !v)}
          protocolFilter={protocolFilter}
          onProtocolFilterChange={setProtocolFilter}
          inspectorTab={inspectorTab}
          onInspectorTabChange={setInspectorTab}
          onCommitPlanChange={commitPlanChange}
          onSwapSubblockToRealDb={handleSwapSubblockToRealDb}
          onSwitchSubblockToBlackbox={handleSwitchSubblockToBlackbox}
          onSavePlan={() => handleSavePlan()}
          onDeletePlan={handleDeletePlan}
          onSelectSavedPlan={handleSelectSavedPlan}
          onCreateBlankPlan={handleCreateBlankPlan}
          onResetFromBaseDef={baseScene ? handleResetFromBaseDef : undefined}
          hasBaseDef={Boolean(baseScene)}
          savingPlan={savingPlan}
          isDirty={isDirty}
          canWrite={canWrite}
          onFocusPoint={triggerFocusPoint}
          onOpenAutoPartition={() => setAutoPartOpen(true)}
          onOpenVisioExport={() => handleOpenVisioExport({ leafNamesOnly: topLayers.leafNames })}
          onOpenVisioImport={() => handleOpenVisioImport(plan.subblocks.length > 0 ? 'merge' : 'replace')}
          onOpenDrawing={drawing.available ? drawing.reopen : undefined}
          onNotify={onNotify}
        />
      )}
      </>)}
      <TopAutoPartitionDialog
        open={autoPartOpen}
        onClose={() => setAutoPartOpen(false)}
        projectId={areaProjectId}
        dieWidthUm={plan.die_width_um}
        dieHeightUm={plan.die_height_um}
        subblocks={plan.subblocks}
        busLinks={plan.bus_links}
        baseFpVersionId={plan.base_fp_version_id || baseFpVersionId}
        authRequest={authRequest}
        lastResult={autoPartResult}
        onResultChange={setAutoPartResult}
        onApplyCandidate={handleApplyTopPartitionCandidate}
      />
      <TopVisioExportDialog
        open={visioExportOpen}
        onOpenChange={setVisioExportOpen}
        plan={plan}
        resolvedBuses={resolvedBuses}
        macroLayoutsByInst={macroLayoutsByInst}
        initialOptions={visioExportInitialOpts}
        exporting={visioExporting}
        onConfirmExport={handleExecuteVisioExport}
      />
      <TopVisioImportDialog
        open={visioImportOpen}
        onOpenChange={setVisioImportOpen}
        areaProjectId={areaProjectId}
        authRequest={authRequest}
        currentPlan={plan}
        catalog={topCatalog}
        initialApplyMode={visioImportInitialMode}
        onApplyPlan={handleApplyVisioImport}
        onOpenDrawing={drawing.start}
      />
      <TopAiCommandBar
        hostRef={topCommandHostRef}
        workspaceRef={workspaceRef}
        workspaceSize={workspaceSize}
        inspectorWidth={isFullscreen ? 0 : effectiveInspectorWidth}
        authRequest={authRequest}
        areaProjectId={areaProjectId}
        canWrite={canWrite}
        sortingDrawing={drawing.open}
        canUndo={historyPast.length > 0}
        canRedo={historyFuture.length > 0}
        onUndo={handleUndo}
        onRedo={handleRedo}
        selectedInst={selectedInst}
        selectedCount={selectedSet.size}
        subblockCount={plan.subblocks.length}
      />
    </div>
  )
}
