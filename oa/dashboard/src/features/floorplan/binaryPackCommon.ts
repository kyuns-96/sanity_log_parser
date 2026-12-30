/**
 * Shared binary pack primitives for Design Atlas client-side decoders:
 * - Fast table-driven RFC-1950/1951 synchronous inflate (<= 32 KiB) & off-thread Worker pool
 *   with transparent native `DecompressionStream` (`deflate` / `gzip`) fallback
 * - 16-byte `<8sHHI` (`magic[8], version, artifact_type, body_length`) DAFP frame unpacker & JSON index decoder
 * - Two-tier bounded LRU `PartBodyCache` with batched `fetchMultiSlices`, pipelined part prefetch,
 *   concurrency-capped full-part loads, and zero-copy Worker slab decompression
 */

import { inflateSliceBatchOffThread } from './cellPackWorkerPool'
import { inflateZlibSync } from './fastInflate'
import type { FetchMultiArtifactSlices, MultiArtifactSliceItem } from './packSliceClient'
import i18n from '@/lib/i18n'

export const DAFP_FRAME_HEADER_SIZE = 16
export const DAFP_ARTIFACT_TYPE_INDEX = 1
export const DAFP_ARTIFACT_TYPE_PART = 2

export type FetchBinaryArtifactBytes = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>
export type FetchBinaryArtifactSlice = (
  artifactId: string,
  byteOffset: number,
  byteLength: number,
  signal?: AbortSignal,
) => Promise<ArrayBuffer>

export interface DafpFrameSpec {
  magic: string
  label: string
  allowedVersions?: readonly number[]
  expectedArtifactType?: number
  allowedArtifactTypes?: readonly number[]
}

export interface UnpackedDafpFrame {
  version: number
  artifactType: number
  body: Uint8Array
}

export interface PartSliceRef {
  partNo: number
  offset: number
  length: number
}

const utf8Decoder = new TextDecoder('utf-8')
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

export function quantizeU16(val: number, lo: number, hi: number): number {
  const span = hi - lo
  if (span <= 1e-9) return 0
  const q = Math.round(((val - lo) / span) * 65535)
  return q < 0 ? 0 : q > 65535 ? 65535 : q
}

export function dequantizeU16(q: number, lo: number, hi: number): number {
  return lo + (q / 65535) * (hi - lo)
}

export function readUvarint(buf: Uint8Array, pos: number): [number, number] {
  const n = buf.byteLength
  if (pos >= n) throw new Error('Truncated uvarint stream.')
  let b = buf[pos++]
  if (b < 0x80) return [b, pos]
  let val = b & 0x7f
  let mult = 128
  let steps = 1
  while (true) {
    if (pos >= n) throw new Error('Truncated uvarint stream.')
    b = buf[pos++]
    val += (b & 0x7f) * mult
    if (b < 0x80) return [val, pos]
    mult *= 128
    steps++
    if (steps > 9) throw new Error('Corrupt uvarint overflow.')
  }
}

export function readUvarints(buf: Uint8Array, startPos: number, count: number): [number[], number] {
  const values = new Array<number>(count)
  let pos = startPos
  for (let i = 0; i < count; i++) {
    ;[values[i], pos] = readUvarint(buf, pos)
  }
  return [values, pos]
}

export function readSvarint(buf: Uint8Array, pos: number): [number, number] {
  const [u, next] = readUvarint(buf, pos)
  return [u % 2 === 0 ? u / 2 : -((u + 1) / 2), next]
}

export function readSvarints(
  buf: Uint8Array,
  startPos: number,
  count: number,
  delta = false,
): [number[], number] {
  const values = new Array<number>(count)
  let pos = startPos
  let prev = 0
  for (let i = 0; i < count; i++) {
    let v: number
    ;[v, pos] = readSvarint(buf, pos)
    if (delta) {
      v = prev + v
      prev = v
    }
    values[i] = v
  }
  return [values, pos]
}

function growScratchBytes(buf: Uint8Array, minSize: number, copyLen: number): Uint8Array {
  let nextCap = Math.max(256, buf.length)
  while (nextCap < minSize) nextCap *= 2
  const next = new Uint8Array(nextCap)
  if (copyLen > 0) next.set(buf.subarray(0, copyLen), 0)
  return next
}

export type FrontCodedHeaderMode = 'varint' | 'u16_u16' | 'u8_u16'

export function decodeFrontCodedStrings(
  buf: Uint8Array,
  startPos: number,
  count: number,
  mode: FrontCodedHeaderMode = 'varint',
): [string[], number] {
  if (count <= 0) return [[], startPos]
  const n = buf.byteLength
  const dv = mode === 'varint' ? null : new DataView(buf.buffer, buf.byteOffset, n)
  let pos = startPos
  let scratch: Uint8Array = new Uint8Array(1024)
  let prevLen = 0
  let packed: Uint8Array = new Uint8Array(Math.max(256, count * 24))
  let pPos = 0
  let hasNullByte = false
  const offsets = new Uint32Array(count + 1)

  for (let i = 0; i < count; i++) {
    let lcp: number
    let slen: number
    if (mode === 'varint') {
      ;[lcp, pos] = readUvarint(buf, pos)
      ;[slen, pos] = readUvarint(buf, pos)
    } else if (mode === 'u16_u16') {
      if (pos + 4 > n) throw new Error('Truncated front-coded string header.')
      lcp = dv!.getUint16(pos, true)
      slen = dv!.getUint16(pos + 2, true)
      pos += 4
    } else {
      if (pos + 3 > n) throw new Error('Truncated front-coded string header.')
      lcp = buf[pos]
      slen = dv!.getUint16(pos + 1, true)
      pos += 3
    }
    if (lcp > prevLen || pos + slen > n) {
      throw new Error('Corrupt front-coded string column.')
    }
    const curLen = lcp + slen
    if (curLen > scratch.length) scratch = growScratchBytes(scratch, curLen, lcp)
    if (slen > 0) {
      for (let k = pos; k < pos + slen; k++) {
        if (buf[k] === 0) hasNullByte = true
      }
      scratch.set(buf.subarray(pos, pos + slen), lcp)
      pos += slen
    }
    prevLen = curLen
    const need = pPos + (i > 0 ? 1 : 0) + curLen
    if (need > packed.length) packed = growScratchBytes(packed, need, pPos)
    if (i > 0) packed[pPos++] = 0
    const startOff = pPos
    if (curLen > 0) {
      packed.set(scratch.subarray(0, curLen), pPos)
      pPos += curLen
    }
    offsets[i] = startOff
  }
  offsets[count] = pPos + 1

  if (!hasNullByte) {
    return [utf8Decoder.decode(packed.subarray(0, pPos)).split('\0'), pos]
  }
  const out = new Array<string>(count)
  for (let i = 0; i < count; i++) {
    const s = offsets[i]
    const e = offsets[i + 1] - 1
    out[i] = utf8Decoder.decode(packed.subarray(s, e))
  }
  return [out, pos]
}

export function readLeU16Array(raw: Uint8Array, byteOffset: number, count: number): Uint16Array {
  if (IS_LITTLE_ENDIAN && ((raw.byteOffset + byteOffset) & 1) === 0) {
    return new Uint16Array(raw.buffer, raw.byteOffset + byteOffset, count)
  }
  if (IS_LITTLE_ENDIAN) {
    const cp = raw.slice(byteOffset, byteOffset + count * 2)
    return new Uint16Array(cp.buffer, 0, count)
  }
  const out = new Uint16Array(count)
  const dv = new DataView(raw.buffer, raw.byteOffset + byteOffset, count * 2)
  for (let i = 0; i < count; i++) out[i] = dv.getUint16(i * 2, true)
  return out
}

export function readLeU32Array(raw: Uint8Array, byteOffset: number, count: number): Uint32Array {
  if (IS_LITTLE_ENDIAN && ((raw.byteOffset + byteOffset) & 3) === 0) {
    return new Uint32Array(raw.buffer, raw.byteOffset + byteOffset, count)
  }
  if (IS_LITTLE_ENDIAN) {
    const cp = raw.slice(byteOffset, byteOffset + count * 4)
    return new Uint32Array(cp.buffer, 0, count)
  }
  const out = new Uint32Array(count)
  const dv = new DataView(raw.buffer, raw.byteOffset + byteOffset, count * 4)
  for (let i = 0; i < count; i++) out[i] = dv.getUint32(i * 4, true)
  return out
}

export function readLeI32Array(raw: Uint8Array, byteOffset: number, count: number): Int32Array {
  if (IS_LITTLE_ENDIAN && ((raw.byteOffset + byteOffset) & 3) === 0) {
    return new Int32Array(raw.buffer, raw.byteOffset + byteOffset, count)
  }
  if (IS_LITTLE_ENDIAN) {
    const cp = raw.slice(byteOffset, byteOffset + count * 4)
    return new Int32Array(cp.buffer, 0, count)
  }
  const out = new Int32Array(count)
  const dv = new DataView(raw.buffer, raw.byteOffset + byteOffset, count * 4)
  for (let i = 0; i < count; i++) out[i] = dv.getInt32(i * 4, true)
  return out
}

async function decompressBytes(
  compressed: Uint8Array,
  format: 'deflate' | 'gzip',
  unsupportedMessage: string,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(unsupportedMessage)
  }
  const part = (compressed.buffer instanceof ArrayBuffer
    && compressed.byteOffset === 0
    && compressed.byteLength === compressed.buffer.byteLength)
    ? compressed.buffer
    : compressed.slice().buffer
  const stream = new Blob([part]).stream().pipeThrough(new DecompressionStream(format))
  const outBuf = await new Response(stream).arrayBuffer()
  return new Uint8Array(outBuf)
}

const FAST_SYNC_INFLATE_MAX_BYTES = 32_768 // Native C++ DecompressionStream wins above ~32 KiB single streams
const WORKER_BATCH_MIN_ITEMS = 24
const MAX_CONCURRENT_PART_LOADS = 6

export function inflateZlibNative(compressed: Uint8Array): Promise<Uint8Array> {
  return decompressBytes(
    compressed,
    'deflate',
    'Browser does not support DecompressionStream("deflate").',
  )
}

export function inflateZlib(compressed: Uint8Array, expectedLen?: number): Promise<Uint8Array> {
  if (compressed.byteLength <= FAST_SYNC_INFLATE_MAX_BYTES) {
    try {
      return Promise.resolve(inflateZlibSync(compressed, expectedLen))
    } catch {
      // Fall back to native DecompressionStream on FDICT or non-standard streams
    }
  }
  return inflateZlibNative(compressed)
}

export function inflateGzip(compressed: Uint8Array): Promise<Uint8Array> {
  return decompressBytes(
    compressed,
    'gzip',
    i18n.t('이 브라우저는 DecompressionStream(gzip)을 지원하지 않습니다.'),
  )
}

export function unpackDafpFrame(buf: ArrayBuffer | Uint8Array, spec: DafpFrameSpec): UnpackedDafpFrame {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (bytes.byteLength < DAFP_FRAME_HEADER_SIZE) {
    throw new Error(`${spec.label} artifact is truncated.`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let magic = ''
  for (let i = 0; i < 8; i++) magic += String.fromCharCode(bytes[i])
  if (magic !== spec.magic) {
    throw new Error(`Invalid ${spec.label.toLowerCase()} magic: ${magic}`)
  }
  const version = view.getUint16(8, true)
  const allowedVersions = spec.allowedVersions ?? [1]
  if (!allowedVersions.includes(version)) {
    throw new Error(`Unsupported ${spec.label.toLowerCase()} version: ${version}`)
  }
  const artifactType = view.getUint16(10, true)
  if (spec.expectedArtifactType !== undefined && artifactType !== spec.expectedArtifactType) {
    throw new Error(
      `Expected ${spec.label.toLowerCase()} frame (artifact_type=${spec.expectedArtifactType}, got ${artifactType}).`,
    )
  }
  if (spec.allowedArtifactTypes && !spec.allowedArtifactTypes.includes(artifactType)) {
    throw new Error(`Unsupported ${spec.label.toLowerCase()} artifact_type: ${artifactType}`)
  }
  const bodyLength = view.getUint32(12, true)
  if (bodyLength !== bytes.byteLength - DAFP_FRAME_HEADER_SIZE) {
    throw new Error(
      `${spec.label} body length mismatch (${bodyLength} vs ${bytes.byteLength - DAFP_FRAME_HEADER_SIZE}).`,
    )
  }
  return {
    version,
    artifactType,
    body: bytes.subarray(DAFP_FRAME_HEADER_SIZE, DAFP_FRAME_HEADER_SIZE + bodyLength),
  }
}

export async function decodeDafpJsonIndex<T>(
  buf: ArrayBuffer | Uint8Array,
  spec: Omit<DafpFrameSpec, 'expectedArtifactType'>,
): Promise<T> {
  const { body } = unpackDafpFrame(buf, {
    ...spec,
    expectedArtifactType: DAFP_ARTIFACT_TYPE_INDEX,
  })
  const raw = await inflateZlib(body)
  return JSON.parse(utf8Decoder.decode(raw)) as T
}

export interface PartBodyCacheOptions {
  frameSpec: Omit<DafpFrameSpec, 'expectedArtifactType'>
  fetchBytes: FetchBinaryArtifactBytes | null
  fetchSlice?: FetchBinaryArtifactSlice | null
  fetchMultiSlices?: FetchMultiArtifactSlices | null
  maxCacheBytes?: number
  headerSize?: number
  primaryCache?: Map<unknown, { byteSize: number }>
  onPendingChange?: () => void
}

export interface PartPrefetchHandle {
  readonly completed: Map<number, Uint8Array>
  readonly inflight: Map<number, Promise<Uint8Array>>
  abort: () => void
  stopUnstarted: () => void
}

/**
 * Overlap the first few immutable data-part GETs with index download/JSON parsing so
 * HTTP/1.1 connection slots don't sit idle waiting for index decode + React commit.
 * Unstarted parts are cancelled cleanly when handed off or aborted.
 */
export function startPartPrefetch(opts: {
  parts: readonly { part_no: number; artifact_id: string; byte_length?: number }[]
  fetchBytes: FetchBinaryArtifactBytes
  frameSpec: Omit<DafpFrameSpec, 'expectedArtifactType'>
  signal?: AbortSignal
  maxParts?: number
  maxTotalBytes?: number
}): PartPrefetchHandle {
  const completed = new Map<number, Uint8Array>()
  const inflight = new Map<number, Promise<Uint8Array>>()
  const ctrl = new AbortController()
  let stopped = false

  const abort = () => {
    stopped = true
    if (!ctrl.signal.aborted) ctrl.abort()
  }
  if (opts.signal) {
    if (opts.signal.aborted) {
      abort()
    } else {
      opts.signal.addEventListener('abort', abort, { once: true })
    }
  }

  const maxParts = Math.max(0, opts.maxParts ?? 4)
  const maxTotalBytes = opts.maxTotalBytes ?? (48 * 1024 * 1024)
  if (!stopped && maxParts > 0 && opts.parts.length > 0) {
    const sorted = [...opts.parts].sort((a, b) => a.part_no - b.part_no)
    let launched = 0
    let launchedBytes = 0
    for (const p of sorted) {
      if (launched >= maxParts) break
      const blen = p.byte_length ?? 0
      if (launched > 0 && blen > 0 && launchedBytes + blen > maxTotalBytes) break
      launched += 1
      launchedBytes += blen
      const partNo = p.part_no
      const promise = opts.fetchBytes(p.artifact_id, ctrl.signal)
        .then(buf => {
          const { body } = unpackDafpFrame(buf, {
            ...opts.frameSpec,
            expectedArtifactType: DAFP_ARTIFACT_TYPE_PART,
          })
          const copy = new Uint8Array(body.byteLength)
          copy.set(body)
          if (!ctrl.signal.aborted) {
            completed.set(partNo, copy)
          }
          return copy
        })
        .finally(() => {
          inflight.delete(partNo)
        })
      // Prevent unhandled rejection if caller aborts or never awaits this speculative part
      promise.catch(() => {})
      inflight.set(partNo, promise)
    }
  }

  return {
    completed,
    inflight,
    abort,
    stopUnstarted: () => {
      stopped = true
      if (opts.signal) {
        opts.signal.removeEventListener('abort', abort)
      }
    },
  }
}

export class PartBodyCache {
  readonly partArtifactIds = new Map<number, string>()
  private readonly frameSpec: Omit<DafpFrameSpec, 'expectedArtifactType'>
  private readonly fetchBytes: FetchBinaryArtifactBytes | null
  private readonly fetchSlice: FetchBinaryArtifactSlice | null
  private readonly fetchMultiSlices: FetchMultiArtifactSlices | null
  private readonly maxCacheBytes: number
  private readonly headerSize: number
  private readonly primaryCache: Map<unknown, { byteSize: number }> | null
  private readonly onPendingChange?: () => void
  private readonly partCache = new Map<number, Uint8Array>()
  private readonly partInflight = new Map<number, Promise<Uint8Array>>()
  private readonly abortCtrl = new AbortController()
  private readonly partFetchQueue: (() => void)[] = []
  private activePartFetches = 0
  private readonly adoptedAborters: (() => void)[] = []
  private cachedBytes = 0
  private disposed = false

  constructor(opts: PartBodyCacheOptions) {
    this.frameSpec = opts.frameSpec
    this.fetchBytes = opts.fetchBytes
    this.fetchSlice = opts.fetchSlice ?? null
    this.fetchMultiSlices = opts.fetchMultiSlices ?? null
    this.maxCacheBytes = opts.maxCacheBytes ?? Infinity
    this.headerSize = opts.headerSize ?? DAFP_FRAME_HEADER_SIZE
    this.primaryCache = opts.primaryCache ?? null
    this.onPendingChange = opts.onPendingChange
  }

  get hasFetchers(): boolean {
    return Boolean(this.fetchMultiSlices || this.fetchSlice || this.fetchBytes)
  }

  get hasPendingParts(): boolean {
    return this.partInflight.size > 0
  }

  get totalCachedBytes(): number {
    return this.cachedBytes
  }

  hasPart(partNo: number): boolean {
    return this.partCache.has(partNo)
  }

  addParts(parts: readonly { part_no: number; artifact_id: string }[] | null | undefined): void {
    if (!parts) return
    for (const p of parts) this.partArtifactIds.set(p.part_no, p.artifact_id)
  }

  /** Adopt completed & in-flight speculative part fetches started while index was loading. */
  adoptPrefetched(handle: PartPrefetchHandle): void {
    if (this.disposed) {
      handle.abort()
      return
    }
    handle.stopUnstarted()
    this.adoptedAborters.push(handle.abort)
    for (const [partNo, body] of handle.completed) {
      if (!this.partCache.has(partNo)) {
        this.partCache.set(partNo, body)
        this.cachedBytes += body.byteLength
      }
    }
    let addedInflight = false
    for (const [partNo, basePromise] of handle.inflight) {
      if (this.partCache.has(partNo) || this.partInflight.has(partNo)) continue
      const wrapped = basePromise
        .then(copy => {
          if (!this.disposed && !this.partCache.has(partNo)) {
            this.partCache.set(partNo, copy)
            this.cachedBytes += copy.byteLength
            this.evictIfNeeded()
          }
          return copy
        })
        .finally(() => {
          this.partInflight.delete(partNo)
          this.onPendingChange?.()
        })
      wrapped.catch(() => {})
      this.partInflight.set(partNo, wrapped)
      addedInflight = true
    }
    this.evictIfNeeded()
    if (addedInflight) this.onPendingChange?.()
  }

  setPreloadedPart(partNo: number, body: Uint8Array, countBytes = true): void {
    this.partCache.set(partNo, body)
    if (countBytes) this.cachedBytes += body.byteLength
  }

  addCachedBytes(bytes: number): void {
    this.cachedBytes += bytes
  }

  dispose(): void {
    this.disposed = true
    if (!this.abortCtrl.signal.aborted) this.abortCtrl.abort()
    while (this.adoptedAborters.length > 0) {
      try {
        this.adoptedAborters.pop()!()
      } catch {
        // Ignore abort errors
      }
    }
    this.partFetchQueue.length = 0
    this.partCache.clear()
    this.partInflight.clear()
    this.cachedBytes = 0
  }

  evictIfNeeded(): void {
    if (this.cachedBytes <= this.maxCacheBytes) return
    const target = this.maxCacheBytes * 0.8
    // Evict raw compressed part bodies first (cheap to reload from browser HTTP cache)
    // so decoded primary chunks stay resident and never thrash under memory pressure.
    for (const [pno, body] of this.partCache) {
      this.partCache.delete(pno)
      this.cachedBytes -= body.byteLength
      if (this.cachedBytes <= target) break
    }
    if (this.cachedBytes > this.maxCacheBytes && this.primaryCache) {
      for (const [k, ch] of this.primaryCache) {
        this.primaryCache.delete(k)
        this.cachedBytes -= ch.byteSize
        if (this.cachedBytes <= target) break
      }
    }
  }

  private pumpPartFetchQueue(): void {
    while (this.activePartFetches < MAX_CONCURRENT_PART_LOADS && this.partFetchQueue.length > 0) {
      const start = this.partFetchQueue.shift()!
      this.activePartFetches += 1
      start()
    }
  }

  loadPartBody(partNo: number, signal?: AbortSignal): Promise<Uint8Array> {
    const cached = this.partCache.get(partNo)
    if (cached) {
      this.partCache.delete(partNo)
      this.partCache.set(partNo, cached)
      return Promise.resolve(cached)
    }
    const inflight = this.partInflight.get(partNo)
    if (inflight) return inflight
    const aid = this.partArtifactIds.get(partNo)
    if (!aid || !this.fetchBytes) {
      return Promise.reject(new Error(`Missing artifact id for ${this.frameSpec.label.toLowerCase()} part ${partNo}.`))
    }
    const fetchBytes = this.fetchBytes
    const promise = new Promise<Uint8Array>((resolve, reject) => {
      const run = () => {
        if (this.disposed || signal?.aborted) {
          this.activePartFetches = Math.max(0, this.activePartFetches - 1)
          this.pumpPartFetchQueue()
          reject(new DOMException('Aborted', 'AbortError'))
          return
        }
        const reqCtrl = new AbortController()
        const onAbort = () => reqCtrl.abort()
        this.abortCtrl.signal.addEventListener('abort', onAbort, { once: true })
        signal?.addEventListener('abort', onAbort, { once: true })
        fetchBytes(aid, reqCtrl.signal)
          .then(buf => {
            const { body } = unpackDafpFrame(buf, {
              ...this.frameSpec,
              expectedArtifactType: DAFP_ARTIFACT_TYPE_PART,
            })
            const copy = new Uint8Array(body.byteLength)
            copy.set(body)
            if (!this.disposed) {
              this.partCache.set(partNo, copy)
              this.cachedBytes += copy.byteLength
              this.evictIfNeeded()
            }
            resolve(copy)
          })
          .catch(reject)
          .finally(() => {
            this.abortCtrl.signal.removeEventListener('abort', onAbort)
            signal?.removeEventListener('abort', onAbort)
            this.activePartFetches = Math.max(0, this.activePartFetches - 1)
            this.pumpPartFetchQueue()
          })
      }
      this.partFetchQueue.push(run)
      this.pumpPartFetchQueue()
    }).finally(() => {
      this.partInflight.delete(partNo)
      this.onPendingChange?.()
    })
    this.partInflight.set(partNo, promise)
    this.onPendingChange?.()
    return promise
  }

  private async loadSliceSingleFallback(
    partNo: number,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array | null> {
    const cachedPart = this.partCache.get(partNo)
    if (cachedPart) {
      return cachedPart.subarray(offset, offset + length)
    }
    const aid = this.partArtifactIds.get(partNo)
    if (this.fetchSlice && aid) {
      const sliceStart = this.headerSize + offset
      const buf = await this.fetchSlice(aid, sliceStart, length, signal)
      if (buf.byteLength === length) return new Uint8Array(buf)
      if (buf.byteLength >= sliceStart + length) return new Uint8Array(buf, sliceStart, length)
      return new Uint8Array(buf)
    }
    if (this.fetchBytes) {
      const pBody = await this.loadPartBody(partNo, signal)
      return pBody.subarray(offset, offset + length)
    }
    return null
  }

  async loadSlice(
    partNo: number,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array | null> {
    const cachedPart = this.partCache.get(partNo)
    if (cachedPart) {
      return cachedPart.subarray(offset, offset + length)
    }
    const aid = this.partArtifactIds.get(partNo)
    if (this.fetchMultiSlices && aid) {
      try {
        const [[sl]] = await this.fetchMultiSlices(
          [{ artifactId: aid, slices: [[this.headerSize + offset, length]] }],
          signal,
        )
        if (sl) return sl
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err
        if (!this.fetchSlice && !this.fetchBytes) throw err
      }
    }
    return this.loadSliceSingleFallback(partNo, offset, length, signal)
  }

  async loadSlicesBatch(
    refs: readonly PartSliceRef[],
    signal?: AbortSignal,
    concurrency = 4,
  ): Promise<(Uint8Array | null)[]> {
    const out: (Uint8Array | null)[] = new Array(refs.length).fill(null)
    if (!refs.length || this.disposed) return out

    const uncachedIndices: number[] = []
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i]
      const cached = this.partCache.get(r.partNo)
      if (cached) {
        out[i] = cached.subarray(r.offset, r.offset + r.length)
      } else {
        uncachedIndices.push(i)
      }
    }
    if (!uncachedIndices.length) return out

    let fallbackIndices: number[] = uncachedIndices
    if (this.fetchMultiSlices) {
      const byPart = new Map<number, number[]>()
      const missingAid: number[] = []
      for (const idx of uncachedIndices) {
        const r = refs[idx]
        if (!this.partArtifactIds.has(r.partNo)) {
          missingAid.push(idx)
          continue
        }
        const list = byPart.get(r.partNo)
        if (list) list.push(idx)
        else byPart.set(r.partNo, [idx])
      }
      const items: MultiArtifactSliceItem[] = []
      const itemGroups: number[][] = []
      for (const [partNo, idxs] of byPart) {
        const aid = this.partArtifactIds.get(partNo)!
        items.push({
          artifactId: aid,
          slices: idxs.map(i => [this.headerSize + refs[i].offset, refs[i].length] as const),
        })
        itemGroups.push(idxs)
      }
      if (items.length > 0) {
        try {
          const groups = await this.fetchMultiSlices(items, signal)
          fallbackIndices = [...missingAid]
          for (let gi = 0; gi < itemGroups.length; gi++) {
            const idxs = itemGroups[gi]
            for (let si = 0; si < idxs.length; si++) {
              const sl = groups[gi]?.[si]
              if (sl) out[idxs[si]] = sl
              else fallbackIndices.push(idxs[si])
            }
          }
        } catch (err) {
          if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err
          if (!this.fetchSlice && !this.fetchBytes) throw err
        }
      }
    }

    if (fallbackIndices.length > 0 && (this.fetchSlice || this.fetchBytes)) {
      let cursor = 0
      const worker = async () => {
        while (cursor < fallbackIndices.length) {
          if (signal?.aborted || this.disposed) return
          const idx = fallbackIndices[cursor++]
          const r = refs[idx]
          try {
            out[idx] = await this.loadSliceSingleFallback(r.partNo, r.offset, r.length, signal)
          } catch (err) {
            if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(Math.max(1, concurrency), fallbackIndices.length) }, () => worker()),
      )
    }
    return out
  }

  dispatchSliceBatch<TMeta extends PartSliceRef, TKey>(opts: {
    items: readonly TMeta[]
    inflight: Set<TKey>
    getKey: (item: TMeta) => TKey
    decodeItem: (item: TMeta, slice: Uint8Array) => Promise<boolean>
    /** Optional expected uncompressed byte length per item for zero-resize slab inflation. */
    expectedLength?: (item: TMeta) => number
    /** Optional synchronous commit callback enabling off-thread Worker batch inflation. */
    commitDecoded?: (item: TMeta, raw: Uint8Array) => boolean
    onReady: () => void
    concurrency?: number
  }): void {
    if (!opts.items.length || this.disposed) return
    const concurrency = opts.concurrency ?? 16

    const byPart = new Map<number, TMeta[]>()
    for (const m of opts.items) {
      opts.inflight.add(opts.getKey(m))
      const list = byPart.get(m.partNo)
      if (list) list.push(m)
      else byPart.set(m.partNo, [m])
    }
    this.onPendingChange?.()

    const decodeBatchFallback = async (
      metas: readonly TMeta[],
      slices: readonly Uint8Array[],
    ): Promise<boolean> => {
      let decodedAny = false
      for (let start = 0; start < metas.length; start += concurrency) {
        if (this.disposed) return decodedAny
        const batch = metas.slice(start, start + concurrency)
        await Promise.all(
          batch.map(async (m, offsetIdx) => {
            try {
              if (await opts.decodeItem(m, slices[start + offsetIdx])) {
                decodedAny = true
              }
            } catch {
              // Skip failed block
            } finally {
              opts.inflight.delete(opts.getKey(m))
            }
          }),
        )
      }
      return decodedAny
    }

    const decodePartFast = async (metas: readonly TMeta[], body: Uint8Array): Promise<boolean> => {
      if (this.disposed || !metas.length) return false
      if (opts.commitDecoded && metas.length >= WORKER_BATCH_MIN_ITEMS) {
        const count = metas.length
        const srcOffsets = new Uint32Array(count)
        const srcLengths = new Uint32Array(count)
        const expectedLengths = new Uint32Array(count)
        const getExp = opts.expectedLength
        for (let i = 0; i < count; i++) {
          const m = metas[i]
          srcOffsets[i] = m.offset
          srcLengths[i] = m.length
          expectedLengths[i] = getExp ? Math.max(0, getExp(m) | 0) : 0
        }
        const workerRes = await inflateSliceBatchOffThread({
          srcBytes: body,
          srcOffsets,
          srcLengths,
          expectedLengths,
        })
        if (this.disposed) return false

        const { slabViews, outSlabIndex, outOffsets, outLengths } = workerRes
        let decodedAny = false
        let failedIndices: number[] | null = null
        const commit = opts.commitDecoded
        for (let i = 0; i < count; i++) {
          const sIdx = outSlabIndex[i]
          if (sIdx >= 0) {
            const off = outOffsets[i]
            const len = outLengths[i]
            if (commit(metas[i], slabViews[sIdx].subarray(off, off + len))) {
              decodedAny = true
            }
          } else {
            if (!failedIndices) failedIndices = []
            failedIndices.push(i)
          }
        }
        // Transparently retry any rare unsupported/FDICT slices with native DecompressionStream
        if (failedIndices && failedIndices.length > 0 && !this.disposed) {
          for (let start = 0; start < failedIndices.length; start += concurrency) {
            if (this.disposed) break
            const sliceBatch = failedIndices.slice(start, start + concurrency)
            await Promise.all(
              sliceBatch.map(async idx => {
                const m = metas[idx]
                try {
                  if (await opts.decodeItem(m, body.subarray(m.offset, m.offset + m.length))) {
                    decodedAny = true
                  }
                } catch {
                  // Skip corrupt block
                }
              }),
            )
          }
        }
        return decodedAny
      }
      return decodeBatchFallback(
        metas,
        metas.map(m => body.subarray(m.offset, m.offset + m.length)),
      )
    }

    const finalizeMetas = (metas: readonly TMeta[], decodedAny: boolean): void => {
      for (const m of metas) opts.inflight.delete(opts.getKey(m))
      if (decodedAny && !this.disposed) this.evictIfNeeded()
      this.onPendingChange?.()
      if (decodedAny && !this.disposed) opts.onReady()
    }

    if (this.fetchMultiSlices) {
      const sliceItems: MultiArtifactSliceItem[] = []
      const sliceMetas: TMeta[][] = []
      const cachedParts: [TMeta[], Uint8Array][] = []
      const fullPartLoads: [number, TMeta[]][] = []

      for (const [partNo, metas] of byPart) {
        const cachedBody = this.partCache.get(partNo)
        if (cachedBody) {
          cachedParts.push([metas, cachedBody])
          continue
        }
        // Large batch for one part (e.g. initial full-chip real-cell load): fetch the entire
        // part once via immutable cached GET instead of dozens of 512-slice POST queries,
        // then decompress the entire part off-thread in the Worker pool.
        if (this.fetchBytes && this.partArtifactIds.has(partNo) && (metas.length >= 64 || this.partInflight.has(partNo))) {
          fullPartLoads.push([partNo, metas])
          continue
        }
        const aid = this.partArtifactIds.get(partNo)
        if (aid) {
          sliceItems.push({
            artifactId: aid,
            slices: metas.map(m => [this.headerSize + m.offset, m.length] as const),
          })
          sliceMetas.push(metas)
        } else {
          for (const m of metas) opts.inflight.delete(opts.getKey(m))
        }
      }

      // Dispatch each already-cached part to its own Worker slot in parallel
      for (const [ms, body] of cachedParts) {
        void decodePartFast(ms, body)
          .then(decodedAny => {
            finalizeMetas(ms, decodedAny)
          })
          .catch(() => {
            finalizeMetas(ms, false)
          })
      }

      // Prioritize already-prefetched inflight parts first, then largest chunk count / ascending partNo
      fullPartLoads.sort((a, b) => {
        const aIn = this.partInflight.has(a[0]) ? 0 : 1
        const bIn = this.partInflight.has(b[0]) ? 0 : 1
        if (aIn !== bIn) return aIn - bIn
        return a[0] - b[0]
      })

      for (const [partNo, metas] of fullPartLoads) {
        void this.loadPartBody(partNo)
          .then(async body => {
            if (this.disposed) {
              finalizeMetas(metas, false)
              return
            }
            const decodedAny = await decodePartFast(metas, body)
            finalizeMetas(metas, decodedAny)
          })
          .catch(() => {
            finalizeMetas(metas, false)
          })
      }

      if (sliceItems.length > 0) {
        const flatMetas = sliceMetas.flat()
        void this.fetchMultiSlices(sliceItems)
          .then(async groups => {
            if (this.disposed) {
              finalizeMetas(flatMetas, false)
              return
            }
            const flatSlices: Uint8Array[] = []
            for (const g of groups) {
              for (const s of g) flatSlices.push(s)
            }
            const decodedAny = await decodeBatchFallback(flatMetas, flatSlices)
            finalizeMetas(flatMetas, decodedAny)
          })
          .catch(() => {
            finalizeMetas(flatMetas, false)
          })
      } else if (cachedParts.length === 0 && fullPartLoads.length === 0) {
        this.onPendingChange?.()
      }
      return
    }

    for (const [partNo, metas] of byPart) {
      void this.loadPartBody(partNo)
        .then(async body => {
          if (this.disposed) {
            finalizeMetas(metas, false)
            return
          }
          const decodedAny = await decodePartFast(metas, body)
          finalizeMetas(metas, decodedAny)
        })
        .catch(() => {
          finalizeMetas(metas, false)
        })
    }
  }
}
