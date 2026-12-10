/**
 * Multi-artifact batched byte-slice client for Floorplan binary packs.
 *
 * Packs byte ranges across 1..N artifacts into minimal `POST /api/floorplan/artifacts/slices`
 * requests (1 server auth + 1 PostgreSQL `LATERAL unnest` TOAST slice query) and unpacks the
 * compact `DAFPSL01` binary response without downloading untouched full part blobs.
 */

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
  placements: { itemIndex: number; sliceStart: number; sliceCount: number }[]
  totalSlices: number
}

export function createMultiArtifactSliceFetcher(request: AuthBlobRequestFn): FetchMultiArtifactSlices {
  return async (items: readonly MultiArtifactSliceItem[], signal?: AbortSignal): Promise<Uint8Array[][]> => {
    if (!items.length) return []

    const results: Uint8Array[][] = items.map(it => new Array<Uint8Array>(it.slices.length))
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
      if (!slices.length) continue
      let pos = 0
      while (pos < slices.length) {
        if (
          cur.payloadItems.length >= MAX_ITEMS_PER_BATCH
          || cur.totalSlices >= MAX_SLICES_PER_BATCH
          || (cur.totalSlices > 0 && curBytes + slices[pos][1] > MAX_BYTES_PER_BATCH)
        ) {
          flush()
        }
        const chunkSlices: [number, number][] = []
        const sliceStart = pos
        while (pos < slices.length) {
          const [off, len] = slices[pos]
          if (
            cur.totalSlices + chunkSlices.length >= MAX_SLICES_PER_BATCH
            || (chunkSlices.length > 0 && curBytes + len > MAX_BYTES_PER_BATCH)
            || (cur.totalSlices > 0 && chunkSlices.length === 0 && curBytes + len > MAX_BYTES_PER_BATCH)
          ) {
            break
          }
          chunkSlices.push([off, len])
          curBytes += len
          pos++
        }
        if (!chunkSlices.length) {
          // Single slice larger than soft byte cap: send solo in its own batch (server still caps at 8 MiB).
          const [off, len] = slices[pos++]
          chunkSlices.push([off, len])
          curBytes += len
        }
        cur.payloadItems.push({ artifact_id: item.artifactId, slices: chunkSlices })
        cur.placements.push({ itemIndex, sliceStart, sliceCount: chunkSlices.length })
        cur.totalSlices += chunkSlices.length
      }
    }
    flush()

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
      let cursor = 0
      for (const pl of batch.placements) {
        const dest = results[pl.itemIndex]
        for (let k = 0; k < pl.sliceCount; k++) {
          dest[pl.sliceStart + k] = decoded[cursor++]
        }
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
