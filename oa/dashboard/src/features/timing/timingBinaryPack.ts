/**
 * Pure browser-side `DATIM1` v1 binary pack decoder using native `DecompressionStream('gzip')`.
 * Keeps OA server CPU/RAM at ~0% while decoding 50k+ violating endpoints in milliseconds on client.
 */
import { inflateGzip } from '../floorplan/binaryPackCommon'
import type {
  DecodedTimingEndpoint,
  DecodedTimingPack,
  DecodedTimingStage,
  DecodedTimingTrace,
  TimingCheckType,
} from './types'

const DATIM_MAGIC = [0x44, 0x41, 0x54, 0x49, 0x4d, 0x31, 0x00, 0x01] // "DATIM1\0\x01"
const DATIM_HEADER_SIZE = 16
const textDecoder = new TextDecoder('utf-8', { fatal: true })

function readUvar(bytes: Uint8Array, pos: number): [number, number] {
  let shift = 0
  let val = 0
  const n = bytes.length
  while (pos < n) {
    const b = bytes[pos++]
    // Use multiplication for >31-bit values safely within IEEE-754 safe int range
    val += (b & 0x7f) * (shift < 28 ? 1 << shift : Math.pow(2, shift))
    if (b < 0x80) return [val, pos]
    shift += 7
    if (shift > 56) throw new Error('Corrupt DATIM1 varint')
  }
  throw new Error('Truncated DATIM1 varint')
}

function zzDec(v: number): number {
  const half = Math.floor(v / 2)
  return (v % 2) === 0 ? half : -(half + 1)
}

function readBytes(bytes: Uint8Array, pos: number): [Uint8Array, number] {
  const [len, next] = readUvar(bytes, pos)
  const end = next + len
  if (end > bytes.length) throw new Error('Truncated DATIM1 byte slice')
  return [bytes.subarray(next, end), end]
}

function decodeFrontCoded(slice: Uint8Array, count: number): string[] {
  const out: string[] = new Array(count)
  let pos = 0
  let prev = new Uint8Array(0)
  for (let i = 0; i < count; i++) {
    let lcp: number
    let slen: number
    ;[lcp, pos] = readUvar(slice, pos)
    ;[slen, pos] = readUvar(slice, pos)
    const end = pos + slen
    if (lcp > prev.length || end > slice.length) {
      throw new Error('Corrupt DATIM1 front-coded string column')
    }
    const cur = new Uint8Array(lcp + slen)
    if (lcp > 0) cur.set(prev.subarray(0, lcp), 0)
    if (slen > 0) cur.set(slice.subarray(pos, end), lcp)
    pos = end
    prev = cur
    out[i] = textDecoder.decode(cur)
  }
  return out
}

function readUvarCol(bytes: Uint8Array, pos: number, count: number): [number[], number] {
  const [slice, next] = readBytes(bytes, pos)
  const out: number[] = new Array(count)
  let cp = 0
  for (let i = 0; i < count; i++) {
    ;[out[i], cp] = readUvar(slice, cp)
  }
  return [out, next]
}

function readSvarCol(bytes: Uint8Array, pos: number, count: number, delta = false): [number[], number] {
  const [slice, next] = readBytes(bytes, pos)
  const out: number[] = new Array(count)
  let cp = 0
  let prev = 0
  for (let i = 0; i < count; i++) {
    let z: number
    ;[z, cp] = readUvar(slice, cp)
    let v = zzDec(z)
    if (delta) {
      v = prev + v
      prev = v
    }
    out[i] = v
  }
  return [out, next]
}

const iToPs = (v: number): number => Math.round(v) / 10
const iToFf = (v: number): number => Math.round(v) / 10
const nmToUm = (v: number): number => Math.round(v) / 1000

export async function decodeDatimPack(buffer: ArrayBuffer): Promise<DecodedTimingPack> {
  const t0 = performance.now()
  const bytes = new Uint8Array(buffer)
  if (bytes.length < DATIM_HEADER_SIZE) {
    throw new Error('DATIM1 패킷이 너무 작습니다.')
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== DATIM_MAGIC[i]) {
      throw new Error('유효한 DATIM1 바이너리 헤더가 아닙니다.')
    }
  }
  const view = new DataView(buffer, 0, DATIM_HEADER_SIZE)
  const codec = view.getUint8(9)
  const declaredLen = view.getUint32(12, true)
  if (codec !== 1) throw new Error(`지원하지 않는 DATIM1 코덱입니다: ${codec}`)

  const rawBody = await inflateGzip(bytes.subarray(DATIM_HEADER_SIZE))
  if (rawBody.length !== declaredLen) {
    throw new Error(`DATIM1 압축 해제 크기 불일치 (${rawBody.length} != ${declaredLen})`)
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
  if (meta.schema !== 1) throw new Error(`지원하지 않는 DATIM1 스키마: ${meta.schema}`)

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
