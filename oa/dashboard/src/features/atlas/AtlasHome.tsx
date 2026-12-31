import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowRight, Boxes, Check, CheckCircle2, ChevronRight, Clock3, Crown, FolderPlus, KeyRound, Link2, Pencil, Pin, Plus, RefreshCw, ShieldCheck, Star, Trash2 } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { isExplicitTopBlock, isProjectTopBlock, sortProjectBlocks, useAtlas } from './atlasContext'
import type { AtlasBlock, AtlasProject, AtlasVersion, UnboundArea } from './atlasContext'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { formatVersionLabel } from '@/lib/versionUtils'
import { accessError } from '@/features/access/accessApi'
import type { AccessCatalog, MyAccess } from '@/features/access/accessApi'
import { BlockCreateFields, ProjectCreateFields, formatCatalogAreaNotice } from './CatalogCreateFields'
import BlockDeleteDialog from './BlockDeleteDialog'
import BlockUploadStatus from './BlockUploadStatus'
import ProjectManageDialog from './ProjectManageDialog'
import {
  buildProjectAccessState,
  HomeAccessSummaryBar,
  MyAccessDialog,
  PermissionRequestDialog,
} from './HomeProjectAccess'
import type { ProjectFilterKind } from './HomeProjectAccess'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Toast } from '@/components/ui/toast'
import { useTranslation } from 'react-i18next'
import { dataText } from '@/lib/dataText'

export default function AtlasHome() {
  const { t } = useTranslation()
  const atlas = useAtlas()!
  const auth = useDashboardAuth(true)
  const navigate = useDashboardNavigation()
  const [kind, setKind] = useState<'project' | 'block' | null>(null)
  const [managingProject, setManagingProject] = useState<AtlasProject | null>(null)
  const [deletingBlock, setDeletingBlock] = useState<{ project: AtlasProject; block: AtlasBlock } | null>(null)
  const [porOpen, setPorOpen] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [myAccess, setMyAccess] = useState<MyAccess | null>(null)
  const [accessCatalog, setAccessCatalog] = useState<AccessCatalog | null>(null)
  const [accessLoading, setAccessLoading] = useState(false)
  const [accessLoadError, setAccessLoadError] = useState('')
  const [projectFilter, setProjectFilter] = useState<ProjectFilterKind>(() => {
    const raw = new URLSearchParams(atlas.routeSearch).get('filter')
    return raw === 'favorites' || raw === 'member' || raw === 'pending' || raw === 'requestable' ? raw : 'all'
  })
  const [appliedHomeSearch, setAppliedHomeSearch] = useState(atlas.routeSearch)
  useEffect(() => {
    const sp = new URLSearchParams(atlas.routeSearch)
    const page = sp.get('page') || 'home'
    if (page !== 'home') return
    const raw = sp.get('filter')
    const next: ProjectFilterKind = raw === 'favorites' || raw === 'member' || raw === 'pending' || raw === 'requestable' ? raw : 'all'
    setProjectFilter(prev => (prev === next ? prev : next))
    setAppliedHomeSearch(atlas.routeSearch)
  }, [atlas.routeSearch])
  useEffect(() => {
    if (appliedHomeSearch !== atlas.routeSearch) return
    const sp = new URLSearchParams(atlas.routeSearch)
    const page = sp.get('page') || 'home'
    if (page !== 'home') return
    const cur = sp.get('filter') || 'all'
    if (cur === projectFilter) return
    if (projectFilter === 'all') sp.delete('filter')
    else sp.set('filter', projectFilter)
    const qs = sp.toString()
    try { atlas.replaceRoute(qs ? `/?${qs}` : '/') } catch { /* ignore mid-transition */ }
  }, [projectFilter, atlas.routeSearch, appliedHomeSearch, atlas.replaceRoute])
  const [requestDialog, setRequestDialog] = useState<{ initialProjectId: string | null } | null>(null)
  const [historyDialog, setHistoryDialog] = useState<{ initialTab: 'grants' | 'requests' } | null>(null)
  // Starring a project must not reorder the list under the pointer: the order and groups seen at the
  // first change hold until the user leaves this page (hiding it runs this cleanup too).
  const [heldOrder, setHeldOrder] = useState<{ ids: string[]; favorites: Set<string> } | null>(null)
  useEffect(() => () => setHeldOrder(null), [])

  const catalog = atlas.catalog
  const canWrite = !!atlas.project?.can_write
  const canReadBusiness = auth.session?.auth_method !== 'sso' || auth.session?.can_read_business === true
  const accessEnabled = Boolean(auth.session?.auth_method === 'sso' && auth.session.authorization_ready === true)
  const open = (path: string) => { void navigate(atlas.href(path), auth.session?.user_id).catch(cause => setError(String(cause))) }
  const logsPath = catalog?.local_mode ? '/?page=review' : '/?page=workbench'
  const select = (scope: { projectId: string; blockId: string; versionId: string }) => { setError(''); void atlas.selectScope(scope).catch(cause => setError(cause instanceof Error ? cause.message : String(cause))) }

  const loadMyAccess = useCallback(async (signal?: AbortSignal) => {
    if (!accessEnabled) {
      setMyAccess(null)
      setAccessCatalog(null)
      setAccessLoading(false)
      setAccessLoadError('')
      return
    }
    setAccessLoading(true)
    try {
      const [value, discovery] = await Promise.all([
        auth.request<MyAccess>('/api/access/me', undefined, false, signal),
        auth.request<AccessCatalog>('/api/access/catalog', undefined, false, signal).catch(() => null),
      ])
      if (!signal?.aborted) {
        setMyAccess(value)
        setAccessCatalog(discovery)
        setAccessLoadError('')
      }
    } catch (cause) {
      if (signal?.aborted || (cause instanceof DOMException && cause.name === 'AbortError')) return
      setAccessLoadError(accessError(cause))
    } finally {
      if (!signal?.aborted) setAccessLoading(false)
    }
  }, [accessEnabled, auth.request])

  useEffect(() => {
    const controller = new AbortController()
    setMyAccess(null)
    setAccessCatalog(null)
    void loadMyAccess(controller.signal)
    return () => controller.abort()
  }, [loadMyAccess, auth.session?.user_id])

  const accessibleProjectIds = useMemo(
    () => new Set((catalog?.projects || []).map(project => project.id)),
    [catalog?.projects],
  )

  const homeProjects = useMemo<AtlasProject[]>(() => {
    let grantedList = catalog?.projects || []
    if (heldOrder) {
      const rank = (id: string) => { const index = heldOrder.ids.indexOf(id); return index < 0 ? heldOrder.ids.length : index }
      grantedList = [...grantedList].sort((a, b) => rank(a.id) - rank(b.id))
    }
    if (!accessEnabled || !accessCatalog?.projects?.length) return grantedList
    const byId = new Map<string, AtlasProject>(grantedList.map(project => [project.id, project]))
    const merged: AtlasProject[] = [...grantedList]
    for (const item of accessCatalog.projects) {
      if (byId.has(item.id)) continue
      merged.push({
        id: item.id,
        name: item.name,
        description: item.description || '',
        can_write: false,
        blocks: [],
      })
    }
    return merged
  }, [catalog?.projects, accessEnabled, accessCatalog, heldOrder])

  const accessState = useMemo(
    () => buildProjectAccessState(homeProjects, myAccess),
    [homeProjects, myAccess],
  )

  const favoriteIdSet = useMemo(
    () => new Set(atlas.favoriteProjectIds),
    [atlas.favoriteProjectIds],
  )

  const favoriteCount = useMemo(
    () => homeProjects.filter(project => accessibleProjectIds.has(project.id) && favoriteIdSet.has(project.id)).length,
    [homeProjects, accessibleProjectIds, favoriteIdSet],
  )

  useEffect(() => {
    if (projectFilter === 'favorites' && favoriteCount === 0) setProjectFilter('all')
  }, [projectFilter, favoriteCount])

  const filteredProjects = useMemo(() => {
    const list = homeProjects
    if (projectFilter === 'favorites') {
      return list.filter(project => accessibleProjectIds.has(project.id) && favoriteIdSet.has(project.id))
    }
    if (!accessEnabled || projectFilter === 'all') return list
    return list.filter(project => {
      const status = accessState.byProjectId.get(project.id)?.status
      if (projectFilter === 'member') return status === 'member'
      if (projectFilter === 'pending') return status === 'pending'
      if (projectFilter === 'requestable') return status === 'read_only' || status === 'rejected'
      return true
    })
  }, [homeProjects, accessEnabled, projectFilter, accessState.byProjectId, accessibleProjectIds, favoriteIdSet])

  const favoriteFilteredCount = useMemo(
    () => filteredProjects.filter(project => accessibleProjectIds.has(project.id) && (heldOrder?.favorites || favoriteIdSet).has(project.id)).length,
    [filteredProjects, accessibleProjectIds, favoriteIdSet, heldOrder],
  )
  const showGroupLabels = projectFilter !== 'favorites'
    && favoriteFilteredCount > 0
    && favoriteFilteredCount < filteredProjects.length

  const holdOrder = () => setHeldOrder(previous => previous || { ids: homeProjects.map(item => item.id), favorites: favoriteIdSet })

  async function handleToggleFavorite(project: AtlasProject) {
    setError(''); setNotice(''); holdOrder()
    try {
      const hadDefault = Boolean(atlas.defaultProjectId)
      const wasDefault = atlas.defaultProjectId === project.id
      const result = await atlas.toggleFavoriteProject(project.id)
      if (result.starred) {
        setNotice(
          result.isDefault && !hadDefault
            ? t('‘{{name}}’ 프로젝트를 관심 및 기본 진입 프로젝트로 지정했습니다.', { name: project.name })
            : t('‘{{name}}’ 프로젝트를 관심 프로젝트에 추가했습니다.', { name: project.name }),
        )
      } else {
        setNotice(
          wasDefault
            ? t('‘{{name}}’ 프로젝트를 관심 및 기본 진입 프로젝트에서 해제했습니다.', { name: project.name })
            : t('‘{{name}}’ 프로젝트를 관심 프로젝트에서 해제했습니다.', { name: project.name }),
        )
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('관심 프로젝트 설정을 저장하지 못했습니다.'))
    }
  }

  async function handleToggleDefaultFocus(project: AtlasProject) {
    setError(''); setNotice(''); holdOrder()
    const clearing = atlas.defaultProjectId === project.id
    try {
      await atlas.setDefaultFocusProject(clearing ? null : project.id)
      setNotice(
        clearing
          ? t('‘{{name}}’ 프로젝트의 기본 진입 지정을 해제했습니다. 관심 프로젝트는 유지됩니다.', { name: project.name })
          : t('‘{{name}}’ 프로젝트를 기본 진입 프로젝트로 지정했습니다.', { name: project.name }),
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('기본 진입 프로젝트 설정을 저장하지 못했습니다.'))
    }
  }

  const selectedProjectEntry = atlas.project ? accessState.byProjectId.get(atlas.project.id) : undefined

  async function refreshAll() {
    setError('')
    await Promise.all([
      atlas.reload().catch(() => undefined),
      accessEnabled ? loadMyAccess() : Promise.resolve(),
      accessEnabled ? auth.refreshSession().catch(() => undefined) : Promise.resolve(),
    ])
  }

  async function submitAccessRequest(projectId: string, requestId: string, reason: string): Promise<MyAccess> {
    return auth.request<MyAccess>('/api/access/requests', {
      request_id: requestId,
      role: 'MEMBER',
      project_id: projectId,
      block_id: null,
      reason,
    })
  }

  const unboundAreaCount = catalog?.area_enabled && catalog.area_status === 'ready'
    ? catalog.projects.reduce((sum, project) => sum + (project.area_id ? 0 : 1) + project.blocks.filter(block => !block.area_id).length, 0)
    : 0
  const selectedPorId = atlas.block?.por?.version_id || null
  const isSelectedPor = Boolean(atlas.version && selectedPorId && atlas.version.id === selectedPorId)
  const isSelectedTop = isProjectTopBlock(atlas.project, atlas.block)
  const isSelectedExplicitTop = isExplicitTopBlock(atlas.project, atlas.block)
  const canSetTopBlock = Boolean(atlas.project && atlas.block && (canWrite || catalog?.can_manage_catalog))
  const selectedProjectStatus = atlas.project?.status === 'completed' ? 'completed' : 'active'
  const sortedProjectBlocks = useMemo(
    () => sortProjectBlocks(atlas.project),
    [atlas.project],
  )

  async function updateTopBlock(nextTopBlockId: string | null) {
    if (!atlas.project) return
    setBusyAction(true); setError(''); setNotice('')
    try {
      await auth.request(`/api/atlas/projects/${encodeURIComponent(atlas.project.id)}/top-block`, {
        top_block_id: nextTopBlockId,
      })
      await atlas.reload()
      if (nextTopBlockId) {
        const blkName = atlas.project.blocks.find(b => b.id === nextTopBlockId)?.name || nextTopBlockId
        setNotice(t('‘{{blkName}}’ 블록을 이 프로젝트의 TOP(Full-chip)으로 지정했습니다.', { blkName }))
      } else {
        setNotice(t('별도 TOP 블록 지정을 해제했습니다. (기본: 프로젝트 이름과 같은 블록)'))
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusyAction(false)
    }
  }

  async function syncAreaScopes() {
    setBusyAction(true); setError(''); setNotice('')
    try {
      const result = await auth.request<{ projects_created: number; blocks_created: number }>('/api/atlas/area-scope/sync', {})
      await atlas.reload()
      setNotice(t('기존 미연결 항목을 Area/Power에 일괄 연결했습니다. (프로젝트 {{projectsCreated}}개 · 블록 {{blocksCreated}}개)', { projectsCreated: result.projects_created, blocksCreated: result.blocks_created }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusyAction(false)
    }
  }

  async function toggleProjectStatus() {
    if (!atlas.project) return
    const next = selectedProjectStatus === 'completed' ? 'active' : 'completed'
    setBusyAction(true); setError(''); setNotice('')
    try {
      await auth.request(`/api/atlas/projects/${encodeURIComponent(atlas.project.id)}/status`, { status: next })
      await atlas.reload()
      setNotice(t('프로젝트 상태를 ‘{{next}}’으로 변경했습니다.', { next: next === 'completed' ? t('완료(기준 프로젝트)') : t('진행 중') }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusyAction(false)
    }
  }

  const blockPorLabel = (block: AtlasBlock) => {
    const porId = block.por?.version_id
    if (!porId) return null
    const found = block.versions.find(v => v.id === porId)
    return found ? formatVersionLabel(found) : porId
  }

  return <main className="atlas-home"><section className="atlas-home-heading"><div><h1>{t('홈 · 프로젝트')}</h1></div><div className="atlas-actions">{catalog?.can_manage_catalog && unboundAreaCount > 0 && <button className="atlas-button secondary" disabled={busyAction || atlas.loading} onClick={() => void syncAreaScopes()}><Link2 size={15} />{t('미연결 {{count}}개 일괄 연결', { count: unboundAreaCount })}</button>}<button className="atlas-button secondary" disabled={atlas.loading || accessLoading} onClick={() => void refreshAll()}><RefreshCw size={16} />{t('새로고침')}</button></div></section>
    {catalog?.local_mode && <div className="atlas-message">{t('로컬 모드 · 변경사항은 DB에 저장됩니다. Sanity 검토는 회사 SSO가 필요합니다.')}</div>}
    {accessEnabled && (
      <HomeAccessSummaryBar
        loading={accessLoading || (atlas.loading && !catalog)}
        error={accessLoadError}
        counts={accessState.counts}
        isAdmin={auth.session?.is_admin === true}
        activeFilter={projectFilter}
        onFilterChange={setProjectFilter}
        onOpenHistory={initialTab => setHistoryDialog({ initialTab: initialTab || 'grants' })}
        onOpenBatchRequest={() => setRequestDialog({ initialProjectId: null })}
        onOpenAdmin={() => open('/?page=admin')}
        onRetry={() => void loadMyAccess()}
      />
    )}
    <Toast tone="error" message={error} onDismiss={() => setError('')} /><Toast message={notice} onDismiss={() => setNotice('')} />
    <section className="atlas-selection" aria-label={t('선택한 범위')}>
      <div className="atlas-selection-path"><span>{t('선택한 범위')}</span>
        <ol>
          <li className={atlas.project ? undefined : 'is-empty'}>
            {atlas.project?.name || t('프로젝트 선택 전')}
            {atlas.project && atlas.defaultProjectId === atlas.project.id && (
              <span className="atlas-focus-badge" title={t('로그인·화면 진입 시 자동으로 열리는 기본 프로젝트')}>
                <Pin size={11} aria-hidden="true" />{t('기본 진입')}
              </span>
            )}
            {atlas.project && <span className={`atlas-status-badge ${selectedProjectStatus === 'completed' ? 'is-completed' : ''}`}>{selectedProjectStatus === 'completed' ? t('완료') : t('진행 중')}</span>}
            {atlas.project && accessEnabled && selectedProjectEntry && (
              selectedProjectEntry.status === 'member'
                ? <span className="atlas-access-pill is-member"><ShieldCheck size={11} aria-hidden="true" />{t('조회 · 수정 가능')}</span>
                : selectedProjectEntry.status === 'pending'
                  ? <button type="button" className="atlas-access-pill is-pending is-interactive" onClick={() => setHistoryDialog({ initialTab: 'requests' })}><Clock3 size={11} aria-hidden="true" />{t('승인 대기')}</button>
                  : selectedProjectEntry.status === 'rejected'
                    ? <button type="button" className="atlas-access-pill is-rejected is-interactive" onClick={() => setRequestDialog({ initialProjectId: atlas.project!.id })}>{t('거절됨 · 재신청')}</button>
                    : <button type="button" className="atlas-access-pill is-neutral is-interactive" onClick={() => setRequestDialog({ initialProjectId: atlas.project!.id })}><KeyRound size={11} aria-hidden="true" />{t('권한 필요 · 신청')}</button>
            )}
          </li>
          <li className={atlas.block ? undefined : 'is-empty'}>{atlas.block?.name || t('블록 선택 전')}{isSelectedTop && <span className="atlas-por-badge" title={isSelectedExplicitTop ? t('별도 지정된 TOP 블록') : t('프로젝트명 일치 TOP 블록')}><Crown size={11} aria-hidden="true" />TOP</span>}</li>
          <li className={atlas.version ? 'is-version' : 'is-empty'} title={atlas.version ? formatVersionLabel(atlas.version) : undefined}>{atlas.version ? <span className="atlas-selection-version">{formatVersionLabel(atlas.version)}</span> : t('버전 선택 전')}{isSelectedPor && <span className="atlas-por-badge"><ShieldCheck size={12} aria-hidden="true" />PoR</span>}</li>
        </ol>
        {atlas.version && <small>{t('{{ecoNum}}수신 ECO {{count}}개', { ecoNum: atlas.version.eco_num ? `ECO ${atlas.version.eco_num} · ` : '', count: atlas.version.ecos.filter(Boolean).length })}</small>}
      </div>
      <div className="atlas-actions">
        {atlas.project && catalog?.can_manage_catalog && <button type="button" className="atlas-button secondary" disabled={busyAction} onClick={() => setManagingProject(atlas.project!)}><Pencil size={15} />{t('수정·숨김·삭제')}</button>}
        {atlas.project && canWrite && <button type="button" className="atlas-button secondary" disabled={busyAction} onClick={() => void toggleProjectStatus()}><CheckCircle2 size={15} />{selectedProjectStatus === 'completed' ? t('진행 중으로 전환') : t('완료로 전환')}</button>}
        <button className="atlas-button" disabled={!canReadBusiness} title={!canReadBusiness ? t('프로젝트 멤버 권한 승인 후 이용할 수 있습니다.') : undefined} onClick={() => open(logsPath)}>{catalog?.local_mode ? t('Sanity 수신 대장 열기') : t('Sanity 검토 열기')}<ArrowRight size={16} /></button>
        {catalog && !catalog.area_enabled ? (
          <span className="atlas-selection-note">{t('수치 분석 서비스를 사용할 수 없습니다. {{areaError}}', { areaError: catalog.area_error || '' })}</span>
        ) : (
          <>
            <button className="atlas-button secondary" disabled={!canReadBusiness} title={!canReadBusiness ? t('프로젝트 멤버 권한 승인 후 이용할 수 있습니다.') : undefined} onClick={() => open('/?page=area-power')}>{t('Area · Power 비교 열기')}<ArrowRight size={16} /></button>
            <button className="atlas-button secondary" disabled={!canReadBusiness} title={!canReadBusiness ? t('프로젝트 멤버 권한 승인 후 이용할 수 있습니다.') : undefined} onClick={() => open('/?page=floorplan')}>{t('Floorplan · Step 리뷰 열기')}<ArrowRight size={16} /></button>
          </>
        )}
      </div>
    </section>
    <section className="atlas-picker" aria-label={t('프로젝트 · 블록 · 버전')}>
      <div className="atlas-picker-column">
        <header>
          <h2>{t('프로젝트')}{catalog && <span>{projectFilter === 'all' ? homeProjects.length : `${filteredProjects.length}/${homeProjects.length}`}</span>}</h2>
          {catalog?.can_manage_catalog && (
            <div className="flex items-center gap-2">
              <label className="flex cursor-pointer items-center gap-1 text-xs text-muted-foreground">
                <input type="checkbox" checked={atlas.includeHidden} onChange={e => atlas.setIncludeHidden(e.target.checked)} />
                {t('숨김 포함')}
              </label>
              <button className="atlas-button secondary" onClick={() => setKind('project')}><FolderPlus size={15} />{t('프로젝트 등록')}</button>
            </div>
          )}
        </header>
        {homeProjects.length > 0 && (
          <div className="atlas-picker-filter" role="group" aria-label={t('프로젝트 필터')}>
            <button type="button" aria-pressed={projectFilter === 'all'} onClick={() => setProjectFilter('all')}>
              {t('전체')} <span>{homeProjects.length}</span>
            </button>
            <button type="button" disabled={!favoriteCount} aria-pressed={projectFilter === 'favorites'} onClick={() => setProjectFilter('favorites')}>
              <Star size={12} fill="currentColor" aria-hidden="true" className="atlas-filter-star" />{t('관심')} <span>{favoriteCount}</span>
            </button>
            {accessEnabled && (
              <>
                <button type="button" aria-pressed={projectFilter === 'member'} onClick={() => setProjectFilter('member')}>
                  {t('접근 가능')} <span>{accessState.counts.member}</span>
                </button>
                <button type="button" aria-pressed={projectFilter === 'requestable'} onClick={() => setProjectFilter('requestable')}>
                  {t('신청 가능')} <span>{accessState.counts.requestable}</span>
                </button>
                {accessState.counts.pending > 0 && (
                  <button type="button" aria-pressed={projectFilter === 'pending'} onClick={() => setProjectFilter('pending')}>
                    {t('승인 대기')} <span>{accessState.counts.pending}</span>
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {atlas.loading && !catalog ? <p className="atlas-picker-empty" role="status">{t('불러오는 중…')}</p> : !catalog ? <p className="atlas-picker-empty">{t('프로젝트를 조회할 수 없습니다. 연결 상태를 확인하고 새로고침하세요.')}</p> : !homeProjects.length ? <p className="atlas-picker-empty">{t('등록된 프로젝트가 없습니다. {{canManageCatalog}}', { canManageCatalog: catalog.can_manage_catalog ? t('프로젝트를 등록하세요.') : t('관리자에게 프로젝트 등록을 요청하세요.') })}</p> : !filteredProjects.length ? <div className="atlas-picker-empty"><p>{t('선택한 조건에 해당하는 프로젝트가 없습니다.')}</p><button type="button" className="atlas-text-link" onClick={() => setProjectFilter('all')}>{t('전체 프로젝트 보기')}</button></div> : <ul>{filteredProjects.map((project, index) => {
          const entry = accessState.byProjectId.get(project.id)
          const hasAccess = !accessEnabled || accessibleProjectIds.has(project.id)
          const selected = hasAccess && atlas.scope.projectId === project.id
          const isFavorite = hasAccess && favoriteIdSet.has(project.id)
          const isDefault = hasAccess && atlas.defaultProjectId === project.id
          const showFavHeader = showGroupLabels && index === 0
          const showOtherHeader = showGroupLabels && index === favoriteFilteredCount
          return <Fragment key={project.id}>
            {showFavHeader && (
              <li className="atlas-picker-group-label" role="presentation">
                <span><Star size={11} fill="currentColor" aria-hidden="true" className="atlas-filter-star" />{t('관심 프로젝트')}</span>
                <small>{t('기본 지정 프로젝트는 진입 시 자동 선택')}</small>
              </li>
            )}
            {showOtherHeader && (
              <li className="atlas-picker-group-label is-other" role="presentation">
                <span>{t('기타 프로젝트')}</span>
              </li>
            )}
            <li><div className={`atlas-picker-row${selected ? ' is-selected' : ''}${isFavorite ? ' is-favorite' : ''}${isDefault ? ' is-default-focus' : ''}`}>
              {hasAccess ? (
                <button
                  type="button"
                  className={`atlas-star-btn${isFavorite ? ' is-active' : ''}`}
                  aria-pressed={isFavorite}
                  aria-label={isFavorite ? t('{{name}} 관심 프로젝트 해제', { name: project.name }) : t('{{name}} 관심 프로젝트에 추가', { name: project.name })}
                  title={isDefault ? t('관심 · 기본 진입 프로젝트 해제') : isFavorite ? t('관심 프로젝트 해제') : atlas.defaultProjectId ? t('관심 프로젝트에 추가 (목록 상단 고정)') : t('관심 · 기본 진입 프로젝트로 지정')}
                  disabled={atlas.savingProjectPreferences}
                  onClick={() => void handleToggleFavorite(project)}
                >
                  <Star size={15} fill={isFavorite ? 'currentColor' : 'none'} aria-hidden="true" />
                </button>
              ) : (
                <span className="atlas-star-spacer" aria-hidden="true" />
              )}
              <button
                type="button"
                className="atlas-picker-item"
                aria-pressed={selected}
                onClick={() => {
                  if (hasAccess) select({ projectId: project.id, blockId: '', versionId: '' })
                  else if (entry?.status === 'pending') setHistoryDialog({ initialTab: 'requests' })
                  else setRequestDialog({ initialProjectId: project.id })
                }}
              >
                <Boxes size={18} />
                <span className="atlas-picker-text">
                  <strong>{project.name}</strong>
                  {project.description && <small>{dataText(project.description)}</small>}
                  {hasAccess
                    ? <small>{t('{{process}}블록 {{blockCount}} · 버전 {{reduce}}', { process: project.process ? `${t('공정 {{process}} ·', { process: project.process })} ` : '', blockCount: project.blocks.length, reduce: project.blocks.reduce((count, block) => count + block.versions.length, 0) })}</small>
                    : <small>{t('프로젝트 멤버 권한 승인 후 설계 자료를 조회할 수 있습니다.')}</small>}
                </span>
                {project.hidden && <em className="is-completed">{t('숨김')}</em>}
                {hasAccess && project.status === 'completed' && <em className="is-completed">{t('완료')}</em>}
                {!accessEnabled && <em>{project.can_write ? t('읽기 · 쓰기') : t('읽기')}</em>}
                {accessEnabled && entry?.status === 'member' && <em className="is-perm-member"><ShieldCheck size={11} aria-hidden="true" />{t('접근 · 수정')}</em>}
                {accessEnabled && entry?.status === 'rejected' && <em className="is-perm-rejected" title={entry.latestRejected?.decision_reason || undefined}>{t('거절됨')}</em>}
                <ChevronRight size={16} />
              </button>
              {hasAccess && isDefault && (
                <button
                  type="button"
                  className="atlas-row-focus-btn is-default"
                  aria-pressed={true}
                  aria-label={t('{{name}} 기본 진입 프로젝트 해제', { name: project.name })}
                  title={t('현재 기본 진입 프로젝트입니다. 클릭하면 기본 지정을 해제합니다(관심 별표는 유지).')}
                  disabled={atlas.savingProjectPreferences}
                  onClick={() => void handleToggleDefaultFocus(project)}
                >
                  <Pin size={11} aria-hidden="true" />{t('기본')}
                </button>
              )}
              {hasAccess && !isDefault && isFavorite && (
                <button
                  type="button"
                  className="atlas-row-focus-btn"
                  aria-pressed={false}
                  aria-label={t('{{name}} 기본 진입 프로젝트로 지정', { name: project.name })}
                  title={t('로그인·화면 진입 시 이 프로젝트를 자동으로 엽니다.')}
                  disabled={atlas.savingProjectPreferences}
                  onClick={() => void handleToggleDefaultFocus(project)}
                >
                  {t('기본 지정')}
                </button>
              )}
              {accessEnabled && entry && entry.status !== 'member' && (
                entry.status === 'pending' ? (
                  <button
                    key="pending"
                    type="button"
                    className="atlas-row-perm-btn is-pending"
                    title={t('클릭해 신청 현황 확인')}
                    onClick={() => setHistoryDialog({ initialTab: 'requests' })}
                  >
                    <Clock3 size={12} aria-hidden="true" />{t('승인 대기')}
                  </button>
                ) : entry.status === 'rejected' ? (
                  <button
                    key="retry"
                    type="button"
                    className="atlas-row-perm-btn is-retry"
                    title={entry.latestRejected?.decision_reason ? t('관리자 답변: {{decisionReason}}', { decisionReason: entry.latestRejected.decision_reason }) : t('다시 권한 신청')}
                    onClick={() => setRequestDialog({ initialProjectId: project.id })}
                  >
                    <KeyRound size={12} aria-hidden="true" />{t('재신청')}
                  </button>
                ) : (
                  <button
                    key="request"
                    type="button"
                    className="atlas-row-perm-btn is-request"
                    onClick={() => setRequestDialog({ initialProjectId: project.id })}
                  >
                    <KeyRound size={12} aria-hidden="true" />{t('권한 신청')}
                  </button>
                )
              )}
            </div></li>
          </Fragment>
        })}</ul>}
      </div>
      <div className="atlas-picker-column">
        <header>
          <h2>{t('블록')}{atlas.project && <span>{atlas.project.blocks.length}</span>}</h2>
          {atlas.project && (canSetTopBlock || catalog?.can_manage_catalog) && (
            <div className="flex items-center gap-2">
              {canSetTopBlock && atlas.block && (
                <button
                  type="button"
                  className="atlas-button secondary"
                  disabled={busyAction}
                  title={isSelectedExplicitTop
                    ? t('별도 TOP 지정을 해제하고 프로젝트명 일치 규칙으로 되돌립니다')
                    : t('선택한 블록을 이 프로젝트의 TOP(Full-chip)으로 지정합니다')}
                  onClick={() => void updateTopBlock(isSelectedExplicitTop ? null : atlas.block!.id)}
                >
                  <Crown size={14} /><StableLabel reserve={t('TOP 해제')}>{isSelectedExplicitTop ? t('TOP 해제') : t('TOP 지정')}</StableLabel>
                </button>
              )}
              {catalog?.can_manage_catalog && atlas.block && <button type="button" className="atlas-button secondary" onClick={() => setDeletingBlock({ project: atlas.project!, block: atlas.block! })}><Trash2 size={14} />{t('블록 삭제')}</button>}
              {catalog?.can_manage_catalog && <button className="atlas-button secondary" onClick={() => setKind('block')}><Plus size={15} />{t('블록 등록')}</button>}
            </div>
          )}
        </header>
        {!atlas.project ? <p className="atlas-picker-empty">{t('프로젝트를 선택하면 블록이 표시됩니다.')}</p> : !sortedProjectBlocks.length ? <p className="atlas-picker-empty">{t('등록된 블록이 없습니다.')}</p> : <ul>{sortedProjectBlocks.map(block => { const porText = blockPorLabel(block); const isTop = isProjectTopBlock(atlas.project, block); const isExpTop = isExplicitTopBlock(atlas.project, block); return <li key={block.id}><button type="button" className="atlas-picker-item" aria-pressed={atlas.block?.id === block.id} onClick={() => select({ projectId: atlas.project!.id, blockId: block.id, versionId: '' })}>
          <span className="atlas-picker-text"><strong>{block.name}</strong><small className="atlas-picker-meta" title={porText ? `PoR: ${porText}` : undefined}><span>{porText ? `PoR: ${porText}` : t('PoR 미지정')}</span><span>{t('· 버전 {{versionCount}}', { versionCount: block.versions.length })}</span></small></span>{isTop && <em className="is-por" title={isExpTop ? t('별도 지정된 TOP 블록') : t('프로젝트명 일치 TOP 블록')}>TOP</em>}<ChevronRight size={16} />
        </button></li> })}</ul>}
      </div>
      <div className="atlas-picker-column">
        <header><h2>{t('버전')}{atlas.block && <span>{atlas.block.versions.length}</span>}</h2>{canWrite && atlas.block && atlas.block.versions.length > 0 && <button type="button" className="atlas-button secondary" disabled={busyAction} onClick={() => setPorOpen(true)}><ShieldCheck size={15} />{t('PoR 지정')}</button>}</header>
        {!atlas.block ? <p className="atlas-picker-empty">{t('블록을 선택하면 버전이 표시됩니다.')}</p> : !atlas.block.versions.length ? <p className="atlas-picker-empty">{t('VWP에서 업로드된 버전이 없습니다. VWP에서 데이터를 업로드하면 이곳에 표시되며 PoR을 지정할 수 있습니다.')}</p> : <ul>{atlas.block.versions.map(version => { const isPor = version.id === selectedPorId; const receivedCount = version.ecos.filter(Boolean).length; return <li key={version.id}><button type="button" className="atlas-picker-item" aria-pressed={atlas.version?.id === version.id} onClick={() => select({ projectId: atlas.project!.id, blockId: atlas.block!.id, versionId: version.id })}>
          <span className="atlas-picker-text" title={formatVersionLabel(version)}><strong className="atlas-picker-version"><span>{version.net_ver}</span><span>{version.revision}</span></strong><small className="atlas-picker-meta">{version.eco_num ? <><span>ECO {version.eco_num}</span>{receivedCount ? <span>{t('· 수신 {{count}}건', { count: receivedCount })}</span> : null}</> : <span>{version.layout === 'POST' ? t('수신 ECO {{count}}개', { count: receivedCount }) : t('ECO 미기록')}</span>}</small></span>{isPor && <em className="is-por">PoR</em>}<em>{version.layout}</em>{atlas.version?.id === version.id && <Check size={16} />}
        </button></li> })}</ul>}
      </div>
    </section>
    {atlas.project && canReadBusiness && (!accessEnabled || selectedProjectEntry?.status === 'member') && (
      <BlockUploadStatus
        key={atlas.project.id}
        projectId={atlas.project.id}
        projectName={atlas.project.name}
        blocks={sortedProjectBlocks}
        areaEnabled={Boolean(catalog?.area_enabled)}
        onOpenInventory={() => open('/?page=versions')}
        onSelectBlock={blockId => select({ projectId: atlas.project!.id, blockId, versionId: '' })}
      />
    )}
    {catalog?.local_mode && catalog.unbound_area && <LocalBinding key={`${atlas.scope.projectId}:${atlas.scope.blockId}:${atlas.scope.versionId}`} />}
    {kind && <CatalogForm kind={kind} onClose={() => setKind(null)} onCreated={message => { setKind(null); setNotice(message) }} />}
    {managingProject && (
      <ProjectManageDialog
        project={managingProject}
        blocks={managingProject.blocks}
        processes={catalog?.processes || []}
        apiPrefix="/api/atlas"
        api={auth.request}
        reload={atlas.reload}
        onClose={() => setManagingProject(null)}
        onCompleted={(message, deleted) => {
          setManagingProject(null)
          setNotice(message)
          if (deleted) select({ projectId: '', blockId: '', versionId: '' })
        }}
      />
    )}
    {deletingBlock && (
      <BlockDeleteDialog
        projectId={deletingBlock.project.id}
        projectName={deletingBlock.project.name}
        block={deletingBlock.block}
        apiPrefix="/api/atlas"
        api={auth.request}
        reload={atlas.reload}
        onClose={() => setDeletingBlock(null)}
        onDeleted={message => {
          setDeletingBlock(null)
          setNotice(message)
          select({ projectId: deletingBlock.project.id, blockId: '', versionId: '' })
        }}
      />
    )}
    {porOpen && atlas.project && atlas.block && atlas.block.versions.length > 0 && <PorAssignDialog project={atlas.project} block={atlas.block} initialVersion={atlas.version} onClose={() => setPorOpen(false)} onAssigned={message => { setPorOpen(false); setNotice(message) }} />}
    {accessEnabled && requestDialog && (
      <PermissionRequestDialog
        initialProjectId={requestDialog.initialProjectId}
        requestableEntries={accessState.requestableEntries}
        excludedCount={Math.max(0, accessState.counts.total - accessState.counts.requestable)}
        submitRequest={submitAccessRequest}
        onAccessUpdated={latest => setMyAccess(latest)}
        onClose={() => setRequestDialog(null)}
        onSubmitted={(latest, submittedNames) => {
          setMyAccess(latest)
          setRequestDialog(null)
          setError('')
          setNotice(
            submittedNames.length > 1
              ? t('{{submittedNames}} 외 {{count}}개 프로젝트의 멤버 권한을 신청했습니다. 관리자 승인 후 설계 자료를 조회·검토할 수 있습니다.', { submittedNames: submittedNames[0], count: submittedNames.length - 1 })
              : t('{{submittedNames}} 프로젝트의 멤버 권한을 신청했습니다. 관리자 승인 후 설계 자료를 조회·검토할 수 있습니다.', { submittedNames: submittedNames[0] }),
          )
        }}
      />
    )}
    {accessEnabled && historyDialog && auth.session && (
      <MyAccessDialog
        initialTab={historyDialog.initialTab}
        reviewer={auth.session.reviewer}
        userId={auth.session.user_id || myAccess?.user_id || ''}
        isAdmin={auth.session.is_admin === true}
        projects={homeProjects}
        myAccess={myAccess}
        accessState={accessState}
        loading={accessLoading}
        onRefresh={refreshAll}
        onSelectProject={projectId => select({ projectId, blockId: '', versionId: '' })}
        onRequestProject={projectId => { setHistoryDialog(null); setRequestDialog({ initialProjectId: projectId }) }}
        onRequestBatch={() => { setHistoryDialog(null); setRequestDialog({ initialProjectId: null }) }}
        onOpenAdmin={() => open('/?page=admin')}
        onClose={() => setHistoryDialog(null)}
      />
    )}
  </main>
}

function PorAssignDialog({ project, block, initialVersion, onClose, onAssigned }: {
  project: AtlasProject
  block: AtlasBlock
  initialVersion?: AtlasVersion
  onClose: () => void
  onAssigned: (message: string) => void
}) {
  const { t } = useTranslation()
  const atlas = useAtlas()!
  const auth = useDashboardAuth(true)
  const currentPorId = block.por?.version_id || null
  const currentPor = block.versions.find(v => v.id === currentPorId)
  const defaultTargetId = (initialVersion && initialVersion.id !== currentPorId ? initialVersion.id : '')
    || block.versions.find(v => v.id !== currentPorId)?.id
    || initialVersion?.id
    || block.versions[0]?.id
    || ''
  const [targetVersionId, setTargetVersionId] = useState(defaultTargetId)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [requestId] = useState(() => crypto.randomUUID())
  const targetVersion = block.versions.find(v => v.id === targetVersionId)
  const sameAsPor = Boolean(targetVersion && currentPorId && targetVersion.id === currentPorId)
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!targetVersion || sameAsPor || !reason.trim()) return
    setBusy(true); setError('')
    try {
      await auth.request(`/api/atlas/blocks/${encodeURIComponent(block.id)}/por`, {
        project_id: project.id,
        version_id: targetVersion.id,
        expected_revision: block.por?.revision ?? 0,
        request_id: requestId,
        reason: reason.trim(),
      })
      await atlas.reload()
      onAssigned(t('{{name}}의 PoR을 {{targetVersion}}로 지정했습니다.', { name: block.name, targetVersion: formatVersionLabel(targetVersion) }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent className="atlas-modal" showCloseButton={!busy} onInteractOutside={event => { if (busy || reason) event.preventDefault() }}>
      <DialogHeader>
        <DialogTitle>{t('{{name}}의 PoR 지정', { name: block.name })}</DialogTitle>
        <DialogDescription>{t('VWP에서 업로드된 버전 중 기준 버전(PoR)을 선택합니다. Sanity 검토와 Area/Power 기준 프로젝트 참조에 공통 적용됩니다.')}</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit}>
        <p><strong>{t('현재 PoR:')}</strong> {currentPor ? formatVersionLabel(currentPor) : t('미지정')}</p>
        <label>{t('PoR로 지정할 버전')}<select required disabled={busy} value={targetVersionId} onChange={event => setTargetVersionId(event.target.value)}>{block.versions.map(v => <option key={v.id} value={v.id}>{formatVersionLabel(v)}{v.id === currentPorId ? ` ${t('(현재 PoR)')}` : ''}</option>)}</select></label>
        {sameAsPor && <p className="atlas-message">{t('이미 현재 PoR로 지정된 버전입니다. 다른 버전을 선택하세요.')}</p>}
        {project.status === 'completed' && <p className="atlas-message">{t('완료된 프로젝트입니다. PoR 변경 시 이 프로젝트를 기준으로 참조하는 신규 Area/Power 설정의 기본 기준 버전이 갱신됩니다.')}</p>}
        <label>{t('변경 사유')}<textarea autoFocus required maxLength={500} value={reason} onChange={event => setReason(event.target.value)} placeholder={t('예: 최종 ECO 확정 / 마일스톤 기준 버전 지정')} disabled={busy} /></label>
        {error && <p role="alert" className="atlas-message error">{error}</p>}
        <div className="atlas-actions"><button className="atlas-button secondary" type="button" disabled={busy} onClick={onClose}>{t('취소')}</button><button className="atlas-button" disabled={busy || !targetVersion || sameAsPor || !reason.trim()}>{busy ? t('저장 중…') : t('PoR 지정 저장')}</button></div>
      </form>
    </DialogContent>
  </Dialog>
}

function CatalogForm({ kind, onClose, onCreated }: { kind: 'project' | 'block'; onClose: () => void; onCreated: (message: string) => void }) {
  const { t } = useTranslation()
  const atlas = useAtlas()!
  const auth = useDashboardAuth(true)
  const [fields, setFields] = useState({ name: '', description: '', process: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [requestId] = useState(() => crypto.randomUUID())
  const field = (key: keyof typeof fields, value: string) => setFields(previous => ({ ...previous, [key]: value }))
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    try {
      const path = kind === 'project' ? '/api/atlas/projects' : '/api/atlas/blocks'
      const body = kind === 'project'
        ? { request_id: requestId, name: fields.name, description: fields.description, process: fields.process || null }
        : { request_id: requestId, project_id: atlas.scope.projectId, name: fields.name }
      const result = await auth.request<{ status: string; project_id?: string; block_id?: string; area_prepared?: boolean; area_error?: string }>(path, body)
      await atlas.reload()
      await atlas.selectScope({ projectId: result.project_id || atlas.scope.projectId, blockId: kind === 'project' ? '' : result.block_id || atlas.scope.blockId, versionId: '' })
      onCreated(t('공통 카탈로그에 등록했습니다.{{areaPrepared}}', { areaPrepared: formatCatalogAreaNotice(result.area_prepared, 'dialog') }))
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }
  const commonNameHint = t('같은 프로젝트 이름은 같은 프로젝트이며, 같은 프로젝트의 같은 블록 이름은 기존 블록을 사용합니다. 앞뒤 공백만 제거하고 대소문자와 내부 공백은 구분합니다.')
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}><DialogContent className="atlas-modal" showCloseButton={!busy} onInteractOutside={event => { if (busy || Object.values(fields).some(Boolean)) event.preventDefault() }}><DialogHeader><DialogTitle>{kind === 'project' ? t('공통 프로젝트 등록') : t('공통 블록 등록')}</DialogTitle><DialogDescription>{t('실제 공통 카탈로그에 저장합니다. 기존 분석 데이터와 인증 권한은 유지됩니다.')}</DialogDescription></DialogHeader><form onSubmit={submit}>
    {kind === 'project' ? (
      <ProjectCreateFields
        autoFocus
        name={fields.name}
        process={fields.process}
        description={fields.description}
        processes={atlas.catalog?.processes || []}
        disabled={busy}
        nameHint={commonNameHint}
        api={auth.request}
        reload={atlas.reload}
        onNameChange={value => field('name', value)}
        onProcessChange={value => field('process', value)}
        onDescriptionChange={value => field('description', value)}
      />
    ) : (
      <BlockCreateFields
        autoFocus
        name={fields.name}
        projectName={atlas.project?.name || ''}
        disabled={busy}
        nameHint={commonNameHint}
        onNameChange={value => field('name', value)}
      />
    )}
    {error && <p role="alert" className="atlas-message error">{error}</p>}<div className="atlas-actions"><button className="atlas-button secondary" type="button" disabled={busy} onClick={onClose}>{t('취소')}</button><button className="atlas-button" disabled={busy}>{busy ? t('저장 중…') : t('등록')}</button></div>
  </form></DialogContent></Dialog>
}

function LocalBinding() {
  const { t } = useTranslation()
  const atlas = useAtlas()!
  const auth = useDashboardAuth(true)
  const [project, setProject] = useState('')
  const [block, setBlock] = useState('')
  const [version, setVersion] = useState('')
  const [previous, setPrevious] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const rows = atlas.catalog!.bindable_area || atlas.catalog!.unbound_area!
  const unbound = atlas.catalog!.unbound_area!
  const projectId = atlas.project?.area_id || project
  const blockId = atlas.block?.area_id || block
  const label = (row: UnboundArea) => String(row.payload?.name || row.name || [row.payload?.net_ver, row.payload?.revision, row.payload?.layout, row.payload?.eco_num].filter(Boolean).join(' · ') || t('이름 없는 항목'))
  const needsLineage = !!atlas.version && !Object.hasOwn(atlas.version, 'previous_version_id')
  const total = unbound.projects.length + unbound.blocks.length + unbound.versions.length
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError(''); setNotice('')
    try {
      await auth.request('/api/atlas/bind-area', { project_id: atlas.project!.id, area_project_id: projectId, ...(atlas.block ? { block_id: atlas.block.id, area_block_id: blockId } : {}), ...(atlas.version ? { version_id: atlas.version.id, area_version_id: version } : {}), ...(needsLineage ? { previous_version_id: JSON.parse(previous) as string | null } : {}) })
      await atlas.reload(); setNotice(t('실제 기존 데이터의 명시적 연결을 저장했습니다.'))
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }
  return <details className="atlas-panel atlas-local-binding"><summary>{t('로컬 운영자: 기존 수치 데이터 연결 (미연결 {{count}}개)', { count: total })}</summary>
    <p>{t('기존 분석 ID와 이력은 보존됩니다. 이름으로 자동 연결하지 않습니다. 위에서 프로젝트·블록·버전을 선택한 후 실제 소유 관계가 일치하는 기존 데이터를 선택해 연결하세요. 프로젝트 공통의 과거 버전 ID는 여러 블록에 명시적으로 연결할 수 있습니다.')}</p>
    {!atlas.project ? <p>{t('공통 프로젝트를 먼저 선택하세요.')}</p> : <form onSubmit={submit}><div className="atlas-form-grid">
      <label>{t('기존 수치 프로젝트')}{atlas.project.area_id ? <span>{t('연결됨')}</span> : <select required value={project} onChange={event => { setProject(event.target.value); setBlock(''); setVersion('') }}><option value="">{t('프로젝트 선택')}</option>{rows.projects.map(row => <option key={row.id} value={row.id}>{label(row)}</option>)}</select>}</label>
      {atlas.block && <label>{t('기존 수치 블록')}{atlas.block.area_id ? <span>{t('연결됨')}</span> : <select required value={block} onChange={event => { setBlock(event.target.value); setVersion('') }}><option value="">{t('블록 선택')}</option>{rows.blocks.filter(row => row.project_id === projectId).map(row => <option key={row.id} value={row.id}>{label(row)}</option>)}</select>}</label>}
      {atlas.version && <label>{t('기존 수치 버전')}<select required value={version} onChange={event => setVersion(event.target.value)}><option value="">{t('버전 선택')}</option>{rows.versions.filter(row => row.project_id === projectId && (!row.block_id || row.block_id === blockId)).map(row => <option key={row.id} value={row.id}>{label(row)}</option>)}</select></label>}
      {needsLineage && <label>{t('명시적 수치 계보')}<select required value={previous} onChange={event => setPrevious(event.target.value)}><option value="">{t('계보 시작 또는 이전 버전 선택')}</option><option value="null">{t('이 버전에서 계보 시작')}</option>{atlas.block?.versions.filter(item => item.id !== atlas.version?.id).map(item => <option key={item.id} value={JSON.stringify(item.id)}>{item.net_ver} · {item.revision} · {item.layout}</option>)}</select></label>}
    </div>{error && <p className="atlas-message error" role="alert">{t('{{error}} 화면을 새로고침한 후 필요한 경우 직접 다시 연결하세요. 자동 재시도하지 않습니다.', { error })}</p>}<Toast message={notice} onDismiss={() => setNotice('')} /><button className="atlas-button secondary" disabled={busy || !!atlas.version?.area_id || needsLineage && !previous}>{busy ? t('연결 중…') : atlas.version?.area_id ? t('이미 연결된 버전') : t('선택한 실제 데이터 연결')}</button></form>}
  </details>
}
