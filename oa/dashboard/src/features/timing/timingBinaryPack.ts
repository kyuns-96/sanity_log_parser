/**
 * Pure browser-side `DATIM1` v1 binary pack decoder using native `DecompressionStream('gzip')`.
 * Keeps OA server CPU/RAM at ~0% while decoding 50k+ violating endpoints in milliseconds on client.
 */
import {
  decodeFrontCodedStrings,
  inflateGzip,
  readSvarints,
  readUvarint,
  readUvarints,
} from '../floorplan/binaryPackCommon'
import { createMultiArtifactSliceFetcher } from '../floorplan/packSliceClient'
import type {
  DecodedTimingEndpoint,
  DecodedTimingPack,
  DecodedTimingStage,
  DecodedTimingTrace,
  TimingCheckType,
  TimingPackPartRef,
  TimingPackRef,
  TimingScenarioMeta,
} from './types'
import i18n from '@/lib/i18n'

const DATIM_MAGIC = [0x44, 0x41, 0x54, 0x49, 0x4d, 0x31, 0x00, 0x01] // "DATIM1\0\x01"
const DATIM_HEADER_SIZE = 16
const textDecoder = new TextDecoder('utf-8', { fatal: true })

function readBytes(bytes: Uint8Array, pos: number): [Uint8Array, number] {
  const [len, next] = readUvarint(bytes, pos)
  const end = next + len
  if (end > bytes.length) throw new Error('Truncated DATIM1 byte slice')
  return [bytes.subarray(next, end), end]
}

function decodeFrontCoded(slice: Uint8Array, count: number): string[] {
  return decodeFrontCodedStrings(slice, 0, count, 'varint')[0]
}

function readUvarCol(bytes: Uint8Array, pos: number, count: number): [number[], number] {
  const [slice, next] = readBytes(bytes, pos)
  return [readUvarints(slice, 0, count)[0], next]
}

function readSvarCol(bytes: Uint8Array, pos: number, count: number, delta = false): [number[], number] {
  const [slice, next] = readBytes(bytes, pos)
  return [readSvarints(slice, 0, count, delta)[0], next]
}

const iToPs = (v: number): number => Math.round(v) / 10
const iToFf = (v: number): number => Math.round(v) / 10
const nmToUm = (v: number): number => Math.round(v) / 1000

export async function decodeDatimPack(buffer: ArrayBuffer): Promise<DecodedTimingPack> {
  const t0 = performance.now()
  const bytes = new Uint8Array(buffer)
  if (bytes.length < DATIM_HEADER_SIZE) {
    throw new Error(i18n.t('DATIM1 패킷이 너무 작습니다.'))
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== DATIM_MAGIC[i]) {
      throw new Error(i18n.t('유효한 DATIM1 바이너리 헤더가 아닙니다.'))
    }
  }
  const view = new DataView(buffer, 0, DATIM_HEADER_SIZE)
  const codec = view.getUint8(9)
  const declaredLen = view.getUint32(12, true)
  if (codec !== 1) throw new Error(i18n.t('지원하지 않는 DATIM1 코덱입니다: {{codec}}', { codec }))

  const rawBody = await inflateGzip(bytes.subarray(DATIM_HEADER_SIZE))
  if (rawBody.length !== declaredLen) {
    throw new Error(i18n.t('DATIM1 압축 해제 크기 불일치 ({{rawBodyCount}} != {{declaredLen}})', { rawBodyCount: rawBody.length, declaredLen }))
  }
  const bodyView = new DataView(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
  const metaLen = bodyView.getUint32(0, true)
  const meta = JSON.parse(textDecoder.decode(rawBody.subarray(4, 4 + metaLen))) as {
    schema: number
    scenarios: string[]
    check_types: string[]
    path_groups: string[]
    clocks: string[]
    cell_refs: string[]
    endpoint_count: number
    trace_count: number
    total_stages: number
    xy_stage_count: number
  }
  if (meta.schema !== 1) throw new Error(i18n.t('지원하지 않는 DATIM1 스키마: {{schema}}', { schema: meta.schema }))

  let pos = 4 + metaLen
  const epCount = meta.endpoint_count | 0
  const trCount = meta.trace_count | 0
  const totalStages = meta.total_stages | 0
  const xyCount = meta.xy_stage_count | 0

  const endpoints: DecodedTimingEndpoint[] = []
  if (epCount > 0) {
    let startsB: Uint8Array
    let endsB: Uint8Array
    ;[startsB, pos] = readBytes(rawBody, pos)
    ;[endsB, pos] = readBytes(rawBody, pos)
    const starts = decodeFrontCoded(startsB, epCount)
    const ends = decodeFrontCoded(endsB, epCount)
    let sc: number[], ct: number[], pg: number[], lclk: number[], cclk: number[]
    let slack: number[], arr: number[], req: number[], cdly: number[], ndly: number[]
    let skew: number[], unc: number[], crpr: number[], depth: number[], tidx: number[]
    ;[sc, pos] = readUvarCol(rawBody, pos, epCount)
    ;[ct, pos] = readUvarCol(rawBody, pos, epCount)
    ;[pg, pos] = readUvarCol(rawBody, pos, epCount)
    ;[lclk, pos] = readUvarCol(rawBody, pos, epCount)
    ;[cclk, pos] = readUvarCol(rawBody, pos, epCount)
    ;[slack, pos] = readSvarCol(rawBody, pos, epCount, true)
    ;[arr, pos] = readSvarCol(rawBody, pos, epCount)
    ;[req, pos] = readSvarCol(rawBody, pos, epCount)
    ;[cdly, pos] = readSvarCol(rawBody, pos, epCount)
    ;[ndly, pos] = readSvarCol(rawBody, pos, epCount)
    ;[skew, pos] = readSvarCol(rawBody, pos, epCount)
    ;[unc, pos] = readSvarCol(rawBody, pos, epCount)
    ;[crpr, pos] = readSvarCol(rawBody, pos, epCount)
    ;[depth, pos] = readUvarCol(rawBody, pos, epCount)
    ;[tidx, pos] = readUvarCol(rawBody, pos, epCount)

    for (let i = 0; i < epCount; i++) {
      endpoints.push({
        index: i,
        scenario: meta.scenarios[sc[i]] || 'default',
        check_type: (meta.check_types[ct[i]] || 'setup') as TimingCheckType,
        path_group: meta.path_groups[pg[i]] || 'reg2reg',
        startpoint: starts[i],
        endpoint: ends[i],
        launch_clock: lclk[i] > 0 ? meta.clocks[lclk[i] - 1] : '',
        capture_clock: cclk[i] > 0 ? meta.clocks[cclk[i] - 1] : '',
        slack_ps: iToPs(slack[i]),
        arrival_ps: iToPs(arr[i]),
        required_ps: iToPs(req[i]),
        cell_delay_ps: iToPs(cdly[i]),
        net_delay_ps: iToPs(ndly[i]),
        skew_ps: iToPs(skew[i]),
        uncertainty_ps: iToPs(unc[i]),
        crpr_ps: iToPs(crpr[i]),
        logic_depth: depth[i],
        trace_index: tidx[i] > 0 ? tidx[i] - 1 : null,
      })
    }
  }

  const traces: DecodedTimingTrace[] = []
  if (trCount > 0) {
    let trEpIdx: number[], trCounts: number[], stRefs: number[]
    let pinsB: Uint8Array, flagsB: Uint8Array
    let stCdly: number[], stNdly: number[], stArr: number[], stTran: number[], stCap: number[], stFo: number[]
    ;[trEpIdx, pos] = readUvarCol(rawBody, pos, trCount)
    ;[trCounts, pos] = readUvarCol(rawBody, pos, trCount)
    ;[pinsB, pos] = readBytes(rawBody, pos)
    const stPins = decodeFrontCoded(pinsB, totalStages)
    ;[stRefs, pos] = readUvarCol(rawBody, pos, totalStages)
    ;[flagsB, pos] = readBytes(rawBody, pos)
    ;[stCdly, pos] = readSvarCol(rawBody, pos, totalStages)
    ;[stNdly, pos] = readSvarCol(rawBody, pos, totalStages)
    ;[stArr, pos] = readSvarCol(rawBody, pos, totalStages)
    ;[stTran, pos] = readUvarCol(rawBody, pos, totalStages)
    ;[stCap, pos] = readUvarCol(rawBody, pos, totalStages)
    ;[stFo, pos] = readUvarCol(rawBody, pos, totalStages)
    let stXs: number[] = []
    let stYs: number[] = []
    if (xyCount > 0) {
      ;[stXs, pos] = readSvarCol(rawBody, pos, xyCount, true)
      ;[stYs, pos] = readSvarCol(rawBody, pos, xyCount, true)
    }
    let si = 0
    let xyi = 0
    for (let ti = 0; ti < trCount; ti++) {
      const cnt = trCounts[ti]
      const stages: DecodedTimingStage[] = []
      for (let k = 0; k < cnt; k++) {
        const fl = flagsB[si]
        const hasXy = (fl & 2) !== 0
        const x_um = hasXy ? nmToUm(stXs[xyi]) : null
        const y_um = hasXy ? nmToUm(stYs[xyi]) : null
        if (hasXy) xyi++
        stages.push({
          pin: stPins[si],
          cell_ref: stRefs[si] > 0 ? meta.cell_refs[stRefs[si] - 1] : '',
          cell_delay_ps: iToPs(stCdly[si]),
          net_delay_ps: iToPs(stNdly[si]),
          arrival_ps: iToPs(stArr[si]),
          tran_ps: iToPs(stTran[si]),
          cap_ff: iToFf(stCap[si]),
          fanout: stFo[si],
          is_clock_path: (fl & 1) !== 0,
          is_rising: (fl & 4) !== 0,
          x_um,
          y_um,
          is_capture_clock: (fl & 8) !== 0,
          is_common_point: (fl & 16) !== 0,
        })
        si++
      }
      traces.push({ endpoint_index: trEpIdx[ti], stages })
    }
  }

  return {
    compressedBytes: bytes.length,
    uncompressedBytes: declaredLen,
    decodeMs: Math.round((performance.now() - t0) * 10) / 10,
    scenarios: meta.scenarios,
    checkTypes: meta.check_types,
    pathGroups: meta.path_groups,
    endpoints,
    traces,
  }
}

/**
 * Decode a chunked `DATIM2` timing pack by decoding each self-contained `DATIM1` CAS chunk in parallel
 * and merging into a single slack-sorted `DecodedTimingPack` with remapped trace references.
 */
export async function decodeDatim2PackFromParts(partBuffers: readonly ArrayBuffer[]): Promise<DecodedTimingPack> {
  const t0 = performance.now()
  if (!partBuffers.length) {
    return {
      compressedBytes: 0,
      uncompressedBytes: 0,
      decodeMs: 0,
      scenarios: [],
      checkTypes: [],
      pathGroups: [],
      endpoints: [],
      traces: [],
    }
  }
  const decodedParts = await Promise.all(partBuffers.map(buf => decodeDatimPack(buf)))
  const scenarioSet = new Set<string>()
  const checkTypeSet = new Set<string>()
  const pathGroupSet = new Set<string>()
  let compressedBytes = 0
  let uncompressedBytes = 0

  const mergedEndpoints: DecodedTimingEndpoint[] = []
  const mergedTraces: DecodedTimingTrace[] = []

  for (const part of decodedParts) {
    compressedBytes += part.compressedBytes
    uncompressedBytes += part.uncompressedBytes
    for (const s of part.scenarios) scenarioSet.add(s)
    for (const c of part.checkTypes) checkTypeSet.add(c)
    for (const p of part.pathGroups) pathGroupSet.add(p)

    const traceBase = mergedTraces.length
    for (const tr of part.traces) {
      mergedTraces.push({ endpoint_index: -1, stages: tr.stages })
    }
    for (const ep of part.endpoints) {
      const remappedTrace = ep.trace_index !== null ? traceBase + ep.trace_index : null
      mergedEndpoints.push({
        ...ep,
        index: mergedEndpoints.length,
        trace_index: remappedTrace,
      })
    }
  }

  // Sort globally by (slack_ps asc, scenario, check_type, endpoint, startpoint) to match DATIM1 order
  mergedEndpoints.sort((a, b) => {
    if (a.slack_ps !== b.slack_ps) return a.slack_ps - b.slack_ps
    if (a.scenario !== b.scenario) return a.scenario < b.scenario ? -1 : 1
    if (a.check_type !== b.check_type) return a.check_type < b.check_type ? -1 : 1
    if (a.endpoint !== b.endpoint) return a.endpoint < b.endpoint ? -1 : 1
    return a.startpoint < b.startpoint ? -1 : (a.startpoint > b.startpoint ? 1 : 0)
  })
  for (let i = 0; i < mergedEndpoints.length; i++) {
    const ep = mergedEndpoints[i]
    ep.index = i
    if (ep.trace_index !== null && mergedTraces[ep.trace_index]) {
      mergedTraces[ep.trace_index].endpoint_index = i
    }
  }

  return {
    compressedBytes,
    uncompressedBytes,
    decodeMs: Math.round((performance.now() - t0) * 10) / 10,
    scenarios: Array.from(scenarioSet),
    checkTypes: Array.from(checkTypeSet),
    pathGroups: Array.from(pathGroupSet),
    endpoints: mergedEndpoints,
    traces: mergedTraces,
  }
}

export function inferModeCorner(
  scenario: string,
  metaMap?: Record<string, TimingScenarioMeta> | null,
  explicitMode?: string | null,
  explicitCorner?: string | null,
): TimingScenarioMeta {
  const fromMeta = metaMap?.[scenario]
  if (fromMeta?.mode && fromMeta?.corner) return fromMeta
  if (explicitMode && explicitCorner) {
    return { mode: explicitMode, corner: explicitCorner, pvt: fromMeta?.pvt, rc: fromMeta?.rc }
  }
  const sc = (scenario || 'default').trim()
  let mode = explicitMode || ''
  let corner = explicitCorner || sc
  if (!mode) {
    if (sc.includes('__')) {
      const idx = sc.indexOf('__')
      mode = sc.slice(0, idx)
      corner = sc.slice(idx + 2)
    } else if (sc.includes(':')) {
      const idx = sc.indexOf(':')
      mode = sc.slice(0, idx)
      corner = sc.slice(idx + 1)
    } else if (sc.includes('/')) {
      const idx = sc.indexOf('/')
      mode = sc.slice(0, idx)
      corner = sc.slice(idx + 1)
    } else {
      const m = sc.match(
        /^(func(?:_[a-z0-9]+)?|mission(?:_[a-z0-9]+)?|scan(?:_shift|_capture|_atpg)?|mbist|bist|jtag|test|sleep|idle|low_power|turbo|od|nom)[_.-]((?:ss|ff|tt|sf|fs)[a-z0-9_.-]+)$/i,
      )
      if (m) {
        mode = m[1]
        corner = m[2]
      }
    }
  }
  if (!mode) mode = 'default'
  const rcMatch = corner.match(/[_.-]((?:rc|c)(?:worst|best|typ|min|max)[a-z0-9]*)$/i)
  const rc = fromMeta?.rc || (rcMatch ? rcMatch[1] : '')
  const pvt = fromMeta?.pvt || (rcMatch ? corner.slice(0, rcMatch.index) : corner)
  return { mode, corner, pvt, rc }
}

export function isEnvelopePart(part: TimingPackPartRef): boolean {
  return Boolean(part.is_envelope || (part.scenario === '__ALL_WORST__' && part.path_group === '__ENVELOPE__'))
}

export function hasEnvelopeParts(packRef: TimingPackRef | null | undefined): boolean {
  return Boolean(packRef?.format === 'DATIM2' && packRef.parts?.some(isEnvelopePart))
}

export interface Datim2OnDemandOptions {
  /** 'envelope' loads only `__ALL_WORST__` parts (instant 50-scenario load), 'all' loads all real parts, or pass a specific scenario name. */
  scope: 'envelope' | 'all' | string
  checkType?: TimingCheckType | 'all'
}

type TimingBlobGetter = (artifactId: string) => Promise<ArrayBuffer>
type TimingSliceFetcher = ReturnType<typeof createMultiArtifactSliceFetcher>

export interface DatimTransport {
  getArtifactBuffer: TimingBlobGetter
  fetchMultiSlices?: TimingSliceFetcher
}

export type DatimRequestFn = <T = unknown>(
  path: string,
  body?: Record<string, unknown>,
  plain?: 'blob',
  signal?: AbortSignal,
) => Promise<T>

export function makeDatimTransport(request: DatimRequestFn): DatimTransport {
  return {
    getArtifactBuffer: async (artifactId: string) => {
      const blob = await request<Blob>(
        `/api/timing/artifacts/${encodeURIComponent(artifactId)}/content`,
        undefined,
        'blob',
      )
      return blob.arrayBuffer()
    },
    fetchMultiSlices: createMultiArtifactSliceFetcher(request as never),
  }
}

/**
 * Fetch and decode only the requested `DATIM2` CAS parts on demand with per-part ArrayBuffer caching.
 * Keeps 50-scenario MCMM packs near-instant (<100ms for envelope, ~20-40ms per clicked scenario).
 */
export async function fetchDatimPackOnDemand(
  transport: DatimTransport,
  packRef: TimingPackRef,
  opts: Datim2OnDemandOptions,
  partBufferCache: Map<string, ArrayBuffer>,
): Promise<DecodedTimingPack> {
  if (packRef.format !== 'DATIM2' || !packRef.parts || packRef.parts.length === 0) {
    let buf = partBufferCache.get(packRef.artifact_id)
    if (!buf) {
      buf = await transport.getArtifactBuffer(packRef.artifact_id)
      partBufferCache.set(packRef.artifact_id, buf)
    }
    const dec = await decodeDatimPack(buf)
    return { ...dec, isEnvelope: false, loadedScenario: opts.scope === 'all' || opts.scope === 'envelope' ? null : opts.scope }
  }

  const allParts = packRef.parts
  const envParts = allParts.filter(isEnvelopePart)
  const realParts = allParts.filter(p => !isEnvelopePart(p))

  let selected: TimingPackPartRef[]
  let isEnv = false
  let loadedScenario: string | null = null

  if (opts.scope === 'envelope' && envParts.length > 0) {
    selected = envParts
    isEnv = true
  } else if (opts.scope === 'all' || opts.scope === 'envelope') {
    selected = realParts
    isEnv = false
  } else {
    selected = realParts.filter(p => p.scenario === opts.scope)
    loadedScenario = opts.scope
  }

  if (opts.checkType && opts.checkType !== 'all') {
    selected = selected.filter(p => !p.check_type || p.check_type === opts.checkType)
  }

  if (!selected.length) {
    return {
      compressedBytes: 0,
      uncompressedBytes: 0,
      decodeMs: 0,
      scenarios: [],
      checkTypes: [],
      pathGroups: [],
      endpoints: [],
      traces: [],
      isEnvelope: isEnv,
      loadedScenario,
    }
  }

  const missing = selected.filter(p => !partBufferCache.has(p.artifact_id))
  if (missing.length > 0) {
    let slicedOk = false
    if (transport.fetchMultiSlices) {
      try {
        const sliceRes = await transport.fetchMultiSlices(
          missing.map(p => ({ artifactId: p.artifact_id, slices: [[0, p.byte_length]] as const })),
        )
        missing.forEach((p, idx) => {
          const u8 = sliceRes[idx]?.[0]
          if (!u8) throw new Error(`Missing DATIM2 chunk ${p.part_no}`)
          const copy = new Uint8Array(u8.byteLength)
          copy.set(u8)
          partBufferCache.set(p.artifact_id, copy.buffer)
        })
        slicedOk = true
      } catch {
        slicedOk = false
      }
    }
    if (!slicedOk) {
      await Promise.all(
        missing.map(async p => {
          const buf = await transport.getArtifactBuffer(p.artifact_id)
          partBufferCache.set(p.artifact_id, buf)
        }),
      )
    }
  }

  const buffers = selected.map(p => partBufferCache.get(p.artifact_id)!).filter(Boolean)
  const decoded = await decodeDatim2PackFromParts(buffers)
  return {
    ...decoded,
    isEnvelope: isEnv,
    loadedScenario,
  }
}
