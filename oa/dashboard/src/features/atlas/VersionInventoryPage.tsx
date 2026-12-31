import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Download,
  FileSpreadsheet,
  FileText,
  Layers3,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Zap,
} from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { formatProjectOptionLabel, useAtlasScopedProject } from './atlasContext'
import { useShareLink } from './shareLinkContext'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { getStageSpec, type DesignStep } from '@/features/floorplan/designSteps'
import { formatPsAsNs, formatPsAsNsCompact } from '@/features/timing/timingUnits'
import WorkspaceRemoval from '@/features/workspace/WorkspaceRemoval'
import { formatFamilyLabel, getSanityItemMeta } from '@/features/workspace/sanityItemRegistry'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { extractErrorMessage } from '@/lib/apiErrors'
import { downloadBlob } from '@/lib/download'
import { formatKoDateTime } from '@/lib/utils'
import { Toast } from '@/components/ui/toast'
import { Trans, useTranslation } from 'react-i18next'

type InventoryUpload = {
  id: string
  state: string
  execution_name?: string | null
  original_filename?: string | null
  uploaded_by?: string | null
  corner_label: string
  is_area_only: boolean
  is_power_layer: boolean
  storage_mode: string
  has_power: boolean
  eco_num?: string | null
  row_count?: number | null
  original_byte_length?: number | null
  compressed_byte_length?: number | null
  snapshot_id?: string | null
  created_at?: string | null
}

type InventoryCorner = {
  label: string
  is_area_only: boolean
  is_power_layer: boolean
  count: number
  latest_upload_id: string
  latest_created_at?: string | null
}

type InventoryPhysicalStep = {
  fp_version_id: string
  step: DesignStep
  eco_num?: string | null
  overall_verdict: 'PENDING' | 'PASS' | 'WARN' | 'ACTION'
  has_cell_pack: boolean
  has_cts_pack: boolean
  tool_name?: string | null
  updated_at?: string | null
  step_kpi?: Record<string, unknown> | null
}

type InventoryItem = {
  block_id: string
  block_name: string
  block_area_id?: string | null
  version_id: string
  area_version_id?: string | null
  net_ver: string
  revision: string
  layout: string
  eco_num?: string | null
  is_por: boolean
  por_revision: number
  created_at?: string | null
  sanity: { total: number; pass: number; warn: number; fail: number; missing: number; latest_at?: string | null }
  area_power: {
    has_area: boolean
    has_power: boolean
    area_base_count: number
    power_layer_count: number
    failed_count: number
    total_uploads: number
    latest_at?: string | null
    corners: InventoryCorner[]
    uploads: InventoryUpload[]
  }
  physical?: {
    step_count: number
    latest_at?: string | null
    steps: InventoryPhysicalStep[]
  }
  timing?: {
    tm_summary_id: string
    tool_name: string
    scenario_count: number
    setup_wns_ps?: number | null
    setup_tns_ps?: number | null
    setup_nvp: number
    hold_wns_ps?: number | null
    hold_nvp: number
    drv_total_count: number
    effective_freq_mhz?: number | null
    has_pack: boolean
    updated_at?: string | null
  } | null
  latest_activity_at?: string | null
}

type InventoryResponse = {
  project: { id: string; name: string; description?: string; process?: string | null; can_write: boolean; can_manage: boolean; area_id?: string | null }
  area_enabled: boolean
  summary: { total_blocks: number; total_versions: number; por_count: number; with_reports: number; with_area: number; with_power: number; with_physical?: number; with_timing?: number; empty_versions: number }
  items: InventoryItem[]
}

type AtlasReportSummary = {
  id: string
  item_id?: string | null
  family?: string | null
  rule?: string | null
  check_status?: string | null
  parse_status?: string | null
  record_count?: number | null
  eco?: string | null
}

type UploadDeletePreview = {
  upload_id: string
  execution_name?: string | null
  original_filename?: string | null
  is_power_layer: boolean
  counts: { dependent_power_layers: number; snapshot_siblings: number; comparisons: number; tracking_records: number }
  is_standalone_unused: boolean
  delete_available: boolean
  can_delete: boolean
  can_force_delete: boolean
}

type StatusFilter = 'all' | 'por' | 'sanity' | 'area' | 'power' | 'timing' | 'physical' | 'empty'

const formatTime = (value?: string | null) => formatKoDateTime(value)
const formatBytes = (value?: number | null) => {
  if (value == null) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(2)} MB`
}

const VALID_STATUS_FILTERS = new Set<StatusFilter>(['all', 'por', 'sanity', 'area', 'power', 'timing', 'physical', 'empty'])
function parseStatusFilter(raw: string | null): StatusFilter {
  return raw && VALID_STATUS_FILTERS.has(raw as StatusFilter) ? (raw as StatusFilter) : 'all'
}

export default function VersionInventoryPage() {
  const { t } = useTranslation()
  const { atlas, projects, projectId: selectedProjectId, setProjectId: setSelectedProjectId, project: currentProject } = useAtlasScopedProject()
  const shareLink = useShareLink()
  const auth = useDashboardAuth(true)
  const navigate = useDashboardNavigation()
  const catalog = atlas.catalog

  const [selectedBlockId, setSelectedBlockId] = useState(() => new URLSearchParams(atlas.routeSearch).get('block') || '')
  const [search, setSearch] = useState(() => new URLSearchParams(atlas.routeSearch).get('q') || '')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(() => parseStatusFilter(new URLSearchParams(atlas.routeSearch).get('status')))
  const [appliedRouteSearch, setAppliedRouteSearch] = useState(atlas.routeSearch)
  const [data, setData] = useState<InventoryResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [reportsByVer, setReportsByVer] = useState<Record<string, { loading: boolean; items: AtlasReportSummary[]; error?: string }>>({})
  const [deletingUpload, setDeletingUpload] = useState<InventoryUpload | null>(null)
  const [porTarget, setPorTarget] = useState<InventoryItem | null>(null)
  const pendingExpandedRef = useRef<string[] | null>(null)

  useEffect(() => {
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'versions') return
    const nextBlock = sp.get('block') || ''
    const nextStatus = parseStatusFilter(sp.get('status'))
    const nextQ = sp.get('q') || ''
    setSelectedBlockId(prev => (prev === nextBlock ? prev : nextBlock))
    setStatusFilter(prev => (prev === nextStatus ? prev : nextStatus))
    setSearch(prev => (prev === nextQ ? prev : nextQ))
    setAppliedRouteSearch(atlas.routeSearch)
  }, [atlas.routeSearch])

  useEffect(() => {
    if (appliedRouteSearch !== atlas.routeSearch) return
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'versions') return
    if (selectedBlockId) sp.set('block', selectedBlockId)
    else sp.delete('block')
    if (statusFilter !== 'all') sp.set('status', statusFilter)
    else sp.delete('status')
    if (search.trim()) sp.set('q', search.trim())
    else sp.delete('q')
    const href = `/?${sp.toString()}`
    if (href !== `/${atlas.routeSearch}`) {
      try { atlas.replaceRoute(href) } catch { /* ignore mid-transition */ }
    }
  }, [selectedBlockId, statusFilter, search, atlas.routeSearch, appliedRouteSearch, atlas.replaceRoute])

  useEffect(() => {
    if (!shareLink) return
    const shared = shareLink.consumePendingShare('versions')
    if (!shared) return
    const st = shared.state || {}
    if (typeof st.blockId === 'string') setSelectedBlockId(st.blockId)
    if (typeof st.statusFilter === 'string') setStatusFilter(parseStatusFilter(st.statusFilter))
    if (typeof st.search === 'string') setSearch(st.search)
    if (Array.isArray(st.expanded)) {
      pendingExpandedRef.current = st.expanded.filter((v): v is string => typeof v === 'string').slice(0, 50)
    }
  }, [shareLink, shareLink?.pendingShare])

  useEffect(() => {
    if (!shareLink) return
    return shareLink.registerCollector('versions', () => {
      const sp = new URLSearchParams({ page: 'versions' })
      if (selectedProjectId) sp.set('project', selectedProjectId)
      if (selectedBlockId) sp.set('block', selectedBlockId)
      if (statusFilter !== 'all') sp.set('status', statusFilter)
      if (search.trim()) sp.set('q', search.trim())
      return {
        projectId: selectedProjectId || null,
        blockId: selectedBlockId || null,
        href: `/?${sp.toString()}`,
        state: {
          blockId: selectedBlockId,
          statusFilter,
          search: search.trim(),
          expanded: [...expanded].slice(0, 50),
        },
      }
    })
  }, [shareLink, selectedProjectId, selectedBlockId, statusFilter, search, expanded])

  useEffect(() => {
    if (selectedBlockId && currentProject && !currentProject.blocks.some(b => b.id === selectedBlockId)) {
      setSelectedBlockId('')
    }
  }, [currentProject, selectedBlockId])

  const loadInventory = useCallback(async () => {
    if (!selectedProjectId) { setData(null); return }
    setLoading(true); setError('')
    try {
      const qs = selectedBlockId ? `?block_id=${encodeURIComponent(selectedBlockId)}` : ''
      const res = await auth.request<InventoryResponse>(`/api/atlas/projects/${encodeURIComponent(selectedProjectId)}/version-inventory${qs}`)
      setData(res)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [auth.request, selectedProjectId, selectedBlockId])

  useEffect(() => {
    setExpanded(new Set())
    setReportsByVer({})
    void loadInventory()
  }, [loadInventory])

  const loadReportsForVersion = useCallback(async (item: InventoryItem) => {
    const key = `${item.block_id}:${item.version_id}`
    setReportsByVer(prev => ({ ...prev, [key]: { loading: true, items: prev[key]?.items || [] } }))
    try {
      const res = await auth.request<{ items: AtlasReportSummary[] }>(
        `/api/atlas/reports?project_id=${encodeURIComponent(selectedProjectId)}&block_id=${encodeURIComponent(item.block_id)}&version_id=${encodeURIComponent(item.version_id)}&limit=100`,
      )
      setReportsByVer(prev => ({ ...prev, [key]: { loading: false, items: res.items || [] } }))
    } catch (cause) {
      setReportsByVer(prev => ({ ...prev, [key]: { loading: false, items: [], error: cause instanceof Error ? cause.message : String(cause) } }))
    }
  }, [auth.request, selectedProjectId])

  useEffect(() => {
    if (!data || !pendingExpandedRef.current?.length) return
    const wanted = new Set(pendingExpandedRef.current)
    pendingExpandedRef.current = null
    const matched = data.items.filter(item => wanted.has(`${item.block_id}:${item.version_id}`))
    if (!matched.length) return
    setExpanded(new Set(matched.map(item => `${item.block_id}:${item.version_id}`)))
    for (const item of matched) void loadReportsForVersion(item)
  }, [data, loadReportsForVersion])

  function toggleRow(item: InventoryItem) {
    const key = `${item.block_id}:${item.version_id}`
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
        if (!reportsByVer[key]) void loadReportsForVersion(item)
      }
      return next
    })
  }

  async function downloadUpload(upload: InventoryUpload) {
    try {
      const blob = await auth.request<Blob>(`/api/area-power/uploads/${encodeURIComponent(upload.id)}/download`, undefined, 'blob')
      downloadBlob(blob, `${upload.id}.csv.gz`)
    } catch (cause) {
      setError(extractErrorMessage(cause, String(cause)))
    }
  }

  async function openScoped(page: string, item: InventoryItem, step?: DesignStep) {
    const url = new URL(location.origin + '/')
    url.searchParams.set('page', page)
    url.searchParams.set('project', selectedProjectId)
    url.searchParams.set('block', item.block_id)
    url.searchParams.set('version', item.version_id)
    if (step) url.searchParams.set('step', step)
    await navigate(url.pathname + url.search, auth.session?.user_id).catch(cause => setError(String(cause)))
  }

  const blocks = currentProject?.blocks || []
  const isSSO = auth.session?.auth_method === 'sso'
  const canWrite = Boolean(data?.project.can_write || data?.project.can_manage)
  const logsPage = catalog?.local_mode ? 'review' : 'workbench'

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (data?.items || []).filter(item => {
      const physCount = item.physical?.step_count || 0
      if (statusFilter === 'por' && !item.is_por) return false
      if (statusFilter === 'sanity' && item.sanity.total === 0) return false
      if (statusFilter === 'area' && !item.area_power.has_area) return false
      if (statusFilter === 'power' && !item.area_power.has_power) return false
      if (statusFilter === 'timing' && !item.timing) return false
      if (statusFilter === 'physical' && physCount === 0) return false
      if (statusFilter === 'empty' && (item.sanity.total > 0 || item.area_power.total_uploads > 0 || physCount > 0 || Boolean(item.timing))) return false
      if (needle) {
        const hay = `${item.block_name} ${item.net_ver} ${item.revision} ${item.eco_num || ''} ${item.layout}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [data, search, statusFilter])

  return (
    <main className="atlas-home">
      <section className="atlas-home-heading">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1>{t('버전 · 자료 현황')}</h1>
          {data && (
            <span className="text-xs text-muted-foreground">
              <Trans t={t} i18nKey="버전 <strong>{{totalVersions}}</strong> · PoR <strong2>{{porCount}}/{{totalBlocks}}</strong2> · Sanity <strong3>{{withReports}}</strong3> · Area <strong4>{{withArea}}</strong4> · Power <strong5>{{withPower}}</strong5> · Timing <strong6>{{withTiming}}</strong6> · 물리 Step <strong7>{{withPhysical}}</strong7><detail />" values={{ totalVersions: data.summary.total_versions, porCount: data.summary.por_count, totalBlocks: data.summary.total_blocks, withReports: data.summary.with_reports, withArea: data.summary.with_area, withPower: data.summary.with_power, withTiming: data.summary.with_timing ?? 0, withPhysical: data.summary.with_physical ?? 0 }} components={{ strong: <strong />, strong2: <strong />, strong3: <strong />, strong4: <strong />, strong5: <strong />, strong6: <strong />, strong7: <strong />, detail: <>{data.summary.empty_versions > 0 ? <> {t('· 빈 버전')} <strong>{data.summary.empty_versions}</strong></> : null}</> }} />
            </span>
          )}
        </div>
        <div className="atlas-actions">
          <button type="button" className="atlas-button secondary" disabled={loading} onClick={() => void loadInventory()}>
            <RefreshCw size={15} />{t('새로고침')}
          </button>
        </div>
      </section>

      {error && !data && <p className="atlas-message error" role="alert">{error}</p>}
      <Toast tone="error" message={data ? error : ''} onDismiss={() => setError('')} />
      <Toast message={notice} onDismiss={() => setNotice('')} />

      <section className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2" aria-label={t('필터')}>
        <select
          aria-label={t('프로젝트')}
          className="studio-native-select"
          value={selectedProjectId}
          onChange={e => { setSelectedProjectId(e.target.value); setSelectedBlockId('') }}
        >
          {!projects.length && <option value="">{t('프로젝트 없음')}</option>}
          {projects.map(p => <option key={p.id} value={p.id}>{formatProjectOptionLabel(p, atlas.projectPreferences)}</option>)}
        </select>
        <select aria-label={t('블록')} className="studio-native-select" value={selectedBlockId} onChange={e => setSelectedBlockId(e.target.value)}>
          <option value="">{t('전체 블록 ({{blockCount}})', { blockCount: blocks.length })}</option>
          {blocks.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <div className="relative min-w-[180px] flex-1">
          <Search size={14} className="pointer-events-none absolute left-2.5 top-2 text-muted-foreground" />
          <Input className="h-8 pl-8 text-xs" placeholder={t('NET_VER / REV / ECO / 블록')} value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-1">
          {([
            ['all', t('전체')],
            ['por', 'PoR'],
            ['sanity', 'Sanity'],
            ['area', 'Area'],
            ['power', 'Power'],
            ['timing', 'Timing'],
            ['physical', 'Floorplan'],
            ['empty', t('빈 버전')],
          ] as [StatusFilter, string][]).map(([key, label]) => (
            <Button key={key} size="sm" variant={statusFilter === key ? 'default' : 'outline'} onClick={() => setStatusFilter(key)}>
              {label}
            </Button>
          ))}
        </div>
      </section>

      <section className="overflow-x-auto rounded-lg border border-border bg-card">
        {loading && !data ? (
          <p className="p-6 text-sm text-muted-foreground" role="status">{t('버전 현황을 불러오고 있습니다…')}</p>
        ) : !filtered.length ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            <Layers3 className="mx-auto mb-2 opacity-50" size={24} />
            {t('조건에 맞는 버전이 없습니다.')}
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="whitespace-nowrap border-b border-border bg-muted/40 text-muted-foreground">
                <th className="w-8 px-3 py-2.5"></th>
                <th className="px-3 py-2.5">{t('블록')}</th>
                <th className="px-3 py-2.5">NET_VER · REVISION · ECO</th>
                <th className="px-3 py-2.5">{t('Sanity 보고서')}</th>
                <th className="px-3 py-2.5">{t('Area 기준')}</th>
                <th className="px-3 py-2.5">{t('Power 코너')}</th>
                <th className="px-3 py-2.5">Timing (STA)</th>
                <th className="px-3 py-2.5">{t('Floorplan (물리)')}</th>
                <th className="px-3 py-2.5">{t('최근 갱신')}</th>
                <th className="px-3 py-2.5 text-right">{t('빠른 이동')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(item => {
                const key = `${item.block_id}:${item.version_id}`
                const isOpen = expanded.has(key)
                const reportState = reportsByVer[key]
                const areaBaseUploads = item.area_power.uploads.filter(u => !u.is_power_layer)
                const powerLayerUploads = item.area_power.uploads.filter(u => u.is_power_layer)
                const powerCorners = item.area_power.corners.filter(c => !c.is_area_only)
                const latestAreaBase = areaBaseUploads.find(u => u.state === 'ready') || areaBaseUploads[0]
                const physSteps = item.physical?.steps || []
                const latestPhysStep = physSteps.length > 1 ? physSteps[physSteps.length - 1].step : undefined
                return (
                  <Fragment key={key}>
                    <tr
                      className={`cursor-pointer border-b border-border transition-colors hover:bg-muted/30 ${isOpen ? 'bg-muted/20' : ''}`}
                      onClick={() => toggleRow(item)}
                    >
                      <td className="px-3 py-2.5 text-muted-foreground">{isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-medium">{item.block_name}</td>
                      <td className="px-3 py-2.5">
                        <div
                          className="flex min-w-[19rem] max-w-[26rem] flex-wrap items-center gap-1.5"
                          title={[item.net_ver, item.revision, item.eco_num, item.layout].filter(Boolean).join(' · ')}
                        >
                          <strong className="max-w-full truncate">{item.net_ver}</strong>
                          <span className="max-w-full truncate text-muted-foreground">{item.revision}</span>
                          {item.eco_num && <Badge variant="outline" className="block max-w-[14rem] truncate">{item.eco_num}</Badge>}
                          <Badge variant="secondary">{item.layout}</Badge>
                          {item.is_por && <Badge className="gap-1"><ShieldCheck size={11} />PoR</Badge>}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        {item.sanity.total > 0 ? (
                          <div className="flex items-center gap-1 whitespace-nowrap">
                            <strong>{item.sanity.total}</strong>
                            {item.sanity.pass > 0 && <Badge variant="outline">P {item.sanity.pass}</Badge>}
                            {item.sanity.warn > 0 && <Badge variant="secondary">W {item.sanity.warn}</Badge>}
                            {item.sanity.fail > 0 && <Badge variant="destructive">F {item.sanity.fail}</Badge>}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {item.area_power.has_area ? (
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant="outline">
                              {latestAreaBase?.is_area_only ? t('전용') : t('기준')}
                              {item.area_power.area_base_count > 1 ? ` ×${item.area_power.area_base_count}` : ''}
                            </Badge>
                            {latestAreaBase?.row_count != null && (
                              <span className="text-[11px] text-muted-foreground">{t('{{count}}행', { count: latestAreaBase.row_count.toLocaleString() })}</span>
                            )}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {powerCorners.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1">
                            {powerCorners.map(c => (
                              <span key={c.label} className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                                {c.label}{c.count > 1 ? ` ×${c.count}` : ''}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2" onClick={e => e.stopPropagation()}>
                        {item.timing ? (
                          <button
                            type="button"
                            className={`cursor-pointer rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold transition hover:brightness-95 ${
                              (item.timing.setup_wns_ps ?? 0) < -50 || (item.timing.hold_wns_ps ?? 0) < 0
                                ? 'border-red-500/50 bg-red-500/10 text-red-700 dark:text-red-300'
                                : (item.timing.setup_wns_ps ?? 0) < 0
                                  ? 'border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                  : 'border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            }`}
                            title={t('Setup WNS {{setupWnsNs}}ns / NVP {{setupNvp}} · Hold WNS {{holdWnsNs}}ns · DRV {{count}}건', { setupWnsNs: formatPsAsNs(item.timing.setup_wns_ps, { unit: false }), setupNvp: item.timing.setup_nvp, holdWnsNs: formatPsAsNs(item.timing.hold_wns_ps, { unit: false }), count: item.timing.drv_total_count })}
                            onClick={() => void openScoped('timing', item)}
                          >
                            WNS {item.timing.setup_wns_ps != null ? formatPsAsNsCompact(item.timing.setup_wns_ps, { space: false }) : '—'} · NVP {item.timing.setup_nvp}
                          </button>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2" onClick={e => e.stopPropagation()}>
                        {physSteps.length > 0 ? (
                          <div className="flex min-w-[5.5rem] flex-wrap items-center gap-1">
                            {physSteps.map(st => {
                              const spec = getStageSpec(st.eco_num || st.step)
                              const verdictColor = st.overall_verdict === 'PASS'
                                ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                                : st.overall_verdict === 'WARN'
                                  ? 'border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                  : st.overall_verdict === 'ACTION'
                                    ? 'border-red-500/50 bg-red-500/10 text-red-700 dark:text-red-300'
                                    : 'border-primary/40 bg-primary/10 text-foreground'
                              const badgeText = physSteps.length === 1
                                ? `${st.overall_verdict}${st.has_cts_pack ? ' · CTS' : ''}${st.tool_name ? ` · ${st.tool_name.toUpperCase()}` : ''}`
                                : spec.shortLabel
                              return (
                                <button
                                  key={st.fp_version_id}
                                  type="button"
                                  className={`cursor-pointer rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold transition hover:brightness-95 ${verdictColor}`}
                                  title={t('{{label}} ({{titleKo}}) · 판정 {{overallVerdict}}{{hasCtsPack}}{{toolName}} — 클릭해 리뷰 열기', { label: spec.label, titleKo: spec.titleKo, overallVerdict: st.overall_verdict, hasCtsPack: st.has_cts_pack ? ' · CTS' : '', toolName: st.tool_name ? ` · ${st.tool_name.toUpperCase()}` : '' })}
                                  onClick={() => void openScoped('floorplan', item, physSteps.length > 1 ? st.step : undefined)}
                                >
                                  {badgeText}
                                </button>
                              )
                            })}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{formatTime(item.latest_activity_at)}</td>
                      <td className="px-3 py-2 text-right" onClick={e => e.stopPropagation()}>
                        <div className="inline-flex items-center gap-1">
                          <Button size="sm" variant="ghost" onClick={() => void openScoped(logsPage, item)}>{t('로그')}<ArrowRight size={12} /></Button>
                          {data?.area_enabled && <Button size="sm" variant="ghost" onClick={() => void openScoped('area-power', item)}>{t('비교')}<ArrowRight size={12} /></Button>}
                          {data?.area_enabled && <Button size="sm" variant="ghost" onClick={() => void openScoped('timing', item)}>{t('타이밍')}<ArrowRight size={12} /></Button>}
                          {data?.area_enabled && <Button size="sm" variant="ghost" onClick={() => void openScoped('floorplan', item, latestPhysStep)}>{t('물리')}<ArrowRight size={12} /></Button>}
                        </div>
                      </td>
                    </tr>

                    {isOpen && (
                      <tr className="border-b border-border bg-muted/10">
                        <td colSpan={10} className="p-3">
                          <div className="space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                              <div className="min-w-0 flex-1 break-all text-xs font-medium">
                                {item.block_name} / {item.net_ver} · {item.revision} {item.eco_num ? `(${item.eco_num})` : ''}
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                {canWrite && !item.is_por && (
                                  <Button size="sm" variant="outline" onClick={() => setPorTarget(item)}>
                                    <ShieldCheck size={14} />{t('PoR 지정')}
                                  </Button>
                                )}
                                {isSSO && canWrite && (
                                  <WorkspaceRemoval
                                    base={`/blocks/${item.block_id}/versions/${item.version_id}`}
                                    title={`${item.block_name} · ${item.net_ver} · ${item.revision}`}
                                    kind="version"
                                    onRemoved={() => {
                                      setNotice(t('버전 {{netVer}} · {{revision}}을 삭제했습니다.', { netVer: item.net_ver, revision: item.revision }))
                                      void atlas.reload()
                                      void loadInventory()
                                    }}
                                    onAccessDenied={() => void loadInventory()}
                                  />
                                )}
                              </div>
                            </div>

                            <div className="grid items-start gap-3 lg:grid-cols-3">
                              <div className="rounded-md border border-border bg-background p-2.5">
                                <div className="mb-1.5 flex items-center gap-1.5 font-medium">
                                  <FileSpreadsheet size={14} />{t('Area 기준 ({{areaBaseUploadCount}})', { areaBaseUploadCount: areaBaseUploads.length })}
                                </div>
                                {!areaBaseUploads.length ? (
                                  <p className="text-xs text-muted-foreground">{t('없음')}</p>
                                ) : (
                                  <ul className="divide-y divide-border">
                                    {areaBaseUploads.map(u => (
                                      <li key={u.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                                        <div>
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <strong>{u.execution_name || u.original_filename || u.id.slice(0, 8)}</strong>
                                            <Badge variant="outline">{u.is_area_only ? t('전용') : u.corner_label}</Badge>
                                            {u.state !== 'ready' && <Badge variant="destructive">{u.state}</Badge>}
                                          </div>
                                          <div className="mt-0.5 text-[11px] text-muted-foreground">
                                            {u.row_count != null ? `${t('{{count}}행 ·', { count: u.row_count.toLocaleString() })} ` : ''}
                                            {formatBytes(u.compressed_byte_length)} · {formatTime(u.created_at)}
                                          </div>
                                        </div>
                                        <div className="flex items-center gap-1">
                                          <Button size="sm" variant="ghost" aria-label={t('원본 gzip 다운로드')} onClick={() => void downloadUpload(u)}>
                                            <Download size={14} />
                                          </Button>
                                          {canWrite && (
                                            <Button size="sm" variant="ghost" aria-label={t('Area 기준 CSV 삭제')} onClick={() => setDeletingUpload(u)}>
                                              <Trash2 size={14} />
                                            </Button>
                                          )}
                                        </div>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </div>

                              <div className="rounded-md border border-border bg-background p-2.5">
                                <div className="mb-1.5 flex items-center gap-1.5 font-medium">
                                  <Zap size={14} />{t('Power 레이어 ({{powerLayerUploadCount}})', { powerLayerUploadCount: powerLayerUploads.length })}
                                </div>
                                {!powerLayerUploads.length ? (
                                  <p className="text-xs text-muted-foreground">
                                    {powerCorners.length > 0 ? t('기준 CSV에 포함됨') : t('없음')}
                                  </p>
                                ) : (
                                  <ul className="divide-y divide-border">
                                    {powerLayerUploads.map(u => (
                                      <li key={u.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                                        <div>
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <strong>{u.execution_name || u.original_filename || u.id.slice(0, 8)}</strong>
                                            <Badge variant="secondary">{u.corner_label}</Badge>
                                            {u.state !== 'ready' && <Badge variant="destructive">{u.state}</Badge>}
                                          </div>
                                          <div className="mt-0.5 text-[11px] text-muted-foreground">
                                            {u.row_count != null ? `${t('{{count}}행 ·', { count: u.row_count.toLocaleString() })} ` : ''}
                                            {formatBytes(u.compressed_byte_length)} · {formatTime(u.created_at)}
                                          </div>
                                        </div>
                                        <div className="flex items-center gap-1">
                                          <Button size="sm" variant="ghost" aria-label={t('병합 CSV gzip 다운로드')} onClick={() => void downloadUpload(u)}>
                                            <Download size={14} />
                                          </Button>
                                          {canWrite && (
                                            <Button size="sm" variant="ghost" aria-label={t('Power 레이어 CSV 삭제')} onClick={() => setDeletingUpload(u)}>
                                              <Trash2 size={14} />
                                            </Button>
                                          )}
                                        </div>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </div>

                              <div className="rounded-md border border-border bg-background p-2.5">
                                <div className="mb-1.5 flex items-center gap-1.5 font-medium">
                                  <FileText size={14} />{t('Sanity 보고서 ({{total}})', { total: item.sanity.total })}
                                </div>
                                {reportState?.loading ? (
                                  <p className="text-xs text-muted-foreground">{t('불러오는 중…')}</p>
                                ) : reportState?.error ? (
                                  <p className="text-xs text-destructive">{reportState.error}</p>
                                ) : !(reportState?.items.length) ? (
                                  <p className="text-xs text-muted-foreground">{t('없음')}</p>
                                ) : (
                                  <ul className="divide-y divide-border">
                                    {reportState.items.map(r => {
                                      const itemMeta = getSanityItemMeta(r.item_id, r.family ? [r.family] : [])
                                      return (
                                      <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                                        <div>
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <strong>{r.item_id ? itemMeta.title : r.id}</strong>
                                            {r.family && <span className="text-muted-foreground">{formatFamilyLabel(r.family)}</span>}
                                            {r.check_status && <Badge variant={r.check_status === 'FAIL' ? 'destructive' : 'outline'}>{r.check_status}</Badge>}
                                          </div>
                                          <div className="mt-0.5 text-[11px] text-muted-foreground">
                                            {itemMeta.domainLabel}{r.record_count != null ? ` ${t('· 로그 {{count}}건', { count: r.record_count.toLocaleString() })}` : ''}{r.eco ? ` · ECO ${r.eco}` : ''}
                                          </div>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                          {isSSO && (
                                            <Button
                                              size="sm"
                                              variant="outline"
                                              onClick={() => {
                                                const params = new URLSearchParams({
                                                  page: 'workbench',
                                                  project: data?.project.id || selectedProjectId,
                                                  block: item.block_id,
                                                  version: item.version_id,
                                                  tab: 'reports',
                                                  review: r.id,
                                                })
                                                if (r.item_id) params.set('item', r.item_id)
                                                if (r.eco) params.set('eco', r.eco)
                                                void navigate(atlas.href(`/?${params}`), auth.session?.user_id)
                                              }}
                                            >
                                              {t('Sanity 검토')}<ArrowRight size={13} />
                                            </Button>
                                          )}
                                          {isSSO && canWrite && (
                                            <WorkspaceRemoval
                                              base={`/blocks/${item.block_id}/versions/${item.version_id}/reports/${r.id}`}
                                              title={r.item_id ? itemMeta.title : r.id}
                                              kind="report"
                                              onRemoved={() => {
                                                setNotice(t('보고서 {{title}}을 삭제했습니다.', { title: r.item_id ? itemMeta.title : r.id }))
                                                void loadReportsForVersion(item)
                                                void loadInventory()
                                              }}
                                              onAccessDenied={() => void loadInventory()}
                                            />
                                          )}
                                        </div>
                                      </li>
                                      )
                                    })}
                                  </ul>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </section>

      {deletingUpload && (
        <CsvDeleteDialog
          upload={deletingUpload}
          api={auth.request}
          onClose={() => setDeletingUpload(null)}
          onDeleted={async () => {
            setDeletingUpload(null)
            setNotice(t('CSV ‘{{executionName}}’을 삭제했습니다.', { executionName: deletingUpload.execution_name || deletingUpload.original_filename || deletingUpload.id }))
            await loadInventory()
          }}
        />
      )}

      {porTarget && (
        <QuickPorDialog
          projectId={selectedProjectId}
          item={porTarget}
          api={auth.request}
          onClose={() => setPorTarget(null)}
          onAssigned={async () => {
            setPorTarget(null)
            setNotice(t('{{blockName}}의 PoR을 {{netVer}} · {{revision}}로 지정했습니다.', { blockName: porTarget.block_name, netVer: porTarget.net_ver, revision: porTarget.revision }))
            await atlas.reload()
            await loadInventory()
          }}
        />
      )}
    </main>
  )
}

function CsvDeleteDialog({ upload, api, onClose, onDeleted }: {
  upload: InventoryUpload
  api: <T>(path: string, body?: Record<string, unknown>) => Promise<T>
  onClose: () => void
  onDeleted: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<UploadDeletePreview | null>(null)
  const [loading, setLoading] = useState(true)
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    api<UploadDeletePreview>(`/api/area-power/uploads/${encodeURIComponent(upload.id)}/delete-preview`)
      .then(d => { if (active) setPreview(d) })
      .catch(e => { if (active) setError(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api, upload.id])

  const canSubmit = Boolean(preview?.delete_available && (preview.is_standalone_unused || force))
  async function confirmDelete() {
    setBusy(true); setError('')
    try {
      await api(`/api/area-power/uploads/${encodeURIComponent(upload.id)}/delete`, {
        force: Boolean(!preview?.is_standalone_unused && force),
        reason: '',
      })
      await onDeleted()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('CSV 삭제 · {{label}}', { label: upload.execution_name || upload.original_filename || upload.id.slice(0, 8) })}</DialogTitle>
          <DialogDescription>Corner: {upload.corner_label}{upload.is_power_layer ? ` ${t('· Power 레이어')}` : ''}</DialogDescription>
        </DialogHeader>
        {error && <p className="am-error" role="alert">{error}</p>}
        {loading || !preview ? (
          <p className="text-xs text-muted-foreground">{t('연관 데이터를 확인하고 있습니다…')}</p>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="rounded-md border border-border bg-muted/30 p-3">
              <div><Trans t={t} i18nKey="연관 Power 레이어: <strong>{{dependentPowerLayers}}건</strong> · 동일 snapshot 형제: <strong2>{{snapshotSiblings}}건</strong2>" values={{ dependentPowerLayers: preview.counts.dependent_power_layers, snapshotSiblings: preview.counts.snapshot_siblings }} components={{ strong: <strong />, strong2: <strong /> }} /></div>
              <div>{t('연관 비교 결과:')} <strong>{t('{{count}}건', { count: preview.counts.comparisons })}</strong> {t('· 추적 레코드:')} <strong>{t('{{count}}건', { count: preview.counts.tracking_records })}</strong></div>
            </div>
            {!preview.delete_available && <p className="text-destructive">{t('DB 계정에 DELETE 권한이 없어 삭제할 수 없습니다.')}</p>}
            {preview.delete_available && !preview.is_standalone_unused && (
              <label className="flex cursor-pointer items-center gap-2 text-destructive">
                <input type="checkbox" checked={force} disabled={busy} onChange={e => setForce(e.target.checked)} />
                <strong>{t('연관 Power 레이어·비교 결과까지 함께 영구 삭제')}</strong>
              </label>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>{t('취소')}</Button>
          <Button variant="destructive" disabled={busy || !canSubmit} onClick={() => void confirmDelete()}>
            <StableLabel reserve={t('연관 데이터 포함 삭제')}>{busy ? t('삭제 중…') : preview && !preview.is_standalone_unused ? t('연관 데이터 포함 삭제') : t('CSV 삭제')}</StableLabel>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function QuickPorDialog({ projectId, item, api, onClose, onAssigned }: {
  projectId: string
  item: InventoryItem
  api: <T>(path: string, body?: Record<string, unknown>) => Promise<T>
  onClose: () => void
  onAssigned: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [requestId] = useState(() => crypto.randomUUID())

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!reason.trim()) return
    setBusy(true); setError('')
    try {
      await api(`/api/atlas/blocks/${encodeURIComponent(item.block_id)}/por`, {
        project_id: projectId,
        version_id: item.version_id,
        expected_revision: item.por_revision,
        request_id: requestId,
        reason: reason.trim(),
      })
      await onAssigned()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('PoR 지정 · {{blockName}}', { blockName: item.block_name })}</DialogTitle>
          <DialogDescription>{t('{{netVer}} · {{revision}} ({{layout}})을 이 블록의 PoR로 지정합니다.', { netVer: item.net_ver, revision: item.revision, layout: item.layout })}</DialogDescription>
        </DialogHeader>
        <form className="am-form am-dialog-form" onSubmit={submit}>
          {error && <p className="am-error" role="alert">{error}</p>}
          <label>
            {t('지정 사유')}
            <Textarea value={reason} required rows={2} maxLength={500} disabled={busy} onChange={e => setReason(e.target.value)} />
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('취소')}</Button>
            <Button type="submit" disabled={busy || !reason.trim()}><StableLabel reserve={t('PoR 지정 확정')}>{busy ? t('저장 중…') : t('PoR 지정 확정')}</StableLabel></Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
