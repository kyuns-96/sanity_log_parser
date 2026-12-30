import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { AuthConfig, Session } from '@/lib/types'
import { appUrl } from '@/lib/appUrl'
import { formatDashboardErrorMessage } from '@/lib/apiErrors'
import { fetchJson, parseApiResponse, type FetchPriorityHint, type ResponseFormat } from '@/lib/fetchJson'
import { clearSliceCache, setSliceCacheUser } from '@/features/floorplan/sliceCacheIdb'
import { clearAllWorkbenchCaches } from '@/features/workspace/workbenchCache'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'

const AUTH_MODE_HINT_KEY = 'atlas-auth-mode-hint'
const BOOT_AUTH_TIMEOUT_MS = 15_000

function readAuthModeHint(): string {
  try {
    return sessionStorage.getItem(AUTH_MODE_HINT_KEY) || ''
  } catch {
    return ''
  }
}

function writeAuthModeHint(mode: string): void {
  try {
    sessionStorage.setItem(AUTH_MODE_HINT_KEY, mode)
  } catch {
    // Storage can be disabled.
  }
}

export class DashboardRequestError extends Error {
  constructor(public code: string, public status: number) {
    super(formatDashboardErrorMessage(code))
  }
}

const createDashboardError = (code: string, status: number) => new DashboardRequestError(code, status)

async function result<T>(response: Response, plain: ResponseFormat = false): Promise<T> {
  return parseApiResponse<T, DashboardRequestError>(response, { plain, createError: createDashboardError })
}

export function validAuthConfig(value: AuthConfig): boolean {
  return !!value && (value.mode === 'local_token' || value.mode === 'sso')
    && (value.login_url === null || value.login_url === '/auth/login')
    && (value.logout_url === null ? value.logout_method === null : value.logout_url === '/auth/logout' && value.logout_method === 'POST')
    && (value.mode !== 'local_token' || value.login_url === null && value.logout_url === null)
}

const message = (error: unknown) => error instanceof DashboardRequestError ? error.message : i18n.t('서버에 연결할 수 없습니다. 연결 상태를 확인하고 다시 시도해 주세요.')

/** Browser credentials stay in cookies or tab memory; the server selects one mode. */
export type DashboardAuthSnapshot = { config: AuthConfig; session: Session }
function useDashboardAuthState(enabled: boolean, initial?: DashboardAuthSnapshot) {
  const { t } = useTranslation()
  const [config, setConfig] = useState<AuthConfig | null>(() => initial && validAuthConfig(initial.config) && initial.session.auth_method === initial.config.mode ? initial.config : null)
  const [session, setSession] = useState<Session | null>(() => config ? initial?.session ?? null : null)
  const [token, setToken] = useState('')
  const [checking, setChecking] = useState(enabled && !session)
  const [signingOut, setSigningOut] = useState(false)
  const [error, setError] = useState('')
  const [accountProblem, setAccountProblem] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const [businessDenied, setBusinessDenied] = useState(0)
  const pending = useRef(new Set<AbortController>())
  const generation = useRef(0)
  const bootSessionHandledForConfig = useRef<AuthConfig | null>(null)

  const abortRequests = useCallback(() => {
    generation.current++
    for (const controller of pending.current) controller.abort()
    pending.current.clear()
  }, [])

  useEffect(() => {
    setSliceCacheUser(session?.user_id ?? null)
    clearAllWorkbenchCaches()
  }, [session?.user_id])

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let timedOut = false
    const bootTimer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, BOOT_AUTH_TIMEOUT_MS)
    pending.current.add(controller)
    setChecking(true); setError('')

    const fetchOpts: RequestInit = { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal }
    const configPromise = fetch(appUrl('/api/auth-config'), fetchOpts).then(response => result<AuthConfig>(response))
    // Speculatively fetch /api/session in parallel with /api/auth-config on repeat SSO loads/redirects
    // (only after a validated SSO auth-config has been observed in this tab, preserving fail-closed first-boot checks).
    const speculativeSession = readAuthModeHint() === 'sso'
      ? fetch(appUrl('/api/session'), fetchOpts)
        .then(response => result<Session>(response))
        .then(
          value => ({ ok: true as const, value }),
          err => ({ ok: false as const, err }),
        )
      : null

    void (async () => {
      try {
        const cfg = await configPromise
        if (controller.signal.aborted && !timedOut) return
        if (!validAuthConfig(cfg)) {
          writeAuthModeHint('')
          throw new DashboardRequestError('AUTH_CONFIG', 503)
        }
        writeAuthModeHint(cfg.mode)
        if (cfg.mode === 'sso' && speculativeSession) {
          bootSessionHandledForConfig.current = cfg
          setConfig(cfg)
          const sessOutcome = await speculativeSession
          if (controller.signal.aborted && !timedOut) return
          if (sessOutcome.ok) {
            if (sessOutcome.value.auth_method !== cfg.mode) throw new DashboardRequestError('AUTH_INVALID_RESULT', 503)
            setSession(sessOutcome.value); setError(''); setAccountProblem(false)
          } else {
            const err = sessOutcome.err
            if (!timedOut && err instanceof DOMException && err.name === 'AbortError') return
            setSession(null); setToken('')
            setAccountProblem(err instanceof DashboardRequestError && (err.code === 'ACCOUNT_NOT_LINKED' || err.code === 'ACCOUNT_DISABLED'))
            setError(err instanceof DashboardRequestError && err.status === 401 ? '' : message(err))
          }
          setChecking(false)
        } else {
          setConfig(cfg)
        }
      } catch (err) {
        if (!controller.signal.aborted || timedOut) {
          setError(message(err))
          setChecking(false)
        }
      } finally {
        clearTimeout(bootTimer)
        pending.current.delete(controller)
      }
    })()

    return () => {
      clearTimeout(bootTimer)
      controller.abort()
    }
  }, [enabled, retryCount])

  useEffect(() => () => abortRequests(), [enabled, abortRequests])

  const request = useCallback(async <T,>(
    path: string,
    body?: Record<string, unknown> | string,
    plain: ResponseFormat = false,
    signal?: AbortSignal,
    priority?: FetchPriorityHint,
  ): Promise<T> => {
    if (!enabled || !config) throw new DashboardRequestError('AUTH_CONFIG', 503)
    if (config.mode === 'local_token' && !token) throw new DashboardRequestError('UNAUTHORIZED', 401)
    const controller = new AbortController()
    signal?.throwIfAborted()
    const cancel = () => controller.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    const version = generation.current
    pending.current.add(controller)
    try {
      const immutableArtifactGet = body === undefined
        && /^\/api\/(?:floorplan|timing)\/artifacts\/[^/]+\/(?:content|thumbnail)(?:\?|$)/.test(path)
      const value = await fetchJson<T, DashboardRequestError>(appUrl(path), {
        body,
        rawBody: typeof body === 'string',
        cache: immutableArtifactGet ? 'default' : 'no-store',
        ...(priority ? { priority } : {}),
        redirect: 'error',
        plain,
        signal: controller.signal,
        headers: {
          ...(config.mode === 'local_token' ? { Authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'X-Sanity-Request': '1' }),
        },
        createError: createDashboardError,
      })
      if (version !== generation.current || controller.signal.aborted) throw new DOMException('Request cancelled', 'AbortError')
      return value
    } catch (error) {
      if (version === generation.current && path !== '/api/session' && error instanceof DashboardRequestError &&
          (error.status === 401 || error.code === 'ACCOUNT_NOT_LINKED' || error.code === 'ACCOUNT_DISABLED')) {
        void clearSliceCache()
        clearAllWorkbenchCaches()
        abortRequests(); setSession(null); setToken(''); setError(error.message)
        setAccountProblem(error.code === 'ACCOUNT_NOT_LINKED' || error.code === 'ACCOUNT_DISABLED')
      } else if (version === generation.current && error instanceof DashboardRequestError &&
          (error.status === 403 || error.code === 'RESOURCE_NOT_FOUND') &&
          /^\/api\/(bundles(?:\/|\?|$)|evidence\/|receive(?:\?|$)|workbench\/)/.test(path)) {
        // A revoked scope must not be repopulated by another in-flight read.
        // Keep the verified identity, but invalidate responses already in flight.
        void clearSliceCache()
        clearAllWorkbenchCaches()
        abortRequests()
        setBusinessDenied(value => value + 1)
      } else if (version === generation.current && error instanceof DashboardRequestError &&
          (error.status === 403 || error.code === 'RESOURCE_NOT_FOUND') &&
          path.startsWith('/api/floorplan/')) {
        void clearSliceCache()
      }
      throw error
    } finally {
      signal?.removeEventListener('abort', cancel)
      pending.current.delete(controller)
    }
  }, [enabled, config, token, abortRequests])

  const refreshSession = useCallback(async (signal?: AbortSignal) => {
    try {
      const value = await request<Session>('/api/session', undefined, false, signal)
      if (!config || value.auth_method !== config.mode) throw new DashboardRequestError('AUTH_INVALID_RESULT', 503)
      setSession(value)
      return value
    } catch (error) {
      if (error instanceof DashboardRequestError && (error.status === 401 || error.code === 'ACCOUNT_NOT_LINKED' || error.code === 'ACCOUNT_DISABLED')) {
        void clearSliceCache()
        clearAllWorkbenchCaches()
        abortRequests(); setSession(null); setToken(''); setError(error.message)
        setAccountProblem(error.code === 'ACCOUNT_NOT_LINKED' || error.code === 'ACCOUNT_DISABLED')
      }
      throw error
    }
  }, [request, config, abortRequests])

  useEffect(() => {
    if (!enabled || !config) return
    if (bootSessionHandledForConfig.current === config) return
    if (config.mode === 'local_token' && !token) { setChecking(false); return }
    let active = true
    let timedOut = false
    const controller = new AbortController()
    const bootTimer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, BOOT_AUTH_TIMEOUT_MS)
    setChecking(true)
    request<Session>('/api/session', undefined, false, controller.signal).then(value => {
      if (!active) return
      if (value.auth_method !== config.mode) throw new DashboardRequestError('AUTH_INVALID_RESULT', 503)
      setSession(value); setError(''); setAccountProblem(false)
    }).catch(error => {
      if (!active || (!timedOut && error instanceof DOMException && error.name === 'AbortError')) return
      setSession(null); setToken('')
      setAccountProblem(error instanceof DashboardRequestError && (error.code === 'ACCOUNT_NOT_LINKED' || error.code === 'ACCOUNT_DISABLED'))
      setError(config.mode === 'sso' && error instanceof DashboardRequestError && error.status === 401 ? '' : message(error))
    }).finally(() => {
      clearTimeout(bootTimer)
      if (active) setChecking(false)
    })
    return () => {
      active = false
      clearTimeout(bootTimer)
      controller.abort()
    }
  }, [enabled, config, token, request])

  const loginWithToken = (value: string) => {
    if (config?.mode !== 'local_token') return
    abortRequests(); setSession(null); setError(''); setToken(value.trim())
  }

  const logout = async (): Promise<boolean> => {
    if (config?.mode === 'local_token') {
      void clearSliceCache()
      clearAllWorkbenchCaches()
      abortRequests(); setSession(null); setToken(''); setError(''); setAccountProblem(false)
      return true
    }
    if (config?.mode !== 'sso' || !config.logout_url || config.logout_method !== 'POST') {
      setError(t('SSO 로그아웃 경로가 연결되지 않았습니다. 운영 담당자에게 문의해 주세요.'))
      return false
    }
    void clearSliceCache()
    clearAllWorkbenchCaches()
    abortRequests(); setSigningOut(true); setError('')
    const controller = new AbortController()
    pending.current.add(controller)
    try {
      // Origin is supplied by the browser. The company router validates it
      const response = await fetch(appUrl(config.logout_url), { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal })
      const value = await result<{ status: string }>(response)
      if (controller.signal.aborted) return false
      if (value.status !== 'LOGGED_OUT') throw new DashboardRequestError('AUTH_INVALID_RESULT', 503)
      setSession(null); setToken(''); setAccountProblem(false)
      return true
    } catch (error) {
      if (!controller.signal.aborted) setError(t('서버 로그아웃에 실패했습니다. 현재 세션이 남아 있을 수 있습니다. 다시 시도해 주세요. {{error}}', { error: message(error) }))
      return false
    } finally {
      pending.current.delete(controller); setSigningOut(false)
    }
  }

  const retry = () => {
    void clearSliceCache()
    clearAllWorkbenchCaches()
    bootSessionHandledForConfig.current = null
    abortRequests(); setSession(null); setToken(''); setConfig(null); setError(''); setAccountProblem(false); setRetryCount(value => value + 1)
  }

  return { config, session, checking, signingOut, error, accountProblem, businessDenied, request, refreshSession, loginWithToken, logout, retry }
}

export interface DashboardAuth {
  config: AuthConfig | null
  session: Session | null
  checking: boolean
  signingOut: boolean
  error: string
  accountProblem: boolean
  businessDenied: number
  request: <T>(path: string, body?: Record<string, unknown> | string, plain?: ResponseFormat, signal?: AbortSignal) => Promise<T>
  refreshSession: (signal?: AbortSignal) => Promise<Session>
  loginWithToken: (value: string) => void
  logout: () => Promise<boolean>
  retry: () => void
}
export const DashboardAuthContext = createContext<DashboardAuth | null>(null)

/** The router owns one identity; standalone screens keep their own auth boundary. */
export function useDashboardAuth(enabled: boolean, initial?: DashboardAuthSnapshot): DashboardAuth {
  const shared = useContext(DashboardAuthContext)
  const local = useDashboardAuthState(enabled && !shared, initial)
  return shared ?? local
}
