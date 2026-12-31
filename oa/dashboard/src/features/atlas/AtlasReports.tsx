import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, FileSearch, Files, RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Toast } from '@/components/ui/toast'
import { Button } from '@/components/ui/button'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { appUrl } from '@/lib/appUrl'
import { formatKoNumber as n } from '@/lib/utils'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { formatRevisionLabel } from '@/lib/versionUtils'
import type { Page } from '@/lib/types'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { formatFamilyLabel, getSanityItemMeta } from '@/features/workspace/sanityItemRegistry'
import { formatProjectOptionLabel, useAtlas } from './atlasContext'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

type AtlasReport = {
  id: string; project_id: string; block_id: string; version_id: string;
  item_id?: string; family?: string; check_status?: string; record_count?: number; eco?: string | null;
  source_storage?: string; [key: string]: unknown;
}

const textStatus: Record<string, string> = {
  PASS: 'PASS', FAIL: 'FAIL', get UNKNOWN() { return i18n.t('판정 보류') }, get NOT_APPLICABLE() { return i18n.t('해당 없음') }, get COMPLETE() { return i18n.t('완료') },
  get COMPLETED() { return i18n.t('완료') }, get INCOMPLETE() { return i18n.t('미완료') }, get MISSING() { return i18n.t('누락') }, get PARTIAL() { return i18n.t('일부 해석') }, get UNSUPPORTED() { return i18n.t('미지원') },
  get NOT_RUN() { return i18n.t('미실행') }, get PENDING() { return i18n.t('응답 대기') }, get REQUESTED() { return i18n.t('응답 대기') }, get RECEIVED() { return i18n.t('수신 완료') }, get EXPIRED() { return i18n.t('만료') }, get NOT_CONFIGURED() { return i18n.t('미설정') },
}

function Status({ value }: { value: string }) {
  return <Badge variant="outline" className={`status status-${value.toLowerCase()}`}>{value === 'PASS' && <Check size={11} />}{textStatus[value] || value}</Badge>
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="empty"><Files size={26} /><p>{children}</p></div>
}

function LoadingDetail() {
  const { t } = useTranslation()
  return <div className="loading-state" role="status"><p>{t('검토 결과를 불러오는 중입니다.')}</p><div aria-hidden="true"><div className="skeleton skeleton-title" />{Array.from({ length: 5 }, (_, row) => <div key={row} className="skeleton-row"><div className="skeleton" /><div className="skeleton" /><div className="skeleton" /></div>)}</div></div>
}

// Page-local scope filters. Selection stays in the URL (project/block/version) so links and the workbench round-trip keep working.
function ScopeFilters() {
  const { t } = useTranslation()
  const atlas = useAtlas()
  const [error, setError] = useState('')
  if (!atlas) return null
  const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : t('조회 범위를 변경하지 못했습니다.'))
  const choose = (projectId: string, blockId: string, versionId: string) => { setError(''); void atlas.selectScope({ projectId, blockId, versionId }).catch(fail) }
  const netVersions = [...new Set(atlas.block?.versions.map(version => version.net_ver))]
  const revisions = atlas.block?.versions.filter(version => version.net_ver === atlas.netVer) || []
  return <>
    <section className="atlas-scope atlas-scope-inline" aria-label={t('조회 범위')}>
      <div className="atlas-scope-fields">
        <label>{t('프로젝트')}<select value={atlas.scope.projectId} onChange={event => choose(event.target.value, '', '')}><option value="">{t('프로젝트 선택')}</option>{atlas.catalog?.projects.map(project => <option key={project.id} value={project.id}>{formatProjectOptionLabel(project, atlas.projectPreferences)}</option>)}</select></label>
        <label>{t('블록')}<select disabled={!atlas.project} value={atlas.scope.blockId} onChange={event => choose(atlas.scope.projectId, event.target.value, '')}><option value="">{t('블록 선택')}</option>{atlas.project?.blocks.map(block => <option key={block.id} value={block.id}>{block.name}</option>)}</select></label>
        <label>NET_VER<select disabled={!atlas.block} value={atlas.netVer} onChange={event => { setError(''); void atlas.selectNetVer(event.target.value).catch(fail) }}><option value="">{t('NET_VER 선택')}</option>{netVersions.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
        <label>REVISION<select disabled={!atlas.block || !atlas.netVer} value={atlas.scope.versionId} onChange={event => choose(atlas.scope.projectId, atlas.scope.blockId, event.target.value)}><option value="">{t('REVISION 선택')}</option>{revisions.map(version => <option key={version.id} value={version.id}>{formatRevisionLabel(version)}</option>)}</select></label>
      </div>
    </section>
    <Toast tone="error" message={error} onDismiss={() => setError('')} />
  </>
}

export function AtlasReports({ onLegacy, canWorkbench }: { onLegacy: () => void; canWorkbench: boolean }) {
  const { t } = useTranslation()
  const atlas = useAtlas()
  const auth = useDashboardAuth(true)
  const navigateDashboard = useDashboardNavigation()
  const projectId = atlas?.scope.projectId || ''
  const blockId = atlas?.scope.blockId || ''
  const versionId = atlas?.scope.versionId || ''
  const [reports, setReports] = useState<Page<AtlasReport>>({ items: [], total: 0, offset: 0, limit: 25 })
  const [offset, setOffset] = useState(() => {
    const raw = Number(new URLSearchParams(atlas?.routeSearch || '').get('offset') || 0)
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
  })
  const [selected, setSelected] = useState<AtlasReport | null>(null)
  const pendingReportIdRef = useRef(new URLSearchParams(atlas?.routeSearch || '').get('report') || '')
  const [appliedRouteSearch, setAppliedRouteSearch] = useState(atlas?.routeSearch || '')
  const detailRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!atlas) return
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'review') return
    const nextOff = Number(sp.get('offset') || 0)
    const safeOff = Number.isFinite(nextOff) && nextOff > 0 ? Math.floor(nextOff) : 0
    setOffset(prev => (prev === safeOff ? prev : safeOff))
    const nextRep = sp.get('report') || ''
    if (nextRep) {
      pendingReportIdRef.current = nextRep
      const match = reports.items.find(r => r.id === nextRep)
      if (match) setSelected(match)
    } else {
      pendingReportIdRef.current = ''
      setSelected(null)
    }
    setAppliedRouteSearch(atlas.routeSearch)
  }, [atlas?.routeSearch])

  useEffect(() => {
    if (!atlas || appliedRouteSearch !== atlas.routeSearch) return
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'review') return
    if (selected?.id) sp.set('report', selected.id)
    else if (!pendingReportIdRef.current) sp.delete('report')
    if (offset > 0) sp.set('offset', String(offset))
    else sp.delete('offset')
    const href = `/?${sp.toString()}`
    if (href !== `/${atlas.routeSearch}`) {
      try { atlas.replaceRoute(href) } catch { /* ignore mid-transition */ }
    }
  }, [atlas, selected?.id, offset, appliedRouteSearch])
  useEffect(() => {
    // Beside the list it is already in view; only the stacked layout has to scroll to it.
    const detail = detailRef.current
    if (selected && detail && detail.getBoundingClientRect().top >= innerHeight) detail.scrollIntoView({ block: 'nearest' })
  }, [selected])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const prevScopeKeyRef = useRef(`${projectId}:${blockId}:${versionId}`)
  useLayoutEffect(() => {
    const scopeKey = `${projectId}:${blockId}:${versionId}`
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey
      setOffset(0); setSelected(null); pendingReportIdRef.current = ''
    }
    setError('')
    setReports({ items: [], total: 0, offset: 0, limit: 25 })
  }, [projectId, blockId, versionId])
  useEffect(() => {
    // The reports API is scoped to one exact project/block/version.
    if (!projectId || !blockId || !versionId) { setLoading(false); return }
    const controller = new AbortController()
    const params = new URLSearchParams({ project_id: projectId, offset: String(offset), limit: '25' })
    params.set('block_id', blockId)
    params.set('version_id', versionId)
    setLoading(true); setError('')
    auth.request<Page<AtlasReport>>(`/api/atlas/reports?${params}`, undefined, false, controller.signal)
      .then(value => {
        if (controller.signal.aborted) return
        setReports(value)
        const wantedId = pendingReportIdRef.current
        const match = wantedId ? value.items.find(r => r.id === wantedId) ?? null : null
        if (match) pendingReportIdRef.current = ''
        setSelected(match)
      })
      .catch(cause => { if (!controller.signal.aborted) { setReports({ items: [], total: 0, offset, limit: 25 }); setSelected(null); setError(cause instanceof Error ? cause.message : i18n.t('Sanity 보고서를 불러오지 못했습니다.')) } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [auth.request, projectId, blockId, versionId, offset, refresh])
  function openWorkbench(report: AtlasReport) {
    const target = new URL(appUrl('/?page=workbench'), location.origin)
    for (const [key, value] of Object.entries({ project: report.project_id, block: report.block_id, version: report.version_id, review: report.id, tab: 'reports', item: report.item_id, eco: report.eco })) {
      if (value) target.searchParams.set(key, value)
    }
    void navigateDashboard(target.pathname + target.search, auth.session?.user_id).catch(cause => setError(cause instanceof Error ? cause.message : t('Sanity 검토를 열지 못했습니다.')))
  }
  return <main className="workspace" id="workspace-main" tabIndex={-1}>
    <div className="page-heading"><div><h1>{t('Sanity 수신 대장')}</h1><p>{t('선택한 버전에 수신된 보고서')}</p></div><div className="heading-actions"><Button variant="outline" onClick={onLegacy}>{t('기존 접수 실행 검토')}</Button><Button variant="outline" onClick={() => setRefresh(value => value + 1)} disabled={loading || !projectId || !blockId || !versionId}><RefreshCw className={loading ? 'spin' : ''} />{t('새로고침')}</Button></div></div>
    <ScopeFilters />
    {error && <p className="error-banner" role="alert">{error}</p>}
    {!projectId || !blockId || !versionId ? <Empty>{t('위에서 프로젝트·블록·NET_VER·REVISION을 선택하면 해당 버전에 수신된 로그를 조회합니다.')}</Empty> : loading ? <LoadingDetail /> : error ? null : <>
      <div className="ledger-split">
      <section className="detail-panel"><div className="section-heading"><h2>{t('수신된 보고서')} <span>{n(reports.total)}</span></h2></div>
        {reports.items.length ? <Table className="ledger-table"><TableHeader><TableRow><TableHead>{t('보고서')}</TableHead><TableHead>{t('Sanity 항목')}</TableHead><TableHead>{t('검사 결과')}</TableHead><TableHead className="numeric">{t('기록 수')}</TableHead><TableHead /></TableRow></TableHeader><TableBody>{reports.items.map(report => {
          const meta = getSanityItemMeta(report.item_id, report.family ? [report.family] : [])
          return <TableRow key={report.id} className={selected?.id === report.id ? 'selected-row' : ''} aria-selected={selected?.id === report.id} onClick={() => setSelected(report)}><TableCell><strong className="ledger-report-id" title={report.id}>{report.id}</strong></TableCell><TableCell title={report.item_id || undefined}>{report.item_id ? meta.title : t('항목 미분류')}{!(report.item_id && report.family && meta.title.toLowerCase().includes(formatFamilyLabel(report.family).toLowerCase())) && <small>{report.family ? formatFamilyLabel(report.family) : t('도구 미분류')}</small>}</TableCell><TableCell>{report.check_status ? <Status value={report.check_status} /> : t('미제공')}</TableCell><TableCell className="numeric">{report.record_count === undefined ? t('미제공') : n(report.record_count)}</TableCell><TableCell><Button variant="ghost" size="sm" aria-label={t('{{id}} 수신 내용 보기', { id: report.id })} onClick={event => { event.stopPropagation(); setSelected(report) }}>{t('보기')}</Button></TableCell></TableRow>})}</TableBody></Table> : <Empty>{t('선택한 범위에 수신된 로그가 없습니다. 버전 선언이나 수치 분석 준비만으로 로그가 생성되지는 않습니다.')}</Empty>}
        <PaginationBar offset={offset} total={reports.total} limit={25} onChange={setOffset} />
      </section>
      {!selected && <aside className="ledger-detail-hint"><p>{t('보고서를 선택하면 수신 내용이 여기에 표시됩니다.')}</p></aside>}
      {selected && <section className="detail-panel ledger-detail" ref={detailRef} aria-label={t('{{id}} 수신 내용', { id: selected.id })}><div className="detail-header"><div><h2>{selected.id}</h2><p>{t('서버에 저장된 보고서의 검사 정보입니다. 분할 저장된 원본은 이 목록 API에서 펼치지 않습니다.')}</p></div><Button variant="ghost" onClick={() => setSelected(null)}>{t('닫기')}</Button></div><div className="unit-detail"><dl className="ledger-facts">{[
          [t('Sanity 항목'), selected.item_id ? `${getSanityItemMeta(selected.item_id, selected.family ? [selected.family] : []).title} (${selected.item_id})` : t('항목 미분류')],
          [t('도구'), selected.family ? formatFamilyLabel(selected.family) : t('도구 미분류')],
          [t('검사 결과'), selected.check_status ? textStatus[selected.check_status] || selected.check_status : t('미제공')],
          [t('기록 수'), selected.record_count === undefined ? t('미제공') : n(selected.record_count)],
          ['ECO', selected.eco || t('해당 없음')],
          ...(selected.source_storage ? [[t('저장 방식'), selected.source_storage]] : []),
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl><details className="ledger-raw"><summary>{t('전체 수신 필드(JSON)')}</summary><pre>{JSON.stringify(Object.fromEntries(Object.entries(selected).filter(([key]) => key !== 'project_id' && key !== 'block_id')), null, 2)}</pre></details>{canWorkbench ? <Button onClick={() => openWorkbench(selected)}><FileSearch size={16} />{t('Sanity 검토 열기')}</Button> : <p className="session-notice">{t('운영 Sanity 검토는 권한이 확인된 SSO 세션에서만 지원합니다. 로컬 토큰에서 데모로 대체하지 않습니다.')}</p>}</div></section>}
      </div>
    </>}
    <footer className="workspace-footer"><span>Design Atlas <b>/</b> {t('Sanity 수신 대장')}</span><span>{t('수신된 원본과 검토 권한을 그대로 유지합니다.')}</span></footer>
  </main>
}
