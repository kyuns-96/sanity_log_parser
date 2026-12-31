import { Activity, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import type { Session } from '@/lib/types'
import type { WorkspaceSession } from '@/features/workspace/workspaceApi'
import { DashboardAuthContext, DashboardRequestError, useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { appPathname, appUrl } from '@/lib/appUrl'
import { DashboardNavigationContext, DashboardSidebarContext } from '@/lib/dashboardMode'
import type { DashboardNavigate } from '@/lib/dashboardMode'
import { AtlasProvider } from './atlasContext'
import AtlasShell from './AtlasShell'
import AtlasHome from './AtlasHome'
import { ShareLinkProvider } from './shareLinkContext'
import SurfaceErrorBoundary from './SurfaceErrorBoundary'
import { prefetchDashboardPage, routeLoaders } from './routePrefetch'
import { clearAllWorkbenchCaches, prefetchWorkspaceEntry } from '@/features/workspace/workbenchCache'
import { Toast } from '@/components/ui/toast'
import { clearUnsavedWork, confirmUnsavedWork, unsavedWorkOutside } from '@/lib/unsavedWork'
import { clearPostLoginReturn, consumePostLoginReturn, isBareDashboardLanding, resetExplicitLogoutFlag } from '@/lib/postLoginReturn'
import UnsavedChangesDialog from './UnsavedChangesDialog'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

const Workspace = lazy(routeLoaders.workbench)
const AreaPower = lazy(routeLoaders['area-power'])
const VersionInventoryPage = lazy(routeLoaders.versions)
const FloorplanReviewPage = lazy(routeLoaders.floorplan)
const TimingPage = lazy(routeLoaders.timing)
const AtlasRouteSurface = lazy(routeLoaders.review)

type DashboardPage = 'home' | 'versions' | 'review' | 'admin' | 'workbench' | 'area-power' | 'timing' | 'floorplan'
type Destination = { page: DashboardPage; href: string }
type ScrollPositions = RefObject<Map<DashboardPage, { x: number; y: number }>>
type NavigationState = { route: Destination; visited: DashboardPage[]; epoch: number; initialWorkspace?: WorkspaceSession }
const pages: Record<DashboardPage, true> = { home: true, versions: true, review: true, admin: true, workbench: true, 'area-power': true, timing: true, floorplan: true }

function destination(href: string): Destination {
  const url = new URL(appUrl(href), location.origin)
  const rawRequested = url.searchParams.get('page')
  const requested = (rawRequested === 'welcome' ? 'home' : rawRequested) as DashboardPage
  const page = Object.hasOwn(pages, requested) ? requested : 'home'
  if (url.origin !== location.origin || appPathname(url.pathname) !== '/'
    || ['demo', 'flow', 'dataset'].some(key => url.searchParams.has(key))) throw new Error(i18n.t('이동할 화면을 확인해 주세요.'))
  if (rawRequested === 'welcome') url.searchParams.delete('page')
  if (page === 'area-power') url.searchParams.delete('view')
  return { page, href: url.pathname + url.search }
}

/** Activity retains drafts/DOM, but disconnects effects and focusable content while hidden. */
function DashboardSurface({ page, positions, children }: { page: DashboardPage; positions: ScrollPositions; children: ReactNode }) {
  const surface = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const root = surface.current!
    const scroll = positions.current.get(page) ?? { x: 0, y: 0 }
    window.scrollTo({ left: scroll.x, top: scroll.y, behavior: 'instant' })
    // Keep keyboard focus in the visible screen, including a first visit whose
    // authenticated contents arrive after this boundary becomes visible.
    const focus = () => {
      const target = root.querySelector<HTMLElement>('main')
      if (!root.querySelector('aside') || !target || !target.getClientRects().length) return false
      target.setAttribute('tabindex', '-1')
      target.focus({ preventScroll: true })
      return true
    }
    const observer = new MutationObserver(() => { if (focus()) observer.disconnect() })
    if (!focus()) observer.observe(root, { childList: true, subtree: true })
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
    const animations = reduced ? [] : Array.from(root.querySelectorAll('main, aside nav')).map(element =>
      element.animate([{ opacity: .65, transform: `translateX(${page === 'admin' ? 8 : -8}px)` }, { opacity: 1, transform: 'translateX(0)' }], { duration: 180, easing: 'ease-out' }))
    return () => {
      observer.disconnect()
      animations.forEach(animation => animation.cancel())
    }
  }, [page, positions])
  return <div ref={surface} className="dashboard-surface" data-dashboard-page={page}>{children}</div>
}

export default function DashboardNavigation() {
  const { t } = useTranslation()
  const auth = useDashboardAuth(true)
  const [state, setState] = useState<NavigationState>(() => {
    // The explicit entry fixes the transport for this document; navigation cannot switch it.
    const initial = new URL(location.href)
    for (const key of ['demo', 'flow', 'dataset']) initial.searchParams.delete(key)
    const route = destination(initial.href)
    prefetchDashboardPage(route.page)
    return { route, visited: [route.page], epoch: 0 }
  })
  const current = useRef(state.route)
  const workbenchSearch = useRef(state.route.page === 'workbench' ? new URL(state.route.href, location.origin).search : '')
  const verified = useRef<string | null>(null)
  const verifiedWorkspace = useRef<WorkspaceSession | null>(null)
  const pending = useRef<AbortController | null>(null)
  const positions = useRef(new Map<DashboardPage, { x: number; y: number }>())
  const [error, setError] = useState('')
  const [navigatingPage, setNavigatingPage] = useState<DashboardPage | null>(null)
  const sidebar = useState(false)

  const change = useCallback(async (href: string, sourceUser?: string, historyMode: 'push' | 'pop' = 'push', reset = false) => {
    let next = destination(href)
    if (!reset && next.page === 'floorplan') {
      const params = new URL(next.href, location.origin).searchParams
      const replaced = unsavedWorkOutside(params.get('project') || '', params.get('block') || '')
      if (replaced.length && !(await confirmUnsavedWork(replaced))) {
        // The browser has already moved for back and forward; put the open screen's address back.
        if (historyMode === 'pop') history.pushState(null, '', current.current.href)
        return
      }
    }
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const switchingPage = !reset && next.page !== current.current.page
    if (switchingPage) setNavigatingPage(next.page)
    try {
      let discard = reset
      let initialWorkspace: WorkspaceSession | undefined
      if (switchingPage) {
        // Warm target route JS chunk in parallel with live session validation.
        prefetchDashboardPage(next.page)
        const ssoBusinessReady = auth.session?.auth_method === 'sso'
          && auth.session.authorization_ready === true
          && auth.session.can_read_business === true
        const hasVerifiedWorkspace = next.page === 'workbench'
          && ssoBusinessReady
          && verifiedWorkspace.current !== null
          && verifiedWorkspace.current.user.id === auth.session?.user_id
        if (next.page === 'workbench' && ssoBusinessReady && !hasVerifiedWorkspace) {
          // Warm /overview (and /versions when block is in URL) while /api/session validates.
          prefetchWorkspaceEntry(next.href)
        }
        // If entering Sanity workbench for the first time in this verified SSO session, fetch
        // /api/workbench/session in parallel with /api/session (still gated strictly on fresh /api/session).
        const speculativeWorkbench = next.page === 'workbench'
          && ssoBusinessReady
          && !hasVerifiedWorkspace
          ? auth.request<WorkspaceSession>('/api/workbench/session', undefined, false, controller.signal)
            .then(value => ({ ok: true as const, value }), cause => ({ ok: false as const, cause }))
          : null
        // Crossing tasks never grants permissions, even when restoring retained drafts.
        let session: Session | null = null
        try { session = await auth.refreshSession(controller.signal) }
        catch (cause) {
          if (!(cause instanceof DashboardRequestError) || cause.status !== 401 && cause.status !== 403) throw cause
          next = destination('/'); discard = true; verified.current = null; verifiedWorkspace.current = null; clearAllWorkbenchCaches()
        }
        if (session) {
          if (session.auth_method !== auth.config?.mode) throw new Error(i18n.t('현재 로그인 방식을 다시 확인해 주세요.'))
          const ready = session.auth_method === 'sso' && session.authorization_ready === true
          const local = session.auth_method === 'local_token'
          const signature = JSON.stringify([session.user_id, session.auth_method, session.is_admin === true, session.can_read_business === true, ready])
          discard = (!!sourceUser && sourceUser !== session.user_id) || (verified.current !== null && verified.current !== signature)
          verified.current = signature
          if (discard) { verifiedWorkspace.current = null; clearAllWorkbenchCaches() }
          const businessPages = ['versions', 'review', 'workbench', 'area-power', 'timing', 'floorplan']
          if ((!ready && !local) || next.page === 'admin' && (!ready || session.is_admin !== true)
            || businessPages.includes(next.page) && !local && (!ready || session.can_read_business !== true)) {
            next = destination('/'); discard = true
          }
          if (current.current.page === 'admin' && session.is_admin !== true) discard = true
          if (ready && businessPages.includes(current.current.page) && session.can_read_business !== true) discard = true
          if (next.page === 'workbench' && ready) {
            if (!discard && verifiedWorkspace.current && verifiedWorkspace.current.user.id === session.user_id) {
              initialWorkspace = verifiedWorkspace.current
            } else {
              let value: WorkspaceSession
              if (speculativeWorkbench) {
                const outcome = await speculativeWorkbench
                if (!outcome.ok) throw outcome.cause
                value = outcome.value
              } else {
                value = await auth.request<WorkspaceSession>('/api/workbench/session', undefined, false, controller.signal)
              }
              if (value.environment !== 'PRODUCTION_SSO' || value.user.id !== session.user_id) throw new Error(i18n.t('현재 계정을 다시 확인해 주세요.'))
              verifiedWorkspace.current = value
              initialWorkspace = value
            }
          }
        }
      }
      controller.signal.throwIfAborted()
      positions.current.set(current.current.page, { x: window.scrollX, y: window.scrollY })
      if (discard) { verifiedWorkspace.current = null; clearAllWorkbenchCaches(); clearUnsavedWork(); positions.current.clear() }
      if (historyMode === 'push') history.pushState(null, '', next.href)
      else if (next.href !== location.pathname + location.search) history.replaceState(null, '', next.href)
      if (next.page === 'workbench') workbenchSearch.current = new URL(next.href, location.origin).search
      current.current = next
      setError('')
      setState(previous => ({ route: next, visited: discard ? [next.page] : Array.from(new Set([...previous.visited, next.page])), epoch: previous.epoch + (discard ? 1 : 0), initialWorkspace: initialWorkspace ?? (discard ? undefined : previous.initialWorkspace) }))
      document.title = `${next.page === 'home' ? i18n.t('홈 · 프로젝트') : next.page === 'versions' ? i18n.t('버전 · 자료 현황') : next.page === 'area-power' ? i18n.t('Area · Power 비교') : next.page === 'timing' ? i18n.t('Timing · STA 분석') : next.page === 'floorplan' ? i18n.t('Floorplan 리뷰') : next.page === 'admin' ? i18n.t('서비스 · 권한 관리') : next.page === 'workbench' ? i18n.t('Sanity 검토') : i18n.t('Sanity 수신 대장')} | Design Atlas`
    } catch (cause) {
      if (!controller.signal.aborted) throw cause
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setNavigatingPage(null)
      }
    }
  }, [auth.request, auth.refreshSession, auth.config, auth.session])
  const navigate = useCallback<DashboardNavigate>((href, sourceUser, reset) => change(href, sourceUser, 'push', reset), [change])
  const replaceNavigate = useCallback<DashboardNavigate>((href, sourceUser, reset) => change(href, sourceUser, 'pop', reset), [change])
  const replaceRoute = useCallback((href: string) => {
    const next = destination(href)
    if (next.page !== current.current.page) throw new Error(i18n.t('현재 화면의 주소만 갱신할 수 있습니다.'))
    if (next.href === current.current.href) return
    history.replaceState(null, '', next.href)
    if (next.page === 'workbench') workbenchSearch.current = new URL(next.href, location.origin).search
    current.current = next
    setState(previous => ({ ...previous, route: next }))
  }, [])

  // Restore deep-link or share URL saved before an SSO login redirect.
  const restoredForSessionRef = useRef('')
  const [accessNotice, setAccessNotice] = useState('')
  useEffect(() => {
    const session = auth.session
    const ready = Boolean(session && (session.auth_method === 'local_token' || session.authorization_ready === true))
    if (!ready || !session) return
    resetExplicitLogoutFlag()
    const key = `${session.auth_method}:${session.user_id}`
    if (restoredForSessionRef.current === key) return
    restoredForSessionRef.current = key
    if (isBareDashboardLanding(current.current.href)) {
      const savedHref = consumePostLoginReturn()
      if (savedHref) {
        void change(savedHref, session.user_id, 'pop', false).catch(() => undefined)
      }
    } else {
      clearPostLoginReturn(false)
    }
  }, [auth.session, change])

  useEffect(() => {
    const session = auth.session
    if (!session || session.auth_method !== 'sso' || session.authorization_ready !== true) return
    if (session.can_read_business === true) return
    const businessPages = ['versions', 'review', 'workbench', 'area-power', 'timing', 'floorplan']
    if (businessPages.includes(state.route.page)) {
      setAccessNotice(i18n.t('공유된 화면을 보려면 프로젝트 접근 권한이 필요합니다. 아래에서 권한을 신청해 주세요.'))
      void change('/', session.user_id, 'pop', true).catch(() => undefined)
    }
  }, [auth.session, change, state.route.page])

  useEffect(() => {
    const initialPage = new URL(location.href).searchParams.get('page')
    if (initialPage === 'area-power' || initialPage === 'welcome') {
      const canonical = destination(location.href)
      history.replaceState(null, '', canonical.href)
    }
    const restoration = history.scrollRestoration
    history.scrollRestoration = 'manual'
    const pop = () => { void change(location.href, undefined, 'pop').catch(error => {
      if (error instanceof DOMException && error.name === 'AbortError') return
      history.replaceState(null, '', current.current.href)
      setError(error instanceof Error ? error.message : i18n.t('화면을 열지 못했습니다. 다시 시도해 주세요.'))
    }) }
    window.addEventListener('popstate', pop)
    return () => { window.removeEventListener('popstate', pop); history.scrollRestoration = restoration }
  }, [change])

  // Abort only on unmount: refreshSession() replaces auth.session mid-navigation, which recreates `change`
  // and re-runs the effect above. Aborting there silently dropped the navigation still awaiting its response.
  useEffect(() => () => pending.current?.abort(), [])

  return <DashboardAuthContext value={auth}><DashboardNavigationContext value={navigate}><DashboardSidebarContext value={sidebar}>
    <AtlasProvider routeSearch={new URL(state.route.href, location.origin).search} replaceRoute={replaceRoute}><ShareLinkProvider replaceNavigate={replaceNavigate}><AtlasShell navigatingPage={navigatingPage} accessNotice={accessNotice} onDismissAccessNotice={() => setAccessNotice('')}>
      {state.visited.map(page => <Activity key={`${state.epoch}:${page}`} mode={state.route.page === page ? 'visible' : 'hidden'}>
        <DashboardSurface page={page} positions={positions}><SurfaceErrorBoundary><Suspense fallback={<main className="atlas-home" role="status"><p>{t('화면을 불러오고 있습니다…')}</p></main>}>{page === 'home' ? <AtlasHome /> : page === 'versions' ? <VersionInventoryPage /> : page === 'workbench' ? auth.session?.auth_method === 'local_token' ? <main className="atlas-home"><h1>{t('회사 SSO 전용 Sanity 검토')}</h1><p>{t('현재는 실제 로컬 모드입니다. 회사 계정·권한이 필요한 Sanity 검토 워크스페이스를 사용할 수 없습니다. 실제 수신 보고서는 Sanity 수신 대장에서 확인하세요.')}</p><button className="atlas-button" onClick={() => { const url = new URL(location.href); url.searchParams.set('page', 'review'); void navigate(url.pathname + url.search).catch(cause => setError(String(cause))) }}>{t('Sanity 수신 대장 열기')}</button></main> : <Workspace routeSearch={workbenchSearch.current} initialSession={state.initialWorkspace} /> : page === 'area-power' ? <AreaPower /> : page === 'timing' ? <TimingPage /> : page === 'floorplan' ? <FloorplanReviewPage /> : <AtlasRouteSurface page={page} />}</Suspense></SurfaceErrorBoundary></DashboardSurface>
      </Activity>)}
    </AtlasShell></ShareLinkProvider></AtlasProvider>
    <Toast tone="error" message={error} onDismiss={() => setError('')} />
    <UnsavedChangesDialog />
  </DashboardSidebarContext></DashboardNavigationContext></DashboardAuthContext>
}
