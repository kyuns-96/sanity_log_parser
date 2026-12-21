/**
 * Client-side loader, binary decoder (`DAFPPIN1` v1 + `PINT` v1), 8-orientation coordinate
 * transformer, real-time `DAFPNET1` net↔pin spatial matcher for
 * Physical Pin Geometry & Orientation packs.
 *
 * SECURITY BOUNDARY:
 * - Contains ONLY anonymized geometric pin templates, general functional pin names
 *   (`A1`, `ZN`, `D`, `Q`, `CLK`, etc.), `direction`, `use`, `layer`, `RECT`/`POLYGON` shapes,
 *   per-std-cell `(template_id, orient)` aligned 1:1 with `DAFPCELL` chunks, and per-Hard-Macro
 *   `template_id` aligned 1:1 with `scene.macros`.
 * - NEVER contains library master names, Vth, drive strength, or PG (`POWER`/`GROUND`) rails.
 */

import { decodeDafpJsonIndex, inflateZlib, PartBodyCache, unpackDafpFrame } from './binaryPackCommon'
import {
  CELL_PACK_SIZE_MASK,
  type CellPackCellHit,
  type CellPackStore,
  type FetchArtifactBytes,
} from './cellPack'
import type { FetchMultiArtifactSlices } from './packSliceClient'
import {
  orientedSize,
  transformLocalPoint,
  type EffectiveMacroBox,
  type MacroBox,
  type Orient,
  type PinPackSummary,
} from './floorplanApi'
import type { NetRouteRenderBuffer } from './netRoutePack'

export const PIN_PACK_MAGIC = 'DAFPPIN1'
export const PIN_PACK_HEADER_SIZE = 16
export const PIN_ARTIFACT_TYPE_INDEX = 1
export const PIN_ARTIFACT_TYPE_PART = 2
export const PIN_TEMPLATE_BLOCK_MAGIC = 'PINT'
export const PIN_TEMPLATE_BLOCK_HEADER_SIZE = 24
export const PIN_TEMPLATE_NONE = 0xffff

export type PinDirection = 'INPUT' | 'OUTPUT' | 'INOUT' | 'FEEDTHRU'
export type PinUse = 'SIGNAL' | 'CLOCK' | 'ANALOG' | 'OTHER'

export const PIN_DIR_FROM_CODE: readonly PinDirection[] = ['INPUT', 'OUTPUT', 'INOUT', 'FEEDTHRU'] as const
export const PIN_USE_FROM_CODE: readonly PinUse[] = ['SIGNAL', 'CLOCK', 'ANALOG', 'OTHER'] as const
export const CODE_TO_ORIENT: readonly Orient[] = ['N', 'S', 'E', 'W', 'FN', 'FS', 'FE', 'FW'] as const

export interface PinPackPartRef {
  part_no: number
  sha256: string
  byte_length: number
}

export interface PinPackIndex {
  format: 'design-atlas.fp-pins'
  format_version: 1
  pack_id: string
  cell_pack_id?: string | null
  fp_ver: string
  design_stage?: string | null
  design_name: string
  dbu: number
  coord_gcd_dbu: number
  pin_layers: string[]
  templates_block: [number, number, number]
  macro_templates: number[]
  /** 1:1 positional alignment with `CellPackIndex.chunks`: [node_id, cx, cy, part_no, offset, length, cell_count] */
  chunks: [number, number, number, number, number, number, number][]
  parts: PinPackPartRef[]
  totals: {
    template_count: number
    pin_count: number
    rect_count: number
    poly_count: number
    std_cell_count: number
    mapped_cell_count: number
    macro_count: number
    mapped_macro_count: number
    uncompressed_bytes: number
  }
}

export interface DecodedPinShape {
  layerIdx: number
  layer: string
  isPolygon: boolean
  /** For RECT: `[x0, y0, x1, y1]`; for POLYGON: flat `[x0, y0, x1, y1, ...]` in template local µm. */
  coordsUm: Float32Array
}

export interface DecodedPinDef {
  name: string
  direction: PinDirection
  use: PinUse
  directionCode: number
  useCode: number
  shapes: DecodedPinShape[]
}

export interface DecodedPinTemplate {
  templateId: number
  widthUm: number
  heightUm: number
  pins: DecodedPinDef[]
}

export interface PinChunkMeta {
  chunkIndex: number
  nodeId: number
  cx: number
  cy: number
  partNo: number
  offset: number
  length: number
  cellCount: number
}

export interface DecodedPinChunkBlock {
  chunkIndex: number
  cellCount: number
  templateIds: Uint16Array
  /** 3-bit orientation codes `0..7` (`CODE_TO_ORIENT`). */
  orients: Uint8Array
  byteSize: number
}

export interface WorldPinShape {
  layerIdx: number
  layer: string
  isPolygon: boolean
  /** For RECT: `[x0, y0, x1, y1]`; for POLYGON: flat `[x0, y0, x1, y1, ...]` in CAD world µm. */
  coordsUm: number[]
  bbox: [number, number, number, number]
}

export interface WorldPinGeometry {
  name: string
  direction: PinDirection
  use: PinUse
  directionCode: number
  useCode: number
  layers: string[]
  shapes: WorldPinShape[]
  bbox: [number, number, number, number]
  cx: number
  cy: number
}

export interface ResolvedInstancePins {
  templateId: number
  orient: Orient
  pins: WorldPinGeometry[]
  inputCount: number
  outputCount: number
  inoutCount: number
  clockCount: number
}

export interface MatchedNetPin {
  id: string
  kind: 'cell' | 'macro'
  /** Display label (macro instance name, resolved std-cell instance path, or module fallback). */
  instLabel: string
  /** Underlying cell key (for std cells) or macro instance name (for macros). */
  instKey: string
  cellHit?: {
    chunkIndex: number
    cellIndex: number
    nodeId: number
    nodePath: string
    llx: number
    lly: number
    width: number
    height: number
  }
  macroInstName?: string
  orient: Orient
  templateId: number
  pinIndex: number
  originX: number
  originY: number
  pinName: string
  direction: PinDirection
  use: PinUse
  layer: string
  cx: number
  cy: number
  bbox: [number, number, number, number]
  viaCount: number
}

export interface MatchedNetPinsSummary {
  items: MatchedNetPin[]
  totalMatchedPins: number
  driverCount: number
  loadCount: number
  inoutCount: number
  clockCount: number
  macroPinCount: number
  cellPinCount: number
  totalMatchedVias: number
}

const MAX_PIN_CACHE_BYTES = 128 * 1024 * 1024 // 128 MiB bounded client LRU cache

// ── Binary Framing & Varint Decoders ─────────────────────────────────────────

const PIN_PACK_FRAME_SPEC = {
  magic: PIN_PACK_MAGIC,
  label: 'Pin pack',
  allowedArtifactTypes: [PIN_ARTIFACT_TYPE_INDEX, PIN_ARTIFACT_TYPE_PART],
} as const

export function unpackPinPackFrame(buf: ArrayBuffer): { artifactType: number; body: Uint8Array } {
  const { artifactType, body } = unpackDafpFrame(buf, PIN_PACK_FRAME_SPEC)
  return { artifactType, body }
}

export function decodePinIndexFrame(buf: ArrayBuffer): Promise<PinPackIndex> {
  return decodeDafpJsonIndex<PinPackIndex>(buf, PIN_PACK_FRAME_SPEC)
}

function decodeUvarints(buf: Uint8Array, startPos: number, count: number): { values: number[]; pos: number } {
  const values = new Array<number>(count)
  let pos = startPos
  const n = buf.byteLength
  for (let i = 0; i < count; i++) {
    if (pos >= n) throw new Error('Truncated uvarint stream in DAFPPIN1.')
    let b = buf[pos++]
    if (b < 0x80) {
      values[i] = b
      continue
    }
    let val = b & 0x7f
    let mult = 128
    let steps = 1
    while (true) {
      if (pos >= n) throw new Error('Truncated uvarint stream in DAFPPIN1.')
      b = buf[pos++]
      val += (b & 0x7f) * mult
      if (b < 0x80) break
      mult *= 128
      steps++
      if (steps > 9) throw new Error('Corrupt uvarint overflow in DAFPPIN1.')
    }
    values[i] = val
  }
  return { values, pos }
}

function decodeSvarints(buf: Uint8Array, startPos: number, count: number): { values: number[]; pos: number } {
  const values = new Array<number>(count)
  let pos = startPos
  const n = buf.byteLength
  for (let i = 0; i < count; i++) {
    if (pos >= n) throw new Error('Truncated svarint stream in DAFPPIN1.')
    let b = buf[pos++]
    if (b < 0x80) {
      values[i] = (b >> 1) ^ -(b & 1)
      continue
    }
    let u = b & 0x7f
    let mult = 128
    let steps = 1
    while (true) {
      if (pos >= n) throw new Error('Truncated svarint stream in DAFPPIN1.')
      b = buf[pos++]
      u += (b & 0x7f) * mult
      if (b < 0x80) break
      mult *= 128
      steps++
      if (steps > 9) throw new Error('Corrupt svarint overflow in DAFPPIN1.')
    }
    values[i] = (u % 2 === 0) ? (u / 2) : -((u + 1) / 2)
  }
  return { values, pos }
}

export async function decodePinTemplatesBlock(
  compressed: Uint8Array,
  index: PinPackIndex,
): Promise<DecodedPinTemplate[]> {
  const raw = await inflateZlib(compressed)
  if (raw.byteLength < PIN_TEMPLATE_BLOCK_HEADER_SIZE) {
    throw new Error('Truncated DAFPPIN1 template block header.')
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const magic = String.fromCharCode(raw[0], raw[1], raw[2], raw[3])
  const ver = dv.getUint32(4, true)
  if (magic !== PIN_TEMPLATE_BLOCK_MAGIC || ver !== 1) {
    throw new Error(`Corrupt DAFPPIN1 template block header (${magic} v${ver}).`)
  }
  const tCnt = dv.getUint32(8, true)
  const pCnt = dv.getUint32(12, true)
  const rCnt = dv.getUint32(16, true)
  const kCnt = dv.getUint32(20, true)

  let pos = PIN_TEMPLATE_BLOCK_HEADER_SIZE
  const nameCntRes = decodeUvarints(raw, pos, 1)
  pos = nameCntRes.pos
  const nameCnt = nameCntRes.values[0]

  const pinNames: string[] = new Array(nameCnt)
  if (nameCnt > 0) {
    const lensRes = decodeUvarints(raw, pos, nameCnt)
    pos = lensRes.pos
    const decoder = new TextDecoder('utf-8')
    for (let i = 0; i < nameCnt; i++) {
      const ln = lensRes.values[i]
      if (pos + ln > raw.byteLength) throw new Error('Truncated pin name table in DAFPPIN1.')
      pinNames[i] = decoder.decode(raw.subarray(pos, pos + ln))
      pos += ln
    }
  }

  let tmplWidths: number[] = []
  let tmplHeights: number[] = []
  let tmplPinCounts: number[] = []
  if (tCnt > 0) {
    const wRes = decodeUvarints(raw, pos, tCnt); tmplWidths = wRes.values; pos = wRes.pos
    const hRes = decodeUvarints(raw, pos, tCnt); tmplHeights = hRes.values; pos = hRes.pos
    const pcRes = decodeUvarints(raw, pos, tCnt); tmplPinCounts = pcRes.values; pos = pcRes.pos
  }

  let pinNameIds: number[] = []
  let pinFlags: Uint8Array = new Uint8Array(0)
  let pinShapeCounts: number[] = []
  if (pCnt > 0) {
    const pnRes = decodeUvarints(raw, pos, pCnt); pinNameIds = pnRes.values; pos = pnRes.pos
    if (pos + pCnt > raw.byteLength) throw new Error('Truncated pin_flags in DAFPPIN1.')
    pinFlags = raw.subarray(pos, pos + pCnt)
    pos += pCnt
    const scRes = decodeUvarints(raw, pos, pCnt); pinShapeCounts = scRes.values; pos = scRes.pos
  }

  const sCnt = rCnt + kCnt
  if (pos + sCnt > raw.byteLength) throw new Error('Truncated shape_meta in DAFPPIN1.')
  const shapeMeta = raw.subarray(pos, pos + sCnt)
  pos += sCnt

  let rectX0: number[] = []
  let rectY0: number[] = []
  let rectW: number[] = []
  let rectH: number[] = []
  if (rCnt > 0) {
    const rxRes = decodeSvarints(raw, pos, rCnt); rectX0 = rxRes.values; pos = rxRes.pos
    const ryRes = decodeSvarints(raw, pos, rCnt); rectY0 = ryRes.values; pos = ryRes.pos
    const rwRes = decodeUvarints(raw, pos, rCnt); rectW = rwRes.values; pos = rwRes.pos
    const rhRes = decodeUvarints(raw, pos, rCnt); rectH = rhRes.values; pos = rhRes.pos
  }

  let polyPtCounts: number[] = []
  let polyDx: number[] = []
  let polyDy: number[] = []
  if (kCnt > 0) {
    const ppRes = decodeUvarints(raw, pos, kCnt); polyPtCounts = ppRes.values; pos = ppRes.pos
    let totalPolyPts = 0
    for (let i = 0; i < kCnt; i++) totalPolyPts += polyPtCounts[i]
    if (totalPolyPts > 0) {
      const dxRes = decodeSvarints(raw, pos, totalPolyPts); polyDx = dxRes.values; pos = dxRes.pos
      const dyRes = decodeSvarints(raw, pos, totalPolyPts); polyDy = dyRes.values; pos = dyRes.pos
    }
  }

  const scale = index.coord_gcd_dbu / index.dbu
  const layers = index.pin_layers
  const templates: DecodedPinTemplate[] = new Array(tCnt)

  let pi = 0
  let si = 0
  let ri = 0
  let ki = 0
  let pv = 0
  for (let ti = 0; ti < tCnt; ti++) {
    const pc = tmplPinCounts[ti]
    const pinsOut: DecodedPinDef[] = new Array(pc)
    for (let j = 0; j < pc; j++) {
      if (pi >= pCnt) throw new Error('Pin count mismatch in DAFPPIN1 template block.')
      const nid = pinNameIds[pi]
      const pname = nid >= 0 && nid < pinNames.length ? pinNames[nid] : `P${pi}`
      const fl = pinFlags[pi]
      const dcode = fl & 3
      const ucode = (fl >> 2) & 3
      const sc = pinShapeCounts[pi]
      pi++
      const shapesOut: DecodedPinShape[] = new Array(sc)
      for (let m = 0; m < sc; m++) {
        if (si >= sCnt) throw new Error('Shape count mismatch in DAFPPIN1 template block.')
        const sm = shapeMeta[si++]
        const layerIdx = sm & 0x7f
        const isPolygon = (sm & 0x80) !== 0
        const layer = layerIdx < layers.length ? layers[layerIdx] : `L${layerIdx}`
        if (!isPolygon) {
          const x0q = rectX0[ri]
          const y0q = rectY0[ri]
          const wq = rectW[ri]
          const hq = rectH[ri]
          ri++
          const coordsUm = new Float32Array(4)
          coordsUm[0] = x0q * scale
          coordsUm[1] = y0q * scale
          coordsUm[2] = (x0q + wq) * scale
          coordsUm[3] = (y0q + hq) * scale
          shapesOut[m] = { layerIdx, layer, isPolygon: false, coordsUm }
        } else {
          const npts = polyPtCounts[ki++]
          const coordsUm = new Float32Array(npts * 2)
          let cx = 0
          let cy = 0
          for (let q = 0; q < npts; q++) {
            cx += polyDx[pv]
            cy += polyDy[pv]
            pv++
            coordsUm[q * 2] = cx * scale
            coordsUm[q * 2 + 1] = cy * scale
          }
          shapesOut[m] = { layerIdx, layer, isPolygon: true, coordsUm }
        }
      }
      pinsOut[j] = {
        name: pname,
        direction: PIN_DIR_FROM_CODE[dcode] ?? 'INOUT',
        use: PIN_USE_FROM_CODE[ucode] ?? 'SIGNAL',
        directionCode: dcode,
        useCode: ucode,
        shapes: shapesOut,
      }
    }
    templates[ti] = {
      templateId: ti,
      widthUm: tmplWidths[ti] * scale,
      heightUm: tmplHeights[ti] * scale,
      pins: pinsOut,
    }
  }
  return templates
}

export async function decodePinChunkBlock(
  compressed: Uint8Array,
  expectedCount: number,
  chunkIndex: number,
): Promise<DecodedPinChunkBlock> {
  const n = expectedCount
  const expectedBytes = n * 2 + ((n + 1) >> 1)
  const raw = await inflateZlib(compressed)
  if (raw.byteLength !== expectedBytes) {
    throw new Error(`Decoded pin chunk block byte length mismatch (${raw.byteLength} vs ${expectedBytes}).`)
  }
  const templateIds = new Uint16Array(n)
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  for (let i = 0; i < n; i++) {
    templateIds[i] = dv.getUint16(i * 2, true)
  }
  const orients = new Uint8Array(n)
  const base = n * 2
  for (let i = 0; i < n; i++) {
    const b = raw[base + (i >> 1)]
    orients[i] = (i & 1) ? ((b >> 4) & 0x07) : (b & 0x07)
  }
  return {
    chunkIndex,
    cellCount: n,
    templateIds,
    orients,
    byteSize: n * 3,
  }
}

// ── Coordinate Transformation Helpers ────────────────────────────────────────

export function transformPinRectToWorld(
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  tmplW: number,
  tmplH: number,
  orient: Orient,
  llx: number,
  lly: number,
): [number, number, number, number] {
  const [ax, ay] = transformLocalPoint(u0, v0, tmplW, tmplH, orient, llx, lly)
  const [bx, by] = transformLocalPoint(u1, v1, tmplW, tmplH, orient, llx, lly)
  return ax <= bx
    ? (ay <= by ? [ax, ay, bx, by] : [ax, by, bx, ay])
    : (ay <= by ? [bx, ay, ax, by] : [bx, by, ax, ay])
}

/** Allocation-free rect transform writing [minX, minY, maxX, maxY] into `out[0..3]`. */
function transformPinRectInto(
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  w: number,
  h: number,
  orient: Orient,
  llx: number,
  lly: number,
  out: Float64Array,
): void {
  let ax: number
  let ay: number
  let bx: number
  let by: number
  switch (orient) {
    case 'N':
      ax = llx + u0; ay = lly + v0; bx = llx + u1; by = lly + v1; break
    case 'S':
      ax = llx + w - u0; ay = lly + h - v0; bx = llx + w - u1; by = lly + h - v1; break
    case 'FN':
      ax = llx + w - u0; ay = lly + v0; bx = llx + w - u1; by = lly + v1; break
    case 'FS':
      ax = llx + u0; ay = lly + h - v0; bx = llx + u1; by = lly + h - v1; break
    case 'W':
      ax = llx + h - v0; ay = lly + u0; bx = llx + h - v1; by = lly + u1; break
    case 'E':
      ax = llx + v0; ay = lly + w - u0; bx = llx + v1; by = lly + w - u1; break
    case 'FW':
      ax = llx + v0; ay = lly + u0; bx = llx + v1; by = lly + u1; break
    case 'FE':
      ax = llx + h - v0; ay = lly + w - u0; bx = llx + h - v1; by = lly + w - u1; break
  }
  out[0] = ax <= bx ? ax : bx
  out[1] = ay <= by ? ay : by
  out[2] = ax >= bx ? ax : bx
  out[3] = ay >= by ? ay : by
}

export function resolveTemplatePinsAt(
  tmpl: DecodedPinTemplate,
  llx: number,
  lly: number,
  orient: Orient,
): ResolvedInstancePins {
  const pins: WorldPinGeometry[] = new Array(tmpl.pins.length)
  let inputCount = 0
  let outputCount = 0
  let inoutCount = 0
  let clockCount = 0

  for (let pi = 0; pi < tmpl.pins.length; pi++) {
    const p = tmpl.pins[pi]
    if (p.direction === 'INPUT') inputCount++
    else if (p.direction === 'OUTPUT') outputCount++
    else inoutCount++
    if (p.use === 'CLOCK') clockCount++

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const layerSet = new Set<string>()
    const shapes: WorldPinShape[] = new Array(p.shapes.length)

    for (let si = 0; si < p.shapes.length; si++) {
      const sh = p.shapes[si]
      layerSet.add(sh.layer)
      if (!sh.isPolygon) {
        const box = transformPinRectToWorld(
          sh.coordsUm[0],
          sh.coordsUm[1],
          sh.coordsUm[2],
          sh.coordsUm[3],
          tmpl.widthUm,
          tmpl.heightUm,
          orient,
          llx,
          lly,
        )
        if (box[0] < minX) minX = box[0]
        if (box[1] < minY) minY = box[1]
        if (box[2] > maxX) maxX = box[2]
        if (box[3] > maxY) maxY = box[3]
        shapes[si] = { layerIdx: sh.layerIdx, layer: sh.layer, isPolygon: false, coordsUm: box, bbox: box }
      } else {
        const npts = sh.coordsUm.length >> 1
        const worldPts: number[] = new Array(npts * 2)
        let sx0 = Infinity
        let sy0 = Infinity
        let sx1 = -Infinity
        let sy1 = -Infinity
        for (let k = 0; k < npts; k++) {
          const [wx, wy] = transformLocalPoint(
            sh.coordsUm[k * 2],
            sh.coordsUm[k * 2 + 1],
            tmpl.widthUm,
            tmpl.heightUm,
            orient,
            llx,
            lly,
          )
          worldPts[k * 2] = wx
          worldPts[k * 2 + 1] = wy
          if (wx < sx0) sx0 = wx
          if (wy < sy0) sy0 = wy
          if (wx > sx1) sx1 = wx
          if (wy > sy1) sy1 = wy
        }
        if (sx0 < minX) minX = sx0
        if (sy0 < minY) minY = sy0
        if (sx1 > maxX) maxX = sx1
        if (sy1 > maxY) maxY = sy1
        shapes[si] = {
          layerIdx: sh.layerIdx,
          layer: sh.layer,
          isPolygon: true,
          coordsUm: worldPts,
          bbox: [sx0, sy0, sx1, sy1],
        }
      }
    }

    const bbox: [number, number, number, number] =
      minX <= maxX ? [minX, minY, maxX, maxY] : [llx, lly, llx, lly]
    pins[pi] = {
      name: p.name,
      direction: p.direction,
      use: p.use,
      directionCode: p.directionCode,
      useCode: p.useCode,
      layers: Array.from(layerSet),
      shapes,
      bbox,
      cx: (bbox[0] + bbox[2]) * 0.5,
      cy: (bbox[1] + bbox[3]) * 0.5,
    }
  }

  return {
    templateId: tmpl.templateId,
    orient,
    pins,
    inputCount,
    outputCount,
    inoutCount,
    clockCount,
  }
}

function pointInPolygon(px: number, py: number, flatPts: number[]): boolean {
  const n = flatPts.length >> 1
  if (n < 3) return false
  let inside = false
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = flatPts[i * 2]
    const yi = flatPts[i * 2 + 1]
    const xj = flatPts[j * 2]
    const yj = flatPts[j * 2 + 1]
    const intersect = ((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi)
    if (intersect) inside = !inside
  }
  return inside
}

function normalizeLayerKey(name: string): string {
  const up = name.trim().toUpperCase()
  const m = /(?:METAL|MET|M)(\d+)/.exec(up)
  return m ? `M${parseInt(m[1], 10)}` : up
}

function layerCompatible(pinLayerNorm: string, fromLayerNorm: string, toLayerNorm: string): boolean {
  if (!pinLayerNorm) return true
  if (pinLayerNorm === fromLayerNorm || pinLayerNorm === toLayerNorm) return true
  // Allow M0/M1 pin landing on V0/VIA1 (e.g. M0 pin with M1-M2 stacked landing via)
  if ((pinLayerNorm === 'M0' || pinLayerNorm === 'M1') && (fromLayerNorm === 'M0' || fromLayerNorm === 'M1' || fromLayerNorm === 'M2')) {
    return true
  }
  return false
}

// ── PinPackStore ─────────────────────────────────────────────────────────────

export class PinPackStore {
  readonly index: PinPackIndex
  readonly templates: DecodedPinTemplate[]
  readonly chunksMeta: PinChunkMeta[]
  readonly partArtifactIds: Map<number, string>

  private readonly chunkCache = new Map<number, DecodedPinChunkBlock>()
  private readonly chunkInflight = new Set<number>()
  private readonly parts: PartBodyCache
  private disposed = false

  constructor(
    index: PinPackIndex,
    templates: DecodedPinTemplate[],
    summary: PinPackSummary | null,
    fetchBytes: FetchArtifactBytes | null,
    preloaded?: {
      parts?: Map<number, Uint8Array>
      chunks?: Map<number, DecodedPinChunkBlock>
    },
    fetchMultiSlices?: FetchMultiArtifactSlices | null,
  ) {
    this.index = index
    this.templates = templates
    this.parts = new PartBodyCache({
      frameSpec: PIN_PACK_FRAME_SPEC,
      fetchBytes,
      fetchMultiSlices,
      maxCacheBytes: MAX_PIN_CACHE_BYTES,
      headerSize: PIN_PACK_HEADER_SIZE,
      primaryCache: this.chunkCache,
    })
    this.partArtifactIds = this.parts.partArtifactIds
    this.parts.addParts(summary?.parts)

    this.chunksMeta = index.chunks.map((ch, idx) => ({
      chunkIndex: idx,
      nodeId: ch[0],
      cx: ch[1],
      cy: ch[2],
      partNo: ch[3],
      offset: ch[4],
      length: ch[5],
      cellCount: ch[6],
    }))

    if (preloaded?.parts) {
      for (const [k, v] of preloaded.parts) {
        this.parts.setPreloadedPart(k, v, true)
      }
    }
    if (preloaded?.chunks) {
      for (const [k, v] of preloaded.chunks) {
        this.chunkCache.set(k, v)
        this.parts.addCachedBytes(v.byteSize)
      }
    }
  }

  dispose(): void {
    this.disposed = true
    this.parts.dispose()
    this.chunkCache.clear()
    this.chunkInflight.clear()
  }

  getChunk(chunkIndex: number): DecodedPinChunkBlock | undefined {
    const hit = this.chunkCache.get(chunkIndex)
    if (hit) {
      this.chunkCache.delete(chunkIndex)
      this.chunkCache.set(chunkIndex, hit)
    }
    return hit
  }

  /** Ensure pin chunk blocks for the given `chunkIndices` are decoded; returns true if all are cached. */
  ensureChunks(chunkIndices: number[], onReady: () => void): boolean {
    const missing: PinChunkMeta[] = []
    for (let i = 0; i < chunkIndices.length; i++) {
      const idx = chunkIndices[i]
      if (idx < 0 || idx >= this.chunksMeta.length) continue
      if (!this.chunkCache.has(idx)) missing.push(this.chunksMeta[idx])
    }
    if (!missing.length) return true
    if (!this.parts.hasFetchers || this.disposed) return false

    const toFetch: PinChunkMeta[] = []
    for (const ch of missing) {
      if (!this.chunkInflight.has(ch.chunkIndex)) toFetch.push(ch)
    }
    if (!toFetch.length) return false

    this.parts.dispatchSliceBatch({
      items: toFetch,
      inflight: this.chunkInflight,
      getKey: ch => ch.chunkIndex,
      decodeItem: async (ch, slice) => {
        const decoded = await decodePinChunkBlock(slice, ch.cellCount, ch.chunkIndex)
        if (this.disposed) return false
        this.chunkCache.set(ch.chunkIndex, decoded)
        this.parts.addCachedBytes(decoded.byteSize)
        return true
      },
      onReady,
    })
    return false
  }

  /** Resolve physical pins and orientation for a hovered/selected std-cell hit (1:1 aligned via `chunkIndex`). */
  getCellPinInfo(hit: CellPackCellHit): ResolvedInstancePins | null {
    if (hit.chunkIndex < 0 || hit.chunkIndex >= this.chunksMeta.length) return null
    const block = this.getChunk(hit.chunkIndex)
    if (!block || hit.cellIndex < 0 || hit.cellIndex >= block.cellCount) return null
    const tid = block.templateIds[hit.cellIndex]
    if (tid === PIN_TEMPLATE_NONE || tid >= this.templates.length) return null
    const tmpl = this.templates[tid]
    const orient = CODE_TO_ORIENT[block.orients[hit.cellIndex] & 7] ?? 'N'
    return resolveTemplatePinsAt(tmpl, hit.llx, hit.lly, orient)
  }

  /** Resolve physical pins for a Hard Macro (respecting live Sandbox `llx`, `lly`, `orient` overrides). */
  getMacroPinInfo(
    macroIndex: number,
    macro: Pick<MacroBox, 'llx' | 'lly' | 'orient'>,
  ): ResolvedInstancePins | null {
    if (macroIndex < 0 || macroIndex >= this.index.macro_templates.length) return null
    const tid = this.index.macro_templates[macroIndex]
    if (tid < 0 || tid >= this.templates.length) return null
    return resolveTemplatePinsAt(this.templates[tid], macro.llx, macro.lly, macro.orient)
  }

  /**
   * Real-time spatial matching between active `DAFPNET1` routes (vias + low-layer endpoints)
   * and physical std-cell / Hard Macro pins in `bboxUm`. Runs in `< 3 ms` in the browser.
   */
  matchNetRoutesToPins(
    buffer: NetRouteRenderBuffer | null,
    cellPackStore: CellPackStore | null,
    effectiveMacros: readonly EffectiveMacroBox[],
    bboxUm: [number, number, number, number],
    opts?: {
      layerMask?: number
      tolUm?: number
      maxItems?: number
    },
  ): MatchedNetPinsSummary {
    const empty: MatchedNetPinsSummary = {
      items: [],
      totalMatchedPins: 0,
      driverCount: 0,
      loadCount: 0,
      inoutCount: 0,
      clockCount: 0,
      macroPinCount: 0,
      cellPinCount: 0,
      totalMatchedVias: 0,
    }
    if (!buffer || (buffer.viaCount === 0 && buffer.segCount === 0)) return empty

    const [bx0, by0, bx1, by1] = bboxUm
    const tolUm = Math.max(0.05, opts?.tolUm ?? 0.22)
    const maxItems = Math.max(20, opts?.maxItems ?? 240)
    const layerMask = opts?.layerMask ?? 0xffffff
    const routeLayers = (buffer.meta.metal_layers || []).map(normalizeLayerKey)

    // 1) Collect visible landing query points (vias first; supplement with low-metal endpoints when needed)
    interface QueryPt {
      x: number
      y: number
      flNorm: string
      tlNorm: string
    }
    const qPts: QueryPt[] = []
    const viaFloats = buffer.viaFloats
    const maxQueryPts = 36_000
    for (let i = 0; i < buffer.viaCount && qPts.length < maxQueryPts; i++) {
      const base = i * 4
      const vx = viaFloats[base]
      const vy = viaFloats[base + 1]
      if (vx < bx0 - tolUm || vx > bx1 + tolUm || vy < by0 - tolUm || vy > by1 + tolUm) continue
      const fl = Math.round(viaFloats[base + 2]) & 255
      const tl = Math.round(viaFloats[base + 3]) & 255
      const flBit = 1 << Math.min(23, Math.max(0, fl))
      const tlBit = 1 << Math.min(23, Math.max(0, tl))
      if ((layerMask & flBit) === 0 && (layerMask & tlBit) === 0) continue
      qPts.push({
        x: vx,
        y: vy,
        flNorm: routeLayers[fl] ?? '',
        tlNorm: routeLayers[tl] ?? '',
      })
    }

    if (qPts.length < 16 && buffer.segCount > 0) {
      const segFloats = buffer.segFloats
      const segLimit = Math.min(buffer.segCount, 8_000)
      for (let i = 0; i < segLimit && qPts.length < maxQueryPts; i++) {
        const base = i * 6
        const packed = Math.round(segFloats[base + 5])
        const lidx = packed & 255
        if (lidx > 3) continue // Focus on lower routing layers M1..M4 for direct pin taps
        if ((layerMask & (1 << Math.min(23, lidx))) === 0) continue
        const lNorm = routeLayers[lidx] ?? ''
        const sx0 = segFloats[base]
        const sy0 = segFloats[base + 1]
        if (sx0 >= bx0 - tolUm && sx0 <= bx1 + tolUm && sy0 >= by0 - tolUm && sy0 <= by1 + tolUm) {
          qPts.push({ x: sx0, y: sy0, flNorm: lNorm, tlNorm: lNorm })
        }
        const sx1 = segFloats[base + 2]
        const sy1 = segFloats[base + 3]
        if (sx1 >= bx0 - tolUm && sx1 <= bx1 + tolUm && sy1 >= by0 - tolUm && sy1 <= by1 + tolUm) {
          qPts.push({ x: sx1, y: sy1, flNorm: lNorm, tlNorm: lNorm })
        }
      }
    }
    if (!qPts.length) return empty

    // 2) Spatial hash grid over query points + tight query AABB for fast chunk/macro rejection
    const cellSize = 2.0
    const invCell = 1 / cellSize
    const grid = new Map<number, number[]>()
    const hashCell = (gx: number, gy: number) => ((gx + 32768) * 65536) + (gy + 32768)
    let qMinX = Infinity
    let qMinY = Infinity
    let qMaxX = -Infinity
    let qMaxY = -Infinity
    for (let i = 0; i < qPts.length; i++) {
      const qx = qPts[i].x
      const qy = qPts[i].y
      if (qx < qMinX) qMinX = qx
      if (qy < qMinY) qMinY = qy
      if (qx > qMaxX) qMaxX = qx
      if (qy > qMaxY) qMaxY = qy
      const gx = Math.floor(qx * invCell)
      const gy = Math.floor(qy * invCell)
      const hk = hashCell(gx, gy)
      const bucket = grid.get(hk)
      if (bucket) bucket.push(i)
      else grid.set(hk, [i])
    }
    const effBx0 = Math.max(bx0, qMinX) - tolUm
    const effBy0 = Math.max(by0, qMinY) - tolUm
    const effBx1 = Math.min(bx1, qMaxX) + tolUm
    const effBy1 = Math.min(by1, qMaxY) + tolUm

    const pinLayerNorms = this.index.pin_layers.map(normalizeLayerKey)
    const matchedMap = new Map<string, MatchedNetPin>()
    const rectScratch = new Float64Array(4)

    const testPinShapes = (
      tmpl: DecodedPinTemplate,
      llx: number,
      lly: number,
      orient: Orient,
      pin: DecodedPinDef,
    ): { count: number; bbox: [number, number, number, number]; layer: string } | null => {
      let hitCount = 0
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let primaryLayer = pin.shapes[0]?.layer ?? ''

      for (let si = 0; si < pin.shapes.length; si++) {
        const sh = pin.shapes[si]
        const pNorm = pinLayerNorms[sh.layerIdx] ?? normalizeLayerKey(sh.layer)
        let sx0: number
        let sy0: number
        let sx1: number
        let sy1: number
        let worldPoly: number[] | null = null

        if (!sh.isPolygon) {
          transformPinRectInto(
            sh.coordsUm[0], sh.coordsUm[1], sh.coordsUm[2], sh.coordsUm[3],
            tmpl.widthUm, tmpl.heightUm, orient, llx, lly, rectScratch,
          )
          sx0 = rectScratch[0]; sy0 = rectScratch[1]; sx1 = rectScratch[2]; sy1 = rectScratch[3]
        } else {
          const npts = sh.coordsUm.length >> 1
          worldPoly = new Array(npts * 2)
          sx0 = Infinity; sy0 = Infinity; sx1 = -Infinity; sy1 = -Infinity
          for (let k = 0; k < npts; k++) {
            const [wx, wy] = transformLocalPoint(
              sh.coordsUm[k * 2], sh.coordsUm[k * 2 + 1],
              tmpl.widthUm, tmpl.heightUm, orient, llx, lly,
            )
            worldPoly[k * 2] = wx
            worldPoly[k * 2 + 1] = wy
            if (wx < sx0) sx0 = wx
            if (wy < sy0) sy0 = wy
            if (wx > sx1) sx1 = wx
            if (wy > sy1) sy1 = wy
          }
        }

        if (sx0 < minX) minX = sx0
        if (sy0 < minY) minY = sy0
        if (sx1 > maxX) maxX = sx1
        if (sy1 > maxY) maxY = sy1

        const gx0 = Math.floor((sx0 - tolUm) * invCell)
        const gx1 = Math.floor((sx1 + tolUm) * invCell)
        const gy0 = Math.floor((sy0 - tolUm) * invCell)
        const gy1 = Math.floor((sy1 + tolUm) * invCell)
        for (let gy = gy0; gy <= gy1; gy++) {
          for (let gx = gx0; gx <= gx1; gx++) {
            const bucket = grid.get(hashCell(gx, gy))
            if (!bucket) continue
            for (let bi = 0; bi < bucket.length; bi++) {
              const qp = qPts[bucket[bi]]
              if (qp.x < sx0 - tolUm || qp.x > sx1 + tolUm || qp.y < sy0 - tolUm || qp.y > sy1 + tolUm) continue
              if (!layerCompatible(pNorm, qp.flNorm, qp.tlNorm)) continue
              if (worldPoly) {
                // Exact polygon interior OR close proximity to bounding edge
                const inside = pointInPolygon(qp.x, qp.y, worldPoly)
                if (!inside && (qp.x < sx0 - tolUm * 0.5 || qp.x > sx1 + tolUm * 0.5 || qp.y < sy0 - tolUm * 0.5 || qp.y > sy1 + tolUm * 0.5)) {
                  continue
                }
              }
              hitCount++
              primaryLayer = sh.layer
            }
          }
        }
      }

      if (hitCount === 0) return null
      return {
        count: hitCount,
        bbox: [minX, minY, maxX, maxY],
        layer: primaryLayer,
      }
    }

    // 3) Check Hard Macros overlapping bbox
    for (let mi = 0; mi < effectiveMacros.length; mi++) {
      const m = effectiveMacros[mi]
      const tid = mi < this.index.macro_templates.length ? this.index.macro_templates[mi] : -1
      if (tid < 0 || tid >= this.templates.length) continue
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      if (m.llx + ow < bx0 - tolUm || m.llx > bx1 + tolUm || m.lly + oh < by0 - tolUm || m.lly > by1 + tolUm) continue
      const tmpl = this.templates[tid]
      for (let pi = 0; pi < tmpl.pins.length; pi++) {
        const pin = tmpl.pins[pi]
        const hit = testPinShapes(tmpl, m.llx, m.lly, m.orient, pin)
        if (!hit) continue
        const id = `macro:${m.inst_name}:${pin.name}`
        matchedMap.set(id, {
          id,
          kind: 'macro',
          instLabel: m.inst_name,
          instKey: m.inst_name,
          macroInstName: m.inst_name,
          orient: m.orient,
          templateId: tid,
          pinIndex: pi,
          originX: m.llx,
          originY: m.lly,
          pinName: pin.name,
          direction: pin.direction,
          use: pin.use,
          layer: hit.layer,
          cx: (hit.bbox[0] + hit.bbox[2]) * 0.5,
          cy: (hit.bbox[1] + hit.bbox[3]) * 0.5,
          bbox: hit.bbox,
          viaCount: hit.count,
        })
      }
    }

    // 4) Check already-decoded visible Std-cell chunks overlapping active query AABB.
    // Skip when zoomed far out (>450um, std-cell pins are sub-pixel) or no pin chunks are cached yet.
    if (cellPackStore && this.chunkCache.size > 0 && (bx1 - bx0) <= 450 && effBx0 <= effBx1 && effBy0 <= effBy1) {
      const metas = cellPackStore.visibleChunksInBbox(effBx0, effBy0, effBx1, effBy1)
      const [dx0, dy0] = cellPackStore.index.die_bbox_dbu
      const [spanX, spanY] = cellPackStore.index.chunk_span_dbu
      const invDbu = 1 / cellPackStore.index.dbu
      const qUm = cellPackStore.index.pos_quantum_dbu * invDbu
      const sizeTable = cellPackStore.index.size_table_dbu
      const hasKinds = cellPackStore.hasCellKinds
      const spanXUm = spanX * invDbu
      const spanYUm = spanY * invDbu
      let scannedCells = 0
      const maxScanCells = 80_000

      for (let ci = 0; ci < metas.length && scannedCells < maxScanCells; ci++) {
        const meta = metas[ci]
        const cellBlk = cellPackStore.getChunk(meta.key)
        const pinBlk = this.getChunk(meta.chunkIndex)
        if (!cellBlk || !pinBlk) continue

        // Skip entire chunk quickly if chunk bounds don't overlap query AABB
        const origX = (dx0 + cellBlk.cx * spanX) * invDbu
        const origY = (dy0 + cellBlk.cy * spanY) * invDbu
        if (origX + spanXUm < effBx0 || origX > effBx1 || origY + spanYUm < effBy0 || origY > effBy1) continue
        const tree = cellPackStore.treeById.get(cellBlk.nodeId)
        const nodePath = tree?.node.path ?? '(top)'

        for (let i = 0; i < cellBlk.cellCount && scannedCells < maxScanCells; i++) {
          scannedCells++
          const tid = pinBlk.templateIds[i]
          if (tid === PIN_TEMPLATE_NONE || tid >= this.templates.length) continue
          const rawSid = cellBlk.sizeIdx[i]
          const sid = hasKinds ? (rawSid & CELL_PACK_SIZE_MASK) : rawSid
          const sz = sizeTable[sid]
          if (!sz) continue
          const cx0 = origX + cellBlk.xs[i] * qUm
          const cy0 = origY + cellBlk.ys[i] * qUm
          const orient = CODE_TO_ORIENT[pinBlk.orients[i] & 7] ?? 'N'
          const [cw, ch] = orientedSize(sz[0] * invDbu, sz[1] * invDbu, orient)
          if (cx0 + cw < effBx0 || cx0 > effBx1 || cy0 + ch < effBy0 || cy0 > effBy1) continue

          // Quick cell-level grid bucket reject before inspecting individual pins
          const cgx0 = Math.floor((cx0 - tolUm) * invCell)
          const cgx1 = Math.floor((cx0 + cw + tolUm) * invCell)
          const cgy0 = Math.floor((cy0 - tolUm) * invCell)
          const cgy1 = Math.floor((cy0 + ch + tolUm) * invCell)
          let hasNearbyQ = false
          for (let gy = cgy0; gy <= cgy1 && !hasNearbyQ; gy++) {
            for (let gx = cgx0; gx <= cgx1; gx++) {
              if (grid.has(hashCell(gx, gy))) {
                hasNearbyQ = true
                break
              }
            }
          }
          if (!hasNearbyQ) continue

          const tmpl = this.templates[tid]
          for (let pi = 0; pi < tmpl.pins.length; pi++) {
            const pin = tmpl.pins[pi]
            const hit = testPinShapes(tmpl, cx0, cy0, orient, pin)
            if (!hit) continue
            const cellKey = `${cellBlk.key}#${i}`
            const id = `cell:${cellKey}:${pin.name}`
            matchedMap.set(id, {
              id,
              kind: 'cell',
              instLabel: `${nodePath} #${i}`,
              instKey: cellKey,
              cellHit: {
                chunkIndex: meta.chunkIndex,
                cellIndex: i,
                nodeId: cellBlk.nodeId,
                nodePath,
                llx: Math.round(cx0 * 10000) / 10000,
                lly: Math.round(cy0 * 10000) / 10000,
                width: Math.round(cw * 10000) / 10000,
                height: Math.round(ch * 10000) / 10000,
              },
              orient,
              templateId: tid,
              pinIndex: pi,
              originX: cx0,
              originY: cy0,
              pinName: pin.name,
              direction: pin.direction,
              use: pin.use,
              layer: hit.layer,
              cx: (hit.bbox[0] + hit.bbox[2]) * 0.5,
              cy: (hit.bbox[1] + hit.bbox[3]) * 0.5,
              bbox: hit.bbox,
              viaCount: hit.count,
            })
          }
        }
      }
    }

    const all = Array.from(matchedMap.values())
    let driverCount = 0
    let loadCount = 0
    let inoutCount = 0
    let clockCount = 0
    let macroPinCount = 0
    let cellPinCount = 0
    let totalMatchedVias = 0
    for (const item of all) {
      if (item.direction === 'OUTPUT') driverCount++
      else if (item.direction === 'INPUT') loadCount++
      else inoutCount++
      if (item.use === 'CLOCK') clockCount++
      if (item.kind === 'macro') macroPinCount++
      else cellPinCount++
      totalMatchedVias += item.viaCount
    }

    // Prioritize Driver (OUTPUT) > Clock > Macro pins > Load (INPUT) > viaCount desc
    const rankDir = (it: MatchedNetPin) =>
      it.direction === 'OUTPUT' ? 0 : it.use === 'CLOCK' ? 1 : it.kind === 'macro' ? 2 : it.direction === 'INOUT' ? 3 : 4
    all.sort((a, b) => rankDir(a) - rankDir(b) || b.viaCount - a.viaCount || a.instLabel.localeCompare(b.instLabel))

    return {
      items: all.slice(0, maxItems),
      totalMatchedPins: all.length,
      driverCount,
      loadCount,
      inoutCount,
      clockCount,
      macroPinCount,
      cellPinCount,
      totalMatchedVias,
    }
  }
}

// ── Async Loader ─────────────────────────────────────────────────────────────

export async function loadPinPackStore(
  summary: PinPackSummary,
  fetchBytes: FetchArtifactBytes,
  signal?: AbortSignal,
  fetchMultiSlices?: FetchMultiArtifactSlices | null,
): Promise<PinPackStore> {
  const indexBuf = await fetchBytes(summary.index_artifact_id, signal)
  const index = await decodePinIndexFrame(indexBuf)
  const [tpPartNo, tpOffset, tpLength] = index.templates_block
  const partRef = summary.parts.find(p => p.part_no === tpPartNo)
  if (!partRef) {
    throw new Error(`Pin pack templates_block references missing part ${tpPartNo}.`)
  }
  if (fetchMultiSlices) {
    const [[tmplSlice]] = await fetchMultiSlices(
      [{ artifactId: partRef.artifact_id, slices: [[PIN_PACK_HEADER_SIZE + tpOffset, tpLength]] }],
      signal,
    )
    const templates = await decodePinTemplatesBlock(tmplSlice, index)
    return new PinPackStore(index, templates, summary, fetchBytes, undefined, fetchMultiSlices)
  }
  const partBuf = await fetchBytes(partRef.artifact_id, signal)
  const { artifactType, body } = unpackPinPackFrame(partBuf)
  if (artifactType !== PIN_ARTIFACT_TYPE_PART) {
    throw new Error(`Expected pin pack data part frame for part ${tpPartNo}.`)
  }
  const partCopy = new Uint8Array(body.byteLength)
  partCopy.set(body)
  const tmplSlice = partCopy.subarray(tpOffset, tpOffset + tpLength)
  const templates = await decodePinTemplatesBlock(tmplSlice, index)
  const preloadedParts = new Map<number, Uint8Array>([[tpPartNo, partCopy]])
  return new PinPackStore(index, templates, summary, fetchBytes, { parts: preloadedParts })
}

