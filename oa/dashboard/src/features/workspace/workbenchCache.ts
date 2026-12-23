import { aiJobActive, workspaceRequest as request } from './workspaceApi'
import type {
  GroupAnatomy,
  GroupDetailBundle,
  GroupRecords,
  LocalPackRecord,
  LocalReportPack,
  LocalReportPackReady,
  RationaleDetail,
  ReportDiff,
  ReportReview,
  WorkspaceOverview,
  WorkspaceVersions,
} from './workspaceApi'

const CACHE_MAX = 512
const LOCAL_PACK_MAX = 2
const ENTRY_PREFETCH_TTL_MS = 15_000
export const LOCAL_PACK_RECORD_LIMIT = 50_000

function setLru<K, V>(map: Map<K, V>, key: K, value: V, max = CACHE_MAX) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function touchLru<K, V>(map: Map<K, V>, key: K): V | null {
  const hit = map.get(key)
  if (hit === undefined) return null
  map.delete(key)
  map.set(key, hit)
  return hit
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
// 1. Group anatomy — immutable per (report, rev, group, eventId, snippets)
// ---------------------------------------------------------------------------
const anatomyCache = new Map<string, GroupAnatomy>()
const anatomyInflight = new Map<string, Promise<GroupAnatomy>>()

export function groupAnatomyCacheKey(
  base: string,
  groupId: string,
  revision: number,
  eventId?: string | null,
  snippets = false,
) {
  return `${base}|${groupId}|${revision}|${eventId || ''}|${snippets ? 's' : ''}`
}

export function getCachedGroupAnatomy(
  base: string,
  groupId: string,
  revision: number,
  eventId?: string | null,
  snippets = false,
): GroupAnatomy | null {
  if (!groupId || revision < 1) return null
  return touchLru(anatomyCache, groupAnatomyCacheKey(base, groupId, revision, eventId, snippets))
}

export function setCachedGroupAnatomy(
  base: string,
  groupId: string,
  revision: number,
  value: GroupAnatomy,
  eventId?: string | null,
  snippets = false,
) {
  setLru(anatomyCache, groupAnatomyCacheKey(base, groupId, revision, eventId, snippets), value)
}

export function loadGroupAnatomy(
  base: string,
  groupId: string,
  revision: number,
  eventId?: string | null,
  snippets = false,
  signal?: AbortSignal,
): Promise<GroupAnatomy> {
  const key = groupAnatomyCacheKey(base, groupId, revision, eventId, snippets)
  const cached = touchLru(anatomyCache, key)
  if (cached) return Promise.resolve(cached)
  let pending = anatomyInflight.get(key)
  if (!pending) {
    const params = new URLSearchParams({ expected_revision: String(revision), snippets: String(snippets) })
    if (eventId) params.set('event_id', eventId)
    pending = request<GroupAnatomy>(`${base}/groups/${groupId}/anatomy?${params}`)
      .then(value => {
        setLru(anatomyCache, key, value)
        return value
      })
      .finally(() => { anatomyInflight.delete(key) })
    anatomyInflight.set(key, pending)
  }
  return withSignal(pending, signal)
}

// ---------------------------------------------------------------------------
// 2. Group records (default unfiltered page 0) — immutable per (report, rev, group)
// ---------------------------------------------------------------------------
const recordsCache = new Map<string, GroupRecords>()
const recordsInflight = new Map<string, Promise<GroupRecords>>()

export function groupRecordsCacheKey(base: string, groupId: string, revision: number, eventId?: string | null) {
  return `${base}|${groupId}|${revision}|${eventId || ''}`
}

export function getCachedGroupRecords(base: string, groupId: string | undefined, revision: number, eventId?: string | null): GroupRecords | null {
  if (!groupId) return null
  return touchLru(recordsCache, groupRecordsCacheKey(base, groupId, revision, eventId))
}

export function setCachedGroupRecords(base: string, groupId: string, revision: number, value: GroupRecords, eventId?: string | null) {
  setLru(recordsCache, groupRecordsCacheKey(base, groupId, revision, eventId), value)
}

export function loadGroupRecords(
  base: string,
  groupId: string,
  revision: number,
  eventId?: string | null,
  signal?: AbortSignal,
): Promise<GroupRecords> {
  const key = groupRecordsCacheKey(base, groupId, revision, eventId)
  const cached = touchLru(recordsCache, key)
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
// 3. Group rationale — immutable per (report, rev, group, historyOffset)
// ---------------------------------------------------------------------------
const rationaleCache = new Map<string, RationaleDetail>()
const rationaleInflight = new Map<string, Promise<RationaleDetail>>()

export function groupRationaleCacheKey(base: string, groupId: string, revision: number, eventId?: string | null, offset = 0) {
  return `${base}|${groupId}|${revision}|${eventId || ''}|${offset}`
}

export function getCachedGroupRationale(base: string, groupId: string, revision: number, eventId?: string | null, offset = 0): RationaleDetail | null {
  return touchLru(rationaleCache, groupRationaleCacheKey(base, groupId, revision, eventId, offset))
}

export function setCachedGroupRationale(base: string, groupId: string, revision: number, value: RationaleDetail, eventId?: string | null, offset = 0) {
  setLru(rationaleCache, groupRationaleCacheKey(base, groupId, revision, eventId, offset), value)
}

export function loadGroupRationale(
  base: string,
  groupId: string,
  revision: number,
  eventId?: string | null,
  offset = 0,
  signal?: AbortSignal,
  bypassCache = false,
): Promise<RationaleDetail> {
  const key = groupRationaleCacheKey(base, groupId, revision, eventId, offset)
  if (!bypassCache) {
    const cached = touchLru(rationaleCache, key)
    if (cached) return Promise.resolve(cached)
  }
  let pending = !bypassCache ? rationaleInflight.get(key) : undefined
  if (!pending) {
    const params = new URLSearchParams({ expected_revision: String(revision), offset: String(offset), limit: '5' })
    if (eventId) params.set('event_id', eventId)
    pending = request<RationaleDetail>(`${base}/groups/${groupId}/rationale?${params}`)
      .then(value => {
        setLru(rationaleCache, key, value)
        return value
      })
      .finally(() => {
        if (rationaleInflight.get(key) === pending) rationaleInflight.delete(key)
      })
    if (!bypassCache) rationaleInflight.set(key, pending)
  }
  return withSignal(pending, signal)
}

export function prefetchGroupRationale(base: string, groupId: string, revision: number, eventId?: string | null) {
  if (!groupId || revision < 1) return
  loadGroupRationale(base, groupId, revision, eventId, 0).catch(() => {})
}

// ---------------------------------------------------------------------------
// 4. Group review — cached while idle, bypassed/invalidated on writes & active AI jobs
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
    detailInflight.clear()
    return
  }
  for (const key of [...reviewCache.keys()]) {
    if (key.startsWith(basePrefix)) reviewCache.delete(key)
  }
  for (const key of [...reviewInflight.keys()]) {
    if (key.startsWith(basePrefix)) reviewInflight.delete(key)
  }
  for (const key of [...detailInflight.keys()]) {
    if (key.startsWith(basePrefix)) detailInflight.delete(key)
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
// 5. Composite single-RTT GroupDetail loader & atomic seeder
// ---------------------------------------------------------------------------
const detailInflight = new Map<string, Promise<GroupDetailBundle>>()

export function seedGroupDetail(
  base: string,
  detail: GroupDetailBundle,
  eventId?: string | null,
  compact = true,
) {
  const { group_id: groupId, cluster_revision: rev } = detail
  if (detail.anatomy) {
    setCachedGroupAnatomy(base, groupId, rev, detail.anatomy, eventId, false)
  }
  if (detail.records) {
    setCachedGroupRecords(base, groupId, rev, detail.records, eventId)
  }
  if (detail.rationale) {
    setCachedGroupRationale(base, groupId, rev, detail.rationale, eventId, 0)
  }
  if (detail.review) {
    setCachedGroupReview(`${base}/groups/${groupId}`, rev, compact, detail.review)
  }
}

export function getCachedGroupDetail(
  base: string,
  groupId: string,
  revision: number,
  opts: { step: 1 | 2; eventId?: string | null; needRecords: boolean; needReview: boolean },
): GroupDetailBundle | null {
  if (!groupId || revision < 1) return null
  const anatomy = getCachedGroupAnatomy(base, groupId, revision, opts.eventId, false)
  if (!anatomy) return null
  const records = opts.needRecords ? getCachedGroupRecords(base, groupId, revision, opts.eventId) : null
  if (opts.needRecords && !records) return null
  const rationale = opts.step === 1 || opts.eventId ? getCachedGroupRationale(base, groupId, revision, opts.eventId, 0) : null
  if ((opts.step === 1 || opts.eventId) && !rationale) return null
  const review = opts.needReview ? getCachedGroupReview(`${base}/groups/${groupId}`, revision, true) : null
  if (opts.needReview && !review) return null
  return {
    group_id: groupId,
    cluster_revision: revision,
    event_id: opts.eventId || '',
    anatomy,
    records,
    rationale,
    review,
  }
}

export function loadGroupDetail(
  base: string,
  groupId: string,
  revision: number,
  opts: {
    step: 1 | 2
    eventId?: string | null
    includeRecords: boolean
    confirmed: boolean
    production: boolean
    signal?: AbortSignal
  },
): Promise<GroupDetailBundle> {
  const needReview = opts.step === 2 && opts.confirmed && !opts.eventId
  const cached = getCachedGroupDetail(base, groupId, revision, {
    step: opts.step,
    eventId: opts.eventId,
    needRecords: opts.includeRecords,
    needReview,
  })
  if (cached) return Promise.resolve(cached)

  const key = `${base}|${groupId}|${revision}|${opts.eventId || ''}|s${opts.step}|r${opts.includeRecords ? 1 : 0}|rv${needReview ? 1 : 0}`
  let pending = detailInflight.get(key)
  if (!pending) {
    const params = new URLSearchParams({
      expected_revision: String(revision),
      step: String(opts.step),
      include_records: String(opts.includeRecords),
      include_cases: String(!opts.production),
      compact: 'true',
    })
    if (opts.eventId) params.set('event_id', opts.eventId)
    pending = request<GroupDetailBundle>(`${base}/groups/${groupId}/detail?${params}`)
      .then(value => {
        seedGroupDetail(base, value, opts.eventId, true)
        return value
      })
      .finally(() => {
        if (detailInflight.get(key) === pending) detailInflight.delete(key)
      })
    detailInflight.set(key, pending)
  }
  return withSignal(pending, opts.signal)
}

export function prefetchGroupDetail(
  base: string,
  groupId: string,
  revision: number,
  opts: { step: 1 | 2; eventId?: string | null; includeRecords: boolean; confirmed: boolean; production: boolean },
) {
  if (!groupId || revision < 1) return
  loadGroupDetail(base, groupId, revision, opts).catch(() => {})
}

// ---------------------------------------------------------------------------
// 6. Local-First Report Pack & All-Groups Snapshot Store (0 DB hits on click/filter/paginate)
// ---------------------------------------------------------------------------
export type IndexedLocalPack = LocalReportPackReady & {
  byId: Map<string, LocalPackRecord>
}

export type LocalPackLoadResult = {
  pack: IndexedLocalPack | null
  diff?: ReportDiff | null
  groupsBundled: boolean
}

const localPackCache = new Map<string, LocalPackLoadResult>()
const localPackInflight = new Map<string, Promise<LocalPackLoadResult>>()

export function localPackCacheKey(base: string, revision: number, eventId?: string | null, baselineReportId?: string | null) {
  return `${base}|${revision}|${eventId || ''}|${baselineReportId || ''}`
}

export function getCachedLocalPackResult(
  base: string,
  revision: number,
  eventId?: string | null,
  baselineReportId?: string | null,
): LocalPackLoadResult | null {
  return touchLru(localPackCache, localPackCacheKey(base, revision, eventId, baselineReportId))
}

export function getCachedLocalPack(
  base: string,
  revision: number,
  eventId?: string | null,
  baselineReportId?: string | null,
): IndexedLocalPack | null {
  return getCachedLocalPackResult(base, revision, eventId, baselineReportId)?.pack ?? null
}

export function invalidateLocalPackCache(basePrefix?: string) {
  if (!basePrefix) {
    localPackCache.clear()
    localPackInflight.clear()
    return
  }
  for (const key of [...localPackCache.keys()]) {
    if (key.startsWith(basePrefix)) localPackCache.delete(key)
  }
  for (const key of [...localPackInflight.keys()]) {
    if (key.startsWith(basePrefix)) localPackInflight.delete(key)
  }
}

export function seedLocalPackGroups(
  base: string,
  revision: number,
  pack: LocalReportPack,
  eventId?: string | null,
) {
  const rev = pack.cluster_revision ?? revision
  if (rev < 1) return
  if (pack.anatomies) {
    for (const [gid, anatomy] of Object.entries(pack.anatomies)) {
      setCachedGroupAnatomy(base, gid, rev, anatomy, eventId, false)
    }
  }
  if (pack.rationales) {
    for (const [gid, rationale] of Object.entries(pack.rationales)) {
      setCachedGroupRationale(base, gid, rev, rationale, eventId, 0)
    }
  }
  if (pack.reviews && !eventId) {
    for (const [gid, review] of Object.entries(pack.reviews)) {
      setCachedGroupReview(`${base}/groups/${gid}`, rev, true, review)
    }
  }
}

export function loadLocalPack(
  base: string,
  revision: number,
  opts: {
    eventId?: string | null
    baselineReportId?: string | null
    includeDiff?: boolean
    includeGroups?: boolean
    signal?: AbortSignal
  } = {},
): Promise<LocalPackLoadResult> {
  const key = localPackCacheKey(base, revision, opts.eventId, opts.baselineReportId)
  const hit = touchLru(localPackCache, key)
  if (hit) return Promise.resolve(hit)
  let pending = localPackInflight.get(key)
  if (!pending) {
    const params = new URLSearchParams({ expected_revision: String(revision) })
    if (opts.eventId) params.set('event_id', opts.eventId)
    if (opts.baselineReportId) params.set('baseline_report_id', opts.baselineReportId)
    if (opts.includeDiff) params.set('include_diff', 'true')
    if (opts.includeGroups) params.set('include_groups', 'true')
    pending = request<LocalReportPack>(`${base}/clustering/local-pack?${params}`)
      .then(value => {
        if (value.groups_bundled) {
          seedLocalPackGroups(base, revision, value, opts.eventId)
        }
        let indexed: IndexedLocalPack | null = null
        if (value.eligible) {
          const byId = new Map<string, LocalPackRecord>()
          for (const rec of value.records) byId.set(rec.id, rec)
          indexed = { ...value, byId }
        }
        const result: LocalPackLoadResult = {
          pack: indexed,
          diff: value.diff,
          groupsBundled: Boolean(value.groups_bundled),
        }
        setLru(localPackCache, key, result, LOCAL_PACK_MAX)
        return result
      })
      .finally(() => {
        if (localPackInflight.get(key) === pending) localPackInflight.delete(key)
      })
    localPackInflight.set(key, pending)
  }
  return withSignal(pending, opts.signal)
}

export function queryLocalPackRecords(
  pack: IndexedLocalPack,
  opts: {
    groupId?: string
    offset: number
    limit: number
    search?: string
    code?: string
    mode?: string
    severity?: string
    checkStatus?: string
    diffStatus?: '' | 'NEW' | 'CARRIED_OVER'
    hierarchyPrefix?: string
    patternKey?: string
  },
): GroupRecords | null {
  let sourceRecords: LocalPackRecord[]
  let groupInfo: GroupRecords['group'] = null
  if (opts.groupId) {
    const ids = pack.group_record_ids[opts.groupId]
    const meta = pack.group_meta[opts.groupId]
    if (!ids || !meta) return null
    sourceRecords = []
    for (const id of ids) {
      const rec = pack.byId.get(id)
      if (rec) sourceRecords.push(rec)
    }
    groupInfo = meta
  } else {
    sourceRecords = pack.records
  }

  const needle = (opts.search || '').trim().toLowerCase()
  const codeF = (opts.code || '').trim().toLowerCase()
  const modeF = (opts.mode || '').trim().toLowerCase()
  const sevF = (opts.severity || '').trim().toUpperCase()
  const statusF = (opts.checkStatus || '').trim().toUpperCase()
  const diffF = opts.diffStatus || ''
  const hierF = (opts.hierarchyPrefix || '').trim()
  const patF = (opts.patternKey || '').trim()
  const diffMap = pack.diff_record_status || null

  // If diff filter is requested but pack wasn't loaded with diff map, let caller fall back to server.
  if (diffF && diffMap === null) return null

  const matched: (LocalPackRecord & { diff?: LocalPackRecord['diff'] })[] = []
  for (const rec of sourceRecords) {
    const fields = rec.fields || {}
    if (codeF) {
      const rc = String(fields.code ?? fields.rule ?? fields.check_point ?? '').toLowerCase()
      if (rc !== codeF) continue
    }
    if (modeF) {
      const rm = String(fields.mode ?? fields.scenario ?? fields.corner ?? fields.power_domain ?? fields.domain ?? fields.layer ?? '').toLowerCase()
      if (rm !== modeF) continue
    }
    if (sevF) {
      const rs = String(fields.severity ?? '').toUpperCase()
      if (rs !== sevF) continue
    }
    if (statusF && String(rec.check_status || '').toUpperCase() !== statusF) continue
    if (hierF && (rec._h || '(root)') !== hierF) continue
    if (patF && rec._p !== patF) continue
    const diffInfo = diffMap ? diffMap[rec.id] : undefined
    if (diffF && diffInfo?.status !== diffF) continue
    if (needle) {
      let ok = rec.id.toLowerCase().includes(needle) || rec.raw.toLowerCase().includes(needle)
      if (!ok) {
        for (const val of Object.values(fields)) {
          if (val != null && String(val).toLowerCase().includes(needle)) {
            ok = true
            break
          }
        }
      }
      if (!ok) continue
    }
    matched.push(diffInfo ? { ...rec, diff: diffInfo } : rec)
  }

  return {
    items: matched.slice(opts.offset, opts.offset + opts.limit),
    total: matched.length,
    offset: opts.offset,
    limit: opts.limit,
    group: groupInfo,
    cluster_revision: pack.cluster_revision,
  }
}

export function getLocalGroupSampleTargets(pack: IndexedLocalPack, groupId: string, extractTarget: (fields: Record<string, unknown>, id: string) => string, limit = 48): string[] {
  const ids = pack.group_record_ids[groupId]
  if (!ids) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    const rec = pack.byId.get(id)
    if (!rec) continue
    const t = extractTarget(rec.fields, rec.id).trim()
    if (t && !seen.has(t)) {
      seen.add(t)
      out.push(t)
      if (out.length >= limit) break
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 7. Speculative sidebar-navigation prefetch (only when actually landing on overview)
// ---------------------------------------------------------------------------
type EntryPrefetch<T> = { at: number; promise: Promise<T> }
let prefetchedOverview: EntryPrefetch<WorkspaceOverview> | null = null
const prefetchedVersions = new Map<string, EntryPrefetch<WorkspaceVersions>>()

export function prefetchWorkspaceEntry(href: string) {
  const now = Date.now()
  try {
    const url = new URL(href, location.origin)
    const tab = url.searchParams.get('tab') || ''
    const blockId = url.searchParams.get('block') || ''
    // When Atlas navigates directly to reports (block selected), /overview and /versions
    // are NOT needed on mount (AtlasCatalog supplies scope/versions/PoR; /overview is lazy).
    if (!blockId || tab === 'overview') {
      if (!prefetchedOverview || now - prefetchedOverview.at > ENTRY_PREFETCH_TTL_MS) {
        const p = request<WorkspaceOverview>('/overview')
        p.catch(() => {
          if (prefetchedOverview?.promise === p) prefetchedOverview = null
        })
        prefetchedOverview = { at: now, promise: p }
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
  anatomyCache.clear()
  anatomyInflight.clear()
  recordsCache.clear()
  recordsInflight.clear()
  rationaleCache.clear()
  rationaleInflight.clear()
  reviewCache.clear()
  reviewInflight.clear()
  detailInflight.clear()
  localPackCache.clear()
  localPackInflight.clear()
  prefetchedOverview = null
  prefetchedVersions.clear()
}
