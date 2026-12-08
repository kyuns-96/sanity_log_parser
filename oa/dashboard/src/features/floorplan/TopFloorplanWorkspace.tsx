import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { ResponseFormat } from '@/lib/fetchJson'
import type { AtlasCatalog } from '@/features/atlas/atlasContext'
import { floorplanRequest, type FloorplanScene } from './floorplanApi'
import { TopFloorplanCanvas } from './TopFloorplanCanvas'
import { TopFloorplanInspector, type TopInspectorTab } from './TopFloorplanInspector'
import { TopAiCommandBar } from './TopAiCommandBar'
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
  buildBlankTopPlan,
  buildTopPlanFromScene,
  hydrateAutoBoundSubblockWithBundle,
  layoutInternalMacrosForSubblock,
  resolveAllTopBuses,
  type SubblockMacroLayoutResult,
  type TopBusProtocol,
  type TopCatalogData,
  type TopFloorplanPlan,
  type TopSubblockBundle,
} from './topFloorplan'

interface TopFloorplanWorkspaceProps {
  areaProjectId: string
  projectName: string
  processName?: string | null
  baseScene: FloorplanScene | null
  baseFpVersionId: string | null
  demo: boolean
  catalog: AtlasCatalog | null
  authRequest: <T>(path: string, body?: Record<string, unknown> | string, plain?: ResponseFormat, signal?: AbortSignal) => Promise<T>
  canWrite: boolean
  initialBlankSpec?: { dieW: number; dieH: number; populate: boolean } | null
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
  demo,
  catalog,
  authRequest,
  canWrite,
  initialBlankSpec,
  onNotify,
  onError,
}: TopFloorplanWorkspaceProps) {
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

  const [bundlesByFpId, setBundlesByFpId] = useState<Record<string, TopSubblockBundle>>({})
  const [loadingBundleFpId, setLoadingBundleFpId] = useState('')
  const bundlesRef = useRef(bundlesByFpId)
  bundlesRef.current = bundlesByFpId
  const inflightBundlesRef = useRef<Record<string, Promise<TopSubblockBundle>>>({})
  const pendingAutoHydrateRef = useRef<Map<string, { fpVersionId: string; source: 'scene' | 'blank' }>>(new Map())

  const [selectedInst, setSelectedInstState] = useState('')
  const [selectedSet, setSelectedSetState] = useState<Set<string>>(() => new Set())
  const setSelectedInst = useCallback((inst: string) => {
    setSelectedInstState(inst)
    setSelectedSetState(inst ? new Set([inst]) : new Set())
  }, [])
  const handleSelectedSetChange = useCallback((next: Set<string>, primary?: string) => {
    setSelectedSetState(new Set(next))
    const nextPrimary = primary !== undefined ? primary : (Array.from(next)[0] || '')
    setSelectedInstState(nextPrimary)
  }, [])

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

  const fetchSubblockBundle = useCallback(
    async (fpVersionId: string): Promise<TopSubblockBundle> => {
      const cached = bundlesRef.current[fpVersionId]
      if (cached) return cached
      const existingInflight = inflightBundlesRef.current[fpVersionId]
      if (existingInflight) return existingInflight
      setLoadingBundleFpId(fpVersionId)
      const qs = processName ? `?process=${encodeURIComponent(processName)}` : ''
      const req = floorplanRequest<TopSubblockBundle>(
        authRequest,
        demo,
        catalog,
        `/versions/${encodeURIComponent(fpVersionId)}/top-subblock-bundle${qs}`,
      )
        .then(data => {
          bundlesRef.current = { ...bundlesRef.current, [fpVersionId]: data }
          setBundlesByFpId(prev => ({ ...prev, [fpVersionId]: data }))
          return data
        })
        .finally(() => {
          delete inflightBundlesRef.current[fpVersionId]
          setLoadingBundleFpId(prev => (prev === fpVersionId ? '' : prev))
        })
      inflightBundlesRef.current[fpVersionId] = req
      return req
    },
    [authRequest, demo, catalog, processName],
  )

  const prepareAutoBoundPlan = useCallback(
    (rawPlan: TopFloorplanPlan, source: 'scene' | 'blank'): TopFloorplanPlan => {
      pendingAutoHydrateRef.current.clear()
      let changed = false
      const nextSubblocks = rawPlan.subblocks.map(sb => {
        if (sb.kind !== 'subblock' || sb.mode !== 'real_db' || !sb.bound_fp_version_id) return sb
        const cachedBundle = bundlesRef.current[sb.bound_fp_version_id]
        if (cachedBundle) {
          const hydrated = hydrateAutoBoundSubblockWithBundle(
            sb,
            cachedBundle,
            source,
            rawPlan.die_width_um,
            rawPlan.die_height_um,
          )
          if (hydrated !== sb) changed = true
          return hydrated
        }
        pendingAutoHydrateRef.current.set(sb.inst_name, {
          fpVersionId: sb.bound_fp_version_id,
          source,
        })
        return sb
      })
      return changed ? { ...rawPlan, subblocks: nextSubblocks } : rawPlan
    },
    [],
  )

  const loadTopCatalog = useCallback(
    async (signal?: AbortSignal): Promise<TopCatalogData | null> => {
      if (!areaProjectId && !demo) return null
      const pid = areaProjectId || 'demo-proj'
      const catKey = `${pid}::${processName || ''}`
      setCatalogLoading(true)
      try {
        const qs = processName ? `?process=${encodeURIComponent(processName)}` : ''
        const data = await floorplanRequest<TopCatalogData>(
          authRequest,
          demo,
          catalog,
          `/projects/${encodeURIComponent(pid)}/top-catalog${qs}`,
          undefined,
          signal,
        )
        if (!signal?.aborted) setTopCatalog(data)
        return data
      } catch (err) {
        if (!signal?.aborted) {
          setTopCatalog(null)
          onError?.(err instanceof Error ? err.message : 'TOP 카탈로그 조회 실패')
        }
        return null
      } finally {
        if (!signal?.aborted) {
          setLoadedCatalogKey(catKey)
          setCatalogLoading(false)
        }
      }
    },
    [areaProjectId, demo, catalog, authRequest, processName, onError],
  )

  useEffect(() => {
    const ctrl = new AbortController()
    void loadTopCatalog(ctrl.signal)
    return () => ctrl.abort()
  }, [loadTopCatalog])

  // Initialize active plan when catalog or baseScene loads
  useEffect(() => {
    const expectedCatKey = `${areaProjectId || 'demo-proj'}::${processName || ''}`
    if (catalogLoading || loadedCatalogKey !== expectedCatKey) return
    const initKey = `${areaProjectId}::${baseFpVersionId || 'blank'}::${initialBlankSpec ? `${initialBlankSpec.dieW}x${initialBlankSpec.dieH}x${initialBlankSpec.populate ? 1 : 0}` : ''}`
    if (initializedKeyRef.current === initKey && planRef.current) return
    initializedKeyRef.current = initKey

    let initial: TopFloorplanPlan
    if (initialBlankSpec && !baseScene) {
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
  }, [catalogLoading, loadedCatalogKey, areaProjectId, processName, baseFpVersionId, baseScene, topCatalog, projectName, initialBlankSpec, prepareAutoBoundPlan])

  // Automatically preload any bound real DB bundles present in the active plan
  useEffect(() => {
    if (!plan) return
    for (const sb of plan.subblocks) {
      if (sb.mode === 'real_db' && sb.bound_fp_version_id && !bundlesRef.current[sb.bound_fp_version_id]) {
        void fetchSubblockBundle(sb.bound_fp_version_id).catch(() => undefined)
      }
    }
  }, [plan, fetchSubblockBundle])

  // Silently hydrate freshly auto-bound sub-blocks (e.g., non-rect die_polygon / exact DB bbox) once bundles arrive
  useEffect(() => {
    if (pendingAutoHydrateRef.current.size === 0) return
    const cur = planRef.current
    if (!cur) return
    let changed = false
    const nextSubblocks = cur.subblocks.map(sb => {
      const pending = pendingAutoHydrateRef.current.get(sb.inst_name)
      if (!pending) return sb
      if (sb.mode !== 'real_db' || sb.bound_fp_version_id !== pending.fpVersionId) {
        pendingAutoHydrateRef.current.delete(sb.inst_name)
        return sb
      }
      const bundle = bundlesByFpId[pending.fpVersionId]
      if (!bundle) return sb
      pendingAutoHydrateRef.current.delete(sb.inst_name)
      const hydrated = hydrateAutoBoundSubblockWithBundle(
        sb,
        bundle,
        pending.source,
        cur.die_width_um,
        cur.die_height_um,
      )
      if (hydrated !== sb) changed = true
      return hydrated
    })
    if (changed) {
      const nextPlan = { ...cur, subblocks: nextSubblocks }
      planRef.current = nextPlan
      setPlan(nextPlan)
    }
  }, [bundlesByFpId])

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
        const origW = Math.max(40, Math.round((bundle.die_bbox[2] - bundle.die_bbox[0]) * 10) / 10)
        const origH = Math.max(40, Math.round((bundle.die_bbox[3] - bundle.die_bbox[1]) * 10) / 10)
        const shiftedPoly: [number, number][] | null = bundle.die_polygon && bundle.die_polygon.length >= 3
          ? bundle.die_polygon.map(([px, py]) => [
              Math.round((px - bundle.die_bbox[0]) * 100) / 100,
              Math.round((py - bundle.die_bbox[1]) * 100) / 100,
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
        onNotify?.(`${instName}을(를) 실제 DB [${blockName} · ${bundle.fp_ver}]로 교체했습니다 (내부 매크로 ${bundle.macros.length}개 · 포트 ${bundle.pins.length}개).`)
      } catch (err) {
        onError?.(err instanceof Error ? err.message : '실제 Sub-block DB 로드 실패')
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
    if (!curPlan) return
    setSavingPlan(true)
    try {
      const pid = areaProjectId || 'demo-proj'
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
      }
      const saved = await floorplanRequest<TopFloorplanPlan>(
        authRequest,
        demo,
        catalog,
        `/projects/${encodeURIComponent(pid)}/top-plans`,
        body,
      )
      pendingAutoHydrateRef.current.clear()
      planRef.current = saved
      setPlan(saved)
      setIsDirty(false)
      await loadTopCatalog()
      onNotify?.(`TOP Floorplan 계획 "${saved.title}"을(를) 저장했습니다.`)
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'TOP 계획 저장 실패')
    } finally {
      setSavingPlan(false)
    }
  }, [areaProjectId, projectName, authRequest, demo, catalog, loadTopCatalog, onNotify, onError])

  const handleDeletePlan = useCallback(
    async (planId: string) => {
      try {
        await floorplanRequest(
          authRequest,
          demo,
          catalog,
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
        onNotify?.('저장된 TOP 계획을 삭제했습니다.')
      } catch (err) {
        onError?.(err instanceof Error ? err.message : 'TOP 계획 삭제 실패')
      }
    },
    [authRequest, demo, catalog, loadTopCatalog, baseScene, baseFpVersionId, projectName, prepareAutoBoundPlan, onNotify, onError],
  )

  const handleSelectSavedPlan = useCallback(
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
      onNotify?.(`새 백지 TOP What-if (${dieW}×${dieH} µm) 계획을 생성했습니다.`)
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
    onNotify?.('현재 TOP DEF 기준으로 레이아웃과 버스 연결을 초기화했습니다.')
  }, [baseScene, baseFpVersionId, topCatalog, prepareAutoBoundPlan, commitPlanChange, onNotify])

  const resolvedBuses = useMemo(
    () => (plan ? resolveAllTopBuses(plan, bundlesByFpId) : []),
    [plan, bundlesByFpId],
  )

  const macroLayoutCacheRef = useRef<Map<string, { key: string; bundle?: TopSubblockBundle; result: SubblockMacroLayoutResult }>>(new Map())
  const macroLayoutsByInst = useMemo(() => {
    const out: Record<string, SubblockMacroLayoutResult> = {}
    if (!plan) return out
    const cache = macroLayoutCacheRef.current
    const activeIds = new Set<string>()
    for (const sb of plan.subblocks) {
      activeIds.add(sb.inst_name)
      const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
      if (!bundle || bundle.macros.length === 0) continue
      const polyKey = sb.polygon ? sb.polygon.map(p => `${p[0]},${p[1]}`).join(';') : ''
      const key = `${sb.mode}|${sb.bound_fp_version_id || ''}|${sb.width}|${sb.height}|${sb.core_margin_um || 0}|${polyKey}`
      const hit = cache.get(sb.inst_name)
      if (hit && hit.key === key && hit.bundle === bundle) {
        out[sb.inst_name] = hit.result
      } else {
        const result = layoutInternalMacrosForSubblock(sb, bundle)
        cache.set(sb.inst_name, { key, bundle, result })
        out[sb.inst_name] = result
      }
    }
    for (const k of cache.keys()) {
      if (!activeIds.has(k)) cache.delete(k)
    }
    return out
  }, [plan, bundlesByFpId])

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
    notify: msg => onNotify?.(msg),
    error: msg => onError?.(msg),
  }

  if (catalogLoading && !plan) {
    return (
      <section className="fp-loading-state" role="status" aria-live="polite">
        <LoaderCircle size={28} className="spin" aria-hidden="true" />
        <h2>TOP Floorplan 워크스페이스를 준비하는 중…</h2>
        <p>프로젝트 하위 블록의 Floorplan DB · Area/Power 면적 · 저장된 TOP 계획을 불러오고 있습니다.</p>
      </section>
    )
  }

  if (!plan) return null

  return (
    <div
      ref={setWorkspaceRefs}
      className={`fp-top-workspace${isFullscreen ? ' is-fullscreen' : ''}${inspectorResizing ? ' is-inspector-resizing' : ''}`}
      style={{ '--fp-inspector-width': `${effectiveInspectorWidth}px` } as CSSProperties}
    >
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
        onNotify={onNotify}
      />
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
          onNotify={onNotify}
        />
      )}
      <TopAiCommandBar
        hostRef={topCommandHostRef}
        workspaceRef={workspaceRef}
        workspaceSize={workspaceSize}
        inspectorWidth={isFullscreen ? 0 : effectiveInspectorWidth}
        authRequest={authRequest}
        demo={demo}
        areaProjectId={areaProjectId}
        canWrite={canWrite}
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
