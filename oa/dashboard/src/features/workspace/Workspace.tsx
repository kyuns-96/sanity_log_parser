import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, ChevronDown, ChevronLeft, ChevronRight, ClipboardList, FileSearch, FolderKanban, History, Layers3, LogOut, Menu, RefreshCw, Search, X } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { PaginationBar } from '@/components/ui/pagination-bar'
import { WorkspaceBrand } from '@/components/layout/WorkspaceBrand'
import { ModuleNavigation } from '@/components/layout/ModuleNavigation'
import { appUrl } from '@/lib/appUrl'
import { formatKoNumber as n } from '@/lib/utils'
import { formatEcoOptionLabel, groupVersionsByRevision, revisionGroupKey } from '@/lib/versionUtils'
import { compareStageKeys } from '@/features/floorplan/designSteps'
import { ColorModeControl } from '@/components/layout/ColorModeControl'
import { LanguageToggle } from '@/components/layout/LanguageToggle'
import { SidebarModeSwitch } from '@/components/layout/SidebarModeSwitch'
import { SidebarResizer, useSidebarLayout } from '@/components/layout/SidebarResizer'
import { modeUrl, useDashboardNavigation, useDashboardSidebarState } from '@/lib/dashboardMode'
import { useWorkspaceNavigation } from './useWorkspaceNavigation'
import { formatProjectOptionLabel, sortProjectsByPreferences, useAtlas } from '@/features/atlas/atlasContext'
import { useShareLink } from '@/features/atlas/shareLinkContext'
import { productionWorkbench, reportDisplayName, WorkspaceError, toolResultStatus, workspaceLabels as labels, workspaceRequest as request, workspaceTime as time } from './workspaceApi'
import type { ReviewCase, WorkspaceEvent, WorkspaceOverview, WorkspacePor, WorkspaceReport, WorkspaceReports, WorkspaceSession, WorkspaceVersion, WorkspaceVersions } from './workspaceApi'
import AIJobsButton from '@/features/ai/AIJobsButton'
import WorkspaceWorkbench from './WorkspaceWorkbench'
import { WorkspaceReportDialog } from './WorkspaceReportDialog'
import PersonalAiToken from '@/features/ai/PersonalAiToken'
import { Toast } from '@/components/ui/toast'
import SubmissionIntake from './SubmissionIntake'
import WorkspaceRemoval from './WorkspaceRemoval'
import { ReportReviewState, SanityItemStatusTable } from './SanityItemStatus'
import { formatFamilyLabel, getSanityItemMeta } from './sanityItemRegistry'
import { consumePrefetchedOverview, consumePrefetchedVersions, clearAllWorkbenchCaches } from './workbenchCache'
import './workspace.css'
import { Trans, useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { dataText } from '@/lib/dataText'

const itemName = (id: string, families?: string[]) => getSanityItemMeta(id, families).title
const readLabels = { get overview() { return i18n.t('프로젝트 현황') }, get versions() { return i18n.t('블록 버전') }, get reports() { return i18n.t('Sanity 검사 대장') }, get history() { return i18n.t('PoR 변경 이력') } }

type WorkspaceEcoOption = {
  key: string
  versionId: string
  eco: string
  label: string
  sortKey: string
}

function buildWorkspaceEcoOptions(revVersions: WorkspaceVersion[], porVersionId?: string | null): WorkspaceEcoOption[] {
  const options: WorkspaceEcoOption[] = []
  for (const item of revVersions) {
    const isPorVer = Boolean(porVersionId && item.id === porVersionId)
    const receivedEcos = item.ecos || []
    if (receivedEcos.length > 1) {
      for (const ecoItem of receivedEcos) {
        const ecoVal = ecoItem || ''
        options.push({
          key: `${item.id}\0${ecoVal}`,
          versionId: item.id,
          eco: ecoVal,
          label: formatEcoOptionLabel(ecoVal ? [ecoVal] : [], isPorVer),
          sortKey: ecoVal,
        })
      }
    } else {
      const ecoVal = receivedEcos[0] || ''
      const displayEco = item.eco_num?.trim() || ecoVal
      options.push({
        key: `${item.id}\0${ecoVal}`,
        versionId: item.id,
        eco: ecoVal,
        label: formatEcoOptionLabel(displayEco ? [displayEco] : [], isPorVer),
        sortKey: displayEco,
      })
    }
  }
  options.sort((a, b) => compareStageKeys(a.sortKey, b.sortKey))
  return options
}
function Status({ value }: { value: string }) { return <Badge variant="outline" className={`ws-status ws-status-${value.toLowerCase()}`}><i />{labels[value] || value}</Badge> }
function Loading({ lines = 3 }: { lines?: number }) { const { t } = useTranslation(); return <div className="ws-skeleton" aria-label={t('불러오는 중')} role="status">{Array.from({ length: lines }, (_, i) => <span key={i} />)}</div> }

export default function Workspace({ routeSearch, initialSession }: { routeSearch?: string; initialSession?: WorkspaceSession } = {}) {
  const { t } = useTranslation()
  const atlas = useAtlas()
  const production = productionWorkbench()
  const [session, setSession] = useState<WorkspaceSession | null>(initialSession ?? null)
  const [checking, setChecking] = useState(!initialSession)
  const [username, setUsername] = useState('user04')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (initialSession) { setSession(initialSession); setChecking(false); return }
    const controller = new AbortController()
    request<WorkspaceSession>('/session', { signal: controller.signal }).then(setSession).catch(e => {
      if (e instanceof WorkspaceError && e.code !== 'UNAUTHORIZED') setError(e.message)
    }).finally(() => { if (!controller.signal.aborted) setChecking(false) })
    return () => controller.abort()
  }, [initialSession])
  async function login(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('')
    try { setSession(await request<WorkspaceSession>('/login', { body: { username, password } })); setPassword('') }
    catch (e) { setError(e instanceof Error ? e.message : t('로그인 실패')) }
    finally { setBusy(false) }
  }
  if (checking) return atlas ? <Loading /> : <div className="ws-session-loading ws-studio-session"><WorkspaceBrand /><Loading /></div>
  if (session) return <WorkspacePage key={session.user.id} session={session} routeSearch={atlas?.routeSearch ?? routeSearch} onExpired={() => { clearAllWorkbenchCaches(); setSession(null); setError(t('로그인 세션이 만료되었습니다. 다시 연결해 주세요.')) }} onLogout={() => { clearAllWorkbenchCaches(); setSession(null); setError('') }} />
  if (atlas) return <section className="ws-empty"><h1>{t('Sanity 검토에 연결할 수 없습니다.')}</h1><p role="alert">{error || t('운영 Sanity 검토는 권한이 확인된 SSO 세션이 필요합니다. 로컬 토큰은 지원하지 않습니다.')}</p><Button asChild><a href={appUrl('/')}>{t('홈에서 프로젝트·권한 확인')}<ArrowRight size={15} /></a></Button></section>
  if (production) return <div className="ws-session-loading ws-studio-session"><WorkspaceBrand /><h1>{t('AI 검토 워크스페이스')}</h1><p role="alert">{error || t('SSO 로그인 후 접근할 수 있습니다.')}</p><Button asChild><a href={appUrl('/')}>{t('포털에서 로그인·권한 확인')}<ArrowRight size={15} /></a></Button></div>
  return <div className="ws-login ws-studio-login">
    <section className="ws-login-story"><WorkspaceBrand /><div><Badge variant="outline">{t('AI 검토 워크스페이스')}</Badge><h1>{t('분류부터 판정까지,')}<br />{t('근거를 이어갑니다.')}</h1><p><Trans t={t} i18nKey="AI의 제안을 검토하고 사람이 확정한 판단을<brSlot />다음 보고서의 참고 사례로 쌓습니다." components={{ brSlot: <br /> }} /></p><div className="ws-login-steps"><span><b>01</b>{t('로그 분류')}</span><span><b>02</b>{t('그룹별 판정')}</span><span><b>03</b>{t('사람의 확정')}</span></div></div><small>{t('합성 검사 자료 · 독립 테스트 환경')}</small></section>
    <main className="ws-login-main"><div className="color-mode-login"><LanguageToggle /><ColorModeControl /></div><div className="ws-login-form"><Badge variant="secondary">{t('테스트 환경')}</Badge><h2>{t('워크스페이스에 로그인')}</h2><p>{t('배정된 프로젝트와 블록의 검사 결과를 확인합니다.')}</p>{error && <p className="ws-error" role="alert">{error}</p>}<form onSubmit={login}><label htmlFor="ws-username">{t('사용자 ID')}</label><Input id="ws-username" autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required /><label htmlFor="ws-password">{t('비밀번호')}</label><Input id="ws-password" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required /><Button type="submit" disabled={busy || !password}>{busy ? t('연결 중…') : t('로그인')}<ArrowRight /></Button></form><details className="ws-account-help"><summary>{t('테스트 계정 안내')} <ChevronDown size={14} /></summary><p>{t('공용 테스트 비밀번호')} <code>sanity-workspace</code></p><dl><div><dt>{t('user04 · 정민수')}</dt><dd>{t('Atlas CPU · Cygnus GPU 담당')}</dd></div><div><dt>{t('user01 · 이서연')}</dt><dd>{t('Atlas TOP · 모든 블록 조회')}</dd></div><div><dt>user02 / user03</dt><dd>Boreal / Cygnus TOP</dd></div><div><dt>user05 ~ user10</dt><dd>{t('각 배정 블록 담당자')}</dd></div></dl></details><p className="ws-login-note"><Trans t={t} i18nKey="계정과 검사 자료는 예시입니다.<brSlot />이 환경의 PoR과 변경 이력은 서버에 저장됩니다." components={{ brSlot: <br /> }} /></p></div><footer>{t('테스트 로그인 · 운영 SSO와 별도 환경')}</footer></main>
  </div>
}

function WorkspacePage({ session, routeSearch, onExpired, onLogout }: { session: WorkspaceSession; routeSearch?: string; onExpired: () => void; onLogout: () => void }) {
  const { t } = useTranslation()
  const navigateDashboard = useDashboardNavigation()
  const atlas = useAtlas()
  const shareLink = useShareLink()
  const production = session.environment === 'PRODUCTION_SSO'
  const initial = useRef(new URLSearchParams(routeSearch ?? location.search))
  const [appliedRouteSearch, setAppliedRouteSearch] = useState(routeSearch)
  const [overview, setOverview] = useState<WorkspaceOverview | null>(null)
  const [projectId, setProjectId] = useState(initial.current.get('project') || '')
  const [blockId, setBlockId] = useState(initial.current.get('block') || '')
  const [versionId, setVersionId] = useState(initial.current.get('version') || '')
  const [selectedNetVer, setSelectedNetVer] = useState('')
  const [selectedRevKey, setSelectedRevKey] = useState('')
  const [eco, setEco] = useState(initial.current.get('eco') || '')
  const [view, setView] = useState(['overview', 'reports', 'history'].includes(initial.current.get('tab') || '')
    ? initial.current.get('tab')! : initial.current.get('block') ? 'reports' : 'overview')
  const [versions, setVersions] = useState<WorkspaceVersions | null>(null)
  const [reports, setReports] = useState<WorkspaceReports | null>(null)
  const [reportsLoading, setReportsLoading] = useState(true)
  const [itemId, setItemId] = useState<string | null>(initial.current.get('item'))
  const [events, setEvents] = useState<WorkspaceEvent[]>([])
  const [family, setFamily] = useState('')
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const [offset, setOffset] = useState(0)
  const [error, setError] = useState('')
  const [readErrors, setReadErrors] = useState({ overview: '', versions: '', reports: '', history: '' })
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [selectedReport, setSelectedReport] = useState<WorkspaceReport | null>(null)
  const [workbenchId, setWorkbenchId] = useState(initial.current.get('review') || '')
  const [activeGroupId, setActiveGroupId] = useState(initial.current.get('group') || '')
  const workbenchShareCaptureRef = useRef<(() => Record<string, unknown>) | null>(null)
  const [pendingWbState, setPendingWbState] = useState<Record<string, unknown> | null>(null)
  const reviewing = view === 'reports' && !!workbenchId
  const [showReportDetails, setShowReportDetails] = useState(false)
  const [includeHistory, setIncludeHistory] = useState(false)
  const [reportLoading, setReportLoading] = useState(false)
  const [mobile, setMobile] = useState(false)
  const [collapsed, setCollapsed] = useDashboardSidebarState()
  const sidebarLayout = useSidebarLayout(!atlas && !collapsed)
  const closeMobile = useCallback(() => setMobile(false), [])
  const { isMobile, sidebarRef, triggerRef } = useWorkspaceNavigation(mobile, closeMobile, !atlas && !reviewing)
  const detailRequest = useRef(0)
  const loadedBlock = useRef(blockId)
  const overviewLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const versionsLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const reportsLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const historyLoadedRef = useRef<{ key: string; at: number } | null>(null)
  const prevReportSearchRef = useRef('')
  const prevCatalogRef = useRef(atlas?.catalog)
  const [catalogEpoch, setCatalogEpoch] = useState(0)
  if (atlas?.catalog && prevCatalogRef.current && atlas.catalog !== prevCatalogRef.current) {
    prevCatalogRef.current = atlas.catalog
    setCatalogEpoch(v => v + 1)
  } else if (atlas?.catalog && !prevCatalogRef.current) {
    prevCatalogRef.current = atlas.catalog
  }
  const orderedOverviewProjects = useMemo(
    () => sortProjectsByPreferences(overview?.projects || [], atlas?.projectPreferences),
    [overview?.projects, atlas?.projectPreferences],
  )
  const selectorProjects = useMemo(
    () => overview ? orderedOverviewProjects : (atlas?.catalog?.projects || []),
    [overview, orderedOverviewProjects, atlas?.catalog?.projects],
  )
  const project = orderedOverviewProjects.find(project => project.id === projectId)
  const effectiveProject = overview ? project : (atlas?.project?.id === projectId ? atlas.project : undefined)
  const block = project?.blocks.find(block => block.id === blockId)
  const effectiveBlock = overview ? block : (effectiveProject && atlas?.block?.id === blockId ? atlas.block : undefined)
  // In Atlas mode, derive WorkspaceVersions directly from AtlasCatalog (already loaded with versions + PoR),
  // eliminating a redundant GET /blocks/{blockId}/versions round-trip on every sidebar entry.
  const catalogVersions = useMemo<WorkspaceVersions | null>(() => {
    if (!atlas || !effectiveProject || !effectiveBlock || !('versions' in effectiveBlock)) return null
    const items = (effectiveBlock.versions || []) as WorkspaceVersion[]
    const rawPor = effectiveBlock.por
    const porVer = rawPor?.version_id ? items.find(v => v.id === rawPor.version_id) ?? null : null
    const porAssignedBy = rawPor?.assigned_by
      ? {
          id: rawPor.assigned_by.id || '',
          name: rawPor.assigned_by.name || rawPor.assigned_by.id || '',
          username: rawPor.assigned_by.id || '',
          role: 'MEMBER',
        }
      : null
    return {
      items,
      por: {
        revision: rawPor?.revision ?? 0,
        version: porVer,
        assigned_by: porAssignedBy,
        assigned_at: rawPor?.assigned_at ?? null,
      },
      can_assign_por: 'can_write' in effectiveProject ? Boolean(effectiveProject.can_write) : false,
    }
  }, [atlas, effectiveProject, effectiveBlock])
  const activeVersions = versions ?? catalogVersions
  const version = activeVersions?.items.find(version => version.id === versionId)
  const effectiveVersion = activeVersions ? version : (effectiveBlock && atlas?.version?.id === versionId ? atlas.version : undefined)
  const por = activeVersions?.por
  const isPor = !!effectiveVersion && por?.version?.id === effectiveVersion.id
  const versionItems = activeVersions?.items || []
  const netVersions = useMemo(
    () => [...new Set(versionItems.map(item => item.net_ver))],
    [versionItems],
  )
  const activeNetVer = effectiveVersion?.net_ver ?? (netVersions.includes(selectedNetVer) ? selectedNetVer : '')
  const netMatchedVersions = useMemo(
    () => (activeNetVer ? versionItems.filter(item => item.net_ver === activeNetVer) : []),
    [versionItems, activeNetVer],
  )
  const revisionGroups = useMemo(
    () => groupVersionsByRevision(netMatchedVersions),
    [netMatchedVersions],
  )
  const activeRevKey = effectiveVersion
    ? revisionGroupKey(effectiveVersion)
    : (revisionGroups.some(group => group.key === selectedRevKey) ? selectedRevKey : '')
  const ecoOptions = useMemo(() => {
    const revVersions = revisionGroups.find(group => group.key === activeRevKey)?.versions || []
    return buildWorkspaceEcoOptions(revVersions, por?.version?.id)
  }, [revisionGroups, activeRevKey, por?.version?.id, t])
  const activeEcoOptionKey = useMemo(() => {
    if (!effectiveVersion) return ''
    const exact = ecoOptions.find(opt => opt.versionId === effectiveVersion.id && opt.eco === eco)
    if (exact) return exact.key
    return ecoOptions.find(opt => opt.versionId === effectiveVersion.id)?.key || ''
  }, [effectiveVersion, ecoOptions, eco])
  const selectedItem = reports?.groups.find(group => group.item_id === itemId)
  const handleError = useCallback((e: unknown, resource?: keyof typeof readLabels) => {
    if (e instanceof DOMException && e.name === 'AbortError') return
    if (e instanceof WorkspaceError && e.code === 'UNAUTHORIZED') { onExpired(); return }
    const message = e instanceof Error ? e.message : i18n.t('요청을 완료하지 못했습니다.')
    if (resource) setReadErrors(previous => ({ ...previous, [resource]: message }))
    else setError(message)
  }, [onExpired])

  useLayoutEffect(() => {
    if (routeSearch === undefined) return
    const params = new URLSearchParams(routeSearch)
    // Ignore routeSearch updates for other Atlas pages while hidden inside <Activity>.
    if (atlas && params.get('page') !== 'workbench') return
    const nextProject = params.get('project') || (atlas ? '' : projectId)
    const nextBlock = params.get('block') || (atlas ? '' : blockId)
    const nextVersion = params.get('version') || (atlas ? '' : versionId)
    const sameBaseScope = nextProject === projectId && nextBlock === blockId && nextVersion === versionId
    // Sidebar links carry only project/block/version; keep active eco/item/review when returning to the same scope.
    const nextEco = params.has('eco') ? (params.get('eco') || '') : (sameBaseScope ? eco : '')
    const nextItem = params.has('item') ? params.get('item') : (sameBaseScope ? itemId : null)
    const scopeChanged = !sameBaseScope || nextEco !== eco || nextItem !== itemId
    if (scopeChanged) {
      resetSelection(); setReports(null)
      reportsLoadedRef.current = null
      if (nextProject !== projectId || nextBlock !== blockId) {
        setSelectedNetVer(''); setSelectedRevKey('')
      }
      if (nextBlock !== blockId) { setVersions(null); versionsLoadedRef.current = null }
      setProjectId(nextProject); setBlockId(nextBlock); setVersionId(nextVersion); setEco(nextEco); setItemId(nextItem)
    }
    const nextView = params.get('tab')
    if (nextView && ['overview', 'reports', 'history'].includes(nextView)) {
      setView(nextView)
    } else if (!sameBaseScope || !reports) {
      setView(params.has('block') ? 'reports' : 'overview')
    }
    if (params.has('review')) {
      setWorkbenchId(params.get('review') || '')
    } else if (!sameBaseScope) {
      setWorkbenchId('')
    }
    if (params.has('group')) {
      setActiveGroupId(params.get('group') || '')
    } else if (!sameBaseScope || !params.has('review')) {
      setActiveGroupId('')
    }
    setAppliedRouteSearch(routeSearch)
  }, [routeSearch])

  useEffect(() => {
    // In Atlas mode, AtlasCatalog already provides project/block/version/PoR scope;
    // load /overview lazily ONLY when the user opens the "프로젝트 현황" tab.
    if (atlas && view !== 'overview') return
    const key = `${refresh}|${catalogEpoch}`
    if (overview !== null && overviewLoadedRef.current && overviewLoadedRef.current.key === key && Date.now() - overviewLoadedRef.current.at < 30_000) return
    setReadErrors(previous => ({ ...previous, overview: '' }))
    const controller = new AbortController()
    const pendingOverview = (refresh === 0 && catalogEpoch === 0 ? consumePrefetchedOverview(controller.signal) : null)
      ?? request<WorkspaceOverview>('/overview', { signal: controller.signal })
    pendingOverview.then(value => {
      if (controller.signal.aborted) return
      overviewLoadedRef.current = { key, at: Date.now() }
      setOverview(value)
      if (!atlas) setProjectId(previous => value.projects.some(project => project.id === previous) ? previous : value.projects[0]?.id || '')
    }).catch(e => { if (!controller.signal.aborted) handleError(e, 'overview') })
    return () => controller.abort()
  }, [refresh, catalogEpoch, !!atlas, view]) // Account is fixed for the lifetime of this keyed page.
  useEffect(() => {
    if (!project || atlas) return
    if (!project.blocks.some(block => block.id === blockId)) setBlockId(project.blocks[0]?.id || '')
  }, [project, blockId, !!atlas])
  useEffect(() => {
    setReadErrors(previous => ({ ...previous, versions: '' }))
    if (!blockId || !effectiveBlock) return
    if (loadedBlock.current !== blockId) {
      setVersions(null); setReports(null); setEvents([]); setSelectedReport(null)
      versionsLoadedRef.current = null
      reportsLoadedRef.current = null
      historyLoadedRef.current = null
      loadedBlock.current = blockId
    }
    // AtlasCatalog already holds versions + PoR for this block; skip /versions unless explicitly refreshed.
    if (atlas && catalogVersions && refresh === 0) return
    const key = `${blockId}|${refresh}|${catalogEpoch}`
    if (versions !== null && loadedBlock.current === blockId && versionsLoadedRef.current && versionsLoadedRef.current.key === key && Date.now() - versionsLoadedRef.current.at < 30_000) return
    const controller = new AbortController()
    const pendingVersions = (refresh === 0 && catalogEpoch === 0 ? consumePrefetchedVersions(blockId, controller.signal) : null)
      ?? request<WorkspaceVersions>(`/blocks/${blockId}/versions`, { signal: controller.signal })
    pendingVersions.then(value => {
      if (controller.signal.aborted) return
      versionsLoadedRef.current = { key, at: Date.now() }
      setVersions(value)
      if (!atlas) setVersionId(previous => value.items.some(version => version.id === previous) ? previous
        : value.por.version?.id || value.items.find(version => version.layout === 'POST')?.id || value.items[0]?.id || '')
    }).catch(e => { if (!controller.signal.aborted) handleError(e, 'versions') })
    return () => controller.abort()
  }, [blockId, refresh, catalogEpoch, !!effectiveBlock, !!atlas, !!catalogVersions])
  useEffect(() => {
    if (!effectiveVersion) return
    setSelectedNetVer(effectiveVersion.net_ver)
    setSelectedRevKey(revisionGroupKey(effectiveVersion))
  }, [effectiveVersion?.id, effectiveVersion?.net_ver, effectiveVersion?.revision, effectiveVersion?.layout])
  useEffect(() => {
    if (!effectiveVersion) return
    const selectedEco = effectiveVersion.ecos.find(item => (item || '') === eco)
    if (selectedEco === undefined) setEco(effectiveVersion.ecos[0] || '')
  }, [effectiveVersion, eco])
  useEffect(() => {
    setReadErrors(previous => ({ ...previous, reports: '' }))
    if (!effectiveVersion) { setReportsLoading(false); return }
    if (!effectiveVersion.ecos.length) {
      setReports({ items: [], total: 0, offset: 0, limit: 25, counts: {}, groups: [], version: effectiveVersion })
      setReportsLoading(false)
      return
    }
    if (!effectiveVersion.ecos.some(item => (item || '') === eco)) { setReportsLoading(false); return }
    const searchChanged = prevReportSearchRef.current !== search
    prevReportSearchRef.current = search
    const params = new URLSearchParams({ offset: String(offset), limit: '25' })
    if (eco) params.set('eco', eco)
    if (itemId !== null) params.set('item_id', itemId)
    if (family) params.set('family', family)
    if (status) params.set('status', status)
    if (search) params.set('search', search)
    if (includeHistory) params.set('include_history', 'true')
    const key = `${blockId}|${effectiveVersion.id}|${params.toString()}|${refresh}`
    if (reports !== null && reportsLoadedRef.current && reportsLoadedRef.current.key === key && Date.now() - reportsLoadedRef.current.at < 30_000) {
      setReportsLoading(false)
      return
    }
    const controller = new AbortController()
    setReportsLoading(true)
    const runFetch = () => request<WorkspaceReports>(`/blocks/${blockId}/versions/${effectiveVersion.id}/reports?${params}`, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return
        const matched = itemId !== null ? value.groups.find(group => group.item_id === itemId) : null
        if (itemId !== null && !matched) {
          const fallback = value.groups.length === 1 ? value.groups[0].item_id : null
          setItemId(fallback); setOffset(0); return
        }
        if (itemId === null && value.groups.length === 1) {
          const singleItemId = value.groups[0].item_id
          const itemParams = new URLSearchParams(params)
          itemParams.set('item_id', singleItemId)
          itemParams.set('offset', '0')
          reportsLoadedRef.current = { key: `${blockId}|${effectiveVersion.id}|${itemParams.toString()}|${refresh}`, at: Date.now() }
          setReports(value)
          setItemId(singleItemId); setOffset(0); return
        }
        reportsLoadedRef.current = { key, at: Date.now() }
        setReports(value)
      }).catch(e => { if (!controller.signal.aborted) handleError(e, 'reports') }).finally(() => { if (!controller.signal.aborted) setReportsLoading(false) })
    if (!searchChanged) {
      void runFetch()
      return () => controller.abort()
    }
    const timer = setTimeout(runFetch, 120)
    return () => { clearTimeout(timer); controller.abort() }
  }, [blockId, effectiveVersion, eco, itemId, offset, family, status, search, refresh, includeHistory])
  useEffect(() => {
    setReadErrors(previous => ({ ...previous, history: '' }))
    if (view !== 'history' || !effectiveBlock) return
    const key = `${blockId}|${refresh}`
    if (historyLoadedRef.current && historyLoadedRef.current.key === key && Date.now() - historyLoadedRef.current.at < 30_000) return
    const controller = new AbortController()
    request<{ items: WorkspaceEvent[] }>(`/blocks/${blockId}/history`, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) {
        historyLoadedRef.current = { key, at: Date.now() }
        setEvents(value.items)
      }
    }).catch(e => { if (!controller.signal.aborted) handleError(e, 'history') })
    return () => controller.abort()
  }, [blockId, refresh, view, !!effectiveBlock])
  useEffect(() => {
    // Do not publish the previous render's selection while applying a new route.
    if (appliedRouteSearch !== routeSearch) return
    if (atlas) {
      if (projectId !== atlas.scope.projectId || blockId !== atlas.scope.blockId || versionId !== atlas.scope.versionId) return
      const current = new URLSearchParams(location.search)
      if (current.get('page') !== 'workbench') return
      if ((current.get('project') || '') !== projectId || (current.get('block') || '') !== blockId || (current.get('version') || '') !== versionId) return
    } else if (!project || !block || !version) return
    const params = new URLSearchParams(atlas ? routeSearch : undefined)
    for (const [key, value] of Object.entries({ project: projectId, block: blockId, version: versionId, tab: view, eco, item: itemId, review: view === 'reports' ? workbenchId : '', group: view === 'reports' && workbenchId ? activeGroupId : '' })) {
      if (value) params.set(key, value); else params.delete(key)
    }
    if (itemId !== null) params.set('item', itemId)
    if (production) params.set('page', 'workbench')
    const href = `${production ? appUrl('/') : appUrl('/workspace')}?${params}`
    if (atlas) {
      if (href !== location.pathname + location.search) atlas.replaceRoute(href)
    } else history.replaceState(null, '', href)
  }, [projectId, blockId, versionId, view, eco, itemId, !!version, workbenchId, activeGroupId, routeSearch, appliedRouteSearch])

  useEffect(() => {
    if (!shareLink || !atlas) return
    const shared = shareLink.consumePendingShare('workbench')
    if (!shared) return
    const st = shared.state || {}
    if (typeof st.family === 'string') setFamily(st.family)
    if (typeof st.status === 'string') setStatus(st.status)
    if (typeof st.search === 'string') setSearch(st.search)
    if (typeof st.includeHistory === 'boolean') setIncludeHistory(st.includeHistory)
    if (typeof st.showReportDetails === 'boolean') setShowReportDetails(st.showReportDetails)
    if (st.workbench && typeof st.workbench === 'object') {
      setPendingWbState(st.workbench as Record<string, unknown>)
    }
  }, [shareLink, shareLink?.pendingShare, atlas])

  useEffect(() => {
    if (!shareLink || !atlas) return
    return shareLink.registerCollector('workbench', () => {
      const params = new URLSearchParams({ page: 'workbench' })
      for (const [key, value] of Object.entries({ project: projectId, block: blockId, version: versionId, tab: view, eco, item: itemId, review: view === 'reports' ? workbenchId : '', group: view === 'reports' && workbenchId ? activeGroupId : '' })) {
        if (value) params.set(key, value)
      }
      if (itemId !== null) params.set('item', itemId)
      const wbSnap = reviewing && workbenchShareCaptureRef.current ? workbenchShareCaptureRef.current() : undefined
      return {
        projectId: projectId || null,
        blockId: blockId || null,
        versionId: versionId || null,
        href: `/?${params.toString()}`,
        state: {
          family,
          status,
          search,
          includeHistory,
          showReportDetails,
          ...(wbSnap ? { workbench: wbSnap } : {}),
        },
      }
    })
  }, [shareLink, atlas, projectId, blockId, versionId, view, eco, itemId, workbenchId, activeGroupId, reviewing, family, status, search, includeHistory, showReportDetails])

  function resetSelection() {
    setWorkbenchId('')
    setActiveGroupId('')
    detailRequest.current++; setSelectedReport(null); setReportLoading(false); setError(''); setNotice('')
    setItemId(null); setFamily(''); setStatus(''); setSearch(''); setOffset(0)
  }
  function chooseProject(id: string) {
    setSelectedNetVer(''); setSelectedRevKey('')
    if (atlas) {
      closeMobile()
      void atlas.selectScope({ projectId: id, blockId: '', versionId: '' }).catch(handleError)
      return
    }
    resetSelection(); setProjectId(id); setBlockId(''); setVersionId(''); setVersions(null); setReports(null); setEco(''); setView('overview'); closeMobile()
  }
  function chooseBlock(id: string) {
    if (id !== blockId) { setSelectedNetVer(''); setSelectedRevKey('') }
    if (atlas) {
      closeMobile()
      const params = new URLSearchParams({ page: 'workbench', project: projectId })
      if (id) {
        params.set('tab', view === 'history' ? 'history' : 'reports')
        params.set('block', id)
        if (id === blockId && versionId) params.set('version', versionId)
      } else {
        params.set('tab', 'overview')
      }
      void navigateDashboard(`${appUrl('/')}?${params}`, session.user.id).catch(handleError)
      return
    }
    resetSelection()
    if (id !== blockId) { setBlockId(id); setVersionId(''); setVersions(null); setReports(null); setEco('') }
    setView('reports'); closeMobile()
  }
  function chooseVersion(id: string) {
    if (id === versionId) return
    if (atlas) {
      void atlas.selectScope({ projectId, blockId, versionId: id }).catch(handleError)
      return
    }
    resetSelection(); setVersionId(id); setReports(null); setEco(versions?.items.find(version => version.id === id)?.ecos[0] || '')
  }
  function applyAtlasVersionSelection(nextVersionId: string, nextEco = '') {
    if (!atlas) return
    if (!nextVersionId) {
      void atlas.selectScope({ projectId, blockId, versionId: '' }).catch(handleError)
      return
    }
    if (nextVersionId === versionId) {
      if (nextEco !== eco) {
        resetSelection()
        setEco(nextEco)
        setReports(null)
      }
      return
    }
    if (!nextEco) {
      void atlas.selectScope({ projectId, blockId, versionId: nextVersionId }).catch(handleError)
      return
    }
    const target = new URL(location.href)
    for (const [key, value] of Object.entries({ project: projectId, block: blockId, version: nextVersionId, eco: nextEco })) {
      if (value) target.searchParams.set(key, value); else target.searchParams.delete(key)
    }
    for (const key of ['review', 'item', 'snapshot']) target.searchParams.delete(key)
    void navigateDashboard(target.pathname + target.search, session.user.id).catch(handleError)
  }
  function chooseNetVer(nextNetVer: string) {
    setSelectedNetVer(nextNetVer)
    if (!nextNetVer) {
      setSelectedRevKey('')
      if (versionId) applyAtlasVersionSelection('')
      return
    }
    const matching = versionItems.filter(item => item.net_ver === nextNetVer)
    const groups = groupVersionsByRevision(matching)
    if (groups.length === 1) {
      const onlyGroup = groups[0]
      setSelectedRevKey(onlyGroup.key)
      const groupEcos = buildWorkspaceEcoOptions(onlyGroup.versions, por?.version?.id)
      if (groupEcos.length === 1) {
        applyAtlasVersionSelection(groupEcos[0].versionId, groupEcos[0].eco)
        return
      }
    } else {
      setSelectedRevKey('')
    }
    if (versionId) applyAtlasVersionSelection('')
  }
  function chooseRevKey(nextRevKey: string) {
    setSelectedRevKey(nextRevKey)
    if (!nextRevKey) {
      if (versionId) applyAtlasVersionSelection('')
      return
    }
    const group = revisionGroups.find(item => item.key === nextRevKey)
    const groupEcos = buildWorkspaceEcoOptions(group?.versions || [], por?.version?.id)
    if (groupEcos.length === 1) {
      applyAtlasVersionSelection(groupEcos[0].versionId, groupEcos[0].eco)
      return
    }
    if (versionId) applyAtlasVersionSelection('')
  }
  function chooseEcoOption(optionKey: string) {
    if (!optionKey) {
      if (versionId) applyAtlasVersionSelection('')
      return
    }
    const option = ecoOptions.find(item => item.key === optionKey)
    if (!option) return
    applyAtlasVersionSelection(option.versionId, option.eco)
  }
  function chooseItem(id: string | null) {
    if (id === itemId) return
    detailRequest.current++; setSelectedReport(null); setReportLoading(false)
    setWorkbenchId(''); setItemId(id); setFamily(''); setStatus(''); setSearch(''); setOffset(0); setReportsLoading(true)
  }
  async function logout() {
    if (production) { location.assign(appUrl('/')); return }
    try { await request('/logout', { body: {}, csrf: session.csrf }); onLogout() } catch (e) { handleError(e) }
  }
  async function openReport(id: string) {
    const current = ++detailRequest.current
    setReportLoading(true); setSelectedReport(null)
    try {
      const report = await request<WorkspaceReport>(`/blocks/${blockId}/versions/${versionId}/reports/${id}`)
      if (detailRequest.current === current) setSelectedReport(report)
    } catch (e) { handleError(e) }
    finally { if (detailRequest.current === current) setReportLoading(false) }
  }
  function reviewSaved(event: ReviewCase) {
    const summary = { conclusion: event.conclusion, actor: event.actor, at: event.at, revision: event.revision, reusable: event.reusable }
    setSelectedReport(previous => previous?.id === event.report_id ? { ...previous, human_review: summary } : previous)
    setReports(previous => previous ? { ...previous, items: previous.items.map(item => item.id === event.report_id ? { ...item, human_review: summary } : item) } : previous)
  }
  const totals = project?.blocks.reduce((total, block) => ({ total: total.total + block.total, fail: total.fail + (block.counts.FAIL || 0), unknown: total.unknown + (block.counts.UNKNOWN || 0), por: total.por + Number(!!block.por.version) }), { total: 0, fail: 0, unknown: 0, por: 0 })

  return <div style={atlas ? { minHeight: 0 } : sidebarLayout.style} className={`ws-app ws-studio-workspace ${atlas ? 'atlas-native-workspace' : `sidebar-layout ${sidebarLayout.resizing ? 'sidebar-resizing' : ''} ${collapsed ? 'ws-collapsed' : ''}`}${reviewing ? ' ws-studio-workbench-open' : ''}${!atlas && production && session.is_admin === true ? ' ws-mode-enabled' : ''}`}>
    <a className="skip-link" href="#ws-main">{t('본문으로 건너뛰기')}</a>
    {!atlas && !reviewing && mobile && isMobile && <button className="ws-backdrop" aria-label={t('메뉴 닫기')} onClick={closeMobile} />}
    {!atlas && <aside ref={sidebarRef} className={`ws-sidebar ${mobile ? 'ws-open' : ''}`} aria-label={t('워크스페이스 메뉴')} role={mobile && isMobile ? 'dialog' : undefined} aria-modal={mobile && isMobile || undefined} inert={isMobile && !mobile}>
      <div className="ws-studio-sidebar-header"><WorkspaceBrand /><button className="ws-mobile-close" aria-label={t('메뉴 닫기')} onClick={closeMobile}><X size={19} /></button></div>
      {production && session.is_admin === true && <SidebarModeSwitch mode="user" onChange={mode => { closeMobile(); return navigateDashboard(modeUrl(mode, true), session.user.id) }} />}
      <span className="ws-sidebar-caption">{t('워크스페이스')}</span>
      <nav className="ws-studio-task-nav" aria-label={t('작업 메뉴')}>{[{ id: 'overview', label: t('프로젝트 현황'), icon: Layers3 }, { id: 'reports', label: t('버전·검사 대장'), icon: ClipboardList }, { id: 'history', label: t('PoR 변경 이력'), icon: History }].map(({ id, label, icon: Icon }) => <button key={id} aria-label={label} aria-current={view === id ? 'page' : undefined} onClick={() => { setView(id); closeMobile() }}><Icon size={16} /><span>{label}</span></button>)}</nav>
      <div className="ws-sidebar-divider" />
      <span className="ws-sidebar-caption">{t('내 프로젝트')}</span>
      <nav className="ws-studio-project-nav" aria-label={t('내 프로젝트')}>{orderedOverviewProjects.map(item => <div className="ws-studio-project-node" key={item.id}>
        <button aria-label={t('{{name}} 프로젝트', { name: item.name })} aria-current={projectId === item.id ? 'page' : undefined} onClick={() => chooseProject(item.id)}><ChevronRight size={13} className={projectId === item.id ? 'ws-studio-tree-expanded' : ''} /><FolderKanban size={16} /><span>{item.name}</span><small>{item.blocks.length}</small></button>
        {projectId === item.id && <div className="ws-studio-project-blocks">{item.blocks.map(child => <button key={child.id} aria-label={t('{{name}} 블록 선택', { name: child.name })} aria-current={view !== 'overview' && blockId === child.id ? 'page' : undefined} onClick={() => chooseBlock(child.id)}><Layers3 size={14} /><span>{child.name}</span>{child.por.version && <span className="ws-studio-nav-por">PoR</span>}</button>)}</div>}
      </div>)}</nav>
      <div className="ws-sidebar-bottom">
        <div className="ws-studio-account ws-account"><span className="ws-avatar">{session.user.name.slice(-2)}</span><div><strong>{session.user.name}</strong><span>{production ? session.user.role === 'MEMBER' ? t('프로젝트 멤버') : t('조회 전용') : session.user.role} · {session.user.username}</span></div></div>
        <span className="ws-environment">{production ? t('운영 · SSO 연결') : t('테스트 · 서버 저장')}</span>
        <div className="ws-studio-sidebar-actions"><button className="ws-collapse" onClick={() => setCollapsed(value => !value)} aria-label={collapsed ? t('메뉴 펼치기') : t('메뉴 접기')} aria-expanded={!collapsed}><ChevronLeft size={16} /><span>{t('메뉴 접기')}</span></button><button className="ws-logout" onClick={logout}><LogOut size={16} /><span>{production ? t('포털로 돌아가기') : t('로그아웃')}</span></button></div>
      </div>
      {!collapsed && !isMobile && <SidebarResizer layout={sidebarLayout} />}
    </aside>}
    <div className="ws-main-shell" style={atlas ? { marginLeft: 0, width: '100%' } : undefined} inert={!atlas && !reviewing && isMobile && mobile}>
      {!atlas && <header className={`ws-topbar ws-studio-topbar${reviewing ? ' ws-studio-workbench-topbar' : ''}`}>
        <div className="ws-studio-header-brand">{reviewing ? <WorkspaceBrand /> : <><button ref={triggerRef} className="ws-mobile-trigger" aria-label={t('메뉴 열기')} aria-expanded={mobile} onClick={() => setMobile(true)}><Menu size={20} /></button><span>{t('워크스페이스')}</span></>}</div>
        <nav className="ws-studio-breadcrumb" aria-label={t('현재 작업 경로')}><button onClick={() => chooseProject(projectId)}>{project?.name || t('내 프로젝트')}</button>{view !== 'overview' && block && <><ChevronRight size={12} /><button onClick={() => chooseBlock(block.id)}>{block.name}</button></>}{reviewing && version && <><ChevronRight size={12} /><span>{version.net_ver}</span><Badge variant="outline">{version.layout}</Badge></>}</nav>
        <ModuleNavigation production={production} />
        <div className="ws-studio-header-user"><LanguageToggle /><ColorModeControl />{production && <PersonalAiToken key={session.user.id} />}{reviewing && <Button variant="ghost" size="sm" aria-label={t('검사 대장으로 돌아가기')} onClick={() => { setWorkbenchId(''); setRefresh(value => value + 1) }}><ArrowLeft size={14} /><span>{t('검사 대장')}</span></Button>}<span className="ws-connected"><i />{production ? t('SSO 연결') : t('테스트 환경')}</span><span className="ws-avatar ws-avatar-small">{session.user.name.slice(-2)}</span><span className="ws-studio-user-name">{session.user.name}</span></div>
      </header>}
      <main id="ws-main" className={`ws-main${reviewing ? ' ws-main-reviewing' : ''}`} tabIndex={-1}>
        {!reviewing && atlas && <div className="ws-heading ws-studio-content-heading ws-heading-inline"><div><h1>{t('Sanity 검토')}</h1><nav className="ws-view-tabs" aria-label={t('Sanity 검토 기능')}>{[{ id: 'overview', label: t('프로젝트 현황') }, { id: 'reports', label: t('검사 대장') }, { id: 'history', label: t('PoR 변경 이력') }].map(item => <button key={item.id} aria-current={view === item.id ? 'page' : undefined} aria-pressed={view === item.id} onClick={() => setView(item.id)}>{item.label}</button>)}</nav></div><div className="ws-heading-actions">{production && <AIJobsButton />}<Button variant="outline" size="sm" onClick={() => { setError(''); setRefresh(value => value + 1) }}><RefreshCw size={14} />{t('새로고침')}</Button></div></div>}
        {!reviewing && !atlas && <div className="ws-heading ws-studio-content-heading"><div><span className="eyebrow">{view === 'overview' ? t('프로젝트') : view === 'history' ? t('기준 버전 이력') : t('Sanity 검토')}</span><h1>{view === 'overview' ? t('{{name}} 프로젝트', { name: project?.name || session.user.name }) : view === 'history' ? t('PoR 변경 이력') : t('{{name}} · Sanity 검토 현황', { name: block?.name || t('블록') })}</h1><p>{view === 'overview' ? t('담당 블록의 기준 버전과 Sanity 검사 현황을 확인합니다.') : view === 'history' ? t('기준 버전의 변경 사유와 확정자를 확인합니다.') : t('버전과 Sanity 항목을 선택하고 보고서 검토를 시작하세요.')}</p></div><div className="ws-heading-actions">{production && <AIJobsButton />}<Button variant="outline" size="sm" onClick={() => { setError(''); setRefresh(value => value + 1) }}><RefreshCw size={14} />{t('새로고침')}</Button></div></div>}
        {atlas && !reviewing && (overview || atlas.catalog) && (
          <section className="atlas-scope atlas-scope-inline" aria-label={t('Sanity 검토 범위')}>
            <div className="atlas-scope-fields">
              <label>{t('프로젝트')}<select aria-label={t('조회 프로젝트')} value={projectId} onChange={e => chooseProject(e.target.value)}><option value="">{t('프로젝트 선택')}</option>{selectorProjects.map(item => <option key={item.id} value={item.id}>{formatProjectOptionLabel(item, atlas?.projectPreferences)}</option>)}</select></label>
              <label>{t('블록')}<select aria-label={t('조회 블록')} disabled={!effectiveProject} value={blockId} onChange={e => chooseBlock(e.target.value)}><option value="">{t('블록 선택')}</option>{effectiveProject?.blocks.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
              <label>NET_VER<select aria-label={t('조회 NET_VER')} disabled={!effectiveBlock || !netVersions.length} value={activeNetVer} onChange={e => chooseNetVer(e.target.value)}><option value="">{effectiveBlock && versions && !versionItems.length ? t('수신된 버전 없음') : t('NET_VER 선택')}</option>{netVersions.map(value => <option key={value} value={value}>{value}</option>)}</select></label>
              <label>REVISION<select aria-label={t('조회 REVISION')} disabled={!effectiveBlock || !activeNetVer} value={activeRevKey} onChange={e => chooseRevKey(e.target.value)}><option value="">{t('REVISION 선택')}</option>{revisionGroups.map(group => <option key={group.key} value={group.key}>{dataText(group.label)}</option>)}</select></label>
              <label>ECO_NUM<select aria-label={t('조회 ECO_NUM')} disabled={!effectiveBlock || !activeNetVer || !activeRevKey} value={activeEcoOptionKey} onChange={e => chooseEcoOption(e.target.value)}><option value="">{t('ECO_NUM 선택')}</option>{ecoOptions.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}</select></label>
            </div>
          </section>
        )}
        <Toast tone="error" message={error} onDismiss={() => setError('')} />{Object.entries(readErrors).filter(([, message]) => message).map(([resource, message]) => <div key={resource} className="ws-error" role="alert">{t('{{readLabels}} 조회 실패 · {{message}}', { readLabels: readLabels[resource as keyof typeof readLabels], message })}</div>)}<Toast message={notice} onDismiss={() => setNotice('')} />
        {!overview && (view === 'overview' || (!atlas && !effectiveProject) || (atlas && !atlas.catalog)) ? readErrors.overview ? <div className="ws-empty"><FolderKanban /><h2>{t('프로젝트 현황을 불러오지 못했습니다.')}</h2><p>{t('위 오류를 확인하고 새로고침하세요.')}</p></div> : <Loading lines={4} /> : !effectiveProject ? <div className="ws-empty"><FolderKanban /><h2>{atlas ? !(selectorProjects.length) ? t('배정된 프로젝트가 없습니다.') : projectId ? t('선택한 프로젝트의 로그를 조회할 수 없습니다.') : t('조회할 프로젝트를 선택해 주세요.') : t('배정된 프로젝트가 없습니다.')}</h2><p>{atlas ? !(selectorProjects.length) ? production ? t('홈에서 담당 프로젝트의 멤버 권한을 신청해 주세요.') : t('프로젝트 담당자에게 배정을 요청해 주세요.') : t('위에서 프로젝트를 선택하면 블록별 현황과 검사 결과를 확인할 수 있습니다.') : production ? t('홈에서 담당 프로젝트의 멤버 권한을 신청해 주세요.') : t('프로젝트 담당자에게 배정을 요청해 주세요.')}</p>{production && <a href={appUrl('/')}>{t('홈에서 프로젝트·권한 확인')}</a>}</div> : <>
          {view === 'overview' && project ? <>
            <div className="ws-statistics"><section><span>{t('수신 보고서')}</span><strong>{n(totals!.total)}<small>{t('건')}</small></strong></section><section><span>{t('도구 결과 FAIL')}</span><strong className="ws-danger-text">{n(totals!.fail)}<small>{t('건')}</small></strong></section><section><span>{t('판정 보류·미수신')}</span><strong>{n(totals!.unknown)}<small>{t('건')}</small></strong></section><section><span>{t('PoR 지정')}</span><strong>{totals!.por}<small>{t('/ {{blockCount}}블록', { blockCount: project.blocks.length })}</small></strong></section></div>
            <nav className="ws-overview-blocks" aria-label={t('블록 검사 바로가기')}>{project.blocks.map(item => <Button key={item.id} variant="outline" aria-label={t('{{name}} 검사 바로 보기', { name: item.name })} onClick={() => chooseBlock(item.id)}>{t('{{name}} 블록 열기', { name: item.name })}<ArrowRight size={14} /></Button>)}</nav>
            <section className="ws-panel"><header className="ws-panel-header"><div><h2>{t('블록별 현재 PoR')}</h2><p>{t('프로젝트의 블록별 기준 버전과 검사 현황을 확인합니다.')}</p></div><span className="ws-caption">{t('내 조회 범위 {{count}}개 블록', { count: project.blocks.length })}</span></header><div className="ws-table-scroll"><table className="ws-block-table"><thead><tr><th>{t('블록')}</th><th>{t('현재 PoR')}</th><th>{t('검사 현황')}</th><th>{t('최근 지정')}</th><th /></tr></thead><tbody>{project.blocks.map(item => <tr key={item.id}><td><strong>{item.name}</strong></td><td>{item.por.version ? <><span className="ws-netver">{item.por.version.net_ver} <b>{item.por.version.layout}</b></span><code title={item.por.version.revision}>{item.por.version.revision}</code></> : <span className="ws-muted">{t('PoR 미지정')}</span>}</td><td><span className="ws-block-count">{item.total ? t('보고서 {{count}}건', { count: n(item.total) }) : t('미수신')}</span><small>{item.report_version?.net_ver} · {item.por.version ? t('PoR 버전') : t('최신 수신')}</small>{item.total > 0 && <small>{t('FAIL {{fail}} · 보류 {{unknown}}', { fail: item.counts.FAIL || 0, unknown: item.counts.UNKNOWN || 0 })}</small>}</td><td><small>{item.por.assigned_by?.name || '—'}<br />{time(item.por.assigned_at)}</small></td><td><Button variant="outline" size="sm" aria-label={t('{{name}} 버전과 검사 보기', { name: item.name })} onClick={() => chooseBlock(item.id)}>{t('블록 열기')}<ArrowRight size={14} /></Button></td></tr>)}</tbody></table></div></section>
            <div className="ws-overview-foot"><p><Layers3 size={16} />{production ? t('배정된 프로젝트 멤버가 결과를 조회·검토하고 PoR을 지정할 수 있습니다.') : t('PoR은 블록 담당자가 지정합니다. TOP 권한은 프로젝트 전체의 조회 범위입니다.')}</p><p>{t('{{production}} · PoR 변경은 검사 판정과 기존 근거를 바꾸지 않습니다.', { production: production ? t('수신된 검사 결과') : t('수신된 예시 검사 결과') })}</p></div>
          </> : <>
            {!atlas && !reviewing && project && <div className="ws-block-strip" aria-label={t('담당 블록 선택')}>{project.blocks.map(item => <button key={item.id} aria-pressed={blockId === item.id} onClick={() => chooseBlock(item.id)}><Layers3 size={15} />{item.name}</button>)}</div>}
            {production && view === 'reports' && !reviewing && effectiveBlock && <SubmissionIntake key={blockId} blockId={blockId} refresh={refresh} onComplete={() => setRefresh(value => value + 1)} />}
            {atlas && !effectiveBlock ? <div className="ws-empty"><Layers3 /><h3>{blockId ? t('선택한 블록의 로그를 조회할 수 없습니다.') : t('조회할 블록을 선택해 주세요.')}</h3><p>{t('위에서 블록을 선택하거나 프로젝트 현황에서 블록을 열어 주세요.')}</p></div> : !effectiveBlock || (!activeVersions && !effectiveVersion) ? readErrors.versions ? <div className="ws-empty"><Layers3 /><h3>{t('블록 버전을 불러오지 못했습니다.')}</h3><p>{t('위 오류를 확인하고 새로고침하세요.')}</p></div> : <Loading lines={4} /> : !effectiveVersion ? <div className="ws-empty"><FileSearch /><h3>{atlas ? versionItems.length ? versionId ? t('선택한 버전의 로그를 조회할 수 없습니다.') : t('조회할 버전을 선택해 주세요.') : t('수신된 버전이 아직 없습니다.') : t('수신된 버전이 아직 없습니다.')}</h3><p>{atlas ? versionItems.length ? t('PoR이나 첫 버전을 자동으로 선택하지 않습니다. 위에서 조회할 NET_VER · REVISION · ECO_NUM을 선택해 주세요.') : t('VWP에서 보고서를 제출하면 버전과 검사 항목이 표시됩니다.') : t('VWP에서 보고서를 제출하면 버전과 검사 항목이 표시됩니다.')}</p></div> : <>
              {!reviewing && view === 'history' && activeVersions && <PorSummary por={activeVersions.por} />}
              {view === 'history' ? <section className="ws-panel"><header className="ws-panel-header"><div><h2>{t('{{name}} · 변경 기록', { name: effectiveBlock.name })}</h2><p>{t('최신 50건 · 서버에 저장된 지정 이력')}</p></div><span className="ws-caption">{t('현재 개정 {{revision}}', { revision: por?.revision })}</span></header>{events.length ? <ol className="ws-history">{events.map(event => <li key={event.id}><div className="ws-history-marker"><Check size={13} /></div><div><header><strong>{event.actor.name}</strong><span>{t('{{event}} · 개정 {{revision}}', { event: time(event.at), revision: event.revision })}</span></header><h3>{event.version.net_ver}<span>{event.version.layout}</span></h3><code>{event.version.revision}</code><p>{dataText(event.reason)}</p></div></li>)}</ol> : readErrors.history ? <div className="ws-empty"><History /><h3>{t('PoR 변경 이력을 불러오지 못했습니다.')}</h3><p>{t('위 오류를 확인하고 새로고침하세요.')}</p></div> : <div className="ws-empty"><History /><h3>{t('아직 PoR 지정 이력이 없습니다.')}</h3><p>{production ? t('프로젝트 멤버가 버전을 지정하면 이곳에 기록됩니다.') : t('블록 담당자가 버전을 지정하면 이곳에 기록됩니다.')}</p><Button variant="outline" onClick={() => setView('reports')}>{t('버전 목록 보기')}<ArrowRight size={14} /></Button></div>}</section> : workbenchId ? (
                <WorkspaceWorkbench context={{ projectName: effectiveProject.name, blockName: effectiveBlock.name, porLabel: por?.version ? `${por.version.net_ver} · ${por.version.layout}` : undefined }} siblingReports={reports?.items} onSelectReport={id => { setActiveGroupId(''); setWorkbenchId(id) }} key={`${blockId}:${versionId}:${workbenchId}`} reportId={workbenchId} blockId={blockId} versionId={versionId} session={session} onActiveGroupChange={setActiveGroupId} requestedGroupId={activeGroupId} shareCaptureRef={workbenchShareCaptureRef} initialSharedState={pendingWbState} onConsumeSharedState={() => setPendingWbState(null)} onBack={() => { setWorkbenchId(''); setActiveGroupId(''); setRefresh(value => value+1) }} onExpired={onExpired} onChanged={value => {
                  const summary = { cluster_revision: value.revision, confirmed: value.summary.confirmed, total: value.summary.total, reviewed: value.summary.reviewed, stale: value.summary.counts.STALE, groups: {}, removed: [] }
                  setReports(previous => previous ? { ...previous, items: previous.items.map(item => item.id === value.report.id ? { ...item, group_review_summary: summary } : item) } : previous)
                }} />
              ) : <>
                {!atlas && activeVersions && <section className="ws-version-bar ws-studio-version-toolbar" aria-label={t('조회할 버전 선택')}><div className="ws-layout-toggle" role="group" aria-label={t('Layout 단계')}>{(['PRE', 'POST'] as const).map(layout => <button key={layout} disabled={!activeVersions.items.some(item => item.layout === layout && item.net_ver === effectiveVersion.net_ver)} aria-pressed={effectiveVersion.layout === layout} onClick={() => { const next = activeVersions.items.find(item => item.layout === layout && item.net_ver === effectiveVersion.net_ver); if (next) chooseVersion(next.id) }}>{layout}</button>)}</div><label>NET_VER · REVISION<select aria-label={t('조회 버전')} value={versionId} onChange={e => chooseVersion(e.target.value)}>{activeVersions.items.filter(item => item.layout === effectiveVersion.layout).map(item => <option value={item.id} key={item.id}>{[item.net_ver, item.revision, item.eco_num].filter(Boolean).join(' · ')}</option>)}</select></label>{effectiveVersion.layout === 'POST' && <label>ECO<select aria-label={t('조회 ECO')} value={eco} onChange={e => { resetSelection(); setEco(e.target.value); setReports(null) }}>{effectiveVersion.ecos.map(value => <option key={value || '__none'} value={value || ''}>{value || t('ECO 없음')}</option>)}</select></label>}</section>}
                <div className="ws-version-comparison">{activeVersions && <PorSummary por={activeVersions.por} />}<section className="ws-version-context"><div><span className="ws-caption">{t('조회 중인 버전')}</span><h2>{effectiveVersion.net_ver}<span>{effectiveVersion.layout}{eco || effectiveVersion.eco_num ? ` / ${eco || effectiveVersion.eco_num}` : ''}</span>{isPor && <b className="ws-por-tag"><Check size={12} />{t('현재 PoR')}</b>}</h2><code title={effectiveVersion.revision}>{effectiveVersion.revision}</code></div><span className="ws-readonly">{isPor ? t('현재 PoR 버전입니다.') : <>{t('PoR 지정은')} <a href={atlas ? atlas.href('/') : appUrl('/')}>{t('홈 · 프로젝트')}</a>{t('에서 합니다.')}</>}</span>{production && activeVersions?.can_assign_por && <WorkspaceRemoval key={effectiveVersion.id} base={`/blocks/${blockId}/versions/${effectiveVersion.id}`} title={`${effectiveVersion.net_ver} · ${effectiveVersion.revision} · ${effectiveVersion.layout}`} kind="version" onRemoved={() => { setWorkbenchId(''); if (atlas) { void atlas.selectScope({ projectId, blockId, versionId: '' }).then(atlas.reload).catch(handleError) } else setVersionId(''); setVersions(null); setReports(null); setNotice(t('버전과 연관 원본·판정 이력을 삭제했습니다.')); setRefresh(v => v + 1) }} onAccessDenied={() => { setVersions(null); setReports(null); setRefresh(v => v + 1) }} />}</section></div>
                {!reports ? reportsLoading || !readErrors.reports ? <Loading /> : <div className="ws-empty"><FileSearch /><h3>{t('검사 대장을 불러오지 못했습니다.')}</h3><p>{t('위 오류를 확인하고 새로고침하세요.')}</p></div> : <>
                  <SanityItemStatusTable groups={reports.groups} selectedItemId={itemId} onSelectItem={chooseItem} />
                  <section className="ws-panel" aria-busy={reportsLoading} aria-label={selectedItem ? t('{{itemId}} 검사 대장', { itemId: itemName(selectedItem.item_id, selectedItem.families) }) : t('전체 Sanity 검사 대장')}>
                    {(() => {
                      const availableFamilies = selectedItem ? selectedItem.families : [...new Set(reports.groups.flatMap(g => g.families))]
                      return <header className="ws-report-toolbar"><div><h2>{selectedItem ? itemName(selectedItem.item_id, selectedItem.families) : reports.groups.length > 0 ? t('전체 보고서') : t('검사 대장')} <span>{reportsLoading ? t('조회 중…') : n(reports.total)}</span></h2></div>
                        {reports.groups.length > 0 && <div className="ws-report-filters"><div className="ws-search"><Search size={15} /><Input aria-label={t('Sanity 보고서 검색')} value={search} placeholder={t('보고서, 항목, 규칙 검색')} onChange={e => { setSearch(e.target.value); setOffset(0) }} /></div>
                          {availableFamilies.length > 1 && <select aria-label={t('도구 필터')} value={family} onChange={e => { setFamily(e.target.value); setOffset(0) }}><option value="">{t('모든 도구')}</option>{availableFamilies.map(tool => <option key={tool} value={tool}>{formatFamilyLabel(tool)}</option>)}</select>}
                          <select aria-label={t('결과 필터')} value={status} onChange={e => { setStatus(e.target.value); setOffset(0) }}><option value="">{t('모든 결과')}</option>{['PASS', 'FAIL', 'UNKNOWN', 'MISSING'].map(value => <option key={value} value={value}>{labels[value]}</option>)}</select>
                          <Button variant="ghost" size="sm" aria-pressed={showReportDetails} onClick={() => setShowReportDetails(value => !value)}><StableLabel reserve={[t('기본 열 보기'), t('상세 열 보기')]}>{showReportDetails ? t('기본 열 보기') : t('상세 열 보기')}</StableLabel></Button>
                          <Button variant="outline" size="sm" aria-pressed={includeHistory} onClick={() => { setIncludeHistory(v => !v); setOffset(0) }}><StableLabel reserve={[t('최신 제출만 보기'), t('제출 이력 포함')]}>{includeHistory ? t('최신 제출만 보기') : t('제출 이력 포함')}</StableLabel></Button>
                        </div>}
                      </header>
                    })()}
                    {reportsLoading ? <Loading lines={4} /> : reports.total ? <div className="ws-table-scroll"><table className="ws-report-table ws-report-table-compact"><thead><tr>{!selectedItem && <th>{t('Sanity 항목')}</th>}<th>{t('보고서')}</th><th>{t('도구의 검사 결과')}</th><th>{t('검토 상태')}</th><th>{t('로그 수')}</th>{showReportDetails && <><th>{t('검사 규칙')}</th><th>{t('보고서 전체 판정')}</th><th>{t('분석 상태')}</th></>}<th>{t('검토')}</th></tr></thead><tbody>{reports.items.map(item => {
                      const meta = getSanityItemMeta(item.item_id, [item.family])
                      const showFamily = ((selectedItem || reports.groups.find(group => group.item_id === item.item_id))?.families.length ?? 0) > 1
                      return <tr key={item.id} data-item-id={item.item_id || ''}>{!selectedItem && <td><button type="button" className="ws-table-item-link" onClick={() => chooseItem(item.item_id || '')}><strong>{meta.shortTitle}</strong><small>{meta.domainLabel}</small></button></td>}<td><strong title={item.id}>{reportDisplayName(item)}</strong>{(showFamily || item.source_storage === 'PARTS_V2') && <small>{[showFamily ? formatFamilyLabel(item.family) : '', item.source_storage === 'PARTS_V2' ? item.is_current === false ? t('이전 제출') : t('최신 제출') : ''].filter(Boolean).join(' · ')}</small>}</td><td><Status value={toolResultStatus(item)} /></td><td><ReportReviewState report={item} /></td><td>{t('{{count}}건', { count: n(item.record_count) })}</td>{showReportDetails && <><td><code>{item.rule}</code></td><td>{item.human_review ? <Status value={item.human_review.conclusion} /> : <span className="ws-muted">{t('미검토')}</span>}</td><td><Status value={item.parse_status} /></td></>}<td><div className="ws-report-row-actions"><Button size="sm" variant="outline" className="ws-row-primary" aria-label={t('{{id}} 검토 시작', { id: item.id })} onClick={() => setWorkbenchId(item.id)}>{t('검토 시작')}<ArrowRight size={14} /></Button><Button size="sm" variant="ghost" aria-label={t('{{id}} 보고서 보기', { id: item.id })} onClick={() => item.record_count > 1000 ? setWorkbenchId(item.id) : openReport(item.id)}>{t('보고서 보기')}</Button>{production && activeVersions?.can_assign_por && <WorkspaceRemoval base={`/blocks/${blockId}/versions/${effectiveVersion.id}/reports/${item.id}`} title={reportDisplayName(item)} kind="report" onRemoved={() => { setSelectedReport(null); setReports(null); setNotice(t('보고서와 연관 원본·판정 이력을 삭제했습니다.')); setRefresh(v => v + 1) }} onAccessDenied={() => { setReports(null); setRefresh(v => v + 1) }} />}</div></td></tr>
                    })}</tbody></table></div>
                      : <div className="ws-empty"><FileSearch /><h3>{reports.groups.length > 0 && (search || family || status) ? t('조건에 맞는 Sanity 보고서가 없습니다.') : t('이 버전의 Sanity 검사 결과가 아직 수신되지 않았습니다.')}</h3><p>{reports.groups.length > 0 && (search || family || status) ? t('검색어나 필터를 바꿔서 확인해 주세요.') : t('결과가 도착하면 현재 버전·ECO의 Sanity 검사 대장에 표시됩니다.')}</p></div>}
                    <PaginationBar className="ws-pagination" offset={offset} limit={25} total={reports.total} label={t('검사')} disabled={reportsLoading} statusText={reportsLoading ? t('조회 중…') : undefined} onChange={setOffset} />
                  </section>
                </>}
              </>}
            </>}
          </>}
        </>}
        <footer className="ws-footer"><span>Design Atlas · {production ? t('Sanity 검토') : t('테스트 워크스페이스')}</span><span>{production ? t('SSO 권한 적용 · 사람 확정 사례 축적') : t('SSO 미연결 · 예시 검사 자료 · PoR 서버 저장')}</span></footer>
      </main>
    </div>
    <WorkspaceReportDialog
      report={selectedReport}
      loading={reportLoading}
      production={production}
      session={session}
      projectName={effectiveProject?.name}
      blockName={effectiveBlock?.name}
      version={effectiveVersion}
      eco={eco}
      onClose={() => { detailRequest.current++; setSelectedReport(null); setReportLoading(false) }}
      onOpenWorkbench={id => { detailRequest.current++; setSelectedReport(null); setWorkbenchId(id) }}
      onReviewSaved={reviewSaved}
      onExpired={onExpired}
    />
  </div>
}

function PorSummary({ por }: { por: WorkspacePor }) {
  const { t } = useTranslation()
  return <section className="ws-por-summary" aria-label={t('블록의 현재 PoR')}><div className="ws-por-summary-label"><Layers3 size={18} /><span>{t('현재 PoR')}</span><small>{t('개정 {{reviewRevision}}', { reviewRevision: por.revision })}</small></div><div>{por.version ? <><strong>{por.version.net_ver}<span>{por.version.layout}{por.version.eco_num ? ` / ${por.version.eco_num}` : ''}</span></strong><code title={por.version.revision}>{por.version.revision}</code></> : <><strong>{t('아직 지정하지 않았습니다.')}</strong><p>{t('홈 · 프로젝트에서 기준 버전을 지정하면 이곳에 표시됩니다.')}</p></>}</div><div className="ws-por-assignee"><span>{por.assigned_by?.name || t('지정 대기')}</span><small>{time(por.assigned_at)}</small></div></section>
}
