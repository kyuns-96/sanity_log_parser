/**
 * Shared binary pack primitives for Design Atlas client-side decoders:
 * - Native `DecompressionStream` (`deflate` / `gzip`) byte decompression
 * - 16-byte `<8sHHI` (`magic[8], version, artifact_type, body_length`) DAFP frame unpacker & JSON index decoder
 * - Two-tier bounded LRU `PartBodyCache` with batched `fetchMultiSlices` + full-part fallback
 */

import type { FetchMultiArtifactSlices, MultiArtifactSliceItem } from './packSliceClient'

export const DAFP_FRAME_HEADER_SIZE = 16
export const DAFP_ARTIFACT_TYPE_INDEX = 1
export const DAFP_ARTIFACT_TYPE_PART = 2

export type FetchBinaryArtifactBytes = (artifactId: string, signal?: AbortSignal) => Promise<ArrayBuffer>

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

export function inflateZlib(compressed: Uint8Array): Promise<Uint8Array> {
  return decompressBytes(
    compressed,
    'deflate',
    'Browser does not support DecompressionStream("deflate").',
  )
}

export function inflateGzip(compressed: Uint8Array): Promise<Uint8Array> {
  return decompressBytes(
    compressed,
    'gzip',
    '이 브라우저는 DecompressionStream(gzip)을 지원하지 않습니다.',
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
  fetchMultiSlices?: FetchMultiArtifactSlices | null
  maxCacheBytes?: number
  headerSize?: number
  primaryCache?: Map<unknown, { byteSize: number }>
  onPrimaryEvict?: () => void
  onPendingChange?: () => void
}

export class PartBodyCache {
  readonly partArtifactIds = new Map<number, string>()
  private readonly frameSpec: Omit<DafpFrameSpec, 'expectedArtifactType'>
  private readonly fetchBytes: FetchBinaryArtifactBytes | null
  private readonly fetchMultiSlices: FetchMultiArtifactSlices | null
  private readonly maxCacheBytes: number
  private readonly headerSize: number
  private readonly primaryCache: Map<unknown, { byteSize: number }> | null
  private readonly onPrimaryEvict?: () => void
  private readonly onPendingChange?: () => void
  private readonly partCache = new Map<number, Uint8Array>()
  private readonly partInflight = new Map<number, Promise<Uint8Array>>()
  private cachedBytes = 0
  private disposed = false

  constructor(opts: PartBodyCacheOptions) {
    this.frameSpec = opts.frameSpec
    this.fetchBytes = opts.fetchBytes
    this.fetchMultiSlices = opts.fetchMultiSlices ?? null
    this.maxCacheBytes = opts.maxCacheBytes ?? Infinity
    this.headerSize = opts.headerSize ?? DAFP_FRAME_HEADER_SIZE
    this.primaryCache = opts.primaryCache ?? null
    this.onPrimaryEvict = opts.onPrimaryEvict
    this.onPendingChange = opts.onPendingChange
  }

  get hasFetchers(): boolean {
    return Boolean(this.fetchMultiSlices || this.fetchBytes)
  }

  get hasPendingParts(): boolean {
    return this.partInflight.size > 0
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  hasPart(partNo: number): boolean {
    return this.partCache.has(partNo)
  }

  addParts(parts: readonly { part_no: number; artifact_id: string }[] | null | undefined): void {
    if (!parts) return
    for (const p of parts) this.partArtifactIds.set(p.part_no, p.artifact_id)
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
    this.partCache.clear()
    this.partInflight.clear()
    this.cachedBytes = 0
  }

  evictIfNeeded(): void {
    if (this.cachedBytes <= this.maxCacheBytes) return
    const target = this.maxCacheBytes * 0.8
    if (this.primaryCache) {
      let evicted = false
      for (const [k, ch] of this.primaryCache) {
        this.primaryCache.delete(k)
        this.cachedBytes -= ch.byteSize
        evicted = true
        if (this.cachedBytes <= target) break
      }
      if (evicted) this.onPrimaryEvict?.()
    }
    if (this.cachedBytes > this.maxCacheBytes) {
      for (const [pno, body] of this.partCache) {
        this.partCache.delete(pno)
        this.cachedBytes -= body.byteLength
        if (this.cachedBytes <= target) break
      }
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
    const promise = this.fetchBytes(aid, signal)
      .then(buf => {
        const { body } = unpackDafpFrame(buf, {
          ...this.frameSpec,
          expectedArtifactType: DAFP_ARTIFACT_TYPE_PART,
        })
        // Copy body out of full frame ArrayBuffer so header overhead isn't retained if sliced
        const copy = new Uint8Array(body.byteLength)
        copy.set(body)
        if (!this.disposed) {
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
    this.partInflight.set(partNo, promise)
    this.onPendingChange?.()
    return promise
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
      const [[sl]] = await this.fetchMultiSlices(
        [{ artifactId: aid, slices: [[this.headerSize + offset, length]] }],
        signal,
      )
      return sl
    }
    if (this.fetchBytes) {
      const pBody = await this.loadPartBody(partNo, signal)
      return pBody.subarray(offset, offset + length)
    }
    return null
  }

  dispatchSliceBatch<TMeta extends PartSliceRef, TKey>(opts: {
    items: readonly TMeta[]
    inflight: Set<TKey>
    getKey: (item: TMeta) => TKey
    decodeItem: (item: TMeta, slice: Uint8Array) => Promise<boolean>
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

    const decodeBatch = async (
      metas: readonly TMeta[],
      slices: readonly Uint8Array[],
      emitProgressiveReady = false,
    ): Promise<boolean> => {
      let decodedAny = false
      let lastReadyTs = typeof performance !== 'undefined' ? performance.now() : Date.now()
      let dirtySinceNotify = false
      for (let start = 0; start < metas.length; start += concurrency) {
        if (this.disposed) return decodedAny
        const batch = metas.slice(start, start + concurrency)
        await Promise.all(
          batch.map(async (m, offsetIdx) => {
            try {
              if (await opts.decodeItem(m, slices[start + offsetIdx])) {
                decodedAny = true
                dirtySinceNotify = true
              }
            } catch {
              // Skip failed block
            } finally {
              opts.inflight.delete(opts.getKey(m))
            }
          }),
        )
        if (emitProgressiveReady && dirtySinceNotify && !this.disposed && start + concurrency < metas.length) {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
          if (now - lastReadyTs >= 240) {
            lastReadyTs = now
            dirtySinceNotify = false
            this.evictIfNeeded()
            opts.onReady()
          }
        }
      }
      return decodedAny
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
        // part once via streaming GET instead of dozens of 512-slice POST queries, then decode in RAM.
        if (this.fetchBytes && this.partArtifactIds.has(partNo) && (metas.length >= 96 || this.partInflight.has(partNo))) {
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

      if (cachedParts.length > 0) {
        const allCachedMetas = cachedParts.flatMap(([ms]) => ms)
        const allCachedSlices = cachedParts.flatMap(([ms, body]) =>
          ms.map(m => body.subarray(m.offset, m.offset + m.length)),
        )
        void decodeBatch(allCachedMetas, allCachedSlices, allCachedMetas.length >= 256)
          .then(decodedAny => {
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              opts.onReady()
            }
          })
          .finally(() => {
            for (const m of allCachedMetas) opts.inflight.delete(opts.getKey(m))
            this.onPendingChange?.()
          })
      }

      for (const [partNo, metas] of fullPartLoads) {
        void this.loadPartBody(partNo)
          .then(async body => {
            if (this.disposed) return
            const decodedAny = await decodeBatch(
              metas,
              metas.map(m => body.subarray(m.offset, m.offset + m.length)),
              metas.length >= 256,
            )
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              opts.onReady()
            }
          })
          .catch(() => {
            // Clear inflight markers in finally
          })
          .finally(() => {
            for (const m of metas) opts.inflight.delete(opts.getKey(m))
            this.onPendingChange?.()
          })
      }

      if (sliceItems.length > 0) {
        const flatMetas = sliceMetas.flat()
        void this.fetchMultiSlices(sliceItems)
          .then(async groups => {
            if (this.disposed) return
            const flatSlices: Uint8Array[] = []
            for (const g of groups) {
              for (const s of g) flatSlices.push(s)
            }
            const decodedAny = await decodeBatch(flatMetas, flatSlices, flatMetas.length >= 256)
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              opts.onReady()
            }
          })
          .catch(() => {
            // Clear inflight markers in finally
          })
          .finally(() => {
            for (const m of flatMetas) opts.inflight.delete(opts.getKey(m))
            this.onPendingChange?.()
          })
      } else if (cachedParts.length === 0 && fullPartLoads.length === 0) {
        this.onPendingChange?.()
      }
      return
    }

    for (const [partNo, metas] of byPart) {
      void this.loadPartBody(partNo)
        .then(async body => {
          if (this.disposed) return
          try {
            const decodedAny = await decodeBatch(
              metas,
              metas.map(m => body.subarray(m.offset, m.offset + m.length)),
            )
            if (decodedAny && !this.disposed) {
              this.evictIfNeeded()
              opts.onReady()
            }
          } finally {
            for (const m of metas) opts.inflight.delete(opts.getKey(m))
            this.onPendingChange?.()
          }
        })
        .catch(() => {
          for (const m of metas) opts.inflight.delete(opts.getKey(m))
          this.onPendingChange?.()
        })
    }
  }
}
