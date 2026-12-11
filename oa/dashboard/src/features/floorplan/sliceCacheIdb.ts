/**
 * Bounded IndexedDB byte-slice cache for immutable Floorplan binary packs.
 *
 * Keys are scoped to the authenticated user (`${userId}|${artifactId}:${offset}:${length}`).
 * The entire store is cleared automatically on logout, user switch, or auth/access revocation.
 *
 * Connection lifecycle hardening (prevents Edge/Chromium LevelDB lock retention overnight):
 * - Automatically closes `IDBDatabase` after a short idle window (`IDLE_CLOSE_MS`) once active
 *   transactions finish, and closes immediately on `visibilitychange` (hidden), `pagehide`,
 *   `freeze`, or `beforeunload`.
 * - Bounds `indexedDB.open` and transaction waits with fail-open timeouts so a wedged browser
 *   LevelDB backend after an unclean OS/browser kill never stalls startup or pack loading.
 */

const DB_NAME = 'da_fp_slices_v1'
const DB_VERSION = 1
const STORE_NAME = 'slices'
const MAX_ENTRIES = 2000
const MAX_BYTES = 48 * 1024 * 1024 // 48 MiB client-side cap
const MAX_SINGLE_SLICE_BYTES = 4 * 1024 * 1024
const MAX_AGE_MS = 24 * 60 * 60 * 1000 // 24 hours
const IDLE_CLOSE_MS = 3_000
const OPEN_TIMEOUT_MS = 1_500
const TX_TIMEOUT_MS = 2_500
const PRUNE_WRITE_COUNT = 64
const PRUNE_WRITE_BYTES = 8 * 1024 * 1024

interface SliceRecord {
  k: string
  b: ArrayBuffer
  sz: number
  ts: number
}

let activeUserScope = ''
let activeDb: IDBDatabase | null = null
let dbPromise: Promise<IDBDatabase | null> | null = null
let activeOps = 0
let closeRequested = false
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null
let writesSincePrune = 0
let bytesSincePrune = 0
let pruning = false
let lifecycleBound = false

function clearIdleCloseTimer(): void {
  if (idleCloseTimer !== null) {
    clearTimeout(idleCloseTimer)
    idleCloseTimer = null
  }
}

export function closeSliceCacheDb(): void {
  clearIdleCloseTimer()
  closeRequested = false
  const db = activeDb
  activeDb = null
  dbPromise = null
  if (db) {
    try {
      db.close()
    } catch {
      // Ignore already-closing database handle.
    }
  }
}

function requestImmediateClose(): void {
  clearIdleCloseTimer()
  if (activeOps <= 0) {
    closeSliceCacheDb()
  } else {
    closeRequested = true
  }
}

function scheduleIdleClose(): void {
  clearIdleCloseTimer()
  if (activeOps > 0) return
  if (
    closeRequested
    || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
  ) {
    closeSliceCacheDb()
    return
  }
  if (!activeDb && !dbPromise) return
  idleCloseTimer = setTimeout(() => {
    idleCloseTimer = null
    if (activeOps <= 0) {
      closeSliceCacheDb()
    }
  }, IDLE_CLOSE_MS)
}

function ensureLifecycleListeners(): void {
  if (lifecycleBound || typeof window === 'undefined') return
  lifecycleBound = true
  const onHidden = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      requestImmediateClose()
    }
  }
  const onUnloadLike = () => {
    requestImmediateClose()
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onHidden, { passive: true })
    document.addEventListener('freeze', onUnloadLike, { passive: true })
  }
  window.addEventListener('pagehide', onUnloadLike, { passive: true })
  window.addEventListener('beforeunload', onUnloadLike, { passive: true })
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  ensureLifecycleListeners()
  clearIdleCloseTimer()
  if (activeDb) return Promise.resolve(activeDb)
  if (dbPromise) return dbPromise

  const pending = new Promise<IDBDatabase | null>(resolve => {
    let settled = false
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        if (db) {
          try { db.close() } catch { /* ignore */ }
        }
        return
      }
      settled = true
      clearTimeout(timer)
      if (!db && dbPromise === pending) {
        dbPromise = null
      }
      resolve(db)
    }
    const timer = setTimeout(() => finish(null), OPEN_TIMEOUT_MS)

    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'k' })
          store.createIndex('ts', 'ts', { unique: false })
        }
      }
      req.onsuccess = () => {
        const db = req.result
        if (settled) {
          try { db.close() } catch { /* ignore */ }
          return
        }
        activeDb = db
        db.onversionchange = () => {
          if (activeDb === db) {
            activeDb = null
            dbPromise = null
          }
          try { db.close() } catch { /* ignore */ }
        }
        db.onclose = () => {
          if (activeDb === db) {
            activeDb = null
            dbPromise = null
          }
        }
        finish(db)
      }
      req.onerror = () => finish(null)
      req.onblocked = () => finish(null)
    } catch {
      finish(null)
    }
  })

  dbPromise = pending
  return pending
}

async function withDb<T>(fn: (db: IDBDatabase) => Promise<T>, fallback: T): Promise<T> {
  clearIdleCloseTimer()
  activeOps++
  try {
    const db = await openDb()
    if (!db) return fallback
    return await fn(db)
  } catch {
    return fallback
  } finally {
    activeOps = Math.max(0, activeOps - 1)
    if (activeOps === 0) {
      scheduleIdleClose()
    }
  }
}

function awaitTransaction(setup: () => IDBTransaction | null, timeoutMs = TX_TIMEOUT_MS): Promise<void> {
  return new Promise<void>(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    try {
      const tx = setup()
      if (!tx) {
        finish()
        return
      }
      tx.oncomplete = finish
      tx.onerror = finish
      tx.onabort = finish
    } catch {
      finish()
    }
  })
}

export function setSliceCacheUser(userId: string | null): void {
  const next = (userId || '').trim()
  if (next === activeUserScope) return
  const hadScope = activeUserScope !== ''
  activeUserScope = next
  if (hadScope || next === '') {
    void clearSliceCache()
  }
}

export function makeSliceCacheKey(artifactId: string, offset: number, length: number): string {
  if (!activeUserScope) return ''
  return `${activeUserScope}|${artifactId}:${offset}:${length}`
}

export async function clearSliceCache(): Promise<void> {
  await withDb(async db => {
    await awaitTransaction(() => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).clear()
      return tx
    })
  }, undefined)
}

export async function getCachedSlices(keys: readonly string[]): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  if (!activeUserScope || !keys.length) return out
  const seen = new Set<string>()
  const uniqueKeys: string[] = []
  for (const k of keys) {
    if (k && !seen.has(k)) {
      seen.add(k)
      uniqueKeys.push(k)
    }
  }
  if (!uniqueKeys.length) return out

  return withDb(async db => {
    const cutoff = Date.now() - MAX_AGE_MS
    await awaitTransaction(() => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const store = tx.objectStore(STORE_NAME)
      for (const k of uniqueKeys) {
        const req = store.get(k)
        req.onsuccess = () => {
          const rec = req.result as SliceRecord | undefined
          if (rec && rec.b instanceof ArrayBuffer && rec.ts >= cutoff) {
            out.set(k, new Uint8Array(rec.b))
          }
        }
      }
      return tx
    })
    return out
  }, out)
}

function exactArrayBuffer(u8: Uint8Array): ArrayBuffer {
  if (u8.buffer instanceof ArrayBuffer && u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
    return u8.buffer
  }
  return u8.slice().buffer
}

async function pruneInOpenDb(db: IDBDatabase): Promise<void> {
  if (pruning) return
  pruning = true
  try {
    const cutoff = Date.now() - MAX_AGE_MS
    const meta: { k: string; sz: number; ts: number }[] = []
    let totalBytes = 0
    await awaitTransaction(() => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const idx = tx.objectStore(STORE_NAME).index('ts')
      const req = idx.openCursor()
      req.onsuccess = () => {
        const cur = req.result
        if (!cur) return
        const rec = cur.value as SliceRecord
        meta.push({ k: rec.k, sz: rec.sz || 0, ts: rec.ts || 0 })
        totalBytes += rec.sz || 0
        cur.continue()
      }
      return tx
    })

    const toDelete: string[] = []
    let remainingCount = meta.length
    let remainingBytes = totalBytes
    for (const m of meta) {
      if (m.ts < cutoff || remainingCount > MAX_ENTRIES || remainingBytes > MAX_BYTES) {
        toDelete.push(m.k)
        remainingCount--
        remainingBytes -= m.sz
      } else {
        break
      }
    }
    if (!toDelete.length) return

    await awaitTransaction(() => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      for (const k of toDelete) store.delete(k)
      return tx
    })
  } finally {
    pruning = false
  }
}

export async function putCachedSlices(entries: readonly { key: string; bytes: Uint8Array }[]): Promise<void> {
  if (!activeUserScope || !entries.length) return
  const now = Date.now()
  const records: SliceRecord[] = []
  let batchBytes = 0
  for (const e of entries) {
    if (!e.key || e.bytes.byteLength === 0 || e.bytes.byteLength > MAX_SINGLE_SLICE_BYTES) continue
    const ab = exactArrayBuffer(e.bytes)
    records.push({ k: e.key, b: ab, sz: ab.byteLength, ts: now })
    batchBytes += ab.byteLength
  }
  if (!records.length) return

  await withDb(async db => {
    await awaitTransaction(() => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      for (const rec of records) {
        store.put(rec)
      }
      return tx
    })

    writesSincePrune += records.length
    bytesSincePrune += batchBytes
    if (writesSincePrune >= PRUNE_WRITE_COUNT || bytesSincePrune >= PRUNE_WRITE_BYTES) {
      writesSincePrune = 0
      bytesSincePrune = 0
      await pruneInOpenDb(db)
    }
  }, undefined)
}
