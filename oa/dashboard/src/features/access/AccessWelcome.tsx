import { useCallback, useEffect, useId, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { ArrowRight, ChevronRight, Clock3, FileCheck2, FolderKanban, Layers3, LogOut, Menu, PanelLeftClose, PanelLeftOpen, RefreshCw, Settings2, ShieldCheck, X } from 'lucide-react'
import { StableLabel } from '@/components/ui/stable-label'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { WorkspaceBrand } from '@/components/layout/WorkspaceBrand'
import { ModuleNavigation } from '@/components/layout/ModuleNavigation'
import { ColorModeControl } from '@/components/layout/ColorModeControl'
import { LanguageToggle } from '@/components/layout/LanguageToggle'
import { SidebarModeSwitch } from '@/components/layout/SidebarModeSwitch'
import { SidebarResizer, useSidebarLayout } from '@/components/layout/SidebarResizer'
import { modeUrl, useDashboardNavigation, useDashboardSidebarState } from '@/lib/dashboardMode'
import { useWorkspaceNavigation } from '@/features/workspace/useWorkspaceNavigation'
import type { Session } from '@/lib/types'
import { accessError, requestStatus, roleLabel, scopeName } from './accessApi'
import type { AccessApi, AccessCatalog, AccessPage, MyAccess } from './accessApi'
import { useAtlas } from '@/features/atlas/atlasContext'
import { Toast } from '@/components/ui/toast'
import './access.css'
import { useTranslation } from 'react-i18next'

export type AccessScreenProps = {
  session: Session; api: AccessApi; onNavigate: (page: AccessPage) => void
  onLogout: () => Promise<void>; onRefreshSession: () => Promise<Session>; signingOut: boolean; notice?: string
}

export function AccessLayout({ session, page, title, description, onNavigate, onLogout, signingOut, children }: {
  session: Session; page: AccessPage; title: string; description: string; onNavigate: (page: AccessPage) => void
  onLogout: () => Promise<void>; signingOut: boolean; children: ReactNode
}) {
  const { t } = useTranslation()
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
    <a className="skip-link" href={`#${mainId}`}>{t('본문으로 건너뛰기')}</a>
    {mobile && <button className="sidebar-backdrop" aria-label={t('메뉴 닫기')} onClick={closeMobile} tabIndex={-1} />}
    <aside id={menuId} ref={sidebarRef} className={`sidebar ${mobile ? 'sidebar-open' : ''}`} aria-label={t('워크스페이스 메뉴')} role={isMobile && mobile ? 'dialog' : undefined} aria-modal={isMobile && mobile ? true : undefined} inert={isMobile && !mobile} aria-hidden={isMobile && !mobile}>
      <WorkspaceBrand />
      <ModuleNavigation />
      <button className="sidebar-close" aria-label={t('메뉴 닫기')} onClick={closeMobile}><X size={18} /></button>
      {session.is_admin === true && <SidebarModeSwitch mode={page === 'admin' ? 'admin' : 'user'} onChange={mode => { closeMobile(); return navigateDashboard(modeUrl(mode, session.can_read_business === true), session.user_id) }} />}
      <div className="portal-sidebar-context"><span className="workspace-icon">{page === 'admin' ? <Settings2 size={18} /> : <FolderKanban size={18} />}</span><div><strong>{page === 'admin' ? t('서비스 관리') : t('내 워크스페이스')}</strong><small>{page === 'admin' ? t('프로젝트 · 사용자 권한') : t('프로젝트 · 블록')}</small></div></div>
      <div className="nav-label">{page === 'admin' ? t('관리 메뉴') : t('워크스페이스')}</div>
      <nav aria-label={t('서비스 메뉴')} className={page === 'admin' ? 'sidebar-mode-admin-enter' : 'sidebar-mode-user-enter'}>
        {page === 'admin' ? <Button variant="ghost" aria-current="page" className="nav-active"><Settings2 size={18} /><span className="nav-text">{t('프로젝트·권한 관리')}</span></Button> : <>
        {session.can_read_business === true && <Button variant="ghost" aria-label={t('AI 분류·판정')} onClick={() => { closeMobile(); void navigateDashboard('/?page=workbench', session.user_id).catch(error => setNavigationError(accessError(error))) }}><Layers3 size={18} /><span className="nav-text">{t('AI 분류·판정')}</span></Button>}
        {session.can_read_business === true && <Button variant="ghost" aria-label={t('검토 대장')} onClick={() => navigate('review')}><FileCheck2 size={18} /><span className="nav-text">{t('검토 대장')}</span></Button>}
        <Button variant="ghost" aria-label={t('내 프로젝트·권한')} aria-current={page === 'welcome' ? 'page' : undefined} className={page === 'welcome' ? 'nav-active' : ''} onClick={() => navigate('welcome')}><ShieldCheck size={18} /><span className="nav-text">{t('내 프로젝트·권한')}</span></Button>
        </>}
      </nav>
      <div className="sidebar-spacer" />
      <button className="sidebar-toggle" onClick={() => setCollapsed(value => !value)} aria-expanded={!collapsed} aria-label={collapsed ? t('메뉴 펼치기') : t('메뉴 접기')}>{collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}<span>{t('메뉴 접기')}</span></button>
      <div className="sidebar-footer"><div className="avatar">{session.reviewer.slice(0, 1)}</div><div><strong>{session.reviewer}</strong><small>{page === 'admin' ? t('관리자 모드') : t('사용자 모드')}</small></div><Button variant="ghost" size="icon-sm" aria-label={t('로그아웃')} disabled={signingOut} onClick={() => void onLogout()}><LogOut size={16} /></Button></div>
      {!collapsed && !isMobile && <SidebarResizer layout={sidebarLayout} />}
    </aside>
    <div className="main-shell" inert={isMobile && mobile} aria-hidden={isMobile && mobile}>
      <header className="topbar"><div className="breadcrumb"><button ref={triggerRef} className="mobile-menu" aria-label={t('메뉴 열기')} aria-expanded={mobile} aria-controls={menuId} onClick={() => setMobile(true)}><Menu /></button><span>{t('워크스페이스')}</span><ChevronRight size={13} /><strong>{page === 'admin' ? t('관리자') : t('내 프로젝트·권한')}</strong></div><div className="color-mode-actions"><LanguageToggle /><ColorModeControl /><Badge variant="outline" className="access-session-badge"><ShieldCheck size={13} />{t('SSO 로그인됨')}</Badge></div></header>
      {page !== 'admin' && <nav className="access-mobile-navigation" aria-label={t('계정 메뉴')}><Button variant="ghost" aria-current="page" onClick={() => navigate('welcome')}>{t('내 프로젝트·권한')}</Button>{session.can_read_business === true && <Button variant="ghost" onClick={() => navigate('review')}>{t('검토 대장')}</Button>}</nav>}
      <main id={mainId} className="am-main" tabIndex={-1}>{content}</main>
    </div>
  </div>
}

export default function AccessWelcome(props: AccessScreenProps) {
  const { t } = useTranslation()
  const { api, onRefreshSession } = props
  const [catalog, setCatalog] = useState<AccessCatalog>({ projects: [], blocks: [] })
  const [mine, setMine] = useState<MyAccess | null>(null)
  const [projectId, setProjectId] = useState('')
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
    if (!projectId) return
    setBusy(true); setError(''); setNotice('')
    try {
      await api('/api/access/requests', { request_id: requestId, role: 'MEMBER', project_id: projectId, block_id: null, reason: '' })
      setMine(await api<MyAccess>('/api/access/me'))
      setRequestId(crypto.randomUUID()); setNotice(t('권한을 요청했습니다. 아래에서 승인 상태를 확인할 수 있습니다.'))
    } catch (error) { setError(accessError(error)) }
    finally { setBusy(false) }
  }
  return <AccessLayout {...props} page="welcome" title={t('내 프로젝트·권한')} description={t('배정된 프로젝트 멤버만 설계 자료를 조회·검토할 수 있습니다. 담당 프로젝트의 멤버 권한을 요청하세요.')}>
    {props.notice && <p className="am-error" role="alert">{props.notice}</p>}
    <Toast tone="error" message={error} onDismiss={() => setError('')} /><Toast message={notice} onDismiss={() => setNotice('')} />
    <div className="am-section-heading"><span className="am-login-status"><ShieldCheck size={16} />{t('회사 계정 연결 완료')}</span><Button variant="outline" size="sm" onClick={() => void reload()} disabled={busy || loading}><RefreshCw size={15} />{t('권한 상태 새로고침')}</Button></div>
    {loading ? <p role="status" className="am-loading">{t('프로젝트와 내 권한을 확인하고 있습니다.')}</p> : <div className="am-columns">
      <section className="am-panel"><div className="am-panel-heading"><div><h2>{t('권한 요청')}</h2><p className="studio-section-description">{t('프로젝트의 검토·수정 권한을 관리자에게 요청하세요.')}</p></div><Badge variant="secondary">{t('신규 요청')}</Badge></div>
        {!catalog.projects.length ? <div className="am-empty"><FolderKanban size={28} /><h3>{t('아직 등록된 프로젝트가 없습니다')}</h3><p>{t('관리자가 프로젝트를 등록하면 멤버 권한을 요청할 수 있습니다.')}</p>{props.session.is_admin && <Button onClick={() => props.onNavigate('admin')}>{t('프로젝트 등록하기')}<ArrowRight size={15} /></Button>}</div> : <form className="am-form" onSubmit={submit}>
          <label>{t('프로젝트')}<select className="studio-native-select" aria-label={t('프로젝트')} value={projectId} required disabled={busy} onChange={event => { setProjectId(event.target.value); edited() }}><option value="">{t('프로젝트를 선택하세요')}</option>{catalog.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
          <Button type="submit" disabled={busy || !projectId}><StableLabel reserve={t('권한 요청 보내기')}>{busy ? t('처리 중…') : t('권한 요청 보내기')}</StableLabel><ArrowRight size={15} /></Button>
        </form>}
      </section>
      <div className="am-stack"><section className="am-panel"><div className="am-panel-heading"><h2>{t('내 프로젝트 권한')}</h2><Badge variant="secondary">{t('{{count}}개', { count: mine?.grants.length || 0 })}</Badge></div>{mine?.grants.length ? <ul className="am-list">{mine.grants.map(grant => <li key={grant.grant_id}><div><strong>{scopeName(catalog, grant)}</strong><span>{roleLabel(grant.role)}</span></div><ShieldCheck size={18} /></li>)}</ul> : <div className="am-empty am-empty-small"><ShieldCheck size={25} /><h3>{t('아직 승인된 프로젝트 권한이 없습니다')}</h3><p>{t('승인된 프로젝트의 설계 자료만 조회할 수 있습니다. 담당 프로젝트의 멤버 권한을 요청하세요.')}</p></div>}{(mine?.grants.length || 0) > 0 && <div className="am-panel-footer"><Button onClick={() => { void onRefreshSession().then(() => props.onNavigate('review')).catch(error => setError(accessError(error))) }}>{t('검토 대장 열기')}<ArrowRight size={15} /></Button></div>}</section>
        <section className="am-panel"><div className="am-panel-heading"><h2>{t('내 요청 현황')}</h2><Badge variant="secondary">{t('{{count}}건', { count: mine?.requests.length || 0 })}</Badge></div>{mine?.requests.length ? <ul className="am-list am-request-list">{mine.requests.map(request => <li key={request.request_id}><div><div className="am-request-title"><strong>{scopeName(catalog, request)}</strong><Badge variant="outline" className={`am-status am-status-${request.status.toLowerCase()}`}>{requestStatus[request.status]}</Badge></div><span>{roleLabel(request.role)}</span>{request.reason && <p>{request.reason}</p>}{request.decision_reason && <p className="am-decision-note">{t('관리자 답변: {{decisionReason}}', { decisionReason: request.decision_reason })}</p>}</div></li>)}</ul> : <div className="am-empty am-empty-small"><Clock3 size={24} /><p>{t('보낸 권한 요청이 없습니다.')}</p></div>}</section>
      </div>
    </div>}
  </AccessLayout>
}
