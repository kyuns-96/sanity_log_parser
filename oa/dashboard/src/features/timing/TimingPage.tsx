import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Cpu, RefreshCw, SlidersHorizontal, Upload } from 'lucide-react'
import { formatProjectOptionLabel, useAtlasScopedProject } from '@/features/atlas/atlasContext'
import { useShareLink } from '@/features/atlas/shareLinkContext'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Toast } from '@/components/ui/toast'
import { fetchDatimPackOnDemand, hasEnvelopeParts, makeDatimTransport } from './timingBinaryPack'
import { TimingQorMatrix } from './TimingQorMatrix'
import { TimingEndpointsAndTrace, type TimingEndpointUiSnapshot } from './TimingEndpointsAndTrace'
import { TimingTrendCompare } from './TimingTrendCompare'
import { TimingSpecDialog, TimingUploadDialog } from './TimingDialogs'
import {
  formatSignoffSlack,
  type DecodedTimingEndpoint,
  type DecodedTimingPack,
  type SignoffCategoryKey,
  type SignoffCellMetric,
  type TimingCheckType,
  type TimingPackRef,
  type TimingSdcSnippet,
  type TimingSpec,
  type TimingUnitMode,
  type TimingVersionDetail,
  type TimingVersionItem,
  type TimingWorkspaceResponse,
} from './types'
import './timing.css'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

type TimingTab = 'qor' | 'endpoints' | 'trend'
function parseTimingTab(raw: string | null): TimingTab {
  return raw === 'endpoints' || raw === 'trend' ? raw : 'qor'
}
function parseTimingCheck(raw: string | null): TimingCheckType | 'all' | undefined {
  return raw === 'setup' || raw === 'hold' || raw === 'all' ? raw : undefined
}

interface TimingRevisionGroup {
  key: string
  label: string
  versions: TimingVersionItem[]
}

function buildRevisionKey(v: TimingVersionItem): string {
  if (v.net_ver || v.revision || v.layout) {
    return `${v.net_ver || ''}\0${v.revision || ''}\0${v.layout || ''}`
  }
  return `__legacy__\0${v.id}`
}

function buildRevisionLabel(v: TimingVersionItem): string {
  const parts = [v.net_ver, v.revision, v.layout].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : v.version_label
}

function buildEcoLabel(v: TimingVersionItem): string {
  return v.eco_num || v.design_stage || v.version_label
}

function pickSummaryMetric(
  detail: TimingVersionDetail,
  cat: SignoffCategoryKey,
): { cell: SignoffCellMetric | null; isUniq: boolean } {
  const u = detail.signoff_summary?.total_uniq?.[cat] ?? detail.kpi.signoff_total_uniq?.[cat]
  if (u && (u.wns !== null || u.tns !== null || u.nvp !== null)) {
    return { cell: u, isUniq: true }
  }
  const tot = detail.signoff_summary?.total?.[cat] ?? detail.kpi.signoff_total?.[cat]
  if (tot && (tot.wns !== null || tot.tns !== null || tot.nvp !== null)) {
    return { cell: tot, isUniq: false }
  }
  return { cell: null, isUniq: false }
}

export default function TimingPage() {
  const { t } = useTranslation()
  const { atlas, projects, projectId, setProjectId, project, areaProjectId } = useAtlasScopedProject()
  const shareLink = useShareLink()
  const auth = useDashboardAuth(true)
  const navigate = useDashboardNavigation()

  const initialSp = useMemo(() => new URLSearchParams(atlas.routeSearch), [])
  const [workspace, setWorkspace] = useState<TimingWorkspaceResponse | null>(null)
  const [selectedBlockId, setSelectedBlockId] = useState('')
  const [selectedVersionId, setSelectedVersionId] = useState('')
  const [baselineVersionId, setBaselineVersionId] = useState('')
  const [detail, setDetail] = useState<TimingVersionDetail | null>(null)
  const [activeTab, setActiveTab] = useState<TimingTab>(() => parseTimingTab(initialSp.get('tab')))
  const [unitMode, setUnitMode] = useState<TimingUnitMode>('ns')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [epJumpFilter, setEpJumpFilter] = useState<{
    scenario?: string
    checkType?: TimingCheckType | 'all'
    pathGroup?: string
    pathClass?: 'all' | 'io' | 'r2r'
    endpoint?: string
    violOnly?: boolean
    query?: string
    showLaunchClk?: boolean
    showCaptureClk?: boolean
  }>(() => ({
    scenario: initialSp.get('scenario') || undefined,
    checkType: parseTimingCheck(initialSp.get('check')),
    pathGroup: initialSp.get('group') || undefined,
    endpoint: initialSp.get('ep') || undefined,
  }))
  const [loadedScope, setLoadedScope] = useState<'envelope' | 'all' | string>(() => {
    const sc = initialSp.get('scenario')
    if (!sc || sc === '__ALL_WORST__') return 'envelope'
    if (sc === 'ALL') return 'all'
    return sc
  })
  const [specDialogOpen, setSpecDialogOpen] = useState(false)
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false)
  const [appliedRouteSearch, setAppliedRouteSearch] = useState(atlas.routeSearch)
  const wantedBlockRef = useRef<string>(initialSp.get('block') || '')
  const wantedVersionRef = useRef<string>(initialSp.get('version') || '')
  const wantedBaselineRef = useRef<string>(initialSp.get('base') || '')
  const epLiveRef = useRef<TimingEndpointUiSnapshot>({
    scenario: initialSp.get('scenario') || '',
    checkType: parseTimingCheck(initialSp.get('check')) || 'all',
    pathGroup: initialSp.get('group') || 'ALL',
    violOnly: true,
    query: '',
    endpoint: initialSp.get('ep') || '',
    showLaunchClk: true,
    showCaptureClk: true,
  })
  const [epSyncTick, setEpSyncTick] = useState(0)

  // Per-part ArrayBuffer cache + decoded view cache keyed by (artifact_id + scope)
  const partBufferCacheRef = useRef<Map<string, ArrayBuffer>>(new Map())
  const packCacheRef = useRef<Map<string, DecodedTimingPack>>(new Map())
  const [currentPack, setCurrentPack] = useState<DecodedTimingPack | null>(null)
  const [baselinePack, setBaselinePack] = useState<DecodedTimingPack | null>(null)
  const [packLoading, setPackLoading] = useState(false)
  const [packError, setPackError] = useState('')

  const loadWorkspace = useCallback(async () => {
    if (!areaProjectId) {
      setWorkspace(null)
      setDetail(null)
      return
    }
    setLoading(true)
    setError('')
    try {
      const data = await auth.request<TimingWorkspaceResponse>(
        `/api/timing/workspace?project_id=${encodeURIComponent(areaProjectId)}`,
      )
      setWorkspace(data)
    } catch (e) {
      setError(e instanceof Error ? e.message : i18n.t('Timing 워크스페이스를 불러오지 못했습니다.'))
    } finally {
      setLoading(false)
    }
  }, [areaProjectId, auth.request])

  useEffect(() => {
    void loadWorkspace()
  }, [loadWorkspace])

  const blockVersions = useMemo(() => {
    if (!workspace) return []
    if (!selectedBlockId) return workspace.versions
    return workspace.versions.filter(v => v.block_id === selectedBlockId)
  }, [workspace, selectedBlockId])

  const revisionGroups = useMemo<TimingRevisionGroup[]>(() => {
    const map = new Map<string, TimingRevisionGroup>()
    for (const v of blockVersions) {
      const key = buildRevisionKey(v)
      const existing = map.get(key)
      if (existing) existing.versions.push(v)
      else map.set(key, { key, label: buildRevisionLabel(v), versions: [v] })
    }
    return Array.from(map.values())
  }, [blockVersions])

  const selectedVersionObj = useMemo(
    () => blockVersions.find(v => v.id === selectedVersionId) ?? null,
    [blockVersions, selectedVersionId],
  )
  const activeRevisionGroup = useMemo(
    () => (selectedVersionObj
      ? revisionGroups.find(g => g.key === buildRevisionKey(selectedVersionObj)) ?? revisionGroups[revisionGroups.length - 1] ?? null
      : revisionGroups[revisionGroups.length - 1] ?? null),
    [revisionGroups, selectedVersionObj],
  )

  useEffect(() => {
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'timing') return
    const nextBlock = sp.get('block') || ''
    const nextVer = sp.get('version') || ''
    const nextBase = sp.get('base') || ''
    const nextTab = parseTimingTab(sp.get('tab'))
    if (nextBlock) wantedBlockRef.current = nextBlock
    if (nextVer) wantedVersionRef.current = nextVer
    if (nextBase) wantedBaselineRef.current = nextBase
    setActiveTab(prev => (prev === nextTab ? prev : nextTab))
    const sc = sp.get('scenario') || undefined
    const ct = parseTimingCheck(sp.get('check'))
    const pg = sp.get('group') || undefined
    const ep = sp.get('ep') || undefined
    if (sc || ct || pg || ep) {
      setEpJumpFilter(prev => ({ ...prev, scenario: sc, checkType: ct, pathGroup: pg, endpoint: ep }))
      if (sc) setLoadedScope(sc === '__ALL_WORST__' ? 'envelope' : sc === 'ALL' ? 'all' : sc)
    }
    setAppliedRouteSearch(atlas.routeSearch)
  }, [atlas.routeSearch])

  useEffect(() => {
    if (!workspace) return
    const wanted = wantedBlockRef.current
    if (wanted) {
      const catBlk = project?.blocks.find(b => b.id === wanted || b.area_id === wanted)
      const hit = workspace.blocks.find(b => b.id === wanted || (catBlk?.area_id && b.id === catBlk.area_id) || (catBlk && b.name === catBlk.name))
      wantedBlockRef.current = ''
      if (hit) {
        if (hit.id !== selectedBlockId) setSelectedBlockId(hit.id)
        return
      }
    }
    if (!selectedBlockId || !workspace.blocks.some(b => b.id === selectedBlockId)) {
      setSelectedBlockId(workspace.blocks[0]?.id || '')
    }
  }, [workspace, selectedBlockId, project?.blocks])

  useEffect(() => {
    if (!blockVersions.length) {
      setSelectedVersionId('')
      setBaselineVersionId('')
      setDetail(null)
      return
    }
    const wantedVer = wantedVersionRef.current
    const wantedBase = wantedBaselineRef.current
    if (wantedVer) {
      const matched = blockVersions.find(v => v.id === wantedVer || v.native_version_id === wantedVer || v.version_id === wantedVer)
      wantedVersionRef.current = ''
      if (matched) {
        setSelectedVersionId(matched.id)
        if (wantedBase) {
          const baseHit = blockVersions.find(v => v.id === wantedBase || v.native_version_id === wantedBase || v.version_id === wantedBase)
          wantedBaselineRef.current = ''
          if (baseHit) setBaselineVersionId(baseHit.id)
        }
        return
      }
    }
    if (wantedBase) {
      const baseHit = blockVersions.find(v => v.id === wantedBase || v.native_version_id === wantedBase || v.version_id === wantedBase)
      wantedBaselineRef.current = ''
      if (baseHit) setBaselineVersionId(baseHit.id)
    }
    if (!blockVersions.some(v => v.id === selectedVersionId)) {
      const latest = blockVersions[blockVersions.length - 1]
      setSelectedVersionId(latest.id)
      const prev = blockVersions.length >= 2 ? blockVersions[blockVersions.length - 2] : null
      setBaselineVersionId(prev?.id || '')
    }
  }, [blockVersions, selectedVersionId])

  useEffect(() => {
    if (!selectedVersionId) {
      setDetail(null)
      return
    }
    let cancelled = false
    setLoading(true)
    void auth.request<TimingVersionDetail>(`/api/timing/versions/${encodeURIComponent(selectedVersionId)}`)
      .then(res => { if (!cancelled) setDetail(res) })
      .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : i18n.t('버전 상세 조회 실패')) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [selectedVersionId, auth.request])

  const loadPackByRef = useCallback(async (
    packRef: TimingPackRef,
    scope: 'envelope' | 'all' | string = 'envelope',
  ): Promise<DecodedTimingPack> => {
    const effScope = scope === 'envelope' && !hasEnvelopeParts(packRef) ? 'all' : scope
    const cacheKey = `${packRef.artifact_id}::${effScope}`
    const cached = packCacheRef.current.get(cacheKey)
    if (cached) return cached
    const decoded = await fetchDatimPackOnDemand(
      makeDatimTransport(auth.request),
      packRef,
      { scope: effScope },
      partBufferCacheRef.current,
    )
    packCacheRef.current.set(cacheKey, decoded)
    return decoded
  }, [auth.request])

  // Reset scope to fast `__ALL_WORST__` envelope whenever switching version (unless preserving a deep-link scenario).
  const prevVersionIdRef = useRef(selectedVersionId)
  useEffect(() => {
    if (prevVersionIdRef.current && prevVersionIdRef.current !== selectedVersionId) {
      setLoadedScope('envelope')
    }
    prevVersionIdRef.current = selectedVersionId
  }, [selectedVersionId])

  // Keep Timing URL synced with block, version, baseline, tab, and active endpoint filters.
  useEffect(() => {
    if (appliedRouteSearch !== atlas.routeSearch || !workspace) return
    if (wantedBlockRef.current || wantedVersionRef.current || wantedBaselineRef.current) return
    if (workspace.blocks.length > 0 && !selectedBlockId) return
    if (blockVersions.length > 0 && !selectedVersionId) return
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'timing') return
    if (projectId) sp.set('project', projectId)
    const catBlk = project?.blocks.find(b => b.area_id === selectedBlockId || b.id === selectedBlockId)
    const urlBlk = catBlk?.id || selectedBlockId
    if (urlBlk) sp.set('block', urlBlk)
    else sp.delete('block')
    const urlVer = selectedVersionObj?.native_version_id || selectedVersionId
    if (urlVer) sp.set('version', urlVer)
    else sp.delete('version')
    if (activeTab === 'trend' && baselineVersionId) sp.set('base', baselineVersionId)
    else sp.delete('base')
    if (activeTab === 'qor') sp.delete('tab')
    else sp.set('tab', activeTab)
    if (activeTab === 'endpoints') {
      const ep = epLiveRef.current
      if (ep.scenario && ep.scenario !== 'ALL' && ep.scenario !== '__ALL_WORST__') sp.set('scenario', ep.scenario)
      else sp.delete('scenario')
      if (ep.checkType && ep.checkType !== 'all') sp.set('check', ep.checkType)
      else sp.delete('check')
      if (ep.pathGroup && ep.pathGroup !== 'ALL') sp.set('group', ep.pathGroup)
      else sp.delete('group')
      if (ep.endpoint) sp.set('ep', ep.endpoint)
      else sp.delete('ep')
    } else {
      sp.delete('scenario')
      sp.delete('check')
      sp.delete('group')
      sp.delete('ep')
    }
    const href = `/?${sp.toString()}`
    if (href !== `/${atlas.routeSearch}`) {
      try { atlas.replaceRoute(href) } catch { /* ignore mid-transition */ }
    }
  }, [workspace, blockVersions.length, projectId, project?.blocks, selectedBlockId, selectedVersionId, selectedVersionObj?.native_version_id, baselineVersionId, activeTab, epSyncTick, atlas.routeSearch, appliedRouteSearch, atlas.replaceRoute])

  // Consume shared snapshot for Timing page.
  useEffect(() => {
    if (!shareLink) return
    const shared = shareLink.consumePendingShare('timing')
    if (!shared) return
    const st = shared.state || {}
    if (typeof st.blockId === 'string' && st.blockId) wantedBlockRef.current = st.blockId
    if (typeof st.versionId === 'string' && st.versionId) wantedVersionRef.current = st.versionId
    if (typeof st.baselineVersionId === 'string' && st.baselineVersionId) wantedBaselineRef.current = st.baselineVersionId
    if (typeof st.activeTab === 'string') setActiveTab(parseTimingTab(st.activeTab))
    if (typeof st.loadedScope === 'string' && st.loadedScope) setLoadedScope(st.loadedScope)
    setEpJumpFilter({
      scenario: typeof st.scenario === 'string' && st.scenario ? st.scenario : undefined,
      checkType: parseTimingCheck(typeof st.checkType === 'string' ? st.checkType : null),
      pathGroup: typeof st.pathGroup === 'string' && st.pathGroup ? st.pathGroup : undefined,
      endpoint: typeof st.endpoint === 'string' && st.endpoint ? st.endpoint : undefined,
      violOnly: typeof st.violOnly === 'boolean' ? st.violOnly : undefined,
      query: typeof st.query === 'string' ? st.query : undefined,
      showLaunchClk: typeof st.showLaunchClk === 'boolean' ? st.showLaunchClk : undefined,
      showCaptureClk: typeof st.showCaptureClk === 'boolean' ? st.showCaptureClk : undefined,
    })
  }, [shareLink, shareLink?.pendingShare])

  // Register share snapshot collector for Timing page.
  useEffect(() => {
    if (!shareLink) return
    return shareLink.registerCollector('timing', () => {
      const catBlk = project?.blocks.find(b => b.area_id === selectedBlockId || b.id === selectedBlockId)
      const activeVer = blockVersions.find(v => v.id === selectedVersionId)
      const ep = epLiveRef.current
      const sp = new URLSearchParams({ page: 'timing' })
      if (projectId) sp.set('project', projectId)
      if (catBlk?.id || selectedBlockId) sp.set('block', catBlk?.id || selectedBlockId)
      if (selectedVersionId) sp.set('version', selectedVersionId)
      if (activeTab === 'trend' && baselineVersionId) sp.set('base', baselineVersionId)
      if (activeTab !== 'qor') sp.set('tab', activeTab)
      if (activeTab === 'endpoints') {
        if (ep.scenario && ep.scenario !== 'ALL' && ep.scenario !== '__ALL_WORST__') sp.set('scenario', ep.scenario)
        if (ep.checkType && ep.checkType !== 'all') sp.set('check', ep.checkType)
        if (ep.pathGroup && ep.pathGroup !== 'ALL') sp.set('group', ep.pathGroup)
        if (ep.endpoint) sp.set('ep', ep.endpoint)
      }
      return {
        projectId: projectId || null,
        blockId: catBlk?.id || null,
        versionId: activeVer?.native_version_id || null,
        href: `/?${sp.toString()}`,
        state: {
          blockId: selectedBlockId,
          versionId: selectedVersionId,
          baselineVersionId,
          activeTab,
          loadedScope,
          scenario: ep.scenario,
          checkType: ep.checkType,
          pathGroup: ep.pathGroup,
          violOnly: ep.violOnly,
          query: ep.query,
          endpoint: ep.endpoint,
          showLaunchClk: ep.showLaunchClk,
          showCaptureClk: ep.showCaptureClk,
        },
      }
    })
  }, [shareLink, projectId, project?.blocks, blockVersions, selectedBlockId, selectedVersionId, baselineVersionId, activeTab, loadedScope])

  // Load current version's DATIM2 pack on demand (envelope first, scenario chunks on click)
  useEffect(() => {
    const packRef = detail?.timing_pack
    if (!packRef?.artifact_id) {
      setCurrentPack(null)
      setPackError('')
      return
    }
    if (activeTab === 'qor') return
    const targetScope = activeTab === 'trend' ? (hasEnvelopeParts(packRef) ? 'envelope' : 'all') : loadedScope
    let cancelled = false
    setPackLoading(true)
    setPackError('')
    void loadPackByRef(packRef, targetScope)
      .then(p => { if (!cancelled) setCurrentPack(p) })
      .catch(e => { if (!cancelled) setPackError(e instanceof Error ? e.message : i18n.t('DATIM 해제 실패')) })
      .finally(() => { if (!cancelled) setPackLoading(false) })
    return () => { cancelled = true }
  }, [detail?.timing_pack, activeTab, loadedScope, loadPackByRef])

  // Load baseline version's DATIM1/DATIM2 pack on trend tab for client-side ECO diff
  useEffect(() => {
    if (activeTab !== 'trend' || !baselineVersionId) {
      setBaselinePack(null)
      return
    }
    const baseVer = blockVersions.find(v => v.id === baselineVersionId)
    const basePackRef = baseVer?.timing_pack
    if (!basePackRef?.artifact_id) {
      setBaselinePack(null)
      return
    }
    let cancelled = false
    const targetScope = hasEnvelopeParts(basePackRef) ? 'envelope' : 'all'
    void loadPackByRef(basePackRef, targetScope)
      .then(p => { if (!cancelled) setBaselinePack(p) })
      .catch(() => { if (!cancelled) setBaselinePack(null) })
    return () => { cancelled = true }
  }, [activeTab, baselineVersionId, blockVersions, loadPackByRef])

  const selectedBlock = workspace?.blocks.find(b => b.id === selectedBlockId)
  const blockSpec = selectedBlockId ? workspace?.specs[selectedBlockId]?.spec ?? null : null

  function handleRevisionChange(revKey: string) {
    const grp = revisionGroups.find(g => g.key === revKey)
    if (!grp || !grp.versions.length) return
    const nextVer = grp.versions[grp.versions.length - 1]
    setSelectedVersionId(nextVer.id)
    const idx = blockVersions.findIndex(v => v.id === nextVer.id)
    if (idx > 0) setBaselineVersionId(blockVersions[idx - 1].id)
  }

  function handleVersionSelect(verId: string) {
    setSelectedVersionId(verId)
    const idx = blockVersions.findIndex(v => v.id === verId)
    if (idx > 0 && blockVersions[idx - 1].id !== verId) {
      setBaselineVersionId(blockVersions[idx - 1].id)
    }
  }

  async function handleSaveSpec(spec: TimingSpec) {
    if (!areaProjectId || !selectedBlockId) return
    await auth.request(`/api/timing/projects/${encodeURIComponent(areaProjectId)}/blocks/${encodeURIComponent(selectedBlockId)}/spec`, {
      method: 'POST',
      body: JSON.stringify(spec),
    })
    await loadWorkspace()
  }

  async function handleWebUpload(payload: {
    net_ver: string
    revision: string
    layout: 'PRE' | 'POST'
    eco_num: string
    tool_name: string
    time_unit: 'ps' | 'ns'
    scenario: string
    summary_csv?: string
    qor_csv?: string
    timing_report_text?: string
  }) {
    if (!areaProjectId || !project || !selectedBlock) return
    await auth.request(`/api/timing/projects/${encodeURIComponent(areaProjectId)}/web-upload`, {
      method: 'POST',
      body: JSON.stringify({
        project: project.name,
        block: selectedBlock.name,
        register_version: true,
        ...payload,
      }),
    })
    await loadWorkspace()
  }

  async function handleLookupSdc(ep: DecodedTimingEndpoint): Promise<{ available: boolean; snippets: TimingSdcSnippet[]; reason?: string }> {
    if (!detail) return { available: false, snippets: [] }
    return auth.request(`/api/timing/versions/${encodeURIComponent(detail.id)}/sdc-snippets`, {
      method: 'POST',
      body: JSON.stringify({
        startpoint: ep.startpoint,
        endpoint: ep.endpoint,
        launch_clock: ep.launch_clock,
        capture_clock: ep.capture_clock,
        path_group: ep.path_group,
      }),
    })
  }

  function openInFloorplan(opts?: { scenario?: string; checkType?: TimingCheckType | 'all'; endpoint?: string }) {
    if (!projectId) return
    const url = new URL(window.location.origin + '/')
    url.searchParams.set('page', 'floorplan')
    url.searchParams.set('project', projectId)
    const targetBlock = project?.blocks?.find(b => b.area_id === selectedBlockId || b.id === selectedBlockId)
    if (targetBlock?.id || selectedBlockId) {
      url.searchParams.set('block', targetBlock?.id || selectedBlockId)
    }
    if (detail?.native_version_id || detail?.version_id) {
      url.searchParams.set('version', detail.native_version_id || detail.version_id || '')
    }
    if (detail?.eco_num || detail?.design_stage) {
      url.searchParams.set('eco', detail.eco_num || detail.design_stage || '')
    }
    url.searchParams.set('sta_open', '1')
    if (opts?.scenario && opts.scenario !== 'ALL' && opts.scenario !== '__ALL_WORST__') {
      url.searchParams.set('sta_scenario', opts.scenario)
    }
    if (opts?.checkType && opts.checkType !== 'all') {
      url.searchParams.set('sta_check', opts.checkType)
    }
    if (opts?.endpoint) {
      url.searchParams.set('sta_ep', opts.endpoint)
    }
    void navigate(url.pathname + url.search, auth.session?.user_id).catch(e => setError(String(e)))
  }

  const kpi = detail?.kpi
  const sR2r = detail ? pickSummaryMetric(detail, 'setup_r2r') : { cell: null, isUniq: false }
  const sIo = detail ? pickSummaryMetric(detail, 'setup_io') : { cell: null, isUniq: false }
  const hR2r = detail ? pickSummaryMetric(detail, 'hold_r2r') : { cell: null, isUniq: false }
  const hIo = detail ? pickSummaryMetric(detail, 'hold_io') : { cell: null, isUniq: false }
  const clkMttv = detail ? pickSummaryMetric(detail, 'clk_mttv') : { cell: null, isUniq: false }
  const dataMttv = detail ? pickSummaryMetric(detail, 'data_mttv') : { cell: null, isUniq: false }
  const maxCap = detail ? pickSummaryMetric(detail, 'max_cap') : { cell: null, isUniq: false }
  const cpc = detail ? pickSummaryMetric(detail, 'cpc') : { cell: null, isUniq: false }
  const gnoise = detail ? pickSummaryMetric(detail, 'gnoise') : { cell: null, isUniq: false }
  const minPulse = detail ? pickSummaryMetric(detail, 'min_pulse') : { cell: null, isUniq: false }

  const drvSiTotalNvp =
    (clkMttv.cell?.nvp ?? 0)
    + (dataMttv.cell?.nvp ?? 0)
    + (maxCap.cell?.nvp ?? 0)
    + (cpc.cell?.nvp ?? 0)
    + (gnoise.cell?.nvp ?? 0)
    + (minPulse.cell?.nvp ?? 0)
  const holdWorstWns =
    hR2r.cell?.wns !== null && hR2r.cell?.wns !== undefined && hIo.cell?.wns !== null && hIo.cell?.wns !== undefined
      ? Math.min(hR2r.cell.wns, hIo.cell.wns)
      : (hR2r.cell?.wns ?? hIo.cell?.wns ?? kpi?.hold_wns_ps ?? null)
  const holdNvpTotal =
    hR2r.cell?.nvp !== null || hIo.cell?.nvp !== null
      ? (hR2r.cell?.nvp ?? 0) + (hIo.cell?.nvp ?? 0)
      : (kpi?.hold_nvp ?? 0)

  return (
    <main className="tm-page" id="atlas-content">
      <header className="tm-topbar">
        <div className="tm-title-row">
          <h1>{t('Timing · STA 분석')}</h1>
          {detail?.timing_pack && (
            <Badge variant="outline" title={t('{{format}} 압축 바이너리 팩 · 브라우저 로컬 해제', { format: detail.timing_pack.format ?? 'DATIM1' })}>
              {detail.timing_pack.format ?? 'DATIM1'} {(detail.timing_pack.compressed_bytes / 1024).toFixed(1)} KB ({detail.timing_pack.endpoint_count.toLocaleString()} EP / {detail.timing_pack.trace_count} Trace)
            </Badge>
          )}
        </div>
        <div className="tm-toolbar">
          <Button variant="outline" size="sm" onClick={() => setSpecDialogOpen(true)} disabled={!selectedBlockId}>
            <SlidersHorizontal size={14} /> {t('Spec 설정')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => setUploadDialogOpen(true)}>
            <Upload size={14} /> {t('업로드 / CLI')}
          </Button>
          <Button variant="outline" size="sm" onClick={() => void loadWorkspace()} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />{t('새로고침')}
          </Button>
        </div>
      </header>

      <section className="atlas-scope atlas-scope-inline" aria-label={t('조회 범위')}>
        <div className="atlas-scope-fields">
          {projects.length > 0 && (
            <label>{t('프로젝트')}<select
              aria-label={t('프로젝트 선택')}
              value={projectId}
              onChange={e => setProjectId(e.target.value)}
            >
              {projects.map(p => <option key={p.id} value={p.id}>{formatProjectOptionLabel(p, atlas.projectPreferences)}</option>)}
            </select></label>
          )}
          {workspace && workspace.blocks.length > 0 && (
            <label>{t('블록')}<select
              aria-label={t('블록 선택')}
              value={selectedBlockId}
              onChange={e => setSelectedBlockId(e.target.value)}
            >
              {workspace.blocks.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select></label>
          )}
          {revisionGroups.length > 0 && (
            <label>Revision<select
              aria-label={t('Revision 선택')}
              value={activeRevisionGroup?.key || ''}
              onChange={e => handleRevisionChange(e.target.value)}
            >
              {revisionGroups.map(g => <option key={g.key} value={g.key}>{g.label}</option>)}
            </select></label>
          )}
          {activeRevisionGroup && activeRevisionGroup.versions.length > 0 && (
            <label>ECO<select
              aria-label={t('ECO 버전 선택')}
              value={selectedVersionId}
              onChange={e => handleVersionSelect(e.target.value)}
            >
              {activeRevisionGroup.versions.map(v => <option key={v.id} value={v.id}>{buildEcoLabel(v)}</option>)}
            </select></label>
          )}
        </div>
      </section>

      {error && !workspace && <div className="tm-error-banner" role="alert">{error}</div>}
      <Toast tone="error" message={workspace ? error : ''} onDismiss={() => setError('')} />

      {kpi && detail ? (
        <>
          <section className="tm-kpi-ribbon tm-kpi-compact" aria-label={t('핵심 Timing KPI')}>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">
                setup(r2r) <em className="tm-kpi-src">{sR2r.isUniq ? 'Total(uniq)' : 'Total'}</em>
              </span>
              <strong className={(sR2r.cell?.wns ?? 0) < -50 ? 'tm-val-crit' : (sR2r.cell?.wns ?? 0) < 0 ? 'tm-val-warn' : 'tm-val-ok'}>
                {formatSignoffSlack(sR2r.cell?.wns, 'setup_r2r', unitMode, { showUnit: true })}
              </strong>
              <small className="tm-muted">
                TNS {formatSignoffSlack(sR2r.cell?.tns, 'setup_r2r', unitMode, { compactTns: true, showUnit: true })} · NVP {sR2r.cell?.nvp !== null && sR2r.cell?.nvp !== undefined ? sR2r.cell.nvp.toLocaleString() : '—'}
              </small>
            </div>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">
                setup(io) <em className="tm-kpi-src">{sIo.isUniq ? 'Total(uniq)' : 'Total'}</em>
              </span>
              <strong className={(sIo.cell?.wns ?? 0) < -50 ? 'tm-val-crit' : (sIo.cell?.wns ?? 0) < 0 ? 'tm-val-warn' : 'tm-val-ok'}>
                {formatSignoffSlack(sIo.cell?.wns, 'setup_io', unitMode, { showUnit: true })}
              </strong>
              <small className="tm-muted">
                TNS {formatSignoffSlack(sIo.cell?.tns, 'setup_io', unitMode, { compactTns: true, showUnit: true })} · NVP {sIo.cell?.nvp !== null && sIo.cell?.nvp !== undefined ? sIo.cell.nvp.toLocaleString() : '—'}
              </small>
            </div>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">
                hold(r2r / io) <em className="tm-kpi-src">{hR2r.isUniq || hIo.isUniq ? 'Total(uniq)' : 'Total'}</em>
              </span>
              <strong className={(holdWorstWns ?? 0) < 0 ? 'tm-val-crit' : 'tm-val-ok'}>
                {formatSignoffSlack(holdWorstWns, 'hold_r2r', unitMode, { showUnit: true })}
              </strong>
              <small className="tm-muted">
                r2r NVP {hR2r.cell?.nvp ?? '—'} · io NVP {hIo.cell?.nvp ?? '—'} ({t('합 {{count}}', { count: holdNvpTotal.toLocaleString() })})
              </small>
            </div>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">
                MTTV · Cap · CPC · gnoise · MPW <em className="tm-kpi-src">{detail.signoff_summary?.uniq_source !== 'unavailable' ? 'Total(uniq)' : 'Total'}</em>
              </span>
              <strong className={drvSiTotalNvp > 0 ? 'tm-val-warn' : 'tm-val-ok'}>
                {t('{{count}}건', { count: drvSiTotalNvp.toLocaleString() })}
              </strong>
              <small className="tm-muted">
                clk {clkMttv.cell?.nvp ?? '—'} · data {dataMttv.cell?.nvp ?? '—'} · cap {maxCap.cell?.nvp ?? '—'} · cpc {cpc.cell?.nvp ?? '—'} · gn {gnoise.cell?.nvp ?? '—'} · mpw {minPulse.cell?.nvp ?? '—'}
              </small>
            </div>
            <div className="tm-kpi-card">
              <span className="tm-kpi-lbl">{t('목표 Spec 판정')}</span>
              <strong className={detail.spec_eval.status === 'PASS' ? 'tm-val-ok' : 'tm-val-crit'}>
                {detail.spec_eval.status === 'PASS' ? (
                  <span className="tm-inline-icon"><CheckCircle2 size={17} /> PASS</span>
                ) : (
                  <span className="tm-inline-icon"><AlertTriangle size={17} /> FAIL</span>
                )}
              </strong>
              <small className="tm-muted">
                {t('{{count}}개 Mode×Corner · {{toolName}}', { count: detail.signoff_summary?.rows.length ?? kpi.scenario_count, toolName: detail.tool_name })}
              </small>
            </div>
          </section>

          <nav className="tm-tabs" aria-label={t('Timing 분석 탭')}>
            <button type="button" className={`tm-tab${activeTab === 'qor' ? ' is-active' : ''}`} onClick={() => setActiveTab('qor')}>
              {t('Overall · Signoff 요약표')}
            </button>
            <button type="button" className={`tm-tab${activeTab === 'endpoints' ? ' is-active' : ''}`} onClick={() => setActiveTab('endpoints')}>
              {t('위반 엔드포인트 · Path Trace ({{endpointCount}})', { endpointCount: detail.timing_pack?.endpoint_count ?? 0 })}
            </button>
            <button type="button" className={`tm-tab${activeTab === 'trend' ? ' is-active' : ''}`} onClick={() => setActiveTab('trend')}>
              {t('추이 · Total(uniq) & ECO Diff ({{blockVersionCount}})', { blockVersionCount: blockVersions.length })}
            </button>
          </nav>

          {activeTab === 'qor' && (
            <TimingQorMatrix
              detail={detail}
              unitMode={unitMode}
              onUnitModeChange={setUnitMode}
              onSelectScenarioGroup={(sc, ct, pg, pathFilter) => {
                setEpJumpFilter({ scenario: sc, checkType: ct, pathGroup: pg, pathClass: pathFilter || 'all' })
                setLoadedScope(
                  sc === '__ALL_WORST__'
                    ? (hasEnvelopeParts(detail.timing_pack) ? 'envelope' : 'all')
                    : sc === 'ALL'
                      ? (hasEnvelopeParts(detail.timing_pack) ? 'envelope' : 'all')
                      : sc,
                )
                setActiveTab('endpoints')
              }}
              onOpenFloorplan={opts => openInFloorplan(opts)}
            />
          )}

          {activeTab === 'endpoints' && (
            <TimingEndpointsAndTrace
              pack={currentPack}
              loading={packLoading}
              error={packError}
              availableScenarios={detail.timing_pack?.scenarios || detail.kpi.scenarios || []}
              hasEnvelope={hasEnvelopeParts(detail.timing_pack)}
              loadedScope={loadedScope}
              onSelectScenarioScope={setLoadedScope}
              initialScenario={epJumpFilter.scenario}
              initialCheckType={epJumpFilter.checkType}
              initialPathGroup={epJumpFilter.pathGroup}
              initialPathClass={epJumpFilter.pathClass}
              initialEndpoint={epJumpFilter.endpoint}
              initialViolOnly={epJumpFilter.violOnly}
              initialQuery={epJumpFilter.query}
              initialShowLaunchClk={epJumpFilter.showLaunchClk}
              initialShowCaptureClk={epJumpFilter.showCaptureClk}
              onStateChange={snap => {
                epLiveRef.current = snap
                setEpSyncTick(v => v + 1)
              }}
              onLookupSdc={handleLookupSdc}
              onOpenInFloorplan={ep => openInFloorplan({ scenario: ep.scenario, checkType: ep.check_type, endpoint: ep.endpoint })}
            />
          )}

          {activeTab === 'trend' && (
            <TimingTrendCompare
              versions={blockVersions}
              currentId={selectedVersionId}
              baselineId={baselineVersionId}
              unitMode={unitMode}
              onUnitModeChange={setUnitMode}
              onSelectVersion={handleVersionSelect}
              onSelectBaseline={setBaselineVersionId}
              currentPack={currentPack}
              baselinePack={baselinePack}
            />
          )}
        </>
      ) : (
        <section className="tm-card tm-empty-hero">
          <Cpu size={32} />
          <h2>{t('아직 업로드된 Timing / STA 데이터가 없습니다')}</h2>
          <p className="tm-muted">
            <Trans t={t} i18nKey="VWP CLI(<code>bin/timing</code>)로 PrimeTime / Tempus / Innovus 리포트를 파싱·압축(<code2>DATIM1</code2>)해 올리거나, 상단 <b>업로드 / CLI</b> 버튼으로 테스트 데이터를 바로 등록할 수 있습니다." components={{ code: <code />, code2: <code />, b: <b /> }} />
          </p>
          <Button onClick={() => setUploadDialogOpen(true)}>
            <Upload size={15} /> {t('Timing 업로드 안내 열기')}
          </Button>
        </section>
      )}

      <TimingSpecDialog
        open={specDialogOpen}
        onOpenChange={setSpecDialogOpen}
        blockName={selectedBlock?.name || ''}
        initialSpec={blockSpec}
        onSave={handleSaveSpec}
      />

      <TimingUploadDialog
        open={uploadDialogOpen}
        onOpenChange={setUploadDialogOpen}
        projectName={workspace?.project_name || project?.name || 'PROJECT'}
        blockName={selectedBlock?.name || 'BLOCK'}
        canWebUpload={Boolean(workspace?.can_write)}
        onWebUpload={handleWebUpload}
      />
    </main>
  )
}
