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
import { Toast } from '@/components/ui/toast'
import type { AccessScreenProps } from './AccessWelcome'
import { accessError, requestStatus, roleLabel, scopeName } from './accessApi'
import type { AccessBlock, AccessCatalog, AccessGrant, AccessProject, AccessRequest, AdminAccess } from './accessApi'

type Decision = { kind: 'request'; value: AccessRequest; decision: 'APPROVE' | 'REJECT' } | { kind: 'revoke'; value: AccessGrant }

export default function AccessAdmin(props: AccessScreenProps) {
  const { api } = props
  const [catalog, setCatalog] = useState<AccessCatalog>({ projects: [], blocks: [] })
  const [access, setAccess] = useState<AdminAccess | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [tab, setTab] = useState<'access' | 'ai' | 'tracking'>('access')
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
      setNotice(`프로젝트를 등록했습니다.${formatCatalogAreaNotice(result.area_prepared, 'admin')} 이어서 블록을 추가해 주세요.`)
    })
  }
  function createBlock(event: FormEvent) {
    event.preventDefault()
    void command(async () => {
      const result = await api<{ block_id: string; area_prepared?: boolean }>(`/api/admin/projects/${encodeURIComponent(blockProject)}/blocks`, { request_id: blockRequest, name: blockName.trim() })
      await refresh(); setBlockName(''); setBlockRequest(crypto.randomUUID())
      setNotice(`블록을 등록했습니다.${formatCatalogAreaNotice(result.area_prepared, 'admin')}`)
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
      setDecision(null); await refresh(); setNotice('권한 변경을 저장했습니다.')
    })
  }
  const userName = (userId: string) => access?.users.find(user => user.user_id === userId)?.display_name || userId
  const pending = access?.requests.filter(request => request.status === 'PENDING') || []
  const completed = access?.requests.filter(request => request.status !== 'PENDING') || []
  const heading = tab === 'ai'
    ? { title: 'AI 연결·모델 관리', description: '사용할 AI 연결과 기본 모델, 사용자 인증값 발급 경로를 관리합니다.' }
    : tab === 'tracking'
      ? { title: 'Area·Power 자동 분석 관리', description: '프로젝트별 버전 회차, 마감 일정, TOP·블록 결과 메일 수신자와 기준 실행을 관리합니다.' }
      : { title: '프로젝트·권한 관리', description: '프로젝트와 블록을 등록하고, 사용자의 프로젝트 멤버 권한을 승인하거나 회수합니다.' }
  return <AccessLayout {...props} page="admin" title={heading.title} description={heading.description}>
    <nav className="am-view-switch" aria-label="관리 항목">
      <Button variant="ghost" aria-pressed={tab === 'access'} aria-controls={`${viewId}-access`} onClick={() => setTab('access')}><FolderKanban size={16} />프로젝트·권한</Button>
      <Button variant="ghost" aria-pressed={tab === 'ai'} aria-expanded={tab === 'ai'} aria-controls={`${viewId}-ai`} onClick={() => setTab('ai')}>AI 연결·모델 관리</Button>
      <Button variant="ghost" aria-pressed={tab === 'tracking'} aria-expanded={tab === 'tracking'} aria-controls={`${viewId}-tracking`} onClick={() => setTab('tracking')}><GitCompareArrows size={16} />Area·Power 자동 분석</Button>
    </nav>
    <div id={`${viewId}-ai`} hidden={tab !== 'ai'}>{tab === 'ai' && <AIConnectionsAdmin api={api} />}</div>
    <div id={`${viewId}-tracking`} hidden={tab !== 'tracking'}>{tab === 'tracking' && <AreaTrackingAdmin />}</div>
    <Toast tone="error" message={decision ? '' : error} onDismiss={() => setError('')} /><Toast message={notice} onDismiss={() => setNotice('')} />
    <div id={`${viewId}-access`} hidden={tab !== 'access'}>
    <p className="am-admin-note"><ShieldCheck size={17} />관리자는 등록과 권한을 관리합니다. 검토·수정이 필요하면 본인의 프로젝트 멤버 권한도 승인해 주세요.</p>
    <div className="am-section-heading"><h2>승인 대기 <span>{pending.length}건</span></h2><Button variant="outline" size="sm" disabled={busy || loading} onClick={() => void command(refresh)}><RefreshCw size={15} />관리 상태 새로고침</Button></div>
    {loading ? <p role="status" className="am-loading">프로젝트와 권한 요청을 확인하고 있습니다.</p> : <>
      <section className="am-panel" aria-label="승인 대기 요청">{pending.length ? <ul className="am-list am-admin-requests">{pending.map(request => <li key={request.request_id}><div><strong>{userName(request.user_id)}{request.user_id === props.session.user_id && <Badge variant="secondary" className="am-self">내 요청</Badge>}</strong><span>{scopeName(catalog, request)} · {roleLabel(request.role)}</span>{request.reason && <p>{request.reason}</p>}</div><div className="am-row-actions"><Button variant="outline" size="sm" disabled={busy} onClick={() => openDecision({ kind: 'request', value: request, decision: 'REJECT' })}><X size={14} />거절</Button><Button size="sm" disabled={busy} onClick={() => openDecision({ kind: 'request', value: request, decision: 'APPROVE' })}><Check size={14} />승인</Button></div></li>)}</ul> : <div className="am-empty am-empty-small"><Check size={25} /><p>승인을 기다리는 요청이 없습니다.</p></div>}</section>
      {access?.notifications && <AccessNotificationSettings api={api} initialData={access.notifications} users={access.users} />}
      {access && <UserGrants access={access} catalog={catalog} busy={busy} onRevoke={value => openDecision({ kind: 'revoke', value })} />}
      <div className="am-columns am-admin-columns"><section className="am-panel"><div className="am-panel-heading"><div><h2>프로젝트 등록</h2><p className="studio-section-description">프로젝트를 만든 뒤 담당 블록을 추가하세요.</p></div><FolderKanban size={18} /></div><form className="am-form" onSubmit={createProject}>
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
        <Button type="submit" disabled={busy || !projectName.trim()}><Plus size={15} />프로젝트 등록</Button>
      </form></section>
      <section className="am-panel"><div className="am-panel-heading"><div><h2>블록 등록</h2><p className="studio-section-description">선택한 프로젝트에 검토 단위를 등록하세요.</p></div><Plus size={18} /></div><form className="am-form" onSubmit={createBlock}>
        <BlockCreateFields
          name={blockName}
          projects={catalog.projects}
          selectedProjectId={blockProject}
          disabled={busy}
          onProjectChange={value => { setBlockProject(value); setBlockRequest(crypto.randomUUID()) }}
          onNameChange={value => { setBlockName(value); setBlockRequest(crypto.randomUUID()) }}
        />
        <Button type="submit" disabled={busy || !blockProject || !blockName.trim()}><Plus size={15} />블록 등록</Button>
      </form></section></div>
      <section className="am-panel">
        <div className="am-panel-heading">
          <div>
            <h2>등록된 프로젝트·블록</h2>
            <span>{catalog.projects.length}개 프로젝트</span>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={includeHidden} onChange={e => setIncludeHidden(e.target.checked)} />
            숨긴 프로젝트 포함
          </label>
        </div>
        {catalog.projects.length ? <ul className="am-list">{catalog.projects.map(project => (
          <li key={project.id}>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <strong>{project.name}</strong>
                {project.process && <Badge variant="outline">공정 {project.process}</Badge>}
                {project.hidden && <Badge variant="secondary">숨김</Badge>}
              </div>
              {project.description && <p>{project.description}</p>}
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
                          title={isExpTop ? '별도 지정된 TOP 블록' : '프로젝트명 일치 TOP 블록'}
                        >
                          TOP
                        </Badge>
                      )}
                      <button
                        type="button"
                        aria-label={`${project.name} ${block.name} 블록 삭제`}
                        title={`${block.name} 블록 삭제`}
                        disabled={busy}
                        className="ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        onClick={() => setDeletingBlock({ project, block })}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  )
                })}
                {!catalog.blocks.some(block => block.project_id === project.id) && <span>아직 등록된 블록이 없습니다.</span>}
              </div>
            </div>
            <div className="am-row-actions">
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setManaging({ project, tab: 'edit' })}><Pencil size={14} />수정</Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setManaging({ project, tab: 'visibility' })}>{project.hidden ? <Eye size={14} /> : <EyeOff size={14} />}{project.hidden ? '복구' : '숨김'}</Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setManaging({ project, tab: 'delete' })}><Trash2 size={14} />삭제</Button>
            </div>
          </li>
        ))}</ul> : <div className="am-empty am-empty-small"><p>등록된 프로젝트가 없습니다.</p></div>}
      </section>
      {completed.length > 0 && <section className="am-panel"><div className="am-panel-heading"><h2>처리한 요청</h2><span>{completed.length}건</span></div><ul className="am-list">{completed.map(request => <li key={request.request_id}><div><strong>{userName(request.user_id)}</strong><span>{scopeName(catalog, request)} · {roleLabel(request.role)}</span>{request.decision_reason && <p>{request.decision_reason}</p>}</div><Badge variant="outline" className={`am-status am-status-${request.status.toLowerCase()}`}>{requestStatus[request.status]}</Badge></li>)}</ul></section>}
    </>}
    <Dialog open={!!decision} onOpenChange={open => { if (!open && !busy) setDecision(null) }}><DialogContent><DialogHeader><DialogTitle>{decision?.kind === 'revoke' ? '권한 회수' : decision?.decision === 'APPROVE' ? '권한 요청 승인' : '권한 요청 거절'}</DialogTitle><DialogDescription>{decision && `${userName(decision.value.user_id)} (${decision.value.user_id}) · ${scopeName(catalog, decision.value)} · ${roleLabel(decision.value.role)}`}{decision && <span className="block mt-2">{decision.kind === 'revoke' ? '이 프로젝트의 조회·검토·수정 권한을 모두 회수합니다.' : decision.decision === 'APPROVE' ? '승인하면 이 프로젝트의 모든 블록을 조회·검토·수정할 수 있습니다.' : '이 프로젝트의 멤버 참여 요청을 거절합니다.'}</span>}</DialogDescription></DialogHeader><form className="am-form am-dialog-form" onSubmit={decide}>{error && <p className="am-error" role="alert">{error}</p>}<DialogFooter><Button type="button" variant="outline" disabled={busy} onClick={() => setDecision(null)}>취소</Button><Button type="submit" disabled={busy}>{busy ? '저장 중…' : decision?.kind === 'revoke' ? '회수 확정' : decision?.decision === 'APPROVE' ? '승인 확정' : '거절 확정'}</Button></DialogFooter></form></DialogContent></Dialog>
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
