/**
 * Shared client helper for batched Floorplan binary pack slice reads (`POST /api/floorplan/artifacts/{id}/slices`).
 *
 * Automatically splits large requests into bounded batches (<= 256 slices, <= 1.8 MiB total bytes)
 * so 1 vCPU / 1 GB RAM OA servers never see full 3.5 MiB part downloads or HTTP request storms.
 */

export type FetchArtifactSlices = (
  artifactId: string,
  slices: [number, number][],
  signal?: AbortSignal,
) => Promise<Uint8Array[]>

type AuthBlobRequestFn = <T>(
  path: string,
  body?: Record<string, unknown>,
  plain?: 'blob',
  signal?: AbortSignal,
) => Promise<T>

const MAX_BATCH_SLICES = 256
const MAX_BATCH_BYTES = 1_800_000
const DASLICE_MAGIC = 'DASLICE1'

export function unpackSliceBatch(buf: ArrayBuffer, expectedCount: number): Uint8Array[] {
  const bytes = new Uint8Array(buf)
  if (bytes.byteLength < 12) {
    throw new Error('Truncated DASLICE1 batch response.')
  }
  const magic = String.fromCharCode(...bytes.subarray(0, 8))
  if (magic !== DASLICE_MAGIC) {
    throw new Error(`Unexpected slice batch magic: ${magic}`)
  }
  const dv = new DataView(buf)
  const count = dv.getUint32(8, true)
  if (count !== expectedCount) {
    throw new Error(`Slice batch count mismatch: expected ${expectedCount}, got ${count}.`)
  }
  const out: Uint8Array[] = new Array(count)
  let off = 12
  for (let i = 0; i < count; i++) {
    if (off + 4 > bytes.byteLength) {
      throw new Error('Truncated slice length header.')
    }
    const len = dv.getUint32(off, true)
    off += 4
    if (off + len > bytes.byteLength) {
      throw new Error('Truncated slice payload bytes.')
    }
    const copy = new Uint8Array(len)
    copy.set(bytes.subarray(off, off + len))
    out[i] = copy
    off += len
  }
  return out
}

export function createArtifactBatchedSliceFetcher(request: AuthBlobRequestFn): FetchArtifactSlices {
  return async (artifactId: string, slices: [number, number][], signal?: AbortSignal): Promise<Uint8Array[]> => {
    if (!slices.length) return []
    const url = `/api/floorplan/artifacts/${encodeURIComponent(artifactId)}/slices`
    const batches: [number, number][][] = []
    let current: [number, number][] = []
    let currentBytes = 0
    for (const sl of slices) {
      const len = sl[1]
      if (current.length > 0 && (current.length >= MAX_BATCH_SLICES || currentBytes + len > MAX_BATCH_BYTES)) {
        batches.push(current)
        current = []
        currentBytes = 0
      }
      current.push(sl)
      currentBytes += len
    }
    if (current.length > 0) batches.push(current)

    if (batches.length === 1) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const blob = await request<Blob>(url, { slices: batches[0] }, 'blob', signal)
      const ab = await blob.arrayBuffer()
      return unpackSliceBatch(ab, batches[0].length)
    }

    const batchResults: Uint8Array[][] = new Array(batches.length)
    const maxConcurrency = Math.min(4, batches.length)
    let nextIndex = 0
    const worker = async () => {
      while (true) {
        const idx = nextIndex++
        if (idx >= batches.length) return
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        const batch = batches[idx]
        const blob = await request<Blob>(url, { slices: batch }, 'blob', signal)
        const ab = await blob.arrayBuffer()
        batchResults[idx] = unpackSliceBatch(ab, batch.length)
      }
    }
    await Promise.all(Array.from({ length: maxConcurrency }, () => worker()))
    const out: Uint8Array[] = []
    for (const group of batchResults) {
      for (const item of group) out.push(item)
    }
    return out
  }
}
