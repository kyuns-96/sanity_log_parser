/**
 * Dedicated module Web Worker (CSP `script-src 'self'` compliant via Vite static worker bundle)
 * for batch-inflating zlib slices from a Floorplan binary pack part directly into 2-byte-aligned
 * transferable slabs.
 */

import { createInflateScratch, inflateZlibInto, inflateZlibSync } from './fastInflate'

export interface InflateBatchWorkerRequest {
  id: number
  srcBuf: ArrayBuffer
  srcOffsets: Uint32Array
  srcLengths: Uint32Array
  expectedLengths: Uint32Array
  maxSlabBytes: number
}

export interface InflateBatchWorkerResponse {
  id: number
  slabs: ArrayBuffer[]
  outSlabIndex: Int32Array
  outOffsets: Uint32Array
  outLengths: Uint32Array
}

const workerScratch = createInflateScratch()

function alignEven(v: number): number {
  return (v + 1) & ~1
}

export function runBatchInflateCore(req: InflateBatchWorkerRequest): InflateBatchWorkerResponse {
  const src = new Uint8Array(req.srcBuf)
  const { srcOffsets, srcLengths, expectedLengths, maxSlabBytes } = req
  const count = srcOffsets.length
  const outSlabIndex = new Int32Array(count)
  outSlabIndex.fill(-1)
  const outOffsets = new Uint32Array(count)
  const outLengths = new Uint32Array(count)
  const slabs: ArrayBuffer[] = []

  // First pass: assign known-size slices to fixed-cap 2-byte-aligned slabs so we allocate
  // O(totalBytes / maxSlabBytes) buffers (typically 1..6) instead of 30,000 individual ArrayBuffers.
  const cap = Math.max(65_536, maxSlabBytes | 0)
  const slabSizes: number[] = []
  let curSlabIdx = -1
  let curSlabPos = 0

  for (let i = 0; i < count; i++) {
    const exp = expectedLengths[i]
    if (exp === 0) continue
    const alignedExp = alignEven(exp)
    if (curSlabIdx < 0 || (curSlabPos > 0 && curSlabPos + alignedExp > cap)) {
      if (curSlabIdx >= 0) slabSizes.push(curSlabPos)
      curSlabIdx += 1
      curSlabPos = 0
    }
    outSlabIndex[i] = curSlabIdx
    outOffsets[i] = curSlabPos
    curSlabPos += alignedExp
  }
  if (curSlabIdx >= 0) slabSizes.push(curSlabPos)

  const slabViews: Uint8Array[] = new Array(slabSizes.length)
  for (let s = 0; s < slabSizes.length; s++) {
    const buf = new ArrayBuffer(slabSizes[s])
    slabs.push(buf)
    slabViews[s] = new Uint8Array(buf)
  }

  for (let i = 0; i < count; i++) {
    const off = srcOffsets[i]
    const len = srcLengths[i]
    const exp = expectedLengths[i]
    if (off + len > src.byteLength || len < 6) {
      outSlabIndex[i] = -1
      continue
    }
    if (exp > 0) {
      const sIdx = outSlabIndex[i]
      const dstOff = outOffsets[i]
      try {
        const written = inflateZlibInto(src, off, len, slabViews[sIdx], dstOff, exp, workerScratch)
        outLengths[i] = written
      } catch {
        // Mark failed so the main thread can transparently retry with native DecompressionStream
        outSlabIndex[i] = -1
        outLengths[i] = 0
      }
    } else {
      try {
        const decoded = inflateZlibSync(src.subarray(off, off + len), undefined, workerScratch)
        const detached = decoded.byteOffset === 0 && decoded.byteLength === decoded.buffer.byteLength
          ? (decoded.buffer as ArrayBuffer)
          : decoded.slice().buffer
        const sIdx = slabs.length
        slabs.push(detached)
        outSlabIndex[i] = sIdx
        outOffsets[i] = 0
        outLengths[i] = decoded.byteLength
      } catch {
        outSlabIndex[i] = -1
        outLengths[i] = 0
      }
    }
  }

  return {
    id: req.id,
    slabs,
    outSlabIndex,
    outOffsets,
    outLengths,
  }
}

// Worker runtime listener (skipped if imported directly in main thread / tests)
const workerSelf = (typeof self !== 'undefined' && typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function' && typeof window === 'undefined')
  ? (self as unknown as {
      onmessage: ((ev: MessageEvent<InflateBatchWorkerRequest>) => void) | null
      postMessage: (msg: InflateBatchWorkerResponse, transfer?: Transferable[]) => void
    })
  : null

if (workerSelf) {
  workerSelf.onmessage = (ev: MessageEvent<InflateBatchWorkerRequest>) => {
    const res = runBatchInflateCore(ev.data)
    const transfers: Transferable[] = [
      ...res.slabs,
      res.outSlabIndex.buffer,
      res.outOffsets.buffer,
      res.outLengths.buffer,
    ]
    workerSelf.postMessage(res, transfers)
  }
}
