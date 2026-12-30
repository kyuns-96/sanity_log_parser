import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { CellPackStore } from '../cellPack'
import type { CellNamePackStore, ResolvedCellNameEntry } from '../cellNamePack'
import type { CtsPackStore } from '../ctsPack'
import type { EffectiveMacroBox, FloorplanScene } from '../floorplanApi'
import { extractPtLookupCandidates, resolvePtTimingPaths, type PtTimingPath, type ResolvedPtTimingPath } from '../ptTiming'
import {
  buildStaMacroBundles,
  buildStaSpatialHeatmap,
  classifyStaRootCause,
  type StaHeatmapMetric,
  type StaMacroBundle,
  type StaRootCause,
  type StaSpatialHeatmapResult,
} from '../staFloorplanAnalysis'
import { useFloorplanStaDb, type FloorplanStaScope } from './useFloorplanStaDb'
import { MAX_ZOOM } from './types'
import { useTranslation } from 'react-i18next'

export interface FloorplanStaController {
  matched: boolean
  matchKind: string
  active: boolean
  loading: boolean
  error: string
  versionLabel: string
  selectedSummaryId: string
  availableVersions: { id: string; version_label: string; has_pack?: boolean }[]
  scenarioCount: number
  setupWnsPs: number | null
  holdWnsPs: number | null
  setupNvp: number
  holdNvp: number
  scenario: string
  modeFilter: string
  checkFilter: 'all' | 'setup' | 'hold'
  causeFilter: StaRootCause
  topN: number
  heatmapMetric: StaHeatmapMetric
  showBundles: boolean
  showClockPaths: boolean
  scenarios: string[]
  modes: string[]
  hasEnvelope: boolean
  heatmap: StaSpatialHeatmapResult | null
  bundles: StaMacroBundle[]
  activeBundleId: string
  rootCauseMap: Map<string, { cause: Exclude<StaRootCause, 'all'>; reason: string }>
  causeCounts: Record<StaRootCause, number>
  loadFromDb: (opts?: {
    scenario?: string
    mode?: string
    checkType?: 'all' | 'setup' | 'hold'
    cause?: StaRootCause
    topN?: number
    focusEndpoint?: string
    openPanel?: boolean
  }) => Promise<{ ok: boolean; detail: string; count: number }>
  selectVersion: (tmSummaryId: string) => Promise<void>
  setScenario: (nextSc: string) => void
  setModeFilter: (nextMode: string) => void
  setCheckFilter: (nextCheck: 'all' | 'setup' | 'hold') => void
  setCauseFilter: (nextCause: StaRootCause) => void
  setTopN: (nextTopN: number) => void
  setHeatmapMetric: (next: StaHeatmapMetric) => void
  setShowBundles: (next: boolean) => void
  setShowClockPaths: (next: boolean) => void
  selectBundle: (bundleId: string) => void
  onOpenTimingPage?: () => void
}

export interface UseFloorplanPtTimingPathsParams {
  isOffscreenCapture: boolean
  scene: FloorplanScene
  effectiveMacros: EffectiveMacroBox[]
  cellPackStore: CellPackStore | null
  cellNamePackStore: CellNamePackStore | null
  ctsPackStore: CtsPackStore | null
  staScope?: FloorplanStaScope | null
  authRequest?: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  onOpenTimingPage?: () => void
  dw: number
  dh: number
  baseW: number
  baseH: number
  centerX: number
  centerY: number
  setView: Dispatch<SetStateAction<{ zoom: number; panX: number; panY: number }>>
  setFrontLegend: Dispatch<SetStateAction<'mod' | 'cts' | 'pt'>>
}

export function useFloorplanPtTimingPaths({
  isOffscreenCapture,
  scene,
  effectiveMacros,
  cellPackStore,
  cellNamePackStore,
  ctsPackStore,
  staScope,
  authRequest,
  onOpenTimingPage,
  dw,
  dh,
  baseW,
  baseH,
  centerX,
  centerY,
  setView,
  setFrontLegend,
}: UseFloorplanPtTimingPathsParams) {
  const { t } = useTranslation()
  const [ptPaths, setPtPaths] = useState<PtTimingPath[]>([])
  const [hiddenPtPathIds, setHiddenPtPathIds] = useState<Set<string>>(() => new Set())
  const [selectedPtPathId, setSelectedPtPathId] = useState('')
  const [hoveredPtPathId, setHoveredPtPathId] = useState('')
  const [hoveredPtOnCanvas, setHoveredPtOnCanvas] = useState(false)
  const [ptShowWaypoints, setPtShowWaypoints] = useState(false)
  const [ptPanelOpen, setPtPanelOpen] = useState(false)
  const [ptImportOpen, setPtImportOpen] = useState(false)
  const [expandedPtStagesId, setExpandedPtStagesId] = useState('')
  const [ptExactCellHits, setPtExactCellHits] = useState<Map<string, ResolvedCellNameEntry> | null>(null)
  const [activeBundleId, setActiveBundleId] = useState('')
  const pendingFocusEpRef = useRef<string | null>(null)

  const handleApplyDbPaths = useCallback((incoming: PtTimingPath[], opts?: { focusEndpoint?: string; openPanel?: boolean }) => {
    setPtPaths(incoming.map((p, idx) => ({ ...p, index: idx })))
    setHiddenPtPathIds(new Set())
    setActiveBundleId('')
    if (opts?.focusEndpoint) {
      pendingFocusEpRef.current = opts.focusEndpoint
      const hit = incoming.find(p => p.endpoint === opts.focusEndpoint || p.endpoint.endsWith(`/${opts.focusEndpoint}`))
      if (hit) {
        setSelectedPtPathId(hit.id)
        setExpandedPtStagesId(hit.id)
        setPtShowWaypoints(true)
      } else {
        setSelectedPtPathId('')
      }
    } else {
      setSelectedPtPathId('')
      setExpandedPtStagesId('')
    }
    if (opts?.openPanel ?? true) {
      setPtPanelOpen(true)
      setFrontLegend('pt')
    }
  }, [setFrontLegend])

  const staDb = useFloorplanStaDb({
    isOffscreenCapture,
    staScope,
    authRequest,
    onApplyDbPaths: handleApplyDbPaths,
  })

  // Clear imported PrimeTime paths when switching to a different design block; keep them across
  // PnR steps of the same block so paths re-resolve automatically onto each step's placement.
  useEffect(() => {
    setPtPaths([])
    setHiddenPtPathIds(new Set())
    setSelectedPtPathId('')
    setHoveredPtPathId('')
    setExpandedPtStagesId('')
    setPtPanelOpen(false)
    setPtExactCellHits(null)
    setActiveBundleId('')
  }, [scene.design_name])

  // On-demand browser lookup for exact std-cell / FF / LAT coordinates of imported PrimeTime paths
  useEffect(() => {
    if (isOffscreenCapture || !cellNamePackStore || ptPaths.length === 0) {
      setPtExactCellHits(null)
      return
    }
    const ctrl = new AbortController()
    const candidates = extractPtLookupCandidates(ptPaths)
    void cellNamePackStore
      .lookupExactBatch(candidates, ctrl.signal)
      .then(hits => {
        if (!ctrl.signal.aborted) setPtExactCellHits(hits)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setPtExactCellHits(null)
      })
    return () => ctrl.abort()
  }, [isOffscreenCapture, cellNamePackStore, ptPaths])

  const allResolvedPtPaths = useMemo(
    () => (
      isOffscreenCapture || ptPaths.length === 0
        ? []
        : resolvePtTimingPaths(ptPaths, scene, effectiveMacros, cellPackStore, ctsPackStore, ptExactCellHits)
    ),
    [isOffscreenCapture, ptPaths, scene, effectiveMacros, cellPackStore, ctsPackStore, ptExactCellHits],
  )

  const dieSpanUm = Math.hypot(dw, dh)

  const { rootCauseMap, causeCounts } = useMemo(() => {
    const map = new Map<string, { cause: Exclude<StaRootCause, 'all'>; reason: string }>()
    const counts: Record<StaRootCause, number> = {
      all: allResolvedPtPaths.length,
      detour: 0,
      long_flight: 0,
      logic_depth: 0,
      clock_skew: 0,
      drv_slew: 0,
      cell_dominated: 0,
    }
    for (const rp of allResolvedPtPaths) {
      const cls = classifyStaRootCause(rp, dieSpanUm)
      map.set(rp.path.id, cls)
      counts[cls.cause] += 1
    }
    return { rootCauseMap: map, causeCounts: counts }
  }, [allResolvedPtPaths, dieSpanUm, t])

  const staHeatmap = useMemo(
    () => (
      staDb.staHeatmapMetric === 'off' || isOffscreenCapture
        ? null
        : buildStaSpatialHeatmap(allResolvedPtPaths, scene.die_bbox, staDb.staHeatmapMetric)
    ),
    [staDb.staHeatmapMetric, isOffscreenCapture, allResolvedPtPaths, scene.die_bbox],
  )

  const staBundles = useMemo(
    () => (
      !staDb.staShowBundles || isOffscreenCapture
        ? []
        : buildStaMacroBundles(allResolvedPtPaths, 20)
    ),
    [staDb.staShowBundles, isOffscreenCapture, allResolvedPtPaths],
  )

  const activeBundlePathIds = useMemo(() => {
    if (!activeBundleId) return null
    const found = staBundles.find(b => b.id === activeBundleId)
    return found ? new Set(found.pathIds) : null
  }, [activeBundleId, staBundles])

  const resolvedPtPaths = useMemo(() => {
    let list = allResolvedPtPaths
    if (staDb.staCauseFilter !== 'all') {
      list = list.filter(rp => rootCauseMap.get(rp.path.id)?.cause === staDb.staCauseFilter)
    }
    if (activeBundlePathIds) {
      list = list.filter(rp => activeBundlePathIds.has(rp.path.id))
    }
    if (staDb.staActive && list.length > staDb.staTopN) {
      list = list.slice(0, staDb.staTopN)
    }
    return list
  }, [allResolvedPtPaths, staDb.staCauseFilter, rootCauseMap, activeBundlePathIds, staDb.staActive, staDb.staTopN])

  const visiblePtPaths = useMemo(
    () => resolvedPtPaths.filter(rp => rp.resolved && !hiddenPtPathIds.has(rp.path.id)),
    [resolvedPtPaths, hiddenPtPathIds],
  )
  const ptResolvedCount = useMemo(
    () => resolvedPtPaths.filter(rp => rp.resolved).length,
    [resolvedPtPaths],
  )
  const ptViolatedCount = useMemo(
    () => resolvedPtPaths.filter(rp => rp.path.status === 'VIOLATED').length,
    [resolvedPtPaths],
  )

  function handleApplyPtPaths(incoming: PtTimingPath[], mode: 'replace' | 'append') {
    if (!incoming.length) return
    if (mode === 'replace') staDb.deactivateStaDb()
    setActiveBundleId('')
    setPtPaths(prev => {
      if (mode === 'append' && prev.length > 0) {
        const merged = [...prev, ...incoming]
        return merged.map((p, idx) => ({ ...p, index: idx }))
      }
      return incoming.map((p, idx) => ({ ...p, index: idx }))
    })
    if (mode === 'replace') {
      setHiddenPtPathIds(new Set())
      setSelectedPtPathId('')
      setExpandedPtStagesId('')
    }
    setPtPanelOpen(true)
    setFrontLegend('pt')
  }

  function clearAllPtPaths() {
    staDb.deactivateStaDb()
    setPtPaths([])
    setHiddenPtPathIds(new Set())
    setSelectedPtPathId('')
    setHoveredPtPathId('')
    setExpandedPtStagesId('')
    setActiveBundleId('')
    setPtPanelOpen(false)
  }

  function removePtPath(id: string) {
    setPtPaths(prev => prev.filter(p => p.id !== id).map((p, idx) => ({ ...p, index: idx })))
    setHiddenPtPathIds(prev => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    if (selectedPtPathId === id) setSelectedPtPathId('')
    if (hoveredPtPathId === id) setHoveredPtPathId('')
    if (expandedPtStagesId === id) setExpandedPtStagesId('')
  }

  function togglePtPathVisibility(id: string) {
    setHiddenPtPathIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const fitPtPaths = useCallback((targets: ResolvedPtTimingPath[]) => {
    const xs: number[] = []
    const ys: number[] = []
    for (const rp of targets) {
      if (!rp.resolved || rp.start.x === null || rp.start.y === null || rp.end.x === null || rp.end.y === null) continue
      if (ptShowWaypoints && rp.waypoints.length >= 2) {
        for (const wp of rp.waypoints) {
          xs.push(wp.x)
          ys.push(wp.y)
        }
      } else {
        xs.push(rp.start.x, rp.end.x)
        ys.push(rp.start.y, rp.end.y)
      }
      if (staDb.staShowClockPaths) {
        for (const wp of rp.launchClockWaypoints) { xs.push(wp.x); ys.push(wp.y) }
        for (const wp of rp.captureClockWaypoints) { xs.push(wp.x); ys.push(wp.y) }
      }
    }
    if (!xs.length) return
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    const spanX = Math.max(maxX - minX, Math.min(dw, dh) * 0.08)
    const spanY = Math.max(maxY - minY, Math.min(dw, dh) * 0.08)
    const padX = Math.max(24, spanX * 0.3)
    const padY = Math.max(24, spanY * 0.3)
    const targetW = spanX + padX * 2
    const targetH = spanY + padY * 2
    const nextZoom = Math.min(Math.min(MAX_ZOOM, 12), Math.max(1, Math.min(baseW / targetW, baseH / targetH)))
    const midX = (minX + maxX) * 0.5
    const midY = (minY + maxY) * 0.5
    setView({
      zoom: Number(nextZoom.toFixed(4)),
      panX: midX - centerX,
      panY: -midY - centerY,
    })
  }, [ptShowWaypoints, staDb.staShowClockPaths, dw, dh, baseW, baseH, centerX, centerY, setView])

  // Auto-focus resolved deep-linked endpoint once coordinates resolve
  useEffect(() => {
    const targetEp = pendingFocusEpRef.current
    if (!targetEp || !resolvedPtPaths.length) return
    const hit = resolvedPtPaths.find(
      rp => rp.resolved && (rp.path.endpoint === targetEp || rp.path.endpoint.endsWith(`/${targetEp}`)),
    )
    if (hit) {
      pendingFocusEpRef.current = null
      setSelectedPtPathId(hit.path.id)
      setExpandedPtStagesId(hit.path.id)
      fitPtPaths([hit])
    }
  }, [resolvedPtPaths, fitPtPaths])

  function focusPtCoord(xUm: number, yUm: number) {
    setView(prev => ({
      zoom: Math.max(prev.zoom, 2.2),
      panX: xUm - centerX,
      panY: -yUm - centerY,
    }))
  }

  const selectBundle = useCallback((bundleId: string) => {
    setActiveBundleId(prev => (prev === bundleId ? '' : bundleId))
  }, [])

  const staCtrl: FloorplanStaController = useMemo(() => ({
    matched: Boolean(staDb.staMatch?.matched && staDb.staDetail?.timing_pack),
    matchKind: staDb.staMatch?.match_kind || 'none',
    active: staDb.staActive,
    loading: staDb.staLoading,
    error: staDb.staError,
    versionLabel: staDb.staDetail?.version_label || '',
    selectedSummaryId: staDb.staDetail?.id || '',
    availableVersions: (staDb.staMatch?.available_versions || []).map(v => ({
      id: v.id,
      version_label: v.version_label,
      has_pack: v.has_pack,
    })),
    scenarioCount: staDb.staDetail?.kpi?.scenario_count ?? staDb.staScenarios.length,
    setupWnsPs: staDb.staDetail?.kpi?.setup_wns_ps ?? null,
    holdWnsPs: staDb.staDetail?.kpi?.hold_wns_ps ?? null,
    setupNvp: staDb.staDetail?.kpi?.setup_nvp ?? 0,
    holdNvp: staDb.staDetail?.kpi?.hold_nvp ?? 0,
    scenario: staDb.staScenario,
    modeFilter: staDb.staModeFilter,
    checkFilter: staDb.staCheckFilter,
    causeFilter: staDb.staCauseFilter,
    topN: staDb.staTopN,
    heatmapMetric: staDb.staHeatmapMetric,
    showBundles: staDb.staShowBundles,
    showClockPaths: staDb.staShowClockPaths,
    scenarios: staDb.staScenarios,
    modes: staDb.staModes,
    hasEnvelope: staDb.hasStaEnvelope,
    heatmap: staHeatmap,
    bundles: staBundles,
    activeBundleId,
    rootCauseMap,
    causeCounts,
    loadFromDb: staDb.loadStaFromDb,
    selectVersion: staDb.selectStaVersion,
    setScenario: staDb.changeStaScenario,
    setModeFilter: staDb.changeStaMode,
    setCheckFilter: staDb.changeStaCheck,
    setCauseFilter: staDb.setStaCauseFilter,
    setTopN: staDb.changeStaTopN,
    setHeatmapMetric: staDb.setStaHeatmapMetric,
    setShowBundles: staDb.setStaShowBundles,
    setShowClockPaths: staDb.setStaShowClockPaths,
    selectBundle,
    onOpenTimingPage,
  }), [
    staDb,
    staHeatmap,
    staBundles,
    activeBundleId,
    rootCauseMap,
    causeCounts,
    selectBundle,
    onOpenTimingPage,
  ])

  return {
    ptPaths,
    hiddenPtPathIds,
    selectedPtPathId,
    setSelectedPtPathId,
    hoveredPtPathId,
    setHoveredPtPathId,
    hoveredPtOnCanvas,
    setHoveredPtOnCanvas,
    ptShowWaypoints,
    setPtShowWaypoints,
    ptPanelOpen,
    setPtPanelOpen,
    ptImportOpen,
    setPtImportOpen,
    expandedPtStagesId,
    setExpandedPtStagesId,
    resolvedPtPaths,
    visiblePtPaths,
    ptResolvedCount,
    ptViolatedCount,
    staCtrl,
    handleApplyPtPaths,
    clearAllPtPaths,
    removePtPath,
    togglePtPathVisibility,
    fitPtPaths,
    focusPtCoord,
  }
}
