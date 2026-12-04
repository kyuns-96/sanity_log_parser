/**
 * High-performance WebGL2 Physical Pin Geometry & Net↔Pin Match Overlay Renderer
 * (with Canvas2D fallback).
 *
 * Renders:
 *  1. Visible Hard Macro physical pin RECTs & triangulated POLYGONs (respecting live Sandbox orient/position).
 *  2. Visible zoomed-in Std-cell physical pin RECTs & POLYGONs aligned 1:1 with `DAFPCELL` chunks.
 *  3. High-contrast Net↔Pin real-time matched pin highlights (Driver OUTPUT / Load INPUT / Clock / Inout).
 *
 * Anti-flicker design:
 *  - Requests missing pin chunks asynchronously with rAF-coalesced `onDataReady` (never hides cells).
 *  - Reuses preallocated Float32Array staging buffers to minimize GC churn during 60fps panning.
 */

import {
  CELL_PACK_KIND_SHIFT,
  CELL_PACK_SIZE_MASK,
  type CellPackStore,
} from './cellPack'
import { metalColorHex } from './ctsPack'
import {
  orientedSize,
  transformLocalPoint,
  type EffectiveMacroBox,
} from './floorplanApi'
import {
  CODE_TO_ORIENT,
  PIN_TEMPLATE_NONE,
  transformPinRectToWorld,
  type MatchedNetPin,
  type PinPackStore,
} from './pinPack'

export type PinColorMode = 'layer' | 'direction'

export interface PinRenderParams {
  width: number
  height: number
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  showPhysicalPins: boolean
  colorMode: PinColorMode
  opacity?: number
  kindMask?: number
  cellPackStore?: CellPackStore | null
  effectiveMacros: readonly EffectiveMacroBox[]
  matchedNetPins?: readonly MatchedNetPin[]
  focusedMatchedPinId?: string | null
  darkMode?: boolean
  onDataReady?: () => void
}

const PIN_RECT_VS = `#version 300 es
precision highp float;

// Interleaved 8 floats per instance: [x0, y0, x1, y1, r, g, b, a]
layout(location = 0) in vec4 a_rect;
layout(location = 1) in vec4 a_rgba;

uniform vec4 u_vb;          // vbX, vbY, vbW, vbH (SVG y = -CAD y)
uniform vec2 u_viewportPx;  // fbW, fbH
uniform float u_minPx;      // minimum pixel size so tiny pins stay crisp

out vec4 v_rgba;
out vec2 v_uv;

void main() {
  float sx0 = (a_rect.x - u_vb.x) / u_vb.z * u_viewportPx.x;
  float sx1 = (a_rect.z - u_vb.x) / u_vb.z * u_viewportPx.x;
  float sy0 = (-a_rect.w - u_vb.y) / u_vb.w * u_viewportPx.y;
  float sy1 = (-a_rect.y - u_vb.y) / u_vb.w * u_viewportPx.y;

  float w = max(sx1 - sx0, u_minPx);
  float h = max(sy1 - sy0, u_minPx);
  float cx = (sx0 + sx1) * 0.5;
  float cy = (sy0 + sy1) * 0.5;
  float x0 = cx - w * 0.5;
  float y0 = cy - h * 0.5;

  if (x0 + w < -2.0 || x0 > u_viewportPx.x + 2.0 || y0 + h < -2.0 || y0 > u_viewportPx.y + 2.0) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_uv = vec2(0.0);
    return;
  }

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 pos = vec2(x0 + corner.x * w, y0 + corner.y * h);
  vec2 ndc = vec2((pos.x / u_viewportPx.x) * 2.0 - 1.0, 1.0 - (pos.y / u_viewportPx.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_rgba = a_rgba;
  v_uv = corner;
}
`

const PIN_RECT_FS = `#version 300 es
precision highp float;
in vec4 v_rgba;
in vec2 v_uv;
out vec4 o_color;
void main() {
  if (v_rgba.a <= 0.004) discard;
  // Subtle darker border edge for crisp geometric separation
  float edge = min(min(v_uv.x, 1.0 - v_uv.x), min(v_uv.y, 1.0 - v_uv.y));
  float shade = edge < 0.14 ? 0.78 : 1.0;
  o_color = vec4(v_rgba.rgb * shade, v_rgba.a);
}
`

const PIN_TRI_VS = `#version 300 es
precision highp float;

// Interleaved 6 floats per vertex: [x, y, r, g, b, a]
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_rgba;

uniform vec4 u_vb;
uniform vec2 u_viewportPx;

out vec4 v_rgba;

void main() {
  float sx = (a_pos.x - u_vb.x) / u_vb.z * u_viewportPx.x;
  float sy = (-a_pos.y - u_vb.y) / u_vb.w * u_viewportPx.y;
  vec2 ndc = vec2((sx / u_viewportPx.x) * 2.0 - 1.0, 1.0 - (sy / u_viewportPx.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_rgba = a_rgba;
}
`

const PIN_TRI_FS = `#version 300 es
precision highp float;
in vec4 v_rgba;
out vec4 o_color;
void main() {
  if (v_rgba.a <= 0.004) discard;
  o_color = v_rgba;
}
`

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace('#', '')
  if (c.length >= 6) {
    return [parseInt(c.slice(0, 2), 16) / 255, parseInt(c.slice(2, 4), 16) / 255, parseInt(c.slice(4, 6), 16) / 255]
  }
  return [0.22, 0.56, 0.92]
}

function directionColorHex(directionCode: number, useCode: number): string {
  if (useCode === 1) return '#a855f7' // CLOCK
  if (directionCode === 1) return '#ef4444' // OUTPUT (Driver)
  if (directionCode === 0) return '#2563eb' // INPUT (Load)
  if (directionCode === 2) return '#f59e0b' // INOUT
  return '#14b8a6' // FEEDTHRU
}

/**
 * Simple ear-clipping triangulator for LEF rectilinear / simple polygons (including concave L/T/U shapes).
 * Returns triangle vertex indices `[i0, i1, i2, ...]` referencing the input flat `[x0, y0, ...]` array.
 */
export function triangulateSimplePolygon(flatPts: readonly number[]): number[] {
  const n = flatPts.length >> 1
  if (n < 3) return []
  if (n === 3) return [0, 1, 2]

  // Compute signed area to enforce CCW winding
  let area2 = 0
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    area2 += flatPts[i * 2] * flatPts[j * 2 + 1] - flatPts[j * 2] * flatPts[i * 2 + 1]
  }
  const indices: number[] = new Array(n)
  if (area2 >= 0) {
    for (let i = 0; i < n; i++) indices[i] = i
  } else {
    for (let i = 0; i < n; i++) indices[i] = n - 1 - i
  }

  const out: number[] = []
  let guard = n * n * 2
  while (indices.length > 3 && guard-- > 0) {
    let clipped = false
    const m = indices.length
    for (let i = 0; i < m; i++) {
      const iPrev = indices[(i - 1 + m) % m]
      const iCur = indices[i]
      const iNext = indices[(i + 1) % m]
      const ax = flatPts[iPrev * 2], ay = flatPts[iPrev * 2 + 1]
      const bx = flatPts[iCur * 2], by = flatPts[iCur * 2 + 1]
      const cx = flatPts[iNext * 2], cy = flatPts[iNext * 2 + 1]
      const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
      if (cross <= 1e-10) continue // reflex or collinear

      let hasInside = false
      for (let k = 0; k < m; k++) {
        const idx = indices[k]
        if (idx === iPrev || idx === iCur || idx === iNext) continue
        const px = flatPts[idx * 2], py = flatPts[idx * 2 + 1]
        const c1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax)
        const c2 = (cx - bx) * (py - by) - (cy - by) * (px - bx)
        const c3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx)
        if (c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9) {
          hasInside = true
          break
        }
      }
      if (!hasInside) {
        out.push(iPrev, iCur, iNext)
        indices.splice(i, 1)
        clipped = true
        break
      }
    }
    if (!clipped) break
  }
  if (indices.length === 3) {
    out.push(indices[0], indices[1], indices[2])
  } else if (indices.length > 3) {
    // Degenerate fallback fan
    for (let i = 1; i + 1 < indices.length; i++) {
      out.push(indices[0], indices[i], indices[i + 1])
    }
  }
  return out
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'pin shader compile error'
    gl.deleteShader(sh)
    throw new Error(log)
  }
  return sh
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc)
  const prog = gl.createProgram()!
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'pin program link error'
    gl.deleteProgram(prog)
    throw new Error(log)
  }
  return prog
}

interface PinGlState {
  gl: WebGL2RenderingContext
  rectProg: WebGLProgram
  triProg: WebGLProgram
  rectVao: WebGLVertexArrayObject
  rectBuf: WebGLBuffer
  triVao: WebGLVertexArrayObject
  triBuf: WebGLBuffer
  rLoc: {
    vb: WebGLUniformLocation | null
    viewportPx: WebGLUniformLocation | null
    minPx: WebGLUniformLocation | null
  }
  tLoc: {
    vb: WebGLUniformLocation | null
    viewportPx: WebGLUniformLocation | null
  }
}

export class PinOverlayRenderer {
  private canvas: HTMLCanvasElement
  private glState: PinGlState | null = null
  private use2d = false
  private rectStaging = new Float32Array(16_384 * 8)
  private triStaging = new Float32Array(8_192 * 6)
  private highlightStaging = new Float32Array(512 * 8)
  private maxViewportW = 8192
  private maxViewportH = 8192
  public lastRenderedRectCount = 0
  public lastRenderedTriCount = 0

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    try {
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: true,
        preserveDrawingBuffer: true,
        premultipliedAlpha: false,
      })
      if (!gl) {
        this.use2d = true
        return
      }
      const rectProg = linkProgram(gl, PIN_RECT_VS, PIN_RECT_FS)
      const triProg = linkProgram(gl, PIN_TRI_VS, PIN_TRI_FS)

      const rectVao = gl.createVertexArray()!
      const rectBuf = gl.createBuffer()!
      gl.bindVertexArray(rectVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, rectBuf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16)
      gl.vertexAttribDivisor(1, 1)

      const triVao = gl.createVertexArray()!
      const triBuf = gl.createBuffer()!
      gl.bindVertexArray(triVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, triBuf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8)
      gl.bindVertexArray(null)

      const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array | null
      if (dims && dims.length >= 2) {
        this.maxViewportW = Math.max(2048, dims[0])
        this.maxViewportH = Math.max(2048, dims[1])
      }

      this.glState = {
        gl,
        rectProg,
        triProg,
        rectVao,
        rectBuf,
        triVao,
        triBuf,
        rLoc: {
          vb: gl.getUniformLocation(rectProg, 'u_vb'),
          viewportPx: gl.getUniformLocation(rectProg, 'u_viewportPx'),
          minPx: gl.getUniformLocation(rectProg, 'u_minPx'),
        },
        tLoc: {
          vb: gl.getUniformLocation(triProg, 'u_vb'),
          viewportPx: gl.getUniformLocation(triProg, 'u_viewportPx'),
        },
      }
    } catch {
      this.use2d = true
      this.glState = null
    }
  }

  dispose(): void {
    if (this.glState) {
      const { gl, rectProg, triProg, rectVao, rectBuf, triVao, triBuf } = this.glState
      gl.deleteBuffer(rectBuf)
      gl.deleteVertexArray(rectVao)
      gl.deleteBuffer(triBuf)
      gl.deleteVertexArray(triVao)
      gl.deleteProgram(rectProg)
      gl.deleteProgram(triProg)
      this.glState = null
    }
  }

  clear(): void {
    this.lastRenderedRectCount = 0
    this.lastRenderedTriCount = 0
    if (this.glState) {
      const { gl } = this.glState
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
    } else {
      const ctx = this.canvas.getContext('2d')
      if (ctx) ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
    }
  }

  private ensureRectCapacity(instancesNeeded: number): void {
    const floatsNeeded = instancesNeeded * 8
    if (this.rectStaging.length >= floatsNeeded) return
    let next = this.rectStaging.length
    while (next < floatsNeeded) next *= 2
    const expanded = new Float32Array(next)
    expanded.set(this.rectStaging)
    this.rectStaging = expanded
  }

  private ensureTriCapacity(vertsNeeded: number): void {
    const floatsNeeded = vertsNeeded * 6
    if (this.triStaging.length >= floatsNeeded) return
    let next = this.triStaging.length
    while (next < floatsNeeded) next *= 2
    const expanded = new Float32Array(next)
    expanded.set(this.triStaging)
    this.triStaging = expanded
  }

  private ensureHighlightCapacity(instancesNeeded: number): void {
    const floatsNeeded = instancesNeeded * 8
    if (this.highlightStaging.length >= floatsNeeded) return
    let next = this.highlightStaging.length
    while (next < floatsNeeded) next *= 2
    const expanded = new Float32Array(next)
    expanded.set(this.highlightStaging)
    this.highlightStaging = expanded
  }

  render(pinStore: PinPackStore | null, params: PinRenderParams): void {
    const { width, height, vbX, vbY, vbW, vbH } = params
    if (width <= 0 || height <= 0 || vbW <= 0 || vbH <= 0) {
      this.clear()
      return
    }
    const matchedPins = params.matchedNetPins ?? []
    if (!pinStore || (!params.showPhysicalPins && matchedPins.length === 0)) {
      this.clear()
      return
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const fbW = Math.min(this.maxViewportW, Math.max(1, Math.round(width * dpr)))
    const fbH = Math.min(this.maxViewportH, Math.max(1, Math.round(height * dpr)))
    if (this.canvas.width !== fbW || this.canvas.height !== fbH) {
      this.canvas.width = fbW
      this.canvas.height = fbH
    }

    const cadX0 = vbX
    const cadX1 = vbX + vbW
    const cadY0 = -(vbY + vbH)
    const cadY1 = -vbY
    const pxPerUm = width / Math.max(1e-4, vbW)
    const baseAlpha = params.opacity ?? 0.88
    const colorMode = params.colorMode

    // Precompute layer color table
    const layerRgb: [number, number, number][] = pinStore.index.pin_layers.map((nm, idx) => hexToRgb(metalColorHex(nm, idx)))
    const dirRgb: Record<string, [number, number, number]> = {
      in: hexToRgb(directionColorHex(0, 0)),
      out: hexToRgb(directionColorHex(1, 0)),
      io: hexToRgb(directionColorHex(2, 0)),
      ft: hexToRgb(directionColorHex(3, 0)),
      clk: hexToRgb(directionColorHex(0, 1)),
    }

    const pickColor = (layerIdx: number, dirCode: number, useCode: number): [number, number, number] => {
      if (colorMode === 'direction') {
        if (useCode === 1) return dirRgb.clk
        if (dirCode === 1) return dirRgb.out
        if (dirCode === 0) return dirRgb.in
        if (dirCode === 2) return dirRgb.io
        return dirRgb.ft
      }
      return layerRgb[layerIdx] ?? [0.22, 0.56, 0.92]
    }

    let rectCount = 0
    let triVertCount = 0
    const MAX_RECTS = 100_000
    const MAX_TRI_VERTS = 60_000
    const tmpPoly: number[] = []

    const pushRect = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) => {
      if (rectCount >= MAX_RECTS) return
      this.ensureRectCapacity(rectCount + 1)
      const off = rectCount * 8
      this.rectStaging[off] = x0
      this.rectStaging[off + 1] = y0
      this.rectStaging[off + 2] = x1
      this.rectStaging[off + 3] = y1
      this.rectStaging[off + 4] = r
      this.rectStaging[off + 5] = g
      this.rectStaging[off + 6] = b
      this.rectStaging[off + 7] = a
      rectCount++
    }

    const pushTemplatePins = (
      tid: number,
      llx: number,
      lly: number,
      orient: typeof CODE_TO_ORIENT[number],
      alpha: number,
    ) => {
      const tmpl = pinStore.templates[tid]
      if (!tmpl) return
      const tw = tmpl.widthUm
      const th = tmpl.heightUm
      for (let pi = 0; pi < tmpl.pins.length; pi++) {
        const pin = tmpl.pins[pi]
        for (let si = 0; si < pin.shapes.length; si++) {
          const sh = pin.shapes[si]
          const [r, g, b] = pickColor(sh.layerIdx, pin.directionCode, pin.useCode)
          if (!sh.isPolygon) {
            const box = transformPinRectToWorld(
              sh.coordsUm[0], sh.coordsUm[1], sh.coordsUm[2], sh.coordsUm[3],
              tw, th, orient, llx, lly,
            )
            pushRect(box[0], box[1], box[2], box[3], r, g, b, alpha)
          } else if (triVertCount < MAX_TRI_VERTS) {
            const npts = sh.coordsUm.length >> 1
            tmpPoly.length = npts * 2
            for (let k = 0; k < npts; k++) {
              const [wx, wy] = transformLocalPoint(sh.coordsUm[k * 2], sh.coordsUm[k * 2 + 1], tw, th, orient, llx, lly)
              tmpPoly[k * 2] = wx
              tmpPoly[k * 2 + 1] = wy
            }
            const tris = triangulateSimplePolygon(tmpPoly)
            if (tris.length > 0 && triVertCount + tris.length <= MAX_TRI_VERTS) {
              this.ensureTriCapacity(triVertCount + tris.length)
              for (let t = 0; t < tris.length; t++) {
                const vi = tris[t]
                const off = triVertCount * 6
                this.triStaging[off] = tmpPoly[vi * 2]
                this.triStaging[off + 1] = tmpPoly[vi * 2 + 1]
                this.triStaging[off + 2] = r
                this.triStaging[off + 3] = g
                this.triStaging[off + 4] = b
                this.triStaging[off + 5] = alpha
                triVertCount++
              }
            }
          }
        }
      }
    }

    if (params.showPhysicalPins) {
      // 1) Hard Macro physical pins (render as soon as zoomed moderately: pxPerUm >= 0.55)
      if (pxPerUm >= 0.55 && pinStore.index.macro_templates.length > 0) {
        const macroAlpha = Math.min(1, baseAlpha * 0.92)
        for (let mi = 0; mi < params.effectiveMacros.length; mi++) {
          const tid = mi < pinStore.index.macro_templates.length ? pinStore.index.macro_templates[mi] : -1
          if (tid < 0 || tid >= pinStore.templates.length) continue
          const m = params.effectiveMacros[mi]
          const [ow, oh] = orientedSize(m.width, m.height, m.orient)
          if (m.llx + ow < cadX0 || m.llx > cadX1 || m.lly + oh < cadY0 || m.lly > cadY1) continue
          pushTemplatePins(tid, m.llx, m.lly, m.orient, macroAlpha)
        }
      }

      // 2) Std-cell physical pins (auto-LOD when individual std-cells are >= ~5px tall)
      const cellPackStore = params.cellPackStore
      const avgCellH = cellPackStore?.avgCellHeightUm ?? 1.8
      if (cellPackStore && avgCellH * pxPerUm >= 4.5) {
        const metas = cellPackStore.visibleChunksInBbox(cadX0, cadY0, cadX1, cadY1)
        const neededPinChunkIndices: number[] = []
        const [dx0, dy0] = cellPackStore.index.die_bbox_dbu
        const [spanX, spanY] = cellPackStore.index.chunk_span_dbu
        const invDbu = 1 / cellPackStore.index.dbu
        const qUm = cellPackStore.index.pos_quantum_dbu * invDbu
        const sizeTable = cellPackStore.index.size_table_dbu
        const hasKinds = cellPackStore.hasCellKinds
        const kindMask = params.kindMask ?? 7

        for (let ci = 0; ci < metas.length && rectCount < MAX_RECTS; ci++) {
          const meta = metas[ci]
          const cellBlk = cellPackStore.getChunk(meta.key)
          if (!cellBlk) continue
          const pinBlk = pinStore.getChunk(meta.chunkIndex)
          if (!pinBlk) {
            neededPinChunkIndices.push(meta.chunkIndex)
            continue
          }
          const origX = (dx0 + cellBlk.cx * spanX) * invDbu
          const origY = (dy0 + cellBlk.cy * spanY) * invDbu
          const n = cellBlk.cellCount
          for (let i = 0; i < n && rectCount < MAX_RECTS; i++) {
            const rawSid = cellBlk.sizeIdx[i]
            let sid = rawSid
            if (hasKinds) {
              const kindCode = (rawSid >> CELL_PACK_KIND_SHIFT) & 3
              if (((kindMask >> kindCode) & 1) === 0) continue
              sid = rawSid & CELL_PACK_SIZE_MASK
            }
            const tid = pinBlk.templateIds[i]
            if (tid === PIN_TEMPLATE_NONE || tid >= pinStore.templates.length) continue
            const sz = sizeTable[sid]
            if (!sz) continue
            const cx0 = origX + cellBlk.xs[i] * qUm
            const cy0 = origY + cellBlk.ys[i] * qUm
            const cw = sz[0] * invDbu
            const ch = sz[1] * invDbu
            if (cx0 + cw < cadX0 || cx0 > cadX1 || cy0 + ch < cadY0 || cy0 > cadY1) continue
            const orient = CODE_TO_ORIENT[pinBlk.orients[i] & 7] ?? 'N'
            pushTemplatePins(tid, cx0, cy0, orient, baseAlpha)
          }
        }
        if (neededPinChunkIndices.length > 0 && params.onDataReady) {
          pinStore.ensureChunks(neededPinChunkIndices, params.onDataReady)
        }
      }
    }

    // 3) Net↔Pin real-time matched pin highlight boxes (always visible across all zooms)
    let hlCount = 0
    if (matchedPins.length > 0) {
      const padUm = Math.max(0.18, 4.5 / Math.max(0.1, pxPerUm))
      for (let i = 0; i < matchedPins.length; i++) {
        const mp = matchedPins[i]
        const [mx0, my0, mx1, my1] = mp.bbox
        if (mx1 + padUm < cadX0 || mx0 - padUm > cadX1 || my1 + padUm < cadY0 || my0 - padUm > cadY1) continue
        const isFocused = params.focusedMatchedPinId === mp.id
        const extra = isFocused ? padUm * 1.65 : padUm
        const hex = mp.use === 'CLOCK'
          ? '#a855f7'
          : mp.direction === 'OUTPUT'
            ? '#ef4444'
            : mp.direction === 'INPUT'
              ? '#2563eb'
              : '#f59e0b'
        const [r, g, b] = hexToRgb(hex)
        // Outer white halo + inner vibrant badge so pin stands out cleanly on light & dark themes
        this.ensureHighlightCapacity(hlCount + 2)
        const o1 = hlCount * 8
        this.highlightStaging[o1] = mx0 - extra * 1.25
        this.highlightStaging[o1 + 1] = my0 - extra * 1.25
        this.highlightStaging[o1 + 2] = mx1 + extra * 1.25
        this.highlightStaging[o1 + 3] = my1 + extra * 1.25
        this.highlightStaging[o1 + 4] = params.darkMode ? 0.06 : 1.0
        this.highlightStaging[o1 + 5] = params.darkMode ? 0.09 : 1.0
        this.highlightStaging[o1 + 6] = params.darkMode ? 0.16 : 1.0
        this.highlightStaging[o1 + 7] = isFocused ? 0.96 : 0.85
        hlCount++

        const o2 = hlCount * 8
        this.highlightStaging[o2] = mx0 - extra * 0.72
        this.highlightStaging[o2 + 1] = my0 - extra * 0.72
        this.highlightStaging[o2 + 2] = mx1 + extra * 0.72
        this.highlightStaging[o2 + 3] = my1 + extra * 0.72
        this.highlightStaging[o2 + 4] = r
        this.highlightStaging[o2 + 5] = g
        this.highlightStaging[o2 + 6] = b
        this.highlightStaging[o2 + 7] = isFocused ? 1.0 : 0.92
        hlCount++
      }
    }

    this.lastRenderedRectCount = rectCount + hlCount
    this.lastRenderedTriCount = Math.floor(triVertCount / 3)

    if (this.use2d || !this.glState) {
      this.render2d(fbW, fbH, dpr, vbX, vbY, vbW, vbH, rectCount, triVertCount, hlCount)
      return
    }

    const { gl, rectProg, triProg, rectVao, rectBuf, triVao, triBuf, rLoc, tLoc } = this.glState
    gl.viewport(0, 0, fbW, fbH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    if (rectCount > 0) {
      gl.useProgram(rectProg)
      gl.uniform4f(rLoc.vb, vbX, vbY, vbW, vbH)
      gl.uniform2f(rLoc.viewportPx, fbW, fbH)
      gl.uniform1f(rLoc.minPx, 1.5 * dpr)
      gl.bindVertexArray(rectVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, rectBuf)
      gl.bufferData(gl.ARRAY_BUFFER, this.rectStaging.subarray(0, rectCount * 8), gl.STREAM_DRAW)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, rectCount)
    }

    if (triVertCount > 0) {
      gl.useProgram(triProg)
      gl.uniform4f(tLoc.vb, vbX, vbY, vbW, vbH)
      gl.uniform2f(tLoc.viewportPx, fbW, fbH)
      gl.bindVertexArray(triVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, triBuf)
      gl.bufferData(gl.ARRAY_BUFFER, this.triStaging.subarray(0, triVertCount * 6), gl.STREAM_DRAW)
      gl.drawArrays(gl.TRIANGLES, 0, triVertCount)
    }

    if (hlCount > 0) {
      gl.useProgram(rectProg)
      gl.uniform4f(rLoc.vb, vbX, vbY, vbW, vbH)
      gl.uniform2f(rLoc.viewportPx, fbW, fbH)
      gl.uniform1f(rLoc.minPx, 6.0 * dpr)
      gl.bindVertexArray(rectVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, rectBuf)
      gl.bufferData(gl.ARRAY_BUFFER, this.highlightStaging.subarray(0, hlCount * 8), gl.STREAM_DRAW)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, hlCount)
    }
    gl.bindVertexArray(null)
  }

  private render2d(
    fbW: number,
    fbH: number,
    dpr: number,
    vbX: number,
    vbY: number,
    vbW: number,
    vbH: number,
    rectCount: number,
    triVertCount: number,
    hlCount: number,
  ): void {
    const ctx = this.canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, fbW, fbH)

    const sx = (wx: number) => ((wx - vbX) / vbW) * fbW
    const sy = (wy: number) => ((-wy - vbY) / vbH) * fbH

    const drawRectBuf = (buf: Float32Array, count: number, minPx: number) => {
      for (let i = 0; i < count; i++) {
        const off = i * 8
        const x0 = sx(buf[off])
        const x1 = sx(buf[off + 2])
        const y0 = sy(buf[off + 3])
        const y1 = sy(buf[off + 1])
        const w = Math.max(minPx, x1 - x0)
        const h = Math.max(minPx, y1 - y0)
        const cx = (x0 + x1) * 0.5 - w * 0.5
        const cy = (y0 + y1) * 0.5 - h * 0.5
        ctx.fillStyle = `rgba(${Math.round(buf[off + 4] * 255)},${Math.round(buf[off + 5] * 255)},${Math.round(buf[off + 6] * 255)},${buf[off + 7]})`
        ctx.fillRect(cx, cy, w, h)
      }
    }

    if (rectCount > 0) drawRectBuf(this.rectStaging, rectCount, 1.5 * dpr)
    if (triVertCount >= 3) {
      for (let i = 0; i + 2 < triVertCount; i += 3) {
        const o0 = i * 6
        const o1 = (i + 1) * 6
        const o2 = (i + 2) * 6
        ctx.fillStyle = `rgba(${Math.round(this.triStaging[o0 + 2] * 255)},${Math.round(this.triStaging[o0 + 3] * 255)},${Math.round(this.triStaging[o0 + 4] * 255)},${this.triStaging[o0 + 5]})`
        ctx.beginPath()
        ctx.moveTo(sx(this.triStaging[o0]), sy(this.triStaging[o0 + 1]))
        ctx.lineTo(sx(this.triStaging[o1]), sy(this.triStaging[o1 + 1]))
        ctx.lineTo(sx(this.triStaging[o2]), sy(this.triStaging[o2 + 1]))
        ctx.closePath()
        ctx.fill()
      }
    }
    if (hlCount > 0) drawRectBuf(this.highlightStaging, hlCount, 6.0 * dpr)
  }
}
