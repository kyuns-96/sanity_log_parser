import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { extractErrorMessage } from '@/lib/apiErrors'
import { round1 } from '@/lib/math'
import type { CanvasTool } from '../FloorplanCanvas'
import type { CtsPanelTab } from '../CtsAnalyzerDock'
import type { DensityMapMode } from '../densityMap'
import {
  getStageSpec,
  groupVersionsByCatalog,
  pickDefaultVersion,
  type PorVersionRef,
  pickLatestStageVersion,
  resolveVersionStage,
  type CatalogVersionGroup,
  type CatalogVersionRowLike,
  type DesignStep,
} from '../designSteps'
import type { ModuleLayer } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import type { CellKindFilter, CellNamePackStore, ResolvedCellNameEntry } from '../cellNamePack'
import type { PinPackStore } from '../pinPack'
import { DEFAULT_PMK_VIEW_STATE, type PmkPackStore, type PmkViewState } from '../pmkPack'
import type { RoutingPackStore } from '../routingPack'
import { DEFAULT_CTS_VIEW_STATE, type CtsPackStore, type CtsViewState } from '../ctsPack'
import { DEFAULT_SCAN_VIEW_STATE, type ScanPackStore, type ScanPanelTab, type ScanViewState } from '../scanPack'
import {
  extractSceneCellComposition,
  fetchVersionCellComposition,
  floorplanRequest,
  type ColorBy,
  type FloorplanCellCompositionData,
  type FloorplanVersionDetail,
  type FloorplanVersionSummary,
  type FloorplanWorkspaceData,
} from '../floorplanApi'
import {
  useCompareCellPackLoader,
  useCoreFloorplanPackLoaders,
  type AuthRequestFn,
} from './useFloorplanPackLoaders'
import type { CompareKpiDelta } from './FloorplanTopbar'
import i18n from '@/lib/i18n'
import { useTranslation } from 'react-i18next'

export function pickPreferredFpId<T extends CatalogVersionRowLike>(
  groups: CatalogVersionGroup<T>[],
  preferredStep?: DesignStep | null,
): string {
  const grp = groups[0]
  if (!grp) return ''
  if (preferredStep && grp.stepsByKey[preferredStep]) return grp.stepsByKey[preferredStep]!.id
  const chosen = pickLatestStageVersion(grp.items)
  return chosen?.id || ''
}

export function matchVersionByPreferredStep(
  versions: readonly FloorplanVersionSummary[],
  rawStep: string,
): FloorplanVersionSummary | undefined {
  const pStep = rawStep.trim().toLowerCase()
  if (!pStep) return undefined
  const norm = pStep.replace(/번$/, '').replace(/\s+/g, '')
  const ecoMatch = norm.match(/eco[_-]?0*(\d+)/)
  const targetEcoNum = ecoMatch ? Number(ecoMatch[1]) : null
  return versions.find(v => {
    const st = (resolveVersionStage(v) || v.design_stage || v.step || '').toLowerCase()
    const ver = (v.fp_ver || '').toLowerCase()
    const eco = (v.eco_num || v.linked_eco_num || '').toLowerCase()
    if (targetEcoNum !== null) {
      const re = new RegExp(`(?:^|[^0-9])eco[_-]?0*${targetEcoNum}(?:$|[^0-9])`, 'i')
      const ecoDigits = eco.replace(/^eco[_-]?/i, '').replace(/^0+/, '') || (eco === '0' ? '0' : '')
      return re.test(st) || re.test(ver) || ecoDigits === String(targetEcoNum)
    }
    return st === norm || ver === norm || eco === norm || st.includes(norm) || ver.includes(norm)
  })
}

export interface FloorplanVersionSessionCallbacks {
  onBeforeDetailFetch?: () => void
  onResetVersionWorkingState?: (detail: FloorplanVersionDetail) => void
  onResetCtsUi?: () => void
}

export interface UseFloorplanVersionSessionParams {
  authRequest: AuthRequestFn
  areaProjectId: string
  projectId?: string
  projectName?: string
  processName?: string | null
  selectedBlockId: string
  selectedBlockName?: string
  isTopBlock: boolean
  initialFpId?: string
  initialPreferredStep?: string
  initialScopeVersionRef?: MutableRefObject<string>
  initialUrlStepRef?: MutableRefObject<DesignStep | null>
  porVersion?: PorVersionRef | null
  skipWorkspaceFetch?: boolean
  skipDetailFetch?: boolean
  skipDetailForFpId?: string | null
  skipPackLoaders?: boolean
  clearDetailOnEmptyFpId?: boolean
  extraRoutingNeed?: boolean
  callbacks?: FloorplanVersionSessionCallbacks
}

export function useFloorplanVersionSession({
  authRequest,
  areaProjectId,
  projectId,
  projectName,
  processName,
  selectedBlockId,
  selectedBlockName,
  isTopBlock,
  initialFpId = '',
  initialPreferredStep = '',
  initialScopeVersionRef,
  initialUrlStepRef,
  porVersion = null,
  skipWorkspaceFetch = false,
  skipDetailFetch = false,
  skipDetailForFpId = null,
  skipPackLoaders = false,
  clearDetailOnEmptyFpId = false,
  extraRoutingNeed = false,
  callbacks,
}: UseFloorplanVersionSessionParams) {
  const { t } = useTranslation()
  const [workspace, setWorkspace] = useState<FloorplanWorkspaceData | null>(null)
  const [selectedFpId, setSelectedFpId] = useState(initialFpId)
  const [compareFpId, setCompareFpId] = useState('')
  const [densityDeltaOn, setDensityDeltaOn] = useState(false)
  const [activeDensityMap, setActiveDensityMap] = useState<DensityMapMode>('off')
  const [compareCellPackStore, setCompareCellPackStore] = useState<CellPackStore | null>(null)
  const [selectedUploadId, setSelectedUploadId] = useState('')
  const [detail, setDetail] = useState<FloorplanVersionDetail | null>(null)
  const [cellComposition, setCellComposition] = useState<FloorplanCellCompositionData | null>(null)

  // Pack stores & loading flags
  const [cellPackStore, setCellPackStore] = useState<CellPackStore | null>(null)
  const [cellPackLoading, setCellPackLoading] = useState(false)
  const [cellPackStreaming, setCellPackStreaming] = useState(false)
  const [cellNamePackStore, setCellNamePackStore] = useState<CellNamePackStore | null>(null)
  const [pinPackStore, setPinPackStore] = useState<PinPackStore | null>(null)
  const [pmkPackStore, setPmkPackStore] = useState<PmkPackStore | null>(null)
  const [pmkPackLoading, setPmkPackLoading] = useState(false)
  const [pmkPackRequested, setPmkPackRequested] = useState(false)
  const [pmkView, setPmkView] = useState<PmkViewState>(() => ({ ...DEFAULT_PMK_VIEW_STATE }))
  const [cellKindFilter, setCellKindFilter] = useState<CellKindFilter>('all')
  const [highlightedCell, setHighlightedCell] = useState<ResolvedCellNameEntry | null>(null)
  const [ctsPackStore, setCtsPackStore] = useState<CtsPackStore | null>(null)
  const [ctsPackLoading, setCtsPackLoading] = useState(false)
  const [ctsView, setCtsView] = useState<CtsViewState>(() => ({ ...DEFAULT_CTS_VIEW_STATE }))
  const [ctsPanelTab, setCtsPanelTab] = useState<CtsPanelTab>('overview')
  const [ctsHoveredNodeId, setCtsHoveredNodeId] = useState<number | null>(null)
  const [ctsHoveredSinkIdx, setCtsHoveredSinkIdx] = useState<number | null>(null)
  const [scanPackStore, setScanPackStore] = useState<ScanPackStore | null>(null)
  const [scanPackLoading, setScanPackLoading] = useState(false)
  const [scanView, setScanView] = useState<ScanViewState>(() => ({ ...DEFAULT_SCAN_VIEW_STATE }))
  const [scanPanelTab, setScanPanelTab] = useState<ScanPanelTab>('occ')
  const [routingPackStore, setRoutingPackStore] = useState<RoutingPackStore | null>(null)
  const [routingPackRequested, setRoutingPackRequested] = useState(false)

  // Session fetch & selection states
  const [workspaceLoading, setWorkspaceLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState('')
  const [detailLoadSeq, setDetailLoadSeq] = useState(0)

  const [tool, setTool] = useState<CanvasTool>('inspect')
  const [selectedInst, setSelectedInst] = useState('')
  const [selectedModule, setSelectedModule] = useState('')
  const [selectedModules, setSelectedModules] = useState<string[]>([])
  const [moduleLayers, setModuleLayers] = useState<ModuleLayer[]>([])
  const [selectedSet, setSelectedSet] = useState<Set<string>>(() => new Set())
  const [colorBy, setColorBy] = useState<ColorBy>('kind')
  const [selectedBistGroup, setSelectedBistGroup] = useState('')
  const [vtSplitLlp, setVtSplitLlp] = useState(false)

  const pendingFpIdRef = useRef(initialFpId)
  const pendingStepRef = useRef(initialPreferredStep)
  const wsReqSeqRef = useRef(0)
  const detailReqSeqRef = useRef(0)
  const loadedFpIdRef = useRef('')
  const autoUploadIdRef = useRef('')
  const callbacksRef = useRef<FloorplanVersionSessionCallbacks | undefined>(callbacks)
  callbacksRef.current = callbacks

  // Read at load time: reassigning the PoR must not swap the version already on screen.
  const porVersionRef = useRef(porVersion)
  porVersionRef.current = porVersion

  const loadWorkspace = useCallback(async (signal?: AbortSignal) => {
    if (!areaProjectId || !selectedBlockId) {
      wsReqSeqRef.current += 1
      setWorkspace(null)
      setDetail(null)
      setSelectedFpId('')
      setCompareFpId('')
      setWorkspaceLoading(false)
      return
    }
    const reqSeq = ++wsReqSeqRef.current
    setWorkspaceLoading(true)
    setError('')
    try {
      const qs = `?block_id=${encodeURIComponent(selectedBlockId)}`
      const ws = await floorplanRequest<FloorplanWorkspaceData>(
        authRequest,
        `/projects/${encodeURIComponent(areaProjectId)}/workspace${qs}`,
        undefined,
        signal,
      )
      if (signal?.aborted || wsReqSeqRef.current !== reqSeq) return
      setWorkspace(ws)
      if (ws.versions.length > 0) {
        setSelectedFpId(prev => {
          const pending = pendingFpIdRef.current
          if (pending && ws.versions.some(v => v.id === pending)) {
            pendingFpIdRef.current = ''
            pendingStepRef.current = ''
            return pending
          }
          if (pendingStepRef.current.trim()) {
            const hit = matchVersionByPreferredStep(ws.versions, pendingStepRef.current)
            pendingFpIdRef.current = ''
            pendingStepRef.current = ''
            if (hit) return hit.id
          }
          pendingFpIdRef.current = ''
          if (ws.versions.some(v => v.id === prev)) return prev
          const groups = groupVersionsByCatalog(ws.versions)
          const wantedVer = initialScopeVersionRef?.current || ''
          const wantedStep = initialUrlStepRef?.current || null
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
          const fallback = pickDefaultVersion(ws.versions, porVersionRef.current)
          const wantedGroup = wantedVer
            ? groups.find(g => g.items.some(v => v.native_version_id === wantedVer || v.area_version_id === wantedVer))
            : undefined
          const targetGroup = wantedGroup || groups.find(g => g.items.some(v => v.id === fallback?.id))
          if (targetGroup) {
            if (wantedStep && targetGroup.stepsByKey[wantedStep]) {
              return targetGroup.stepsByKey[wantedStep]!.id
            }
            const preferredStep = wantedGroup ? pickLatestStageVersion(targetGroup.items) : fallback
            if (preferredStep) return preferredStep.id
          }
          return ws.versions[0].id
        })
      } else {
        pendingFpIdRef.current = ''
        setSelectedFpId('')
        setDetail(null)
      }
    } catch (err) {
      if (!signal?.aborted && wsReqSeqRef.current === reqSeq) {
        setError(extractErrorMessage(err, i18n.t('Floorplan 현황을 불러오지 못했습니다.')))
      }
    } finally {
      if (wsReqSeqRef.current === reqSeq) setWorkspaceLoading(false)
    }
  }, [areaProjectId, authRequest, projectId, selectedBlockId, initialScopeVersionRef, initialUrlStepRef])

  useEffect(() => {
    if (skipWorkspaceFetch) {
      wsReqSeqRef.current += 1
      setWorkspaceLoading(false)
      return
    }
    const ctrl = new AbortController()
    const expectedSeq = wsReqSeqRef.current + 1
    void loadWorkspace(ctrl.signal)
    return () => {
      ctrl.abort()
      if (wsReqSeqRef.current === expectedSeq) setWorkspaceLoading(false)
    }
  }, [loadWorkspace, skipWorkspaceFetch])

  const loadDetail = useCallback(async (
    fpId: string,
    signal?: AbortSignal,
    opts?: { forceReviewReset?: boolean },
  ) => {
    if (!fpId) {
      detailReqSeqRef.current += 1
      loadedFpIdRef.current = ''
      setDetail(null)
      setDetailLoading(false)
      return
    }
    const reqSeq = ++detailReqSeqRef.current
    callbacksRef.current?.onBeforeDetailFetch?.()
    setDetailLoading(true)
    setError('')
    try {
      const params = new URLSearchParams()
      if (compareFpId && compareFpId !== fpId) params.set('compare_fp_version_id', compareFpId)
      if (selectedUploadId) params.set('area_upload_id', selectedUploadId)
      if (processName) params.set('process', processName)
      const qs = params.toString() ? `?${params.toString()}` : ''
      const d = await floorplanRequest<FloorplanVersionDetail>(
        authRequest,
        `/versions/${encodeURIComponent(fpId)}${qs}`,
        undefined,
        signal,
      )
      if (signal?.aborted || detailReqSeqRef.current !== reqSeq) return
      const preserveVersionState = !opts?.forceReviewReset && loadedFpIdRef.current === fpId
      loadedFpIdRef.current = fpId
      setDetail(d)
      if (d.scene && !skipPackLoaders) {
        if (d.cell_pack) setCellPackLoading(true)
        if (d.cts_pack) setCtsPackLoading(true)
      }
      if (!preserveVersionState) {
        setSelectedInst('')
        setSelectedModule('')
        setSelectedModules([])
        setModuleLayers([])
        setSelectedSet(new Set())
        setColorBy('kind')
        setSelectedBistGroup('')
        callbacksRef.current?.onResetVersionWorkingState?.(d)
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
  }, [authRequest, compareFpId, selectedUploadId, processName, skipPackLoaders])

  const effectiveSkipDetailFetch = skipDetailFetch || Boolean(skipDetailForFpId && selectedFpId === skipDetailForFpId)

  useEffect(() => {
    if (effectiveSkipDetailFetch) {
      detailReqSeqRef.current += 1
      setDetailLoading(false)
      return
    }
    if (!selectedFpId) {
      detailReqSeqRef.current += 1
      loadedFpIdRef.current = ''
      callbacksRef.current?.onBeforeDetailFetch?.()
      if (clearDetailOnEmptyFpId) setDetail(null)
      setDetailLoading(false)
      return
    }
    if (loadedFpIdRef.current === selectedFpId && selectedUploadId && autoUploadIdRef.current === selectedUploadId) {
      autoUploadIdRef.current = ''
      setDetailLoading(false)
      return
    }
    const ctrl = new AbortController()
    const expectedSeq = detailReqSeqRef.current + 1
    void loadDetail(selectedFpId, ctrl.signal).catch(err => {
      if (!ctrl.signal.aborted && detailReqSeqRef.current === expectedSeq) {
        setError(extractErrorMessage(err, i18n.t('버전 상세 조회 실패')))
      }
    })
    return () => {
      ctrl.abort()
      if (detailReqSeqRef.current === expectedSeq) setDetailLoading(false)
    }
  }, [clearDetailOnEmptyFpId, effectiveSkipDetailFetch, loadDetail, selectedFpId, selectedUploadId])

  const detailForPackLoaders = skipPackLoaders ? null : detail

  useCoreFloorplanPackLoaders({
    request: authRequest,
    detail: detailForPackLoaders,
    cellPackStore,
    setCellPackLoading,
    setCellPackStore,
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
    setCtsView,
    setCtsPackLoading,
    setCtsPackStore,
    setScanView,
    setScanPackLoading,
    setScanPackStore,
    onResetCtsUi: () => {
      if (callbacksRef.current?.onResetCtsUi) {
        callbacksRef.current.onResetCtsUi()
      } else {
        setCtsPanelTab('overview')
        setCtsHoveredNodeId(null)
        setCtsHoveredSinkIdx(null)
      }
    },
    setRoutingPackRequested,
    routingPackRequested,
    activeDensityMap,
    extraRoutingNeed,
    setRoutingPackStore,
  })

  useCompareCellPackLoader({
    request: authRequest,
    detail: detailForPackLoaders,
    compareFpId,
    selectedFpId,
    densityDeltaOn,
    setDensityDeltaOn,
    setCompareCellPackStore,
  })

  // Hydrate Combi / F/F / Latch / Clock area & attr breakdown (instant seed from scene.stats + cached server fetch)
  useEffect(() => {
    const fpId = detail?.fp_version?.id
    const sc = detail?.scene
    if (!fpId || !sc) {
      setCellComposition(null)
      return
    }
    const seed = extractSceneCellComposition(sc, fpId)
    setCellComposition(seed)
    const ac = new AbortController()
    fetchVersionCellComposition(authRequest, fpId, { limit: 120 }, ac.signal)
      .then(data => {
        if (!ac.signal.aborted) setCellComposition(data)
      })
      .catch(() => {
        /* keep scene seed or null gracefully */
      })
    return () => ac.abort()
  }, [authRequest, detail?.fp_version?.id, detail?.scene])

  const blockUploads = useMemo(
    () => (workspace?.available_area_uploads || []).filter(u => !selectedBlockId || u.block_id === selectedBlockId),
    [workspace?.available_area_uploads, selectedBlockId],
  )

  const activeIsTop = detail ? (detail.fp_version.scope_kind === 'top' || isTopBlock) : isTopBlock

  const versionGroups = useMemo(
    () => groupVersionsByCatalog(workspace?.versions || []),
    [workspace?.versions, t],
  )

  const activeVersionGroup = useMemo(
    () => versionGroups.find(g => g.items.some(v => v.id === selectedFpId)) || versionGroups[0],
    [versionGroups, selectedFpId],
  )

  const activeVersionRow = useMemo(
    () => (workspace?.versions || []).find(v => v.id === selectedFpId)
      || (detail?.fp_version?.id === selectedFpId ? detail.fp_version : null),
    [workspace?.versions, selectedFpId, detail?.fp_version],
  )

  const activeStep: DesignStep | null = useMemo(
    () => resolveVersionStage(activeVersionRow),
    [activeVersionRow],
  )

  const activeStageSpec = useMemo(
    () => (activeStep ? getStageSpec(activeVersionRow?.eco_num || activeStep) : null),
    [activeStep, activeVersionRow?.eco_num, t],
  )

  const compareOptions = useMemo(() => {
    const all = (workspace?.versions || []).filter(v => v.id !== selectedFpId)
    const sameGroupIds = new Set(
      activeVersionGroup && !activeVersionGroup.isLegacy
        ? activeVersionGroup.items.map(v => v.id)
        : [],
    )
    const sameVersion: FloorplanVersionSummary[] = []
    const otherVersions: FloorplanVersionSummary[] = []
    for (const v of all) {
      if (sameGroupIds.has(v.id)) sameVersion.push(v)
      else otherVersions.push(v)
    }
    return { sameVersion, otherVersions }
  }, [workspace?.versions, selectedFpId, activeVersionGroup])

  const compareKpiDelta = useMemo<CompareKpiDelta | null>(() => {
    const curKpi = detail?.fp_version?.step_kpi
    const cmpKpi = detail?.compare_fp_version?.step_kpi
    if (!detail?.compare_fp_version || !curKpi || !cmpKpi) return null
    const cellDiff = curKpi.std_cell_count != null && cmpKpi.std_cell_count != null
      ? curKpi.std_cell_count - cmpKpi.std_cell_count
      : null
    const cellPct = cellDiff != null && cmpKpi.std_cell_count && cmpKpi.std_cell_count > 0
      ? round1((cellDiff / cmpKpi.std_cell_count) * 100)
      : null
    const peakDiff = curKpi.density_peak_pct != null && cmpKpi.density_peak_pct != null
      ? round1(curKpi.density_peak_pct - cmpKpi.density_peak_pct)
      : null
    const skewDiff = curKpi.cts_worst_skew_ps != null && cmpKpi.cts_worst_skew_ps != null
      ? round1(curKpi.cts_worst_skew_ps - cmpKpi.cts_worst_skew_ps)
      : null
    const cmpStage = resolveVersionStage(detail.compare_fp_version)
    const cmpLabel = cmpStage
      ? getStageSpec(detail.compare_fp_version.eco_num || cmpStage).label
      : detail.compare_fp_version.fp_ver
    if (cellDiff === null && peakDiff === null && skewDiff === null) return null
    return { cmpLabel, cellDiff, cellPct, peakDiff, skewDiff }
  }, [detail?.fp_version?.step_kpi, detail?.compare_fp_version, t])

  const contextText = useMemo(() => {
    const parts: string[] = []
    if (projectName) parts.push(projectName)
    if (selectedBlockName && selectedBlockName.trim() !== projectName?.trim()) {
      parts.push(selectedBlockName)
    } else if (selectedBlockName) {
      parts.push(`${selectedBlockName} (TOP)`)
    }
    if (activeStageSpec) parts.push(activeStageSpec.label)
    else if (activeVersionRow?.fp_ver) parts.push(activeVersionRow.fp_ver)
    else if (detail?.fp_version?.fp_ver && !clearDetailOnEmptyFpId) parts.push(detail.fp_version.fp_ver)
    return parts.join(' · ')
  }, [projectName, selectedBlockName, activeStageSpec, activeVersionRow?.fp_ver, detail?.fp_version?.fp_ver, clearDetailOnEmptyFpId])

  return {
    workspace,
    setWorkspace,
    selectedFpId,
    setSelectedFpId,
    compareFpId,
    setCompareFpId,
    densityDeltaOn,
    setDensityDeltaOn,
    activeDensityMap,
    setActiveDensityMap,
    compareCellPackStore,
    selectedUploadId,
    setSelectedUploadId,
    detail,
    setDetail,
    cellComposition,
    cellPackStore,
    cellPackLoading,
    cellPackStreaming,
    cellNamePackStore,
    pinPackStore,
    pmkPackStore,
    pmkPackLoading,
    pmkPackRequested,
    setPmkPackRequested,
    pmkView,
    setPmkView,
    cellKindFilter,
    setCellKindFilter,
    highlightedCell,
    setHighlightedCell,
    ctsPackStore,
    ctsPackLoading,
    ctsView,
    setCtsView,
    ctsPanelTab,
    setCtsPanelTab,
    ctsHoveredNodeId,
    setCtsHoveredNodeId,
    ctsHoveredSinkIdx,
    setCtsHoveredSinkIdx,
    scanPackStore,
    scanPackLoading,
    scanView,
    setScanView,
    scanPanelTab,
    setScanPanelTab,
    routingPackStore,
    routingPackRequested,
    setRoutingPackRequested,
    workspaceLoading,
    detailLoading,
    error,
    setError,
    detailLoadSeq,
    setDetailLoadSeq,
    tool,
    setTool,
    selectedInst,
    setSelectedInst,
    selectedModule,
    setSelectedModule,
    selectedModules,
    setSelectedModules,
    moduleLayers,
    setModuleLayers,
    selectedSet,
    setSelectedSet,
    colorBy,
    setColorBy,
    selectedBistGroup,
    setSelectedBistGroup,
    vtSplitLlp,
    setVtSplitLlp,
    pendingFpIdRef,
    pendingStepRef,
    loadWorkspace,
    loadDetail,
    blockUploads,
    activeIsTop,
    versionGroups,
    activeVersionGroup,
    activeVersionRow,
    activeStep,
    activeStageSpec,
    compareOptions,
    compareKpiDelta,
    contextText,
  }
}
