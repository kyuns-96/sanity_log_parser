/**
 * Bounded, idle-reclaimed Web Worker pool for batch zlib decompression of Floorplan binary packs.
 *
 * - Uses Vite static module workers (`new URL('./cellPackInflate.worker.ts', import.meta.url)`)
 *   so it complies strictly with `Content-Security-Policy: script-src 'self'`.
 * - Automatically terminates idle workers after 15 s so tabs never leak background threads.
 * - Gracefully falls back to time-sliced main-thread `inflateZlibInto` if Workers are unavailable
 *   or blocked by browser policy.
 */

import {
  runBatchInflateCore,
  type InflateBatchWorkerRequest,
  type InflateBatchWorkerResponse,
} from './cellPackInflate.worker'

export interface BatchInflateInput {
  /** Compressed byte buffer containing all slices (will be copied once for zero-retention transfer). */
  srcBytes: Uint8Array
  /** Byte offsets relative to `srcBytes` (not `srcBytes.buffer`). */
  srcOffsets: Uint32Array
  /** Compressed byte lengths of each slice. */
  srcLengths: Uint32Array
  /** Expected uncompressed byte lengths (0 when unknown). */
  expectedLengths: Uint32Array
  /** Maximum slab size in bytes (default 2 MiB) for GC-friendly LRU eviction. */
  maxSlabBytes?: number
}

export interface BatchInflateResult {
  slabViews: Uint8Array[]
  outSlabIndex: Int32Array
  outOffsets: Uint32Array
  outLengths: Uint32Array
}

interface WorkerSlot {
  worker: Worker
  busy: boolean
  verified: boolean
  activeReqId: number
}

interface PendingJob {
  req: InflateBatchWorkerRequest
  resolve: (res: BatchInflateResult) => void
  reject: (err: unknown) => void
}

const DEFAULT_MAX_SLAB_BYTES = 2 * 1024 * 1024 // 2 MiB per slab
const IDLE_TERMINATE_MS = 15_000

let workersDisabled = typeof Worker === 'undefined' || typeof window === 'undefined'
const slots: WorkerSlot[] = []
const queue: PendingJob[] = []
const inflightById = new Map<number, { slot: WorkerSlot; job: PendingJob }>()
let nextJobId = 1
let idleTimer: ReturnType<typeof setTimeout> | null = null

function getMaxWorkers(): number {
  const hc = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
    ? navigator.hardwareConcurrency
    : 4
  return Math.max(1, Math.min(4, hc - 1))
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleTerminate(): void {
  clearIdleTimer()
  if (inflightById.size > 0 || queue.length > 0 || slots.length === 0) return
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (inflightById.size > 0 || queue.length > 0) return
    terminateAllWorkers()
  }, IDLE_TERMINATE_MS)
}

function terminateAllWorkers(): void {
  clearIdleTimer()
  while (slots.length > 0) {
    const s = slots.pop()!
    try {
      s.worker.terminate()
    } catch {
      // Ignore cleanup errors
    }
  }
}

function toResult(res: InflateBatchWorkerResponse): BatchInflateResult {
  const slabViews = new Array<Uint8Array>(res.slabs.length)
  for (let i = 0; i < res.slabs.length; i++) {
    slabViews[i] = new Uint8Array(res.slabs[i])
  }
  return {
    slabViews,
    outSlabIndex: res.outSlabIndex,
    outOffsets: res.outOffsets,
    outLengths: res.outLengths,
  }
}

function spawnWorkerSlot(): WorkerSlot | null {
  if (workersDisabled) return null
  try {
    const worker = new Worker(new URL('./cellPackInflate.worker.ts', import.meta.url), {
      type: 'module',
    })
    const slot: WorkerSlot = { worker, busy: false, verified: false, activeReqId: 0 }
    worker.onmessage = (ev: MessageEvent<InflateBatchWorkerResponse>) => {
      const res = ev.data
      const entry = inflightById.get(res.id)
      slot.busy = false
      slot.verified = true
      slot.activeReqId = 0
      if (entry) {
        inflightById.delete(res.id)
        entry.job.resolve(toResult(res))
      }
      pumpQueue()
    }
    worker.onerror = () => {
      // Permanently disable workers for this tab if CSP/bundler blocks execution, and re-run queued jobs on main thread
      workersDisabled = true
      const idx = slots.indexOf(slot)
      if (idx >= 0) slots.splice(idx, 1)
      try {
        worker.terminate()
      } catch {
        // Ignore
      }
      const failedId = slot.activeReqId
      slot.busy = false
      slot.activeReqId = 0
      const entry = failedId ? inflightById.get(failedId) : undefined
      if (entry) {
        inflightById.delete(failedId)
        try {
          entry.job.resolve(toResult(runBatchInflateCore(entry.job.req)))
        } catch (err) {
          entry.job.reject(err)
        }
      }
      // Drain remaining queued jobs synchronously on main-thread fallback
      while (queue.length > 0) {
        const pending = queue.shift()!
        try {
          pending.resolve(toResult(runBatchInflateCore(pending.req)))
        } catch (err) {
          pending.reject(err)
        }
      }
    }
    slots.push(slot)
    return slot
  } catch {
    workersDisabled = true
    return null
  }
}

function pumpQueue(): void {
  if (queue.length === 0) {
    scheduleIdleTerminate()
    return
  }
  clearIdleTimer()

  while (queue.length > 0) {
    let free = slots.find(s => !s.busy) ?? null
    if (!free && slots.length < getMaxWorkers()) {
      free = spawnWorkerSlot()
    }
    if (!free) {
      if (workersDisabled) {
        while (queue.length > 0) {
          const pending = queue.shift()!
          try {
            pending.resolve(toResult(runBatchInflateCore(pending.req)))
          } catch (err) {
            pending.reject(err)
          }
        }
      }
      return
    }
    const job = queue.shift()!
    free.busy = true
    free.activeReqId = job.req.id
    inflightById.set(job.req.id, { slot: free, job })
    try {
      // Only transfer ownership after this worker has successfully handled its first message;
      // if CSP or bundler loading rejects the first message via `onerror`, `job.req.srcBuf`
      // stays intact for transparent main-thread fallback.
      if (free.verified) {
        free.worker.postMessage(job.req, [
          job.req.srcBuf,
          job.req.srcOffsets.buffer,
          job.req.srcLengths.buffer,
          job.req.expectedLengths.buffer,
        ])
      } else {
        free.worker.postMessage(job.req)
      }
    } catch {
      inflightById.delete(job.req.id)
      free.busy = false
      free.activeReqId = 0
      workersDisabled = true
      try {
        job.resolve(toResult(runBatchInflateCore(job.req)))
      } catch (err) {
        job.reject(err)
      }
    }
  }
}

/**
 * Inflate a batch of zlib slices belonging to a contiguous compressed buffer (`srcBytes`).
 * Executes off the main thread in the Worker pool when available, returning zero-copy
 * 2-byte-aligned output slab views.
 */
export function inflateSliceBatchOffThread(input: BatchInflateInput): Promise<BatchInflateResult> {
  const { srcBytes, srcOffsets, srcLengths, expectedLengths } = input
  const maxSlabBytes = input.maxSlabBytes ?? DEFAULT_MAX_SLAB_BYTES

  // Trim transfer copy to the exact min..max byte span referenced by this batch
  let minOff = srcBytes.byteLength
  let maxEnd = 0
  const count = srcOffsets.length
  for (let i = 0; i < count; i++) {
    const off = srcOffsets[i]
    const end = off + srcLengths[i]
    if (off < minOff) minOff = off
    if (end > maxEnd) maxEnd = end
  }
  if (minOff >= maxEnd || count === 0) {
    return Promise.resolve({
      slabViews: [],
      outSlabIndex: new Int32Array(count).fill(-1),
      outOffsets: new Uint32Array(count),
      outLengths: new Uint32Array(count),
    })
  }

  const shiftedOffsets = new Uint32Array(count)
  if (minOff === 0) {
    shiftedOffsets.set(srcOffsets)
  } else {
    for (let i = 0; i < count; i++) shiftedOffsets[i] = srcOffsets[i] - minOff
  }
  const lengthsCopy = new Uint32Array(srcLengths)
  const expectedCopy = new Uint32Array(expectedLengths)
  const spanSlice = srcBytes.subarray(minOff, maxEnd)
  const srcBuf = spanSlice.slice().buffer

  const req: InflateBatchWorkerRequest = {
    id: nextJobId++,
    srcBuf,
    srcOffsets: shiftedOffsets,
    srcLengths: lengthsCopy,
    expectedLengths: expectedCopy,
    maxSlabBytes,
  }

  if (workersDisabled) {
    return Promise.resolve(toResult(runBatchInflateCore(req)))
  }

  return new Promise<BatchInflateResult>((resolve, reject) => {
    queue.push({ req, resolve, reject })
    pumpQueue()
  })
}
