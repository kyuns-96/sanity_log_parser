/**
 * Bounded in-memory LRU byte-slice cache for immutable Floorplan binary packs.
 *
 * Keys are scoped to the authenticated user (`${userId}|${artifactId}:${offset}:${length}`).
 * The entire cache is cleared automatically on logout, user switch, or auth/access revocation.
 *
 * IndexedDB storage (`da_fp_slices_v1`) was intentionally retired: force-killing Edge while
 * Chromium's Storage Service holds LevelDB/blob locks can leave the browser profile wedged
 * on restart. Keeping slices in bounded tab RAM eliminates disk/LevelDB lock contention
 * while preserving instant tab-local reuse across pan/zoom and version switching.
 */

const LEGACY_DB_NAME = 'da_fp_slices_v1'
const LEGACY_PURGE_MARKER_KEY = 'da_fp_idb_purged_v1'
const LEGACY_PURGE_DELAY_MS = 10_000

const MAX_ENTRIES = 6000
const MAX_BYTES = 48 * 1024 * 1024 // 48 MiB in-memory cap
const MAX_SINGLE_SLICE_BYTES = 4 * 1024 * 1024
const MAX_AGE_MS = 24 * 60 * 60 * 1000 // 24 hours

interface SliceEntry {
  bytes: Uint8Array
  ts: number
}

let activeUserScope = ''
const sliceCache = new Map<string, SliceEntry>()
let totalCachedBytes = 0
let legacyPurgeScheduled = false

function detachSliceBytes(u8: Uint8Array): Uint8Array {
  if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
    return u8
  }
  return u8.slice()
}

function evictIfNeeded(now: number): void {
  const cutoff = now - MAX_AGE_MS
  for (const [key, entry] of sliceCache) {
    if (entry.ts < cutoff || sliceCache.size > MAX_ENTRIES || totalCachedBytes > MAX_BYTES) {
      sliceCache.delete(key)
      totalCachedBytes = Math.max(0, totalCachedBytes - entry.bytes.byteLength)
    } else {
      break
    }
  }
}

function runOneTimeLegacyIdbPurge(): void {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') return
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  try {
    if (window.localStorage.getItem(LEGACY_PURGE_MARKER_KEY) === '1') return
    // Write marker before touching IndexedDB so a crash during cleanup never retries on restart.
    window.localStorage.setItem(LEGACY_PURGE_MARKER_KEY, '1')
  } catch {
    // If localStorage is unavailable, skip touching IndexedDB rather than retrying every session.
    return
  }
  try {
    indexedDB.deleteDatabase(LEGACY_DB_NAME)
  } catch {
    // Ignore storage cleanup errors.
  }
}

function scheduleLegacyIdbPurge(): void {
  if (legacyPurgeScheduled || typeof window === 'undefined') return
  legacyPurgeScheduled = true
  try {
    if (window.localStorage.getItem(LEGACY_PURGE_MARKER_KEY) === '1') return
  } catch {
    return
  }
  window.setTimeout(() => {
    const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }
    if (typeof win.requestIdleCallback === 'function') {
      win.requestIdleCallback(() => runOneTimeLegacyIdbPurge(), { timeout: 5_000 })
    } else {
      runOneTimeLegacyIdbPurge()
    }
  }, LEGACY_PURGE_DELAY_MS)
}

export function closeSliceCacheDb(): void {
  // No-op: IndexedDB backend has been retired in favor of bounded in-memory LRU caching.
}

export function setSliceCacheUser(userId: string | null): void {
  const next = (userId || '').trim()
  if (next === activeUserScope) return
  const hadScope = activeUserScope !== ''
  activeUserScope = next
  if (hadScope || next === '') {
    void clearSliceCache()
  }
  if (next !== '') {
    scheduleLegacyIdbPurge()
  }
}

export function makeSliceCacheKey(artifactId: string, offset: number, length: number): string {
  if (!activeUserScope) return ''
  return `${activeUserScope}|${artifactId}:${offset}:${length}`
}

export async function clearSliceCache(): Promise<void> {
  sliceCache.clear()
  totalCachedBytes = 0
}

export async function getCachedSlices(keys: readonly string[]): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  if (!activeUserScope || !keys.length || sliceCache.size === 0) return out
  const cutoff = Date.now() - MAX_AGE_MS
  for (const k of keys) {
    if (!k || out.has(k)) continue
    const entry = sliceCache.get(k)
    if (!entry) continue
    if (entry.ts < cutoff) {
      sliceCache.delete(k)
      totalCachedBytes = Math.max(0, totalCachedBytes - entry.bytes.byteLength)
      continue
    }
    // Refresh LRU recency.
    sliceCache.delete(k)
    sliceCache.set(k, entry)
    out.set(k, entry.bytes)
  }
  return out
}

export async function putCachedSlices(entries: readonly { key: string; bytes: Uint8Array }[]): Promise<void> {
  if (!activeUserScope || !entries.length) return
  const now = Date.now()
  let mutated = false
  for (const e of entries) {
    if (!e.key || e.bytes.byteLength === 0 || e.bytes.byteLength > MAX_SINGLE_SLICE_BYTES) continue
    const detached = detachSliceBytes(e.bytes)
    const prev = sliceCache.get(e.key)
    if (prev) {
      totalCachedBytes = Math.max(0, totalCachedBytes - prev.bytes.byteLength)
      sliceCache.delete(e.key)
    }
    sliceCache.set(e.key, { bytes: detached, ts: now })
    totalCachedBytes += detached.byteLength
    mutated = true
  }
  if (mutated) {
    evictIfNeeded(now)
  }
}
