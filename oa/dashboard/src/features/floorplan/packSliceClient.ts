/**
 * Multi-artifact batched byte-slice client for Floorplan binary packs.
 *
 * Packs byte ranges across 1..N artifacts into minimal `POST /api/floorplan/artifacts/slices`
 * requests (1 server auth + 1 PostgreSQL `LATERAL unnest` TOAST slice query) and unpacks the
 * compact `DAFPSL01` binary response without downloading untouched full part blobs.
 */

import { getCachedSlices, makeSliceCacheKey, putCachedSlices } from './sliceCacheIdb'

export type ArtifactByteSlice = readonly [offset: number, length: number]

export interface MultiArtifactSliceItem {
  artifactId: string
  slices: readonly ArtifactByteSlice[]
}

export type FetchArtifactSlices = (
  artifactId: string,
  slices: readonly ArtifactByteSlice[],
  signal?: AbortSignal,
) => Promise<Uint8Array[]>

export type FetchMultiArtifactSlices = (
  items: readonly MultiArtifactSliceItem[],
  signal?: AbortSignal,
) => Promise<Uint8Array[][]>

type AuthBlobRequestFn = <T>(
  path: string,
  body?: Record<string, unknown>,
  plain?: 'blob',
  signal?: AbortSignal,
) => Promise<T>

const SLICE_BATCH_MAGIC = 'DAFPSL01'
const MAX_SLICES_PER_BATCH = 512
const MAX_ITEMS_PER_BATCH = 128
const MAX_BYTES_PER_BATCH = 12 * 1024 * 1024 // 12 MiB conservative ceiling (server cap 16 MiB)

export function unpackSliceBatch(buf: ArrayBuffer, expectedCount: number): Uint8Array[] {
  if (buf.byteLength < 12) {
    throw new Error('Artifact slice batch response is truncated.')
  }
  const view = new DataView(buf)
  let magic = ''
  for (let i = 0; i < 8; i++) magic += String.fromCharCode(view.getUint8(i))
  if (magic !== SLICE_BATCH_MAGIC) {
    throw new Error(`Invalid artifact slice batch magic: ${magic}`)
  }
  const count = view.getUint32(8, true)
  if (count !== expectedCount) {
    throw new Error(`Artifact slice batch count mismatch (${count} vs ${expectedCount}).`)
  }
  const out: Uint8Array[] = new Array(count)
  let off = 12
  for (let i = 0; i < count; i++) {
    if (off + 4 > buf.byteLength) {
      throw new Error('Artifact slice batch header truncated.')
    }
    const len = view.getUint32(off, true)
    off += 4
    if (off + len > buf.byteLength) {
      throw new Error('Artifact slice batch payload truncated.')
    }
    out[i] = new Uint8Array(buf, off, len)
    off += len
  }
  return out
}

interface SubBatch {
  payloadItems: { artifact_id: string; slices: [number, number][] }[]
  placements: { itemIndex: number; sliceIndices: number[]; cacheKeys: string[] }[]
  totalSlices: number
}

export function createMultiArtifactSliceFetcher(request: AuthBlobRequestFn): FetchMultiArtifactSlices {
  return async (items: readonly MultiArtifactSliceItem[], signal?: AbortSignal): Promise<Uint8Array[][]> => {
    if (!items.length) return []

    const results: Uint8Array[][] = items.map(it => new Array<Uint8Array>(it.slices.length))
    const itemKeys: string[][] = items.map(it =>
      it.slices.map(([off, len]) => makeSliceCacheKey(it.artifactId, off, len)),
    )
    const flatKeys: string[] = []
    for (const ks of itemKeys) {
      for (const k of ks) {
        if (k) flatKeys.push(k)
      }
    }

    const cached = flatKeys.length > 0 ? await getCachedSlices(flatKeys) : new Map<string, Uint8Array>()
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

    const batches: SubBatch[] = []
    let cur: SubBatch = { payloadItems: [], placements: [], totalSlices: 0 }
    let curBytes = 0

    const flush = () => {
      if (cur.totalSlices > 0) {
        batches.push(cur)
        cur = { payloadItems: [], placements: [], totalSlices: 0 }
        curBytes = 0
      }
    }

    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      const item = items[itemIndex]
      const slices = item.slices
      const keys = itemKeys[itemIndex]
      if (!slices.length) continue
      const missIndices: number[] = []
      for (let si = 0; si < slices.length; si++) {
        const hit = keys[si] ? cached.get(keys[si]) : undefined
        if (hit && hit.byteLength === slices[si][1]) {
          results[itemIndex][si] = hit
        } else {
          missIndices.push(si)
        }
      }
      let pos = 0
      while (pos < missIndices.length) {
        const firstMissLen = slices[missIndices[pos]][1]
        if (
          cur.payloadItems.length >= MAX_ITEMS_PER_BATCH
          || cur.totalSlices >= MAX_SLICES_PER_BATCH
          || (cur.totalSlices > 0 && curBytes + firstMissLen > MAX_BYTES_PER_BATCH)
        ) {
          flush()
        }
        const chunkSlices: [number, number][] = []
        const chunkIndices: number[] = []
        const chunkKeys: string[] = []
        while (pos < missIndices.length) {
          const si = missIndices[pos]
          const [off, len] = slices[si]
          if (
            cur.totalSlices + chunkSlices.length >= MAX_SLICES_PER_BATCH
            || (chunkSlices.length > 0 && curBytes + len > MAX_BYTES_PER_BATCH)
            || (cur.totalSlices > 0 && chunkSlices.length === 0 && curBytes + len > MAX_BYTES_PER_BATCH)
          ) {
            break
          }
          chunkSlices.push([off, len])
          chunkIndices.push(si)
          chunkKeys.push(keys[si])
          curBytes += len
          pos++
        }
        if (!chunkSlices.length) {
          // Single slice larger than soft byte cap: send solo in its own batch (server still caps at 8 MiB).
          const si = missIndices[pos++]
          const [off, len] = slices[si]
          chunkSlices.push([off, len])
          chunkIndices.push(si)
          chunkKeys.push(keys[si])
          curBytes += len
        }
        cur.payloadItems.push({ artifact_id: item.artifactId, slices: chunkSlices })
        cur.placements.push({ itemIndex, sliceIndices: chunkIndices, cacheKeys: chunkKeys })
        cur.totalSlices += chunkSlices.length
      }
    }
    flush()

    if (!batches.length) return results

    const runBatch = async (batch: SubBatch): Promise<void> => {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const blob = await request<Blob>(
        '/api/floorplan/artifacts/slices',
        { items: batch.payloadItems },
        'blob',
        signal,
      )
      const ab = await blob.arrayBuffer()
      const decoded = unpackSliceBatch(ab, batch.totalSlices)
      const toCache: { key: string; bytes: Uint8Array }[] = []
      let cursor = 0
      for (const pl of batch.placements) {
        const dest = results[pl.itemIndex]
        for (let k = 0; k < pl.sliceIndices.length; k++) {
          const bytes = decoded[cursor++]
          dest[pl.sliceIndices[k]] = bytes
          const ck = pl.cacheKeys[k]
          if (ck) toCache.push({ key: ck, bytes })
        }
      }
      if (toCache.length > 0) {
        void putCachedSlices(toCache)
      }
    }

    if (batches.length === 1) {
      await runBatch(batches[0])
      return results
    }

    const maxConcurrency = Math.min(4, batches.length)
    let nextIdx = 0
    const worker = async () => {
      while (true) {
        const idx = nextIdx++
        if (idx >= batches.length) return
        await runBatch(batches[idx])
      }
    }
    await Promise.all(Array.from({ length: maxConcurrency }, () => worker()))
    return results
  }
}

export function createArtifactBatchedSliceFetcher(request: AuthBlobRequestFn): FetchArtifactSlices {
  const multi = createMultiArtifactSliceFetcher(request)
  return async (artifactId: string, slices: readonly ArtifactByteSlice[], signal?: AbortSignal): Promise<Uint8Array[]> => {
    if (!slices.length) return []
    const [out] = await multi([{ artifactId, slices }], signal)
    return out
  }
}
