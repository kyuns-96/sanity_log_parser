import { appPathname, appUrl } from './appUrl'

const STORAGE_KEY = 'atlas-post-login-return-v1'
const RETURN_TTL_MS = 30 * 60 * 1000
const FORBIDDEN_KEYS = ['demo', 'flow', 'dataset'] as const
const ALLOWED_PAGES = new Set([
  'home',
  'versions',
  'review',
  'admin',
  'workbench',
  'area-power',
  'timing',
  'floorplan',
])

let explicitLogout = false

interface StoredReturn {
  href: string
  savedAt: number
}

/** Validate and normalize a same-origin root dashboard href; returns null for bare '/' or unsafe targets. */
export function normalizePostLoginHref(rawHref: string): string | null {
  if (typeof location === 'undefined' || !rawHref) return null
  try {
    const url = new URL(appUrl(rawHref), location.origin)
    if (url.origin !== location.origin || appPathname(url.pathname) !== '/') return null
    if (FORBIDDEN_KEYS.some(key => url.searchParams.has(key))) return null
    const rawPage = url.searchParams.get('page')
    if (rawPage === 'welcome') {
      url.searchParams.delete('page')
    } else if (rawPage && !ALLOWED_PAGES.has(rawPage)) {
      return null
    }
    if (url.searchParams.get('page') === 'home') {
      url.searchParams.delete('page')
    }
    if (url.searchParams.get('page') === 'area-power') {
      url.searchParams.delete('view')
    }
    const qs = url.searchParams.toString()
    if (!qs) return null
    return `${url.pathname}?${qs}`
  } catch {
    return null
  }
}

export function isBareDashboardLanding(href = typeof location === 'undefined' ? '/' : location.pathname + location.search): boolean {
  if (typeof location === 'undefined') return false
  try {
    const url = new URL(href, location.origin)
    if (url.origin !== location.origin || appPathname(url.pathname) !== '/') return false
    const sp = new URLSearchParams(url.search)
    for (const key of FORBIDDEN_KEYS) sp.delete(key)
    const page = sp.get('page')
    if (page === 'home' || page === 'welcome') sp.delete('page')
    return sp.toString() === ''
  } catch {
    return false
  }
}

export function rememberPostLoginReturn(rawHref?: string): boolean {
  if (explicitLogout || typeof location === 'undefined') return false
  const normalized = normalizePostLoginHref(rawHref ?? `${location.pathname}${location.search}`)
  if (!normalized) return false
  try {
    const payload: StoredReturn = { href: normalized, savedAt: Date.now() }
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

export function peekPostLoginReturn(): string | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredReturn>
    if (typeof parsed.href !== 'string' || typeof parsed.savedAt !== 'number') {
      sessionStorage.removeItem(STORAGE_KEY)
      return null
    }
    if (Date.now() - parsed.savedAt > RETURN_TTL_MS || parsed.savedAt > Date.now() + 60_000) {
      sessionStorage.removeItem(STORAGE_KEY)
      return null
    }
    const normalized = normalizePostLoginHref(parsed.href)
    if (!normalized) {
      sessionStorage.removeItem(STORAGE_KEY)
      return null
    }
    return normalized
  } catch {
    return null
  }
}

export function consumePostLoginReturn(): string | null {
  const href = peekPostLoginReturn()
  clearPostLoginReturn(false)
  return href
}

export function clearPostLoginReturn(markLogout = false): void {
  if (markLogout) explicitLogout = true
  try {
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage can be disabled.
  }
}

export function resetExplicitLogoutFlag(): void {
  explicitLogout = false
}

export function hasPendingPostLoginRestore(): boolean {
  return isBareDashboardLanding() && peekPostLoginReturn() !== null
}
