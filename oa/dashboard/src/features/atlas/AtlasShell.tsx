import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { BookOpen, Check, FolderKanban, GitCompareArrows, Home, Keyboard, Layers3, LayoutGrid, Link2, LoaderCircle, LogOut, Menu, PanelLeftClose, PanelLeftOpen, Settings2, Timer, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { WorkspaceBrand } from '@/components/layout/WorkspaceBrand'
import { ColorModeControl } from '@/components/layout/ColorModeControl'
import { LanguageToggle } from '@/components/layout/LanguageToggle'
import PersonalAiToken from '@/features/ai/PersonalAiToken'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { useDashboardNavigation } from '@/lib/dashboardMode'
import { clearPostLoginReturn } from '@/lib/postLoginReturn'
import { useWorkspaceNavigation } from '@/features/workspace/useWorkspaceNavigation'
import { DashboardLogin } from '@/features/auth/DashboardLogin'
import { Toast } from '@/components/ui/toast'
import { useAtlas } from './atlasContext'
import { useShareLink } from './shareLinkContext'
import { prefetchDashboardPage } from './routePrefetch'
import AtlasShortcuts from './AtlasShortcuts'
import { PAGE_KEYS } from './shortcutGuide'
import { shortcutLabel } from '@/lib/shortcuts'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'atlas-sidebar-collapsed'
const AUTO_COLLAPSE_PAGES = new Set(['floorplan', 'workbench'])

function readStoredSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

/** `Floorplan 리뷰 (G F)`: the shortcut is learned where the page is picked. */
const withPageKey = (link: NavigationLink) => PAGE_KEYS[link.page] ? `${link.title} (G ${PAGE_KEYS[link.page].toUpperCase()})` : link.title

type NavigationLink = { title: string; path: string; page: string; icon: typeof Home }
const navigationGroups: { id: string; title: string; links: NavigationLink[] }[] = [
  { id: 'home', get title() { return i18n.t('공통 홈') }, links: [
    { get title() { return i18n.t('홈 · 프로젝트') }, path: '/', page: 'home', icon: Home },
    { get title() { return i18n.t('버전 · 자료 현황') }, path: '/?page=versions', page: 'versions', icon: Layers3 },
  ] },
  { id: 'logs', title: 'Sanity', links: [
    { get title() { return i18n.t('Sanity 검토') }, path: '/?page=workbench', page: 'workbench', icon: BookOpen },
    { get title() { return i18n.t('Sanity 수신 대장') }, path: '/?page=review', page: 'review', icon: FolderKanban },
  ] },
  { id: 'analysis', get title() { return i18n.t('분석') }, links: [
    { get title() { return i18n.t('Area · Power 비교') }, path: '/?page=area-power', page: 'area-power', icon: GitCompareArrows },
    { get title() { return i18n.t('Timing · STA 분석') }, path: '/?page=timing', page: 'timing', icon: Timer },
    { get title() { return i18n.t('Floorplan 리뷰') }, path: '/?page=floorplan', page: 'floorplan', icon: LayoutGrid },
  ] },
]
const links = navigationGroups.flatMap(group => group.links)
export default function AtlasShell({ children, navigatingPage, accessNotice, onDismissAccessNotice }: { children: ReactNode; navigatingPage?: string | null; accessNotice?: string; onDismissAccessNotice?: () => void }) {
  const { t } = useTranslation()
  const atlas = useAtlas()!
  const auth = useDashboardAuth(true)
  const shareLink = useShareLink()
  const navigate = useDashboardNavigation()
  const [mobile, setMobile] = useState(false)
  const routePage = new URLSearchParams(atlas.routeSearch).get('page') || 'home'
  // Floorplan 리뷰·Sanity 검토는 작업 영역 폭이 중요해 진입할 때마다 사이드바를 자동으로 접는다.
  // 저장된 사용자 선호는 덮어쓰지 않고, 다른 화면으로 나가면 그 선호로 되돌린다.
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => AUTO_COLLAPSE_PAGES.has(routePage) || readStoredSidebarCollapsed(),
  )
  const [lastRoutePage, setLastRoutePage] = useState(routePage)
  if (routePage !== lastRoutePage) {
    setLastRoutePage(routePage)
    if (AUTO_COLLAPSE_PAGES.has(routePage)) setSidebarCollapsed(true)
    else if (AUTO_COLLAPSE_PAGES.has(lastRoutePage)) setSidebarCollapsed(readStoredSidebarCollapsed())
  }
  const [hoveredRailItem, setHoveredRailItem] = useState<{ label: string; top: number } | null>(null)
  const [error, setError] = useState('')
  const [guideOpen, setGuideOpen] = useState(false)
  const close = useCallback(() => setMobile(false), [])
  const { isMobile, sidebarRef, triggerRef } = useWorkspaceNavigation(mobile, close, !!auth.session)
  const isSidebarCollapsed = sidebarCollapsed && !isMobile

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed(prev => {
      const next = !prev
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, next ? '1' : '0')
      } catch {
        // Storage can be disabled.
      }
      return next
    })
    setHoveredRailItem(null)
  }, [])

  useEffect(() => {
    if (!isSidebarCollapsed) setHoveredRailItem(null)
  }, [isSidebarCollapsed])

  const showRailTooltip = useCallback((label: string, el: HTMLElement) => {
    if (!isSidebarCollapsed) return
    const rect = el.getBoundingClientRect()
    setHoveredRailItem({ label, top: Math.round(rect.top + rect.height / 2) })
  }, [isSidebarCollapsed])

  const hideRailTooltip = useCallback(() => {
    setHoveredRailItem(null)
  }, [])

  const sidebarToggleLabel = `${isSidebarCollapsed ? t('사이드바 펼치기') : t('사이드바 접기')} (${shortcutLabel('mod+B')})`
  const shareButtonLabel = shareLink?.justCopied ? t('링크 복사됨') : t('현재 화면 링크 복사')
  const logout = async () => { clearPostLoginReturn(true); if (await auth.logout()) await navigate('/', undefined, true) }
  if (!auth.session || auth.session.auth_method === 'sso' && !auth.session.authorization_ready) return <DashboardLogin config={auth.config} session={auth.session} checking={auth.checking} signingOut={auth.signingOut} error={auth.error} accountProblem={auth.accountProblem} onToken={auth.loginWithToken} onRetry={auth.retry} onLogout={logout} />
  const isAdmin = auth.session.is_admin
  const canReadBusiness = auth.session.auth_method !== 'sso' || auth.session.can_read_business === true
  const visibleNavGroups = canReadBusiness
    ? navigationGroups
    : navigationGroups
      .map(group => ({ ...group, links: group.links.filter(link => link.page === 'home') }))
      .filter(group => group.links.length > 0)
  const params = new URLSearchParams(atlas.routeSearch)
  const page = params.get('page') || 'home'
  const current = links.find(link => link.page === page)
  const pageTitle = current?.title || (page === 'admin' ? t('서비스 · 권한 관리') : t('홈 · 프로젝트'))
  const modeLabel = auth.session.auth_method === 'local_token' ? t('로컬 모드') : t('회사 SSO · 권한 적용')
  const logoutLabel = t('로그아웃')
  const go = (path: string) => { close(); hideRailTooltip(); setError(''); void navigate(atlas.href(path), auth.session?.user_id).catch(cause => setError(cause instanceof Error ? cause.message : t('화면을 열지 못했습니다.'))) }
  return <div className={`atlas-shell${isSidebarCollapsed ? ' is-sidebar-collapsed' : ''}`} data-page={page}><a className="skip-link" href="#atlas-content">{t('본문으로 건너뛰기')}</a>
    {mobile && <button className="atlas-scrim" aria-label={t('메뉴 닫기')} onClick={close} />}
    <aside className={`atlas-sidebar${mobile ? ' is-open' : ''}`} id="atlas-menu" ref={sidebarRef} aria-label={t('Design Atlas 탐색')} role={isMobile && mobile ? 'dialog' : undefined} aria-modal={isMobile && mobile || undefined} inert={isMobile && !mobile}>
      <div
        className="atlas-brand-row"
        onMouseEnter={event => showRailTooltip(t('Design Atlas 홈'), event.currentTarget)}
        onMouseLeave={hideRailTooltip}
        onFocus={event => showRailTooltip(t('Design Atlas 홈'), event.currentTarget)}
        onBlur={hideRailTooltip}
        onClick={event => { if (event.target instanceof Element && event.target.closest('a') && !event.button && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) { event.preventDefault(); go('/') } }}
      ><WorkspaceBrand href={atlas.href('/')} /><button className="atlas-mobile" onClick={close} aria-label={t('메뉴 닫기')}><X size={20} /></button></div>
      <button
        type="button"
        className="atlas-sidebar-toggle"
        onClick={toggleSidebar}
        onMouseEnter={event => showRailTooltip(sidebarToggleLabel, event.currentTarget)}
        onMouseLeave={hideRailTooltip}
        onFocus={event => showRailTooltip(sidebarToggleLabel, event.currentTarget)}
        onBlur={hideRailTooltip}
        aria-expanded={!isSidebarCollapsed}
        aria-controls="atlas-menu"
        aria-label={sidebarToggleLabel}
        title={isSidebarCollapsed ? undefined : sidebarToggleLabel}
      >{isSidebarCollapsed ? <PanelLeftOpen size={17} aria-hidden="true" /> : <PanelLeftClose size={17} aria-hidden="true" />}</button>
      <nav aria-label={t('업무 메뉴')} onScroll={hideRailTooltip}>{visibleNavGroups.map(group => <section className="atlas-nav-group" key={group.id} aria-label={t('{{title}} 메뉴', { title: group.title })}>
        {group.links.map(link => <a key={link.path} href={atlas.href(link.path)} className={navigatingPage === link.page ? 'is-navigating' : undefined} aria-busy={navigatingPage === link.page || undefined} aria-current={page === link.page ? 'page' : undefined} title={isSidebarCollapsed ? undefined : withPageKey(link)} onMouseEnter={event => { prefetchDashboardPage(link.page); showRailTooltip(withPageKey(link), event.currentTarget) }} onMouseLeave={hideRailTooltip} onFocus={event => { prefetchDashboardPage(link.page); showRailTooltip(withPageKey(link), event.currentTarget) }} onBlur={hideRailTooltip} onClick={event => { if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return; event.preventDefault(); go(link.path) }}><link.icon size={18} aria-hidden="true" /><span className="atlas-nav-label">{link.title}</span></a>)}
      </section>)}
      {isAdmin && <section className="atlas-nav-group" aria-label={t('관리 메뉴')}>
        <a href={atlas.href('/?page=admin')} className={navigatingPage === 'admin' ? 'is-navigating' : undefined} aria-busy={navigatingPage === 'admin' || undefined} aria-current={page === 'admin' ? 'page' : undefined} onMouseEnter={event => { prefetchDashboardPage('admin'); showRailTooltip(t('서비스 · 권한 관리'), event.currentTarget) }} onMouseLeave={hideRailTooltip} onFocus={event => { prefetchDashboardPage('admin'); showRailTooltip(t('서비스 · 권한 관리'), event.currentTarget) }} onBlur={hideRailTooltip} onClick={event => { if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return; event.preventDefault(); go('/?page=admin') }}><Settings2 size={18} aria-hidden="true" /><span className="atlas-nav-label">{t('서비스 · 권한 관리')}</span></a>
      </section>}</nav>
      <div className="atlas-sidebar-tools">
        {shareLink && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="atlas-share-trigger"
            disabled={shareLink.copying}
            aria-label={shareButtonLabel}
            title={isSidebarCollapsed ? undefined : shareButtonLabel}
            onClick={() => { void shareLink.copyShareLink() }}
            onMouseEnter={event => showRailTooltip(shareButtonLabel, event.currentTarget)}
            onMouseLeave={hideRailTooltip}
            onFocus={event => showRailTooltip(shareButtonLabel, event.currentTarget)}
            onBlur={hideRailTooltip}
          >
            {shareLink.copying ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : shareLink.justCopied ? <Check size={14} aria-hidden="true" /> : <Link2 size={14} aria-hidden="true" />}
            <span>{shareLink.justCopied ? t('링크 복사됨') : t('화면 링크 복사')}</span>
          </Button>
        )}
        {auth.session.auth_method === 'sso' && <PersonalAiToken key={auth.session.user_id} />}
      </div>
      <div className="atlas-profile">
        <span
          className="atlas-avatar"
          onMouseEnter={event => showRailTooltip(`${auth.session!.reviewer} (${modeLabel})`, event.currentTarget)}
          onMouseLeave={hideRailTooltip}
        >{auth.session.reviewer.slice(0, 2)}</span>
        <div><strong>{auth.session.reviewer}</strong><small>{modeLabel}</small></div>
        <LanguageToggle />
        <ColorModeControl />
        <button
          type="button"
          onClick={() => setGuideOpen(true)}
          onMouseEnter={event => showRailTooltip(t('단축키 (?)'), event.currentTarget)}
          onMouseLeave={hideRailTooltip}
          onFocus={event => showRailTooltip(t('단축키 (?)'), event.currentTarget)}
          onBlur={hideRailTooltip}
          title={isSidebarCollapsed ? undefined : t('단축키 (?)')}
          aria-label={t('단축키 보기')}
        ><Keyboard size={17} aria-hidden="true" /></button>
        <button
          disabled={auth.signingOut}
          onClick={() => void logout().catch(cause => setError(String(cause)))}
          onMouseEnter={event => showRailTooltip(logoutLabel, event.currentTarget)}
          onMouseLeave={hideRailTooltip}
          onFocus={event => showRailTooltip(logoutLabel, event.currentTarget)}
          onBlur={hideRailTooltip}
          aria-label={logoutLabel}
        ><LogOut size={17} aria-hidden="true" /></button>
      </div>
    </aside>
    {isSidebarCollapsed && hoveredRailItem && (
      <div className="atlas-rail-tooltip" role="tooltip" style={{ top: `${hoveredRailItem.top}px` }}>
        {hoveredRailItem.label}
      </div>
    )}
    <AtlasShortcuts
      page={page}
      links={visibleNavGroups.flatMap(group => group.links)}
      guideOpen={guideOpen}
      onGuideOpenChange={setGuideOpen}
      openPage={go}
      toggleSidebar={toggleSidebar}
    />
    <div className="atlas-body" inert={isMobile && mobile}><header className="atlas-header"><div><button className="atlas-mobile" ref={triggerRef} onClick={() => setMobile(true)} aria-label={t('메뉴 열기')} aria-expanded={mobile} aria-controls="atlas-menu"><Menu size={21} /></button><strong>{pageTitle}</strong></div></header>
      <Toast tone="error" message={error} onDismiss={() => setError('')} />
      {shareLink?.toastMessage && (
        <Toast
          tone={shareLink.toastMessage.tone === 'error' ? 'error' : 'status'}
          message={shareLink.toastMessage.message}
          onDismiss={shareLink.dismissToast}
        />
      )}
      {shareLink?.resolvingShare && (
        <div className="atlas-message" role="status">
          <LoaderCircle size={14} className="spin" aria-hidden="true" style={{ display: 'inline', marginRight: 6, verticalAlign: '-2px' }} />
          {t('공유된 화면을 불러오고 있습니다…')}
        </div>
      )}
      {shareLink?.shareBanner && (
        <div className={`atlas-message${shareLink.shareBanner.tone === 'error' ? ' error' : ''} atlas-share-banner`} role={shareLink.shareBanner.tone === 'error' ? 'alert' : 'status'}>
          <span>{shareLink.shareBanner.message}</span>
          <button type="button" className="atlas-banner-close" aria-label={t('알림 닫기')} onClick={shareLink.dismissShareBanner}><X size={14} aria-hidden="true" /></button>
        </div>
      )}
      {accessNotice && !shareLink?.shareBanner && (
        <div className="atlas-message error atlas-share-banner" role="alert">
          <span>{accessNotice}</span>
          {onDismissAccessNotice && <button type="button" className="atlas-banner-close" aria-label={t('알림 닫기')} onClick={onDismissAccessNotice}><X size={14} aria-hidden="true" /></button>}
        </div>
      )}
      {atlas.error && <div className="atlas-message error" role="alert">{atlas.error}</div>}
      {atlas.scope.projectId && atlas.catalog && !atlas.project && <div className="atlas-message error" role="alert">{t('이 프로젝트는 현재 카탈로그에 없거나 접근 권한이 없습니다. 다른 범위를 선택하세요.')}</div>}
      {atlas.project && atlas.scope.blockId && !atlas.block && <div className="atlas-message error" role="alert">{t('선택한 블록이 이 프로젝트 범위에 없습니다.')}</div>}
      {atlas.block && atlas.scope.versionId && !atlas.version && <div className="atlas-message error" role="alert">{t('선택한 버전이 이 블록 범위에 없습니다.')}</div>}
      <div id="atlas-content" className="atlas-content" tabIndex={-1}>{children}</div>
    </div>
  </div>
}
