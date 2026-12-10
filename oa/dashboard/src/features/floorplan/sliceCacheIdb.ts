/**
 * Bounded IndexedDB byte-slice cache for immutable Floorplan binary packs.
 *
 * Keys are scoped to the authenticated user (`${userId}|${artifactId}:${offset}:${length}`).
 * The entire store is cleared automatically on logout, user switch, or auth/access revocation.
 * Fails open to network whenever IndexedDB is unavailable or quota-limited.
 */

const DB_NAME = 'da_fp_slices_v1'
const DB_VERSION = 1
const STORE_NAME = 'slices'
const MAX_ENTRIES = 4000
const MAX_BYTES = 96 * 1024 * 1024 // 96 MiB client-side cap
const MAX_SINGLE_SLICE_BYTES = 4 * 1024 * 1024
const MAX_AGE_MS = 24 * 60 * 60 * 1000 // 24 hours

interface SliceRecord {
  k: string
  b: ArrayBuffer
  sz: number
  ts: number
}

let activeUserScope = ''
let dbPromise: Promise<IDBDatabase | null> | null = null
let writesSincePrune = 0
let pruning = false

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase | null>(resolve => {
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
        db.onversionchange = () => {
          db.close()
          dbPromise = null
        }
        resolve(db)
      }
      req.onerror = () => {
        dbPromise = null
        resolve(null)
      }
      req.onblocked = () => {
        resolve(null)
      }
    } catch {
      dbPromise = null
      resolve(null)
    }
  })
  return dbPromise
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
  const db = await openDb()
  if (!db) return
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).clear()
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

export async function getCachedSlices(keys: readonly string[]): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  if (!activeUserScope || !keys.length) return out
  const db = await openDb()
  if (!db) return out
  const now = Date.now()
  const cutoff = now - MAX_AGE_MS
  const seen = new Set<string>()
  const uniqueKeys: string[] = []
  for (const k of keys) {
    if (k && !seen.has(k)) {
      seen.add(k)
      uniqueKeys.push(k)
    }
  }
  if (!uniqueKeys.length) return out

  await new Promise<void>(resolve => {
    try {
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
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
  return out
}

function exactArrayBuffer(u8: Uint8Array): ArrayBuffer {
  if (u8.buffer instanceof ArrayBuffer && u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
    return u8.buffer
  }
  return u8.slice().buffer
}

async function pruneIfNeeded(db: IDBDatabase): Promise<void> {
  if (pruning) return
  pruning = true
  try {
    const cutoff = Date.now() - MAX_AGE_MS
    const meta: { k: string; sz: number; ts: number }[] = []
    let totalBytes = 0
    await new Promise<void>(resolve => {
      try {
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
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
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

    await new Promise<void>(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        for (const k of toDelete) store.delete(k)
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  } finally {
    pruning = false
  }
}

export async function putCachedSlices(entries: readonly { key: string; bytes: Uint8Array }[]): Promise<void> {
  if (!activeUserScope || !entries.length) return
  const db = await openDb()
  if (!db) return
  const now = Date.now()
  const records: SliceRecord[] = []
  for (const e of entries) {
    if (!e.key || e.bytes.byteLength === 0 || e.bytes.byteLength > MAX_SINGLE_SLICE_BYTES) continue
    const ab = exactArrayBuffer(e.bytes)
    records.push({ k: e.key, b: ab, sz: ab.byteLength, ts: now })
  }
  if (!records.length) return

  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      for (const rec of records) {
        store.put(rec)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })

  writesSincePrune += records.length
  if (writesSincePrune >= 128) {
    writesSincePrune = 0
    void pruneIfNeeded(db)
  }
}
