import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useDashboardAuth } from '@/features/auth/useDashboardAuth'
import { appPathname, appUrl } from '@/lib/appUrl'
import { copyTextToClipboard } from '@/lib/clipboard'
import { hasUnsavedWork } from '@/lib/unsavedWork'
import { useAtlas } from './atlasContext'
import i18n from '@/lib/i18n'

export type ShareDashboardPage =
  | 'home'
  | 'versions'
  | 'review'
  | 'admin'
  | 'workbench'
  | 'area-power'
  | 'timing'
  | 'floorplan'

export interface ShareSnapshotInput {
  title?: string
  projectId?: string | null
  blockId?: string | null
  versionId?: string | null
  href?: string
  state?: Record<string, unknown>
  hasUnsavedWork?: boolean
}

export type ShareCollector = () => ShareSnapshotInput | Promise<ShareSnapshotInput>

export interface ResolvedShareLink {
  accessible: true
  id: string
  page: ShareDashboardPage
  project_id: string | null
  block_id: string | null
  version_id: string | null
  href: string
  title: string
  state: Record<string, unknown>
  created_by?: { user_id?: string; reviewer?: string }
  created_at?: string
}

export interface ShareAccessDenied {
  accessible: false
  code: 'PROJECT_ACCESS_REQUIRED' | 'BUSINESS_ACCESS_REQUIRED' | 'ADMIN_REQUIRED'
  project_id?: string
  project_name?: string
  page?: string
}

type ShareResolveResponse = ResolvedShareLink | ShareAccessDenied

export interface ShareBanner {
  tone: 'info' | 'error'
  message: string
  deniedProjectId?: string
}

export interface CopyShareResult {
  ok: boolean
  url?: string
  shareId?: string
  copied?: boolean
  hasUnsaved?: boolean
  error?: string
}

export interface ShareLinkContextValue {
  registerCollector: (page: ShareDashboardPage, collector: ShareCollector) => () => void
  copyShareLink: (override?: Partial<ShareSnapshotInput>) => Promise<CopyShareResult>
  copying: boolean
  justCopied: boolean
  resolvingShare: boolean
  shareBanner: ShareBanner | null
  setShareBanner: (banner: ShareBanner | null) => void
  dismissShareBanner: () => void
  toastMessage: { tone: 'success' | 'error'; message: string } | null
  dismissToast: () => void
  pendingShare: ResolvedShareLink | null
  peekPendingShare: (page: ShareDashboardPage) => ResolvedShareLink | null
  consumePendingShare: (page: ShareDashboardPage) => ResolvedShareLink | null
  clearPendingShare: (shareId?: string) => void
}

const VALID_PAGES = new Set<ShareDashboardPage>([
  'home',
  'versions',
  'review',
  'admin',
  'workbench',
  'area-power',
  'timing',
  'floorplan',
])

const ShareLinkContext = createContext<ShareLinkContextValue | null>(null)

export function useShareLink(): ShareLinkContextValue | null {
  return useContext(ShareLinkContext)
}

function normalizeCurrentHref(routeSearch: string): { page: ShareDashboardPage; href: string } {
  const sp = new URLSearchParams(routeSearch)
  sp.delete('share')
  const rawPage = sp.get('page')
  const page: ShareDashboardPage = rawPage && VALID_PAGES.has(rawPage as ShareDashboardPage)
    ? (rawPage as ShareDashboardPage)
    : 'home'
  if (page === 'home') sp.delete('page')
  else sp.set('page', page)
  if (page === 'area-power') sp.delete('view')
  const qs = sp.toString()
  return { page, href: qs ? `/?${qs}` : '/' }
}

function sanitizeHrefForPayload(rawHref: string, page: ShareDashboardPage): string {
  try {
    const url = new URL(appUrl(rawHref), location.origin)
    if (url.origin !== location.origin || appPathname(url.pathname) !== '/') {
      return page === 'home' ? '/' : `/?page=${page}`
    }
    url.searchParams.delete('share')
    url.searchParams.delete('demo')
    url.searchParams.delete('flow')
    url.searchParams.delete('dataset')
    if (page === 'home') url.searchParams.delete('page')
    else url.searchParams.set('page', page)
    if (page === 'area-power') url.searchParams.delete('view')
    const qs = url.searchParams.toString()
    return qs ? `/?${qs}` : '/'
  } catch {
    return page === 'home' ? '/' : `/?page=${page}`
  }
}

export function ShareLinkProvider({
  replaceNavigate,
  children,
}: {
  replaceNavigate: (href: string, sourceUser?: string, reset?: boolean) => Promise<void>
  children: ReactNode
}) {
  const auth = useDashboardAuth(true)
  const atlas = useAtlas()!
  const collectorsRef = useRef<Map<ShareDashboardPage, ShareCollector>>(new Map())
  const pendingShareRef = useRef<ResolvedShareLink | null>(null)
  const [pendingShare, setPendingShare] = useState<ResolvedShareLink | null>(null)
  const [copying, setCopying] = useState(false)
  const [justCopied, setJustCopied] = useState(false)
  const [resolvingShare, setResolvingShare] = useState(false)
  const [shareBanner, setShareBanner] = useState<ShareBanner | null>(null)
  const [toastMessage, setToastMessage] = useState<{ tone: 'success' | 'error'; message: string } | null>(null)
  const copiedTimerRef = useRef<number | null>(null)
  const resolvedTokenRef = useRef<string>('')

  const setPending = useCallback((next: ResolvedShareLink | null) => {
    pendingShareRef.current = next
    setPendingShare(next)
  }, [])

  const registerCollector = useCallback((page: ShareDashboardPage, collector: ShareCollector) => {
    collectorsRef.current.set(page, collector)
    return () => {
      if (collectorsRef.current.get(page) === collector) {
        collectorsRef.current.delete(page)
      }
    }
  }, [])

  const peekPendingShare = useCallback((page: ShareDashboardPage): ResolvedShareLink | null => {
    const cur = pendingShareRef.current
    return cur && cur.page === page ? cur : null
  }, [])

  const consumePendingShare = useCallback((page: ShareDashboardPage): ResolvedShareLink | null => {
    const cur = pendingShareRef.current
    if (!cur || cur.page !== page) return null
    setPending(null)
    return cur
  }, [setPending])

  const clearPendingShare = useCallback((shareId?: string) => {
    if (shareId && pendingShareRef.current?.id !== shareId) return
    setPending(null)
  }, [setPending])

  const dismissShareBanner = useCallback(() => setShareBanner(null), [])
  const dismissToast = useCallback(() => setToastMessage(null), [])

  useEffect(() => () => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
  }, [])

  const sessionReady = Boolean(
    auth.session && (auth.session.auth_method === 'local_token' || auth.session.authorization_ready === true),
  )

  // Clear pending share if user switches or signs out.
  const sessionKey = sessionReady ? `${auth.session?.auth_method}:${auth.session?.user_id}` : ''
  useEffect(() => {
    if (!sessionKey) {
      setPending(null)
      resolvedTokenRef.current = ''
    }
  }, [sessionKey, setPending])

  // Resolve incoming `/?share=<token>` once authentication is ready.
  const shareToken = useMemo(() => {
    const raw = new URLSearchParams(atlas.routeSearch).get('share') || ''
    return raw.trim()
  }, [atlas.routeSearch])

  useEffect(() => {
    if (!sessionReady || !shareToken) return
    if (resolvedTokenRef.current === `${sessionKey}:${shareToken}`) return
    resolvedTokenRef.current = `${sessionKey}:${shareToken}`

    const controller = new AbortController()
    setResolvingShare(true)
    setShareBanner(null)

    void auth.request<ShareResolveResponse>(
      `/api/atlas/share-links/${encodeURIComponent(shareToken)}`,
      undefined,
      false,
      controller.signal,
    ).then(async res => {
      if (controller.signal.aborted) return
      if (!res.accessible) {
        setPending(null)
        if (res.code === 'PROJECT_ACCESS_REQUIRED') {
          setShareBanner({
            tone: 'error',
            message: i18n.t("공유된 화면을 보려면 '{{projectName}}' 프로젝트 접근 권한이 필요합니다. 아래에서 권한을 신청해 주세요.", {
              projectName: res.project_name || res.project_id || '',
            }),
            deniedProjectId: res.project_id,
          })
        } else if (res.code === 'ADMIN_REQUIRED') {
          setShareBanner({
            tone: 'error',
            message: i18n.t('공유된 화면은 관리자 전용 메뉴입니다.'),
          })
        } else {
          setShareBanner({
            tone: 'error',
            message: i18n.t('공유된 화면을 보려면 프로젝트 접근 권한이 필요합니다. 아래에서 권한을 신청해 주세요.'),
          })
        }
        await replaceNavigate('/', auth.session?.user_id, false).catch(() => undefined)
        return
      }

      setPending(res)
      const targetHref = sanitizeHrefForPayload(res.href, res.page)
      await replaceNavigate(targetHref, auth.session?.user_id, false)
      const reviewer = res.created_by?.reviewer?.trim()
      setToastMessage({
        tone: 'success',
        message: reviewer
          ? i18n.t('{{reviewer}} 님이 공유한 화면을 불러왔습니다.', { reviewer })
          : i18n.t('공유된 화면을 불러왔습니다.'),
      })
    }).catch(async cause => {
      if (controller.signal.aborted || (cause instanceof DOMException && cause.name === 'AbortError')) return
      setPending(null)
      setShareBanner({
        tone: 'error',
        message: i18n.t('공유 링크를 찾을 수 없거나 열람 권한이 없습니다.'),
      })
      await replaceNavigate('/', auth.session?.user_id, false).catch(() => undefined)
    }).finally(() => {
      if (!controller.signal.aborted) setResolvingShare(false)
    })

    return () => controller.abort()
  }, [sessionReady, sessionKey, shareToken, auth.request, auth.session?.user_id, replaceNavigate, setPending])

  const copyShareLink = useCallback(async (override?: Partial<ShareSnapshotInput>): Promise<CopyShareResult> => {
    if (!sessionReady) {
      return { ok: false, error: i18n.t('로그인 후 공유 링크를 만들 수 있습니다.') }
    }
    setCopying(true)
    try {
      const { page, href: fallbackHref } = normalizeCurrentHref(atlas.routeSearch)
      const collector = collectorsRef.current.get(page)
      const collected = collector ? await collector() : {}
      const merged: ShareSnapshotInput = {
        ...collected,
        ...override,
        state: override?.state ?? collected.state ?? {},
      }

      // Resolve catalog-verified project/block/version IDs so server RBAC scope checks always match.
      const projects = atlas.catalog?.projects || []
      const rawProjectId = merged.projectId !== undefined ? merged.projectId : (atlas.scope.projectId || null)
      const catProject = rawProjectId ? projects.find(p => p.id === rawProjectId) : undefined
      const projectId = catProject?.id ?? null

      const rawBlockId = merged.blockId !== undefined ? merged.blockId : (atlas.scope.blockId || null)
      const catBlock = catProject && rawBlockId
        ? catProject.blocks.find(b => b.id === rawBlockId || b.area_id === rawBlockId)
        : undefined
      const blockId = catBlock?.id ?? null

      const rawVersionId = merged.versionId !== undefined ? merged.versionId : (atlas.scope.versionId || null)
      const catVersion = catBlock && rawVersionId
        ? catBlock.versions.find(v => v.id === rawVersionId || v.area_id === rawVersionId)
        : undefined
      const versionId = catVersion?.id ?? null

      const canonicalHref = sanitizeHrefForPayload(merged.href || fallbackHref, page)
      const title = (merged.title || document.title || 'Design Atlas').trim().slice(0, 160)

      const created = await auth.request<{ id: string; page: ShareDashboardPage; href: string; created_at: string }>(
        '/api/atlas/share-links',
        {
          page,
          href: canonicalHref,
          project_id: projectId,
          block_id: blockId,
          version_id: versionId,
          title,
          state: merged.state || {},
        },
      )

      const shareUrl = new URL(appUrl(`/?share=${encodeURIComponent(created.id)}`), location.origin).toString()
      const copied = await copyTextToClipboard(shareUrl)
      const unsaved = Boolean(merged.hasUnsavedWork || hasUnsavedWork())

      if (copied) {
        setJustCopied(true)
        if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = window.setTimeout(() => {
          setJustCopied(false)
          copiedTimerRef.current = null
        }, 2200)
        setToastMessage({
          tone: 'success',
          message: unsaved
            ? i18n.t('공유 링크를 복사했습니다. 저장하지 않은 편집 내용은 포함되지 않습니다.')
            : i18n.t('현재 화면 공유 링크를 복사했습니다.'),
        })
      } else {
        setShareBanner({
          tone: 'info',
          message: i18n.t('클립보드 자동 복사가 차단되어 링크를 표시합니다: {{url}}', { url: shareUrl }),
        })
      }
      return { ok: true, url: shareUrl, shareId: created.id, copied, hasUnsaved: unsaved }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : i18n.t('공유 링크를 생성하지 못했습니다.')
      setToastMessage({ tone: 'error', message: msg })
      return { ok: false, error: msg }
    } finally {
      setCopying(false)
    }
  }, [sessionReady, atlas.routeSearch, atlas.catalog?.projects, atlas.scope.projectId, atlas.scope.blockId, atlas.scope.versionId, auth.request])

  const value = useMemo<ShareLinkContextValue>(() => ({
    registerCollector,
    copyShareLink,
    copying,
    justCopied,
    resolvingShare,
    shareBanner,
    setShareBanner,
    dismissShareBanner,
    toastMessage,
    dismissToast,
    pendingShare,
    peekPendingShare,
    consumePendingShare,
    clearPendingShare,
  }), [
    registerCollector,
    copyShareLink,
    copying,
    justCopied,
    resolvingShare,
    shareBanner,
    dismissShareBanner,
    toastMessage,
    dismissToast,
    pendingShare,
    peekPendingShare,
    consumePendingShare,
    clearPendingShare,
  ])

  return <ShareLinkContext value={value}>{children}</ShareLinkContext>
}
