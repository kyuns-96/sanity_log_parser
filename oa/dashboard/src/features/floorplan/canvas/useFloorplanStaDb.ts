import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  fetchDatimPackOnDemand,
  hasEnvelopeParts,
  inferModeCorner,
  makeDatimTransport,
} from '../../timing/timingBinaryPack'
import type {
  DecodedTimingPack,
  TimingCheckType,
  TimingFloorplanMatchResponse,
  TimingVersionDetail,
} from '../../timing/types'
import {
  decodedTimingToPtPaths,
  type StaHeatmapMetric,
  type StaRootCause,
} from '../staFloorplanAnalysis'
import type { PtTimingPath } from '../ptTiming'
import i18n from '@/lib/i18n'

export interface FloorplanStaScope {
  projectId: string
  blockId: string
  versionId?: string | null
  netVer?: string | null
  revision?: string | null
  layout?: string | null
  ecoNum?: string | null
  designStage?: string | null
  initialOpen?: boolean
  initialScenario?: string
  initialCheck?: string
  initialEndpoint?: string
}

export interface UseFloorplanStaDbParams {
  isOffscreenCapture: boolean
  staScope?: FloorplanStaScope | null
  authRequest?: <R>(path: string, body?: Record<string, unknown>, plain?: boolean | 'blob', signal?: AbortSignal) => Promise<R>
  onApplyDbPaths: (paths: PtTimingPath[], opts?: { focusEndpoint?: string; openPanel?: boolean }) => void
}

export function useFloorplanStaDb({
  isOffscreenCapture,
  staScope,
  authRequest,
  onApplyDbPaths,
}: UseFloorplanStaDbParams) {
  const [staMatch, setStaMatch] = useState<TimingFloorplanMatchResponse | null>(null)
  const [staDetail, setStaDetail] = useState<TimingVersionDetail | null>(null)
  const [staActive, setStaActive] = useState(false)
  const [staLoading, setStaLoading] = useState(false)
  const [staError, setStaError] = useState('')

  const [staScenario, setStaScenario] = useState<string>('__ALL_WORST__')
  const [staModeFilter, setStaModeFilter] = useState<string>('ALL')
  const [staCheckFilter, setStaCheckFilter] = useState<'all' | 'setup' | 'hold'>('all')
  const [staCauseFilter, setStaCauseFilter] = useState<StaRootCause>('all')
  const [staTopN, setStaTopN] = useState<number>(40)
  const [staHeatmapMetric, setStaHeatmapMetric] = useState<StaHeatmapMetric>('off')
  const [staShowBundles, setStaShowBundles] = useState<boolean>(false)
  const [staShowClockPaths, setStaShowClockPaths] = useState<boolean>(false)

  const [staDecodedPack, setStaDecodedPack] = useState<DecodedTimingPack | null>(null)
  const partBufferCacheRef = useRef<Map<string, ArrayBuffer>>(new Map())
  const deepLinkConsumedRef = useRef(false)
  const onApplyRef = useRef(onApplyDbPaths)
  onApplyRef.current = onApplyDbPaths

  // 1) Lightweight metadata match whenever project/block/version changes (ZERO binary fetch!)
  const scopeKey = staScope
    ? `${staScope.projectId}|${staScope.blockId}|${staScope.versionId || ''}|${staScope.netVer || ''}|${staScope.revision || ''}|${staScope.ecoNum || ''}|${staScope.designStage || ''}`
    : ''

  useEffect(() => {
    if (isOffscreenCapture || !authRequest || !staScope?.projectId || !staScope?.blockId) {
      setStaMatch(null)
      setStaDetail(null)
      setStaActive(false)
      setStaDecodedPack(null)
      return
    }
    let cancelled = false
    const qs = new URLSearchParams()
    qs.set('project_id', staScope.projectId)
    qs.set('block_id', staScope.blockId)
    if (staScope.versionId) qs.set('version_id', staScope.versionId)
    if (staScope.netVer) qs.set('net_ver', staScope.netVer)
    if (staScope.revision) qs.set('revision', staScope.revision)
    if (staScope.layout) qs.set('layout', staScope.layout)
    if (staScope.ecoNum) qs.set('eco_num', staScope.ecoNum)
    if (staScope.designStage) qs.set('design_stage', staScope.designStage)

    void authRequest<TimingFloorplanMatchResponse>(`/api/timing/match?${qs.toString()}`)
      .then(res => {
        if (cancelled) return
        setStaMatch(res)
        setStaDetail(res.detail)
        setStaError('')
        if (!res.matched) {
          setStaActive(false)
          setStaDecodedPack(null)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStaMatch(null)
          setStaDetail(null)
        }
      })
    return () => { cancelled = true }
  }, [isOffscreenCapture, authRequest, scopeKey])

  const staScenarios = useMemo(() => {
    const packSc = staDetail?.timing_pack?.scenarios || []
    if (packSc.length > 0) return packSc
    return staDetail?.kpi?.scenarios || []
  }, [staDetail])

  const staModes = useMemo(() => {
    const mset = new Set<string>()
    const smeta = staDetail?.metadata?.scenario_meta
    for (const sc of staScenarios) {
      const mc = inferModeCorner(sc, smeta)
      if (mc.mode) mset.add(mc.mode)
    }
    return Array.from(mset).sort()
  }, [staScenarios, staDetail])

  const loadStaFromDb = useCallback(async (opts?: {
    detailOverride?: TimingVersionDetail | null
    scenario?: string
    mode?: string
    checkType?: 'all' | 'setup' | 'hold'
    cause?: StaRootCause
    topN?: number
    focusEndpoint?: string
    openPanel?: boolean
  }): Promise<{ ok: boolean; detail: string; count: number }> => {
    const targetDetail = opts?.detailOverride !== undefined ? opts.detailOverride : staDetail
    if (!authRequest || !targetDetail?.timing_pack) {
      return { ok: false, detail: i18n.t('현재 블록/버전에 연결된 DB STA 바이너리 팩(DATIM2)이 없습니다.'), count: 0 }
    }
    const packRef = targetDetail.timing_pack
    const nextScenario = opts?.scenario ?? (hasEnvelopeParts(packRef) ? '__ALL_WORST__' : 'ALL')
    const nextMode = opts?.mode ?? staModeFilter
    const nextCheck = opts?.checkType ?? staCheckFilter
    const nextTopN = opts?.topN ?? staTopN
    if (opts?.scenario !== undefined) setStaScenario(nextScenario)
    if (opts?.mode !== undefined) setStaModeFilter(nextMode)
    if (opts?.checkType !== undefined) setStaCheckFilter(nextCheck)
    if (opts?.cause !== undefined) setStaCauseFilter(opts.cause)
    if (opts?.topN !== undefined) setStaTopN(nextTopN)

    const fetchScope =
      nextScenario === '__ALL_WORST__'
        ? (hasEnvelopeParts(packRef) ? 'envelope' : 'all')
        : nextScenario === 'ALL'
          ? 'all'
          : nextScenario

    setStaLoading(true)
    setStaError('')
    try {
      const transport = makeDatimTransport(authRequest)
      const decoded = await fetchDatimPackOnDemand(
        transport,
        packRef,
        { scope: fetchScope, checkType: nextCheck === 'all' ? 'all' : nextCheck as TimingCheckType },
        partBufferCacheRef.current,
      )
      setStaDecodedPack(decoded)
      setStaActive(true)
      const paths = decodedTimingToPtPaths(decoded, {
        scenario: nextScenario,
        modePrefix: nextMode,
        checkType: nextCheck,
        violOnly: true,
        maxPaths: Math.max(nextTopN, 200),
      })
      onApplyRef.current(paths, { focusEndpoint: opts?.focusEndpoint, openPanel: opts?.openPanel ?? true })
      const label = nextScenario === '__ALL_WORST__' ? 'ALL_WORST' : nextScenario
      return {
        ok: true,
        detail: i18n.t('DB STA({{label}}) 위반 경로 {{count}}개 로드 완료 ({{decodeMs}}ms)', { label, count: paths.length, decodeMs: decoded.decodeMs }),
        count: paths.length,
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : i18n.t('DB STA 팩 해제 실패')
      setStaError(msg)
      return { ok: false, detail: msg, count: 0 }
    } finally {
      setStaLoading(false)
    }
  }, [authRequest, staDetail, staModeFilter, staCheckFilter, staTopN])

  // Auto-open when user deep-links from TimingPage (`?sta_open=1&sta_scenario=...&sta_ep=...`)
  useEffect(() => {
    if (deepLinkConsumedRef.current || !staScope?.initialOpen || !staDetail?.timing_pack) return
    deepLinkConsumedRef.current = true
    const initCheck = staScope.initialCheck === 'setup' || staScope.initialCheck === 'hold' ? staScope.initialCheck : 'all'
    const initSc = staScope.initialScenario || (hasEnvelopeParts(staDetail.timing_pack) ? '__ALL_WORST__' : 'ALL')
    setStaShowClockPaths(true)
    void loadStaFromDb({
      scenario: initSc,
      checkType: initCheck,
      focusEndpoint: staScope.initialEndpoint,
      openPanel: true,
    })
  }, [staScope?.initialOpen, staScope?.initialScenario, staScope?.initialCheck, staScope?.initialEndpoint, staDetail, loadStaFromDb])

  // Re-slice loaded pack when local filters (mode/topN) change without re-fetching
  const applyLocalFilter = useCallback((
    pack: DecodedTimingPack,
    scenario: string,
    mode: string,
    checkType: 'all' | 'setup' | 'hold',
    topN: number,
  ) => {
    const paths = decodedTimingToPtPaths(pack, {
      scenario,
      modePrefix: mode,
      checkType,
      violOnly: true,
      maxPaths: Math.max(topN, 200),
    })
    onApplyRef.current(paths, { openPanel: true })
  }, [])

  const selectStaVersion = useCallback(async (tmSummaryId: string) => {
    if (!authRequest || !tmSummaryId) return
    setStaLoading(true)
    setStaError('')
    try {
      const det = await authRequest<TimingVersionDetail>(`/api/timing/versions/${encodeURIComponent(tmSummaryId)}`)
      setStaDetail(det)
      if (det.timing_pack) {
        await loadStaFromDb({
          detailOverride: det,
          scenario: hasEnvelopeParts(det.timing_pack) ? '__ALL_WORST__' : 'ALL',
          openPanel: true,
        })
      }
    } catch (e) {
      setStaError(e instanceof Error ? e.message : i18n.t('STA 버전 전환 실패'))
    } finally {
      setStaLoading(false)
    }
  }, [authRequest, loadStaFromDb])

  const changeStaScenario = useCallback((nextSc: string) => {
    setStaScenario(nextSc)
    if (staActive) {
      void loadStaFromDb({ scenario: nextSc, openPanel: true })
    }
  }, [staActive, loadStaFromDb])

  const changeStaMode = useCallback((nextMode: string) => {
    setStaModeFilter(nextMode)
    if (staActive && staDecodedPack) {
      applyLocalFilter(staDecodedPack, staScenario, nextMode, staCheckFilter, staTopN)
    }
  }, [staActive, staDecodedPack, staScenario, staCheckFilter, staTopN, applyLocalFilter])

  const changeStaCheck = useCallback((nextCheck: 'all' | 'setup' | 'hold') => {
    setStaCheckFilter(nextCheck)
    if (staActive) {
      void loadStaFromDb({ checkType: nextCheck, openPanel: true })
    }
  }, [staActive, loadStaFromDb])

  const changeStaTopN = useCallback((nextTopN: number) => {
    setStaTopN(nextTopN)
    if (staActive && staDecodedPack) {
      applyLocalFilter(staDecodedPack, staScenario, staModeFilter, staCheckFilter, nextTopN)
    }
  }, [staActive, staDecodedPack, staScenario, staModeFilter, staCheckFilter, applyLocalFilter])

  const deactivateStaDb = useCallback(() => {
    setStaActive(false)
    setStaHeatmapMetric('off')
    setStaShowBundles(false)
  }, [])

  return {
    staMatch,
    staDetail,
    staActive,
    staLoading,
    staError,
    staScenario,
    staModeFilter,
    staCheckFilter,
    staCauseFilter,
    setStaCauseFilter,
    staTopN,
    staHeatmapMetric,
    setStaHeatmapMetric,
    staShowBundles,
    setStaShowBundles,
    staShowClockPaths,
    setStaShowClockPaths,
    staScenarios,
    staModes,
    hasStaEnvelope: hasEnvelopeParts(staDetail?.timing_pack),
    loadStaFromDb,
    selectStaVersion,
    changeStaScenario,
    changeStaMode,
    changeStaCheck,
    changeStaTopN,
    deactivateStaDb,
  }
}
