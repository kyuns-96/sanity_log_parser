import { useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import { Check, Eye, EyeOff, FolderKanban, GitCompareArrows, Pencil, Plus, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { AccessLayout } from './AccessWelcome'
import AIConnectionsAdmin from '@/features/ai/AIConnectionsAdmin'
import { AreaTrackingAdmin } from '@/features/area-power/TrackingSettings'
import AccessNotificationSettings from './AccessNotificationSettings'
import UserGrants from './UserGrants'
import { BlockCreateFields, ProjectCreateFields, formatCatalogAreaNotice } from '@/features/atlas/CatalogCreateFields'
import BlockDeleteDialog from '@/features/atlas/BlockDeleteDialog'
import ProjectManageDialog from '@/features/atlas/ProjectManageDialog'
import { isExplicitTopBlock, isProjectTopBlock } from '@/features/atlas/topBlock'
import { useAtlas } from '@/features/atlas/atlasContext'
import { Toast } from '@/components/ui/toast'
import type { AccessScreenProps } from './AccessWelcome'
import { accessError, requestStatus, roleLabel, scopeName } from './accessApi'
import type { AccessBlock, AccessCatalog, AccessGrant, AccessProject, AccessRequest, AdminAccess } from './accessApi'
import { useTranslation } from 'react-i18next'
import { dataText } from '@/lib/dataText'

type Decision = { kind: 'request'; value: AccessRequest; decision: 'APPROVE' | 'REJECT' } | { kind: 'revoke'; value: AccessGrant }

export default function AccessAdmin(props: AccessScreenProps) {
  const { t } = useTranslation()
  const atlas = useAtlas()
  const { api } = props
  const [catalog, setCatalog] = useState<AccessCatalog>({ projects: [], blocks: [] })
  const [access, setAccess] = useState<AdminAccess | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [tab, setTab] = useState<'access' | 'ai' | 'tracking'>(() => {
    const raw = new URLSearchParams(atlas?.routeSearch || '').get('tab')
    return raw === 'ai' || raw === 'tracking' ? raw : 'access'
  })
  const [appliedAdminSearch, setAppliedAdminSearch] = useState(atlas?.routeSearch || '')

  useEffect(() => {
    if (!atlas) return
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'admin') return
    const raw = sp.get('tab')
    const next: 'access' | 'ai' | 'tracking' = raw === 'ai' || raw === 'tracking' ? raw : 'access'
    setTab(prev => (prev === next ? prev : next))
    setAppliedAdminSearch(atlas.routeSearch)
  }, [atlas?.routeSearch])

  useEffect(() => {
    if (!atlas || appliedAdminSearch !== atlas.routeSearch) return
    const sp = new URLSearchParams(atlas.routeSearch)
    if (sp.get('page') !== 'admin') return
    if (tab === 'access') sp.delete('tab')
    else sp.set('tab', tab)
    const href = `/?${sp.toString()}`
    if (href !== `/${atlas.routeSearch}`) {
      try { atlas.replaceRoute(href) } catch { /* ignore mid-transition */ }
    }
  }, [atlas, tab, appliedAdminSearch])
  const viewId = useId()
  const [projectName, setProjectName] = useState('')
  const [process, setProcess] = useState('')
  const [description, setDescription] = useState('')
  const [blockProject, setBlockProject] = useState('')
  const [blockName, setBlockName] = useState('')
  const [projectRequest, setProjectRequest] = useState(() => crypto.randomUUID())
  const [blockRequest, setBlockRequest] = useState(() => crypto.randomUUID())
  const [decision, setDecision] = useState<Decision | null>(null)
  const [commandId, setCommandId] = useState(() => crypto.randomUUID())
  const [includeHidden, setIncludeHidden] = useState(true)
  const [managing, setManaging] = useState<{ project: AccessProject; tab: 'edit' | 'visibility' | 'delete' } | null>(null)
  const [deletingBlock, setDeletingBlock] = useState<{ project: AccessProject; block: AccessBlock } | null>(null)

  const catalogPath = includeHidden ? '/api/access/catalog?include_hidden=true' : '/api/access/catalog'

  useEffect(() => {
    let active = true
    Promise.all([api<AccessCatalog>(catalogPath), api<AdminAccess>('/api/admin/access')])
      .then(([nextCatalog, nextAccess]) => { if (active) { setCatalog(nextCatalog); setAccess(nextAccess) } })
      .catch(error => { if (active) setError(accessError(error)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api, catalogPath])

  async function refresh() {
    const [nextCatalog, nextAccess] = await Promise.all([api<AccessCatalog>(catalogPath), api<AdminAccess>('/api/admin/access'), props.onRefreshSession()])
    setCatalog(nextCatalog); setAccess(nextAccess)
  }
  async function command(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('')
    try { await action() }
    catch (error) { setError(accessError(error)) }
    finally { setBusy(false) }
  }
  function createProject(event: FormEvent) {
    event.preventDefault()
    void command(async () => {
      const result = await api<{ project_id: string; area_prepared?: boolean }>('/api/admin/projects', { request_id: projectRequest, name: projectName.trim(), description: description.trim(), process: process || null })
      await refresh(); setBlockProject(result.project_id); setProjectName(''); setDescription(''); setProcess(''); setProjectRequest(crypto.randomUUID())
      setNotice(t('프로젝트를 등록했습니다.{{areaPrepared}} 이어서 블록을 추가해 주세요.', { areaPrepared: formatCatalogAreaNotice(result.area_prepared, 'admin') }))
    })
  }
  function createBlock(event: FormEvent) {
    event.preventDefault()
    void command(async () => {
      const result = await api<{ block_id: string; area_prepared?: boolean }>(`/api/admin/projects/${encodeURIComponent(blockProject)}/blocks`, { request_id: blockRequest, name: blockName.trim() })
      await refresh(); setBlockName(''); setBlockRequest(crypto.randomUUID())
      setNotice(t('블록을 등록했습니다.{{areaPrepared}}', { areaPrepared: formatCatalogAreaNotice(result.area_prepared, 'admin') }))
    })
  }
  function openDecision(value: Decision) { setDecision(value); setCommandId(crypto.randomUUID()); setError('') }
  function decide(event: FormEvent) {
    event.preventDefault()
    if (!decision || !access) return
    void command(async () => {
      const expected_revision = access.revision
      if (decision.kind === 'request') await api(`/api/admin/requests/${encodeURIComponent(decision.value.request_id)}/decision`, { command_id: commandId, decision: decision.decision, reason: '', expected_revision })
      else await api(`/api/admin/grants/${encodeURIComponent(decision.value.grant_id)}/revoke`, { command_id: commandId, reason: '', expected_revision })
      setDecision(null); await refresh(); setNotice(t('권한 변경을 저장했습니다.'))
    })
  }
  const userName = (userId: string) => access?.users.find(user => user.user_id === userId)?.display_name || userId
  const pending = access?.requests.filter(request => request.status === 'PENDING') || []
  const completed = access?.requests.filter(request => request.status !== 'PENDING') || []
  const heading = tab === 'ai'
    ? { title: t('AI 연결·모델 관리'), description: t('사용할 AI 연결과 기본 모델, 사용자 인증값 발급 경로를 관리합니다.') }
    : tab === 'tracking'
      ? { title: t('Area·Power 자동 분석 관리'), description: t('프로젝트별 버전 회차, 마감 일정, TOP·블록 결과 메일 수신자와 기준 실행을 관리합니다.') }
      : { title: t('프로젝트·권한 관리'), description: t('프로젝트와 블록을 등록하고, 사용자의 프로젝트 멤버 권한을 승인하거나 회수합니다.') }
  return <AccessLayout {...props} page="admin" title={heading.title} description={heading.description}>
    <nav className="am-view-switch" aria-label={t('관리 항목')}>
      <Button variant="ghost" aria-pressed={tab === 'access'} aria-controls={`${viewId}-access`} onClick={() => setTab('access')}><FolderKanban size={16} />{t('프로젝트·권한')}</Button>
      <Button variant="ghost" aria-pressed={tab === 'ai'} aria-expanded={tab === 'ai'} aria-controls={`${viewId}-ai`} onClick={() => setTab('ai')}>{t('AI 연결·모델 관리')}</Button>
      <Button variant="ghost" aria-pressed={tab === 'tracking'} aria-expanded={tab === 'tracking'} aria-controls={`${viewId}-tracking`} onClick={() => setTab('tracking')}><GitCompareArrows size={16} />{t('Area·Power 자동 분석')}</Button>
    </nav>
    <div id={`${viewId}-ai`} hidden={tab !== 'ai'}>{tab === 'ai' && <AIConnectionsAdmin api={api} />}</div>
    <div id={`${viewId}-tracking`} hidden={tab !== 'tracking'}>{tab === 'tracking' && <AreaTrackingAdmin />}</div>
    <Toast tone="error" message={decision ? '' : error} onDismiss={() => setError('')} /><Toast message={notice} onDismiss={() => setNotice('')} />
    <div id={`${viewId}-access`} hidden={tab !== 'access'}>
    <p className="am-admin-note"><ShieldCheck size={17} />{t('관리자는 등록과 권한을 관리합니다. 검토·수정이 필요하면 본인의 프로젝트 멤버 권한도 승인해 주세요.')}</p>
    <div className="am-section-heading"><h2>{t('승인 대기')} <span>{t('{{count}}건', { count: pending.length })}</span></h2><Button variant="outline" size="sm" disabled={busy || loading} onClick={() => void command(refresh)}><RefreshCw size={15} />{t('관리 상태 새로고침')}</Button></div>
    {loading ? <p role="status" className="am-loading">{t('프로젝트와 권한 요청을 확인하고 있습니다.')}</p> : <>
      <section className="am-panel" aria-label={t('승인 대기 요청')}>{pending.length ? <ul className="am-list am-admin-requests">{pending.map(request => <li key={request.request_id}><div><strong>{userName(request.user_id)}{request.user_id === props.session.user_id && <Badge variant="secondary" className="am-self">{t('내 요청')}</Badge>}</strong><span>{scopeName(catalog, request)} · {roleLabel(request.role)}</span>{request.reason && <p>{request.reason}</p>}</div><div className="am-row-actions"><Button variant="outline" size="sm" disabled={busy} onClick={() => openDecision({ kind: 'request', value: request, decision: 'REJECT' })}><X size={14} />{t('거절')}</Button><Button size="sm" disabled={busy} onClick={() => openDecision({ kind: 'request', value: request, decision: 'APPROVE' })}><Check size={14} />{t('승인')}</Button></div></li>)}</ul> : <div className="am-empty am-empty-small"><Check size={25} /><p>{t('승인을 기다리는 요청이 없습니다.')}</p></div>}</section>
      {access?.notifications && <AccessNotificationSettings api={api} initialData={access.notifications} users={access.users} />}
      {access && <UserGrants access={access} catalog={catalog} busy={busy} onRevoke={value => openDecision({ kind: 'revoke', value })} />}
      <div className="am-columns am-admin-columns"><section className="am-panel"><div className="am-panel-heading"><div><h2>{t('프로젝트 등록')}</h2><p className="studio-section-description">{t('프로젝트를 만든 뒤 담당 블록을 추가하세요.')}</p></div><FolderKanban size={18} /></div><form className="am-form" onSubmit={createProject}>
        <ProjectCreateFields
          name={projectName}
          process={process}
          description={description}
          processes={catalog.processes || []}
          disabled={busy}
          api={api}
          reload={refresh}
          onNameChange={value => { setProjectName(value); setProjectRequest(crypto.randomUUID()) }}
          onProcessChange={name => { setProcess(name); setProjectRequest(crypto.randomUUID()) }}
          onDescriptionChange={value => { setDescription(value); setProjectRequest(crypto.randomUUID()) }}
        />
        <Button type="submit" disabled={busy || !projectName.trim()}><Plus size={15} />{t('프로젝트 등록')}</Button>
      </form></section>
      <section className="am-panel"><div className="am-panel-heading"><div><h2>{t('블록 등록')}</h2><p className="studio-section-description">{t('선택한 프로젝트에 검토 단위를 등록하세요.')}</p></div><Plus size={18} /></div><form className="am-form" onSubmit={createBlock}>
        <BlockCreateFields
          name={blockName}
          projects={catalog.projects}
          selectedProjectId={blockProject}
          disabled={busy}
          onProjectChange={value => { setBlockProject(value); setBlockRequest(crypto.randomUUID()) }}
          onNameChange={value => { setBlockName(value); setBlockRequest(crypto.randomUUID()) }}
        />
        <Button type="submit" disabled={busy || !blockProject || !blockName.trim()}><Plus size={15} />{t('블록 등록')}</Button>
      </form></section></div>
      <section className="am-panel">
        <div className="am-panel-heading">
          <div>
            <h2>{t('등록된 프로젝트·블록')}</h2>
            <span>{t('{{count}}개 프로젝트', { count: catalog.projects.length })}</span>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={includeHidden} onChange={e => setIncludeHidden(e.target.checked)} />
            {t('숨긴 프로젝트 포함')}
          </label>
        </div>
        {catalog.projects.length ? <ul className="am-list">{catalog.projects.map(project => (
          <li key={project.id}>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <strong>{project.name}</strong>
                {project.process && <Badge variant="outline">{t('공정 {{process}}', { process: project.process })}</Badge>}
                {project.hidden && <Badge variant="secondary">{t('숨김')}</Badge>}
              </div>
              {project.description && <p>{dataText(project.description)}</p>}
              <div className="am-block-tags">
                {catalog.blocks.filter(block => block.project_id === project.id).map(block => {
                  const isTop = isProjectTopBlock(project, block)
                  const isExpTop = isExplicitTopBlock(project, block)
                  return (
                    <span key={block.id} className="inline-flex items-center gap-1">
                      {block.name}
                      {isTop && (
                        <Badge
                          variant="secondary"
                          className="h-4 px-1.5 text-[10px]"
                          title={isExpTop ? t('별도 지정된 TOP 블록') : t('프로젝트명 일치 TOP 블록')}
                        >
                          TOP
                        </Badge>
                      )}
                      <button
                        type="button"
                        aria-label={t('{{name}} {{name2}} 블록 삭제', { name: project.name, name2: block.name })}
                        title={t('{{name}} 블록 삭제', { name: block.name })}
                        disabled={busy}
                        className="ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        onClick={() => setDeletingBlock({ project, block })}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  )
                })}
                {!catalog.blocks.some(block => block.project_id === project.id) && <span>{t('아직 등록된 블록이 없습니다.')}</span>}
              </div>
            </div>
            <div className="am-row-actions">
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setManaging({ project, tab: 'edit' })}><Pencil size={14} />{t('수정')}</Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setManaging({ project, tab: 'visibility' })}>{project.hidden ? <Eye size={14} /> : <EyeOff size={14} />}{project.hidden ? t('복구') : t('숨김')}</Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setManaging({ project, tab: 'delete' })}><Trash2 size={14} />{t('삭제')}</Button>
            </div>
          </li>
        ))}</ul> : <div className="am-empty am-empty-small"><p>{t('등록된 프로젝트가 없습니다.')}</p></div>}
      </section>
      {completed.length > 0 && <section className="am-panel"><div className="am-panel-heading"><h2>{t('처리한 요청')}</h2><span>{t('{{count}}건', { count: completed.length })}</span></div><ul className="am-list">{completed.map(request => <li key={request.request_id}><div><strong>{userName(request.user_id)}</strong><span>{scopeName(catalog, request)} · {roleLabel(request.role)}</span>{request.decision_reason && <p>{request.decision_reason}</p>}</div><Badge variant="outline" className={`am-status am-status-${request.status.toLowerCase()}`}>{requestStatus[request.status]}</Badge></li>)}</ul></section>}
    </>}
    <Dialog open={!!decision} onOpenChange={open => { if (!open && !busy) setDecision(null) }}><DialogContent><DialogHeader><DialogTitle>{decision?.kind === 'revoke' ? t('권한 회수') : decision?.decision === 'APPROVE' ? t('권한 요청 승인') : t('권한 요청 거절')}</DialogTitle><DialogDescription>{decision && `${userName(decision.value.user_id)} (${decision.value.user_id}) · ${scopeName(catalog, decision.value)} · ${roleLabel(decision.value.role)}`}{decision && <span className="block mt-2">{decision.kind === 'revoke' ? t('이 프로젝트의 조회·검토·수정 권한을 모두 회수합니다.') : decision.decision === 'APPROVE' ? t('승인하면 이 프로젝트의 모든 블록을 조회·검토·수정할 수 있습니다.') : t('이 프로젝트의 멤버 참여 요청을 거절합니다.')}</span>}</DialogDescription></DialogHeader><form className="am-form am-dialog-form" onSubmit={decide}>{error && <p className="am-error" role="alert">{error}</p>}<DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={() => setDecision(null)}>{t('취소')}</Button><Button type="submit" disabled={busy}>{busy ? t('저장 중…') : decision?.kind === 'revoke' ? t('회수 확정') : decision?.decision === 'APPROVE' ? t('승인 확정') : t('거절 확정')}</Button></DialogFooter></form></DialogContent></Dialog>
    {managing && (
      <ProjectManageDialog
        project={managing.project}
        blocks={catalog.blocks.filter(block => block.project_id === managing.project.id)}
        processes={catalog.processes || []}
        apiPrefix="/api/admin"
        initialTab={managing.tab}
        api={api}
        reload={refresh}
        onClose={() => setManaging(null)}
        onCompleted={message => {
          setManaging(null)
          setNotice(message)
        }}
      />
    )}
    {deletingBlock && (
      <BlockDeleteDialog
        projectId={deletingBlock.project.id}
        projectName={deletingBlock.project.name}
        block={deletingBlock.block}
        apiPrefix="/api/admin"
        api={api}
        reload={refresh}
        onClose={() => setDeletingBlock(null)}
        onDeleted={message => {
          setDeletingBlock(null)
          setNotice(message)
        }}
      />
    )}
    </div>
  </AccessLayout>
}
