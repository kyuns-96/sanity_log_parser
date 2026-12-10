import { useCallback, useEffect, useId, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { ArrowRight, CheckCircle2, ChevronRight, Clock3, FileCheck2, FolderKanban, Layers3, LogOut, Menu, PanelLeftClose, PanelLeftOpen, RefreshCw, Settings2, ShieldCheck, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'
import { WorkspaceBrand } from '@/components/layout/WorkspaceBrand'
import { ModuleNavigation } from '@/components/layout/ModuleNavigation'
import { ColorModeControl } from '@/components/layout/ColorModeControl'
import { SidebarModeSwitch } from '@/components/layout/SidebarModeSwitch'
import { SidebarResizer, useSidebarLayout } from '@/components/layout/SidebarResizer'
import { modeUrl, useDashboardNavigation, useDashboardSidebarState } from '@/lib/dashboardMode'
import { useWorkspaceNavigation } from '@/features/workspace/useWorkspaceNavigation'
import type { Session } from '@/lib/types'
import { accessError, requestStatus, roleLabel, scopeName } from './accessApi'
import type { AccessApi, AccessCatalog, AccessPage, MyAccess } from './accessApi'
import { useAtlas } from '@/features/atlas/atlasContext'
import './access.css'

export type AccessScreenProps = {
  session: Session; api: AccessApi; onNavigate: (page: AccessPage) => void
  onLogout: () => Promise<void>; onRefreshSession: () => Promise<Session>; signingOut: boolean; notice?: string
}

export function AccessLayout({ session, page, title, description, onNavigate, onLogout, signingOut, children }: {
  session: Session; page: AccessPage; title: string; description: string; onNavigate: (page: AccessPage) => void
  onLogout: () => Promise<void>; signingOut: boolean; children: ReactNode
}) {
  const atlas = useAtlas()
  const navigateDashboard = useDashboardNavigation()
  const [navigationError, setNavigationError] = useState('')
  const screenId = useId()
  const menuId = `access-menu-${screenId}`
  const mainId = `access-main-${screenId}`
  const [mobile, setMobile] = useState(false)
  const [collapsed, setCollapsed] = useDashboardSidebarState()
  const sidebarLayout = useSidebarLayout(!atlas && !collapsed)
  const closeMobile = useCallback(() => setMobile(false), [])
  const { isMobile, sidebarRef, triggerRef } = useWorkspaceNavigation(mobile, closeMobile, !atlas)
  function navigate(next: AccessPage) { closeMobile(); onNavigate(next) }
  const content = <><div className="am-heading"><h1>{title}</h1><p>{description}</p></div>{navigationError && <p role="alert" className="am-error">{navigationError}</p>}{children}</>
  if (atlas) return <section className="studio-system studio-access"><div className="am-main">{content}</div></section>
  return <div style={sidebarLayout.style} className={`am-root shell studio-system studio-access sidebar-layout ${sidebarLayout.resizing ? 'sidebar-resizing' : ''} ${collapsed && !isMobile ? 'sidebar-is-collapsed' : ''}`}>
    <a className="skip-link" href={`#${mainId}`}>본문으로 건너뛰기</a>
    {mobile && <button className="sidebar-backdrop" aria-label="메뉴 닫기" onClick={closeMobile} tabIndex={-1} />}
    <aside id={menuId} ref={sidebarRef} className={`sidebar ${mobile ? 'sidebar-open' : ''}`} aria-label="워크스페이스 메뉴" role={isMobile && mobile ? 'dialog' : undefined} aria-modal={isMobile && mobile ? true : undefined} inert={isMobile && !mobile} aria-hidden={isMobile && !mobile}>
      <WorkspaceBrand />
      <ModuleNavigation />
      <button className="sidebar-close" aria-label="메뉴 닫기" onClick={closeMobile}><X size={18} /></button>
      {session.is_admin === true && <SidebarModeSwitch mode={page === 'admin' ? 'admin' : 'user'} onChange={mode => { closeMobile(); return navigateDashboard(modeUrl(mode, session.can_read_business === true), session.user_id) }} />}
      <div className="portal-sidebar-context"><span className="workspace-icon">{page === 'admin' ? <Settings2 size={18} /> : <FolderKanban size={18} />}</span><div><strong>{page === 'admin' ? '서비스 관리' : '내 워크스페이스'}</strong><small>{page === 'admin' ? '프로젝트 · 사용자 권한' : '프로젝트 · 블록'}</small></div></div>
      <div className="nav-label">{page === 'admin' ? '관리 메뉴' : '워크스페이스'}</div>
      <nav aria-label="서비스 메뉴" className={page === 'admin' ? 'sidebar-mode-admin-enter' : 'sidebar-mode-user-enter'}>
        {page === 'admin' ? <Button variant="ghost" aria-current="page" className="nav-active"><Settings2 size={18} /><span className="nav-text">프로젝트·권한 관리</span></Button> : <>
        {session.can_read_business === true && <Button variant="ghost" aria-label="AI 분류·판정" onClick={() => { closeMobile(); void navigateDashboard('/?page=workbench', session.user_id).catch(error => setNavigationError(accessError(error))) }}><Layers3 size={18} /><span className="nav-text">AI 분류·판정</span></Button>}
        {session.can_read_business === true && <Button variant="ghost" aria-label="검토 대장" onClick={() => navigate('review')}><FileCheck2 size={18} /><span className="nav-text">검토 대장</span></Button>}
        <Button variant="ghost" aria-label="내 프로젝트·권한" aria-current={page === 'welcome' ? 'page' : undefined} className={page === 'welcome' ? 'nav-active' : ''} onClick={() => navigate('welcome')}><ShieldCheck size={18} /><span className="nav-text">내 프로젝트·권한</span></Button>
        </>}
      </nav>
      <div className="sidebar-spacer" />
      <button className="sidebar-toggle" onClick={() => setCollapsed(value => !value)} aria-expanded={!collapsed} aria-label={collapsed ? '메뉴 펼치기' : '메뉴 접기'}>{collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}<span>메뉴 접기</span></button>
      <div className="sidebar-footer"><div className="avatar">{session.reviewer.slice(0, 1)}</div><div><strong>{session.reviewer}</strong><small>{page === 'admin' ? '관리자 모드' : '사용자 모드'}</small></div><Button variant="ghost" size="icon-sm" aria-label="로그아웃" disabled={signingOut} onClick={() => void onLogout()}><LogOut size={16} /></Button></div>
      {!collapsed && !isMobile && <SidebarResizer layout={sidebarLayout} />}
    </aside>
    <div className="main-shell" inert={isMobile && mobile} aria-hidden={isMobile && mobile}>
      <header className="topbar"><div className="breadcrumb"><button ref={triggerRef} className="mobile-menu" aria-label="메뉴 열기" aria-expanded={mobile} aria-controls={menuId} onClick={() => setMobile(true)}><Menu /></button><span>워크스페이스</span><ChevronRight size={13} /><strong>{page === 'admin' ? '관리자' : '내 프로젝트·권한'}</strong></div><div className="color-mode-actions"><ColorModeControl /><Badge variant="outline" className="access-session-badge"><ShieldCheck size={13} />SSO 로그인됨</Badge></div></header>
      {page !== 'admin' && <nav className="access-mobile-navigation" aria-label="계정 메뉴"><Button variant="ghost" aria-current="page" onClick={() => navigate('welcome')}>내 프로젝트·권한</Button>{session.can_read_business === true && <Button variant="ghost" onClick={() => navigate('review')}>검토 대장</Button>}</nav>}
      <main id={mainId} className="am-main" tabIndex={-1}>{content}</main>
    </div>
  </div>
}

export default function AccessWelcome(props: AccessScreenProps) {
  const { api, onRefreshSession } = props
  const [catalog, setCatalog] = useState<AccessCatalog>({ projects: [], blocks: [] })
  const [mine, setMine] = useState<MyAccess | null>(null)
  const [projectId, setProjectId] = useState('')
  const [reason, setReason] = useState('')
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let active = true
    Promise.all([api<AccessCatalog>('/api/access/catalog'), api<MyAccess>('/api/access/me')])
      .then(([nextCatalog, nextMine]) => { if (active) { setCatalog(nextCatalog); setMine(nextMine) } })
      .catch(error => { if (active) setError(accessError(error)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api])

  async function reload() {
    setBusy(true); setError('')
    try {
      const [nextCatalog, nextMine] = await Promise.all([api<AccessCatalog>('/api/access/catalog'), api<MyAccess>('/api/access/me'), onRefreshSession()])
      setCatalog(nextCatalog); setMine(nextMine)
    } catch (error) { setError(accessError(error)) }
    finally { setBusy(false) }
  }
  const edited = () => { setRequestId(crypto.randomUUID()); setNotice('') }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!projectId || !reason.trim()) return
    setBusy(true); setError(''); setNotice('')
    try {
      await api('/api/access/requests', { request_id: requestId, role: 'MEMBER', project_id: projectId, block_id: null, reason: reason.trim() })
      setMine(await api<MyAccess>('/api/access/me'))
      setReason(''); setRequestId(crypto.randomUUID()); setNotice('권한을 요청했습니다. 아래에서 승인 상태를 확인할 수 있습니다.')
    } catch (error) { setError(accessError(error)) }
    finally { setBusy(false) }
  }
  return <AccessLayout {...props} page="welcome" title="내 프로젝트·권한" description="배정된 프로젝트 멤버만 설계 자료를 조회·검토할 수 있습니다. 담당 프로젝트의 멤버 권한을 요청하세요.">
    {(error || props.notice) && <p className="am-error" role="alert">{error || props.notice}</p>}
    {notice && <p className="am-notice" role="status"><CheckCircle2 size={17} />{notice}</p>}
    <div className="am-section-heading"><span className="am-login-status"><ShieldCheck size={16} />회사 계정 연결 완료</span><Button variant="outline" size="sm" onClick={() => void reload()} disabled={busy || loading}><RefreshCw size={15} />권한 상태 새로고침</Button></div>
    {loading ? <p role="status" className="am-loading">프로젝트와 내 권한을 확인하고 있습니다.</p> : <div className="am-columns">
      <section className="am-panel"><div className="am-panel-heading"><div><h2>권한 요청</h2><p className="studio-section-description">프로젝트의 검토·수정 권한을 관리자에게 요청하세요.</p></div><Badge variant="secondary">신규 요청</Badge></div>
        {!catalog.projects.length ? <div className="am-empty"><FolderKanban size={28} /><h3>아직 등록된 프로젝트가 없습니다</h3><p>관리자가 프로젝트를 등록하면 멤버 권한을 요청할 수 있습니다.</p>{props.session.is_admin && <Button onClick={() => props.onNavigate('admin')}>프로젝트 등록하기<ArrowRight size={15} /></Button>}</div> : <form className="am-form" onSubmit={submit}>
          <label>프로젝트<select className="studio-native-select" aria-label="프로젝트" value={projectId} required disabled={busy} onChange={event => { setProjectId(event.target.value); edited() }}><option value="">프로젝트를 선택하세요</option>{catalog.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
          <label>요청 사유<Textarea aria-label="요청 사유" value={reason} onChange={event => { setReason(event.target.value); edited() }} rows={3} maxLength={1000} required disabled={busy} placeholder="담당 업무와 필요한 권한을 적어 주세요." /></label>
          <Button type="submit" disabled={busy || !projectId || !reason.trim()}>{busy ? '처리 중…' : '권한 요청 보내기'}<ArrowRight size={15} /></Button>
        </form>}
      </section>
      <div className="am-stack"><section className="am-panel"><div className="am-panel-heading"><h2>내 프로젝트 권한</h2><Badge variant="secondary">{mine?.grants.length || 0}개</Badge></div>{mine?.grants.length ? <ul className="am-list">{mine.grants.map(grant => <li key={grant.grant_id}><div><strong>{scopeName(catalog, grant)}</strong><span>{roleLabel(grant.role)}</span></div><ShieldCheck size={18} /></li>)}</ul> : <div className="am-empty am-empty-small"><ShieldCheck size={25} /><h3>아직 승인된 프로젝트 권한이 없습니다</h3><p>승인된 프로젝트의 설계 자료만 조회할 수 있습니다. 담당 프로젝트의 멤버 권한을 요청하세요.</p></div>}{(mine?.grants.length || 0) > 0 && <div className="am-panel-footer"><Button onClick={() => { void onRefreshSession().then(() => props.onNavigate('review')).catch(error => setError(accessError(error))) }}>검토 대장 열기<ArrowRight size={15} /></Button></div>}</section>
        <section className="am-panel"><div className="am-panel-heading"><h2>내 요청 현황</h2><Badge variant="secondary">{mine?.requests.length || 0}건</Badge></div>{mine?.requests.length ? <ul className="am-list am-request-list">{mine.requests.map(request => <li key={request.request_id}><div><div className="am-request-title"><strong>{scopeName(catalog, request)}</strong><Badge variant="outline" className={`am-status am-status-${request.status.toLowerCase()}`}>{requestStatus[request.status]}</Badge></div><span>{roleLabel(request.role)}</span><p>{request.reason}</p>{request.decision_reason && <p className="am-decision-note">관리자 답변: {request.decision_reason}</p>}</div></li>)}</ul> : <div className="am-empty am-empty-small"><Clock3 size={24} /><p>보낸 권한 요청이 없습니다.</p></div>}</section>
      </div>
    </div>}
  </AccessLayout>
}
