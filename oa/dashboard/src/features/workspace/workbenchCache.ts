import { aiJobActive, workspaceRequest as request } from './workspaceApi'
import type { GroupRecords, RationaleDetail, ReportReview, WorkspaceOverview, WorkspaceVersions } from './workspaceApi'
import { clearAnatomyCache } from './GroupPatternBoard'

const CACHE_MAX = 64
const ENTRY_PREFETCH_TTL_MS = 15_000

function setLru<K, V>(map: Map<K, V>, key: K, value: V, max = CACHE_MAX) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      err => { signal.removeEventListener('abort', onAbort); reject(err) },
    )
  })
}

// ---------------------------------------------------------------------------
// 1. Group records (default unfiltered page 0) — immutable per (report, rev, group)
// ---------------------------------------------------------------------------
const recordsCache = new Map<string, GroupRecords>()
const recordsInflight = new Map<string, Promise<GroupRecords>>()

export function groupRecordsCacheKey(base: string, groupId: string, revision: number, eventId?: string | null) {
  return `${base}|${groupId}|${revision}|${eventId || ''}`
}

export function getCachedGroupRecords(base: string, groupId: string | undefined, revision: number, eventId?: string | null): GroupRecords | null {
  if (!groupId) return null
  const key = groupRecordsCacheKey(base, groupId, revision, eventId)
  const hit = recordsCache.get(key)
  if (!hit) return null
  recordsCache.delete(key)
  recordsCache.set(key, hit)
  return hit
}

export function loadGroupRecords(
  base: string,
  groupId: string,
  revision: number,
  eventId?: string | null,
  signal?: AbortSignal,
): Promise<GroupRecords> {
  const key = groupRecordsCacheKey(base, groupId, revision, eventId)
  const cached = recordsCache.get(key)
  if (cached) return Promise.resolve(cached)
  let pending = recordsInflight.get(key)
  if (!pending) {
    const params = new URLSearchParams({
      expected_revision: String(revision),
      offset: '0',
      limit: '50',
      search: '',
      group_id: groupId,
    })
    if (eventId) params.set('event_id', eventId)
    pending = request<GroupRecords>(`${base}/clustering/records?${params}`)
      .then(value => {
        setLru(recordsCache, key, value)
        return value
      })
      .finally(() => { recordsInflight.delete(key) })
    recordsInflight.set(key, pending)
  }
  return withSignal(pending, signal)
}

export function prefetchGroupRecords(base: string, groupId: string, revision: number, eventId?: string | null) {
  if (!groupId || revision < 1) return
  loadGroupRecords(base, groupId, revision, eventId).catch(() => {})
}

// ---------------------------------------------------------------------------
// 2. Group rationale — immutable per (report, rev, group, historyOffset)
// ---------------------------------------------------------------------------
const rationaleCache = new Map<string, RationaleDetail>()
const rationaleInflight = new Map<string, Promise<RationaleDetail>>()

export function groupRationaleCacheKey(base: string, groupId: string, revision: number, eventId?: string | null, offset = 0) {
  return `${base}|${groupId}|${revision}|${eventId || ''}|${offset}`
}

export function getCachedGroupRationale(base: string, groupId: string, revision: number, eventId?: string | null, offset = 0): RationaleDetail | null {
  const key = groupRationaleCacheKey(base, groupId, revision, eventId, offset)
  const hit = rationaleCache.get(key)
  if (!hit) return null
  rationaleCache.delete(key)
  rationaleCache.set(key, hit)
  return hit
}

export function loadGroupRationale(
  base: string,
  groupId: string,
  revision: number,
  eventId?: string | null,
  offset = 0,
  signal?: AbortSignal,
): Promise<RationaleDetail> {
  const key = groupRationaleCacheKey(base, groupId, revision, eventId, offset)
  const cached = rationaleCache.get(key)
  if (cached) return Promise.resolve(cached)
  let pending = rationaleInflight.get(key)
  if (!pending) {
    const params = new URLSearchParams({ expected_revision: String(revision), offset: String(offset), limit: '5' })
    if (eventId) params.set('event_id', eventId)
    pending = request<RationaleDetail>(`${base}/groups/${groupId}/rationale?${params}`)
      .then(value => {
        setLru(rationaleCache, key, value)
        return value
      })
      .finally(() => { rationaleInflight.delete(key) })
    rationaleInflight.set(key, pending)
  }
  return withSignal(pending, signal)
}

export function prefetchGroupRationale(base: string, groupId: string, revision: number, eventId?: string | null) {
  if (!groupId || revision < 1) return
  loadGroupRationale(base, groupId, revision, eventId, 0).catch(() => {})
}

// ---------------------------------------------------------------------------
// 3. Group review — cached while idle, bypassed/invalidated on writes & active AI jobs
// ---------------------------------------------------------------------------
const reviewCache = new Map<string, ReportReview>()
const reviewInflight = new Map<string, Promise<ReportReview>>()

export function groupReviewCacheKey(base: string, clusterRevision: number, compact: boolean) {
  return `${base}|${clusterRevision}|${compact ? 'c' : 'f'}`
}

export function getCachedGroupReview(base: string, clusterRevision: number, compact: boolean): ReportReview | null {
  const key = groupReviewCacheKey(base, clusterRevision, compact)
  const hit = reviewCache.get(key)
  if (!hit) return null
  if (aiJobActive(hit.ai?.job)) {
    reviewCache.delete(key)
    return null
  }
  reviewCache.delete(key)
  reviewCache.set(key, hit)
  return hit
}

export function setCachedGroupReview(base: string, clusterRevision: number, compact: boolean, value: ReportReview) {
  const key = groupReviewCacheKey(base, clusterRevision, compact)
  if (aiJobActive(value.ai?.job)) {
    reviewCache.delete(key)
    return
  }
  setLru(reviewCache, key, value)
}

export function invalidateGroupReviewCache(basePrefix?: string) {
  if (!basePrefix) {
    reviewCache.clear()
    reviewInflight.clear()
    return
  }
  for (const key of [...reviewCache.keys()]) {
    if (key.startsWith(basePrefix)) reviewCache.delete(key)
  }
  for (const key of [...reviewInflight.keys()]) {
    if (key.startsWith(basePrefix)) reviewInflight.delete(key)
  }
}

export function loadGroupReview(
  base: string,
  clusterRevision: number,
  compact: boolean,
  includeCases: boolean,
  signal?: AbortSignal,
  bypassCache = false,
): Promise<ReportReview> {
  const key = groupReviewCacheKey(base, clusterRevision, compact)
  if (!bypassCache) {
    const cached = getCachedGroupReview(base, clusterRevision, compact)
    if (cached && (!includeCases || cached.cases_loaded !== false)) {
      return Promise.resolve(cached)
    }
  }
  const inflightKey = `${key}|${includeCases ? '1' : '0'}`
  let pending = !bypassCache ? reviewInflight.get(inflightKey) : undefined
  if (!pending) {
    const params = new URLSearchParams()
    if (compact) params.set('compact', 'true')
    if (!includeCases) params.set('include_cases', 'false')
    const qs = params.toString()
    pending = request<ReportReview>(`${base}/review${qs ? `?${qs}` : ''}`)
      .then(value => {
        setCachedGroupReview(base, clusterRevision, compact, value)
        return value
      })
      .finally(() => {
        if (reviewInflight.get(inflightKey) === pending) reviewInflight.delete(inflightKey)
      })
    if (!bypassCache) reviewInflight.set(inflightKey, pending)
  }
  return withSignal(pending, signal)
}

export function prefetchGroupReview(reportBase: string, groupId: string, clusterRevision: number, production: boolean) {
  if (!groupId || clusterRevision < 1) return
  const groupBase = `${reportBase}/groups/${groupId}`
  loadGroupReview(groupBase, clusterRevision, true, !production).catch(() => {})
}

// ---------------------------------------------------------------------------
// 4. Speculative sidebar-navigation prefetch for /overview & /versions
// ---------------------------------------------------------------------------
type EntryPrefetch<T> = { at: number; promise: Promise<T> }
let prefetchedOverview: EntryPrefetch<WorkspaceOverview> | null = null
const prefetchedVersions = new Map<string, EntryPrefetch<WorkspaceVersions>>()

export function prefetchWorkspaceEntry(href: string) {
  const now = Date.now()
  if (!prefetchedOverview || now - prefetchedOverview.at > ENTRY_PREFETCH_TTL_MS) {
    const p = request<WorkspaceOverview>('/overview')
    p.catch(() => {
      if (prefetchedOverview?.promise === p) prefetchedOverview = null
    })
    prefetchedOverview = { at: now, promise: p }
  }
  try {
    const url = new URL(href, location.origin)
    const blockId = url.searchParams.get('block') || ''
    if (blockId) {
      const existing = prefetchedVersions.get(blockId)
      if (!existing || now - existing.at > ENTRY_PREFETCH_TTL_MS) {
        const vp = request<WorkspaceVersions>(`/blocks/${blockId}/versions`)
        vp.catch(() => {
          if (prefetchedVersions.get(blockId)?.promise === vp) prefetchedVersions.delete(blockId)
        })
        prefetchedVersions.set(blockId, { at: now, promise: vp })
      }
    }
  } catch {
    // Ignore malformed URLs.
  }
}

export function consumePrefetchedOverview(signal?: AbortSignal): Promise<WorkspaceOverview> | null {
  const entry = prefetchedOverview
  prefetchedOverview = null
  if (!entry || Date.now() - entry.at > ENTRY_PREFETCH_TTL_MS) return null
  return withSignal(entry.promise, signal)
}

export function consumePrefetchedVersions(blockId: string, signal?: AbortSignal): Promise<WorkspaceVersions> | null {
  const entry = prefetchedVersions.get(blockId)
  prefetchedVersions.delete(blockId)
  if (!entry || Date.now() - entry.at > ENTRY_PREFETCH_TTL_MS) return null
  return withSignal(entry.promise, signal)
}

export function clearAllWorkbenchCaches() {
  recordsCache.clear()
  recordsInflight.clear()
  rationaleCache.clear()
  rationaleInflight.clear()
  reviewCache.clear()
  reviewInflight.clear()
  prefetchedOverview = null
  prefetchedVersions.clear()
  clearAnatomyCache()
}
