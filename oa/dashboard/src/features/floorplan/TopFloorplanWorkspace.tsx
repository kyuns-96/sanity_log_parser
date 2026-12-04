import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import type { ResponseFormat } from '@/lib/fetchJson'
import type { AtlasCatalog } from '@/features/atlas/atlasContext'
import { floorplanRequest, type FloorplanScene } from './floorplanApi'
import { TopFloorplanCanvas } from './TopFloorplanCanvas'
import { TopFloorplanInspector, type TopInspectorTab } from './TopFloorplanInspector'
import { TopAiCommandBar } from './TopAiCommandBar'
import type { TopCommandHost } from './topCommandEngine'
import {
  autoMatchSubblockBuses,
  buildBlankTopPlan,
  buildTopPlanFromScene,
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
  const [plan, setPlan] = useState<TopFloorplanPlan | null>(null)
  const [historyPast, setHistoryPast] = useState<TopFloorplanPlan[]>([])
  const [historyFuture, setHistoryFuture] = useState<TopFloorplanPlan[]>([])
  const [isDirty, setIsDirty] = useState(false)
  const [savingPlan, setSavingPlan] = useState(false)

  const [bundlesByFpId, setBundlesByFpId] = useState<Record<string, TopSubblockBundle>>({})
  const [loadingBundleFpId, setLoadingBundleFpId] = useState('')
  const bundlesRef = useRef(bundlesByFpId)
  bundlesRef.current = bundlesByFpId

  const [selectedInst, setSelectedInst] = useState('')
  const [selectedBusId, setSelectedBusId] = useState('')
  const [hoveredBusId, setHoveredBusId] = useState('')
  const [focusConnectedOnly, setFocusConnectedOnly] = useState(true)
  const [protocolFilter, setProtocolFilter] = useState<TopBusProtocol | 'ALL'>('ALL')
  const [inspectorTab, setInspectorTab] = useState<TopInspectorTab>('subblocks')
  const [focusTarget, setFocusTarget] = useState<{ x: number; y: number; seq: number } | null>(null)

  const initializedKeyRef = useRef('')
  const workspaceRef = useRef<HTMLDivElement | null>(null)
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
      setLoadingBundleFpId(fpVersionId)
      try {
        const qs = processName ? `?process=${encodeURIComponent(processName)}` : ''
        const data = await floorplanRequest<TopSubblockBundle>(
          authRequest,
          demo,
          catalog,
          `/versions/${encodeURIComponent(fpVersionId)}/top-subblock-bundle${qs}`,
        )
        setBundlesByFpId(prev => ({ ...prev, [fpVersionId]: data }))
        return data
      } finally {
        setLoadingBundleFpId(prev => (prev === fpVersionId ? '' : prev))
      }
    },
    [authRequest, demo, catalog, processName],
  )

  const loadTopCatalog = useCallback(
    async (signal?: AbortSignal): Promise<TopCatalogData | null> => {
      if (!areaProjectId && !demo) return null
      setCatalogLoading(true)
      try {
        const qs = processName ? `?process=${encodeURIComponent(processName)}` : ''
        const pid = areaProjectId || 'demo-proj'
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
        if (!signal?.aborted) onError?.(err instanceof Error ? err.message : 'TOP 카탈로그 조회 실패')
        return null
      } finally {
        if (!signal?.aborted) setCatalogLoading(false)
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
    if (catalogLoading) return
    const initKey = `${areaProjectId}::${baseFpVersionId || 'blank'}::${initialBlankSpec ? `${initialBlankSpec.dieW}x${initialBlankSpec.dieH}` : ''}`
    if (initializedKeyRef.current === initKey && plan) return
    initializedKeyRef.current = initKey

    let initial: TopFloorplanPlan
    if (initialBlankSpec && !baseScene) {
      initial = buildBlankTopPlan(projectName, initialBlankSpec.dieW, initialBlankSpec.dieH, topCatalog, initialBlankSpec.populate)
    } else if (baseFpVersionId && topCatalog?.top_plans.length) {
      const savedForBase = topCatalog.top_plans.find(tp => tp.base_fp_version_id === baseFpVersionId)
      initial = savedForBase
        ? { ...savedForBase }
        : baseScene
          ? buildTopPlanFromScene(baseScene, baseFpVersionId, topCatalog)
          : buildBlankTopPlan(projectName, 3000, 2400, topCatalog, true)
    } else if (!baseScene && topCatalog?.top_plans.length) {
      initial = { ...topCatalog.top_plans[0] }
    } else if (baseScene) {
      initial = buildTopPlanFromScene(baseScene, baseFpVersionId, topCatalog)
    } else {
      initial = buildBlankTopPlan(projectName, 3000, 2400, topCatalog, true)
    }

    setPlan(initial)
    setHistoryPast([])
    setHistoryFuture([])
    setIsDirty(false)
    setSelectedInst(initial.subblocks[0]?.inst_name || '')
    setSelectedBusId('')

    // Preload any bound real DB bundles present in the plan
    for (const sb of initial.subblocks) {
      if (sb.mode === 'real_db' && sb.bound_fp_version_id && !bundlesRef.current[sb.bound_fp_version_id]) {
        void fetchSubblockBundle(sb.bound_fp_version_id).catch(() => undefined)
      }
    }
  }, [catalogLoading, areaProjectId, baseFpVersionId, baseScene, topCatalog, projectName, initialBlankSpec, plan, fetchSubblockBundle])

  const previewPlanChange = useCallback((next: TopFloorplanPlan) => {
    setPlan(next)
  }, [])

  const commitPlanChange = useCallback((next: TopFloorplanPlan) => {
    setPlan(prev => {
      if (prev && prev !== next) {
        setHistoryPast(h => [...h.slice(-(MAX_HISTORY - 1)), prev])
        setHistoryFuture([])
      }
      return next
    })
    setIsDirty(true)
  }, [])

  const handleUndo = useCallback(() => {
    setHistoryPast(past => {
      if (past.length === 0 || !plan) return past
      const previous = past[past.length - 1]
      setHistoryFuture(fut => [plan, ...fut.slice(0, MAX_HISTORY - 1)])
      setPlan(previous)
      setIsDirty(true)
      return past.slice(0, -1)
    })
  }, [plan])

  const handleRedo = useCallback(() => {
    setHistoryFuture(fut => {
      if (fut.length === 0 || !plan) return fut
      const next = fut[0]
      setHistoryPast(past => [...past.slice(-(MAX_HISTORY - 1)), plan])
      setPlan(next)
      setIsDirty(true)
      return fut.slice(1)
    })
  }, [plan])

  const handleSwapSubblockToRealDb = useCallback(
    async (instName: string, blockId: string, blockName: string, fpVersionId: string) => {
      if (!plan) return
      try {
        const bundle = await fetchSubblockBundle(fpVersionId)
        const origW = Math.max(40, Math.round((bundle.die_bbox[2] - bundle.die_bbox[0]) * 10) / 10)
        const origH = Math.max(40, Math.round((bundle.die_bbox[3] - bundle.die_bbox[1]) * 10) / 10)
        const shiftedPoly: [number, number][] | null = bundle.die_polygon && bundle.die_polygon.length >= 3
          ? bundle.die_polygon.map(([px, py]) => [
              Math.round((px - bundle.die_bbox[0]) * 100) / 100,
              Math.round((py - bundle.die_bbox[1]) * 100) / 100,
            ])
          : null
        const stdArea = Number(bundle.stats?.std_cell_area_um2 || bundle.area_summary?.logic_area || 0)
        const macArea = Number(bundle.stats?.macro_area_um2 || bundle.area_summary?.sram_area || 0)
        const areaSource: 'fp_db' | 'area_db' | 'manual' = bundle.stats?.std_cell_area_um2
          ? 'fp_db'
          : bundle.area_summary?.logic_area
            ? 'area_db'
            : 'manual'

        const nextSubblocks = plan.subblocks.map(sb => {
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
            polygon: shiftedPoly,
            est_std_area_um2: stdArea > 0 ? stdArea : sb.est_std_area_um2,
            est_macro_area_um2: macArea > 0 ? macArea : sb.est_macro_area_um2,
            area_source: areaSource,
          }
        })
        commitPlanChange({ ...plan, subblocks: nextSubblocks })
        onNotify?.(`${instName}을(를) 실제 DB [${blockName} · ${bundle.fp_ver}]로 교체했습니다 (내부 매크로 ${bundle.macros.length}개 · 포트 ${bundle.pins.length}개).`)
      } catch (err) {
        onError?.(err instanceof Error ? err.message : '실제 Sub-block DB 로드 실패')
      }
    },
    [plan, fetchSubblockBundle, commitPlanChange, onNotify, onError],
  )

  const handleSwitchSubblockToBlackbox = useCallback(
    (instName: string) => {
      if (!plan) return
      const nextSubblocks = plan.subblocks.map(sb => {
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
      commitPlanChange({ ...plan, subblocks: nextSubblocks })
    },
    [plan, commitPlanChange],
  )

  const handleAutoMatchBuses = useCallback(() => {
    if (!plan) return
    const matched = autoMatchSubblockBuses(plan, bundlesByFpId)
    if (matched.length === 0) {
      onNotify?.('자동 매칭할 공통 포트명을 찾지 못했습니다. 실제 DB를 갈아끼우거나 Black-box 포트를 추가하세요.')
      return
    }
    // Keep non-auto_match links (def_net, manual, csv) and replace/merge auto_match links avoiding duplicates
    const kept = plan.bus_links.filter(l => l.source !== 'auto_match')
    const existingKeys = new Set(
      kept.map(l => {
        const [a, b] = l.src_inst <= l.dst_inst ? [l.src_inst, l.dst_inst] : [l.dst_inst, l.src_inst]
        return `${a}::${b}::${l.bus_name.toLowerCase()}`
      }),
    )
    const fresh = matched.filter(m => {
      const [a, b] = m.src_inst <= m.dst_inst ? [m.src_inst, m.dst_inst] : [m.dst_inst, m.src_inst]
      return !existingKeys.has(`${a}::${b}::${m.bus_name.toLowerCase()}`)
    })
    commitPlanChange({ ...plan, bus_links: [...fresh, ...kept] })
    onNotify?.(`포트명 자동 매칭 완료: 신규 ${fresh.length}개 버스 연결을 추가했습니다 (총 ${fresh.length + kept.length}개).`)
  }, [plan, bundlesByFpId, commitPlanChange, onNotify])

  const handleSavePlan = useCallback(async (override?: { title?: string; note?: string }) => {
    if (!plan) return
    setSavingPlan(true)
    try {
      const pid = areaProjectId || 'demo-proj'
      const body = {
        plan_id: plan.id || null,
        base_fp_version_id: plan.base_fp_version_id || null,
        title: (override?.title ?? plan.title).trim() || `${projectName || 'SOC_TOP'} TOP Plan`,
        note: override?.note ?? plan.note ?? '',
        die_width_um: plan.die_width_um,
        die_height_um: plan.die_height_um,
        die_polygon: plan.die_polygon || null,
        target_util_pct: plan.target_util_pct,
        subblocks: plan.subblocks,
        bus_links: plan.bus_links,
        top_pins: plan.top_pins,
      }
      const saved = await floorplanRequest<TopFloorplanPlan>(
        authRequest,
        demo,
        catalog,
        `/projects/${encodeURIComponent(pid)}/top-plans`,
        body,
      )
      setPlan(saved)
      setIsDirty(false)
      await loadTopCatalog()
      onNotify?.(`TOP Floorplan 계획 "${saved.title}"을(를) 저장했습니다.`)
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'TOP 계획 저장 실패')
    } finally {
      setSavingPlan(false)
    }
  }, [plan, areaProjectId, projectName, authRequest, demo, catalog, loadTopCatalog, onNotify, onError])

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
        const nextPlan = updatedCat?.top_plans[0]
          || (baseScene ? buildTopPlanFromScene(baseScene, baseFpVersionId, updatedCat) : buildBlankTopPlan(projectName, 3000, 2400, updatedCat, true))
        setPlan(nextPlan)
        setIsDirty(false)
        onNotify?.('저장된 TOP 계획을 삭제했습니다.')
      } catch (err) {
        onError?.(err instanceof Error ? err.message : 'TOP 계획 삭제 실패')
      }
    },
    [authRequest, demo, catalog, loadTopCatalog, baseScene, baseFpVersionId, projectName, onNotify, onError],
  )

  const handleSelectSavedPlan = useCallback(
    (planId: string) => {
      const found = topCatalog?.top_plans.find(tp => tp.id === planId)
      if (!found) return
      setPlan({ ...found })
      setHistoryPast([])
      setHistoryFuture([])
      setIsDirty(false)
      setSelectedInst(found.subblocks[0]?.inst_name || '')
      setSelectedBusId('')
      for (const sb of found.subblocks) {
        if (sb.mode === 'real_db' && sb.bound_fp_version_id && !bundlesRef.current[sb.bound_fp_version_id]) {
          void fetchSubblockBundle(sb.bound_fp_version_id).catch(() => undefined)
        }
      }
    },
    [topCatalog, fetchSubblockBundle],
  )

  const handleCreateBlankPlan = useCallback(
    (dieW: number, dieH: number, populate: boolean) => {
      const next = buildBlankTopPlan(projectName, dieW, dieH, topCatalog, populate)
      commitPlanChange(next)
      setSelectedInst(next.subblocks[0]?.inst_name || '')
      setSelectedBusId('')
      onNotify?.(`새 백지 TOP What-if (${dieW}×${dieH} µm) 계획을 생성했습니다.`)
    },
    [projectName, topCatalog, commitPlanChange, onNotify],
  )

  const handleResetFromBaseDef = useCallback(() => {
    if (!baseScene) return
    const fresh = buildTopPlanFromScene(baseScene, baseFpVersionId, topCatalog)
    commitPlanChange(fresh)
    setSelectedInst(fresh.subblocks[0]?.inst_name || '')
    setSelectedBusId('')
    onNotify?.('현재 TOP DEF 기준으로 레이아웃과 버스 연결을 초기화했습니다.')
  }, [baseScene, baseFpVersionId, topCatalog, commitPlanChange, onNotify])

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
    getPlan: () => plan,
    getCatalog: () => topCatalog,
    getBundlesByFpId: () => bundlesByFpId,
    getMacroLayoutsByInst: () => macroLayoutsByInst,
    getResolvedBuses: () => resolvedBuses,
    getUiState: () => ({
      selectedInst,
      selectedBusId,
      protocolFilter,
      focusConnectedOnly,
      inspectorTab,
      isDirty,
      canUndo: historyPast.length > 0,
      canRedo: historyFuture.length > 0,
      canWrite,
      hasBaseDef: Boolean(baseScene),
      projectName,
      areaProjectId,
    }),
    setSelectedInst,
    setFocusPoint: (x, y) => setFocusTarget({ x, y, seq: Date.now() }),
    setProtocolFilter,
    setFocusConnectedOnly,
    setInspectorTab,
    commitPlanChange,
    undo: handleUndo,
    redo: handleRedo,
    swapSubblockToRealDb: handleSwapSubblockToRealDb,
    switchSubblockToBlackbox: handleSwitchSubblockToBlackbox,
    autoMatchBuses: handleAutoMatchBuses,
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
    <div ref={workspaceRef} className="fp-top-workspace">
      <TopFloorplanCanvas
        plan={plan}
        bundlesByFpId={bundlesByFpId}
        macroLayoutsByInst={macroLayoutsByInst}
        resolvedBuses={resolvedBuses}
        selectedInst={selectedInst}
        onSelectInst={setSelectedInst}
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
        onPreviewPlanChange={previewPlanChange}
        onCommitPlanChange={commitPlanChange}
        canUndo={historyPast.length > 0}
        canRedo={historyFuture.length > 0}
        onUndo={handleUndo}
        onRedo={handleRedo}
        focusTarget={focusTarget}
        onNotify={onNotify}
      />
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
        onAutoMatchBuses={handleAutoMatchBuses}
        onSavePlan={() => handleSavePlan()}
        onDeletePlan={handleDeletePlan}
        onSelectSavedPlan={handleSelectSavedPlan}
        onCreateBlankPlan={handleCreateBlankPlan}
        onResetFromBaseDef={baseScene ? handleResetFromBaseDef : undefined}
        hasBaseDef={Boolean(baseScene)}
        savingPlan={savingPlan}
        isDirty={isDirty}
        canWrite={canWrite}
        onFocusPoint={(x, y) => setFocusTarget({ x, y, seq: Date.now() })}
        onNotify={onNotify}
      />
      <TopAiCommandBar
        hostRef={topCommandHostRef}
        workspaceRef={workspaceRef}
        workspaceSize={workspaceSize}
        authRequest={authRequest}
        demo={demo}
        areaProjectId={areaProjectId}
        canUndo={historyPast.length > 0}
        canRedo={historyFuture.length > 0}
        onUndo={handleUndo}
        onRedo={handleRedo}
        selectedInst={selectedInst}
        subblockCount={plan.subblocks.length}
      />
    </div>
  )
}
