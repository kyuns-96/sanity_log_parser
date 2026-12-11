/**
 * High-performance WebGL2 Physical Pin Geometry & Net↔Pin Match Overlay Renderer
 * (with Canvas2D fallback).
 *
 * GPU-retained origin-anchored architecture:
 *  - Builds pin geometry relative to an anchor `(anchorVbX, anchorVbY)` in Float64 over a
 *    35% overscanned viewport and uploads static VBOs (`gl.STATIC_DRAW`) ONLY on data/LOD
 *    changes or when panning outside the overscanned box.
 *  - Pan/zoom frames inside the overscanned box update ONLY `u_anchorOffset` & scale uniforms
 *    (0 CPU cell/pin loops, 0 `gl.bufferData` uploads, nanometer-exact Float32 precision).
 *  - Zero-copy swapchain presentation (`preserveDrawingBuffer: false`, `antialias: false`,
 *    `depth: false`, `stencil: false`, `premultipliedAlpha: true`, `powerPreference: 'high-performance'`).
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
  type DecodedPinShape,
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
  /** Monotonic revision incremented whenever cell or pin chunks finish decoding. */
  dataRev?: number
  onDataReady?: () => void
}

const PIN_RECT_VS = `#version 300 es
precision highp float;

// Interleaved 8 floats per instance: anchor-relative SVG coords [rx0, ry0, rx1, ry1, r, g, b, a]
layout(location = 0) in vec4 a_rect;
layout(location = 1) in vec4 a_rgba;

uniform vec2 u_anchorOffset; // anchorVbX - vbX, anchorVbY - vbY (Float64 diff on CPU)
uniform vec2 u_camScale;     // fbW / vbW, fbH / vbH
uniform vec2 u_viewportPx;   // fbW, fbH
uniform vec2 u_invViewport2; // 2.0 / fbW, 2.0 / fbH
uniform float u_minPx;       // minimum pixel size so tiny pins stay crisp

out vec4 v_rgba;
out vec2 v_uv;
out vec2 v_sizePx;

void main() {
  float sx0 = (a_rect.x + u_anchorOffset.x) * u_camScale.x;
  float sx1 = (a_rect.z + u_anchorOffset.x) * u_camScale.x;
  float sy0 = (a_rect.y + u_anchorOffset.y) * u_camScale.y;
  float sy1 = (a_rect.w + u_anchorOffset.y) * u_camScale.y;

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
    v_sizePx = vec2(0.0);
    return;
  }

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 pos = vec2(x0 + corner.x * w, y0 + corner.y * h);
  vec2 ndc = vec2(pos.x * u_invViewport2.x - 1.0, 1.0 - pos.y * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_rgba = a_rgba;
  v_uv = corner;
  v_sizePx = vec2(w, h);
}
`

const PIN_RECT_FS = `#version 300 es
precision highp float;
uniform float u_dpr;
uniform float u_fillAlphaScale;
in vec4 v_rgba;
in vec2 v_uv;
in vec2 v_sizePx;
out vec4 o_color;
void main() {
  float minSide = min(v_sizePx.x, v_sizePx.y);
  float edgePx = min(
    min(v_uv.x, 1.0 - v_uv.x) * v_sizePx.x,
    min(v_uv.y, 1.0 - v_uv.y) * v_sizePx.y
  );
  if (u_fillAlphaScale < 0.99) {
    // Matched-pin highlight: exact pin shape with crisp colored outline and translucent interior
    if (minSide <= 4.0 * u_dpr) {
      o_color = vec4(v_rgba.rgb * v_rgba.a, v_rgba.a);
      return;
    }
    float borderPx = clamp(minSide * 0.16, 1.4 * u_dpr, 2.5 * u_dpr);
    if (edgePx <= borderPx) {
      float a = min(1.0, v_rgba.a * 1.05);
      o_color = vec4(v_rgba.rgb * a, a);
    } else {
      float a = v_rgba.a * u_fillAlphaScale;
      o_color = vec4(v_rgba.rgb * a, a);
    }
    return;
  }
  // Normal physical pin: crisp pixel-clamped darker border
  float borderPx = clamp(minSide * 0.14, 0.9 * u_dpr, 1.8 * u_dpr);
  float shade = edgePx < borderPx ? 0.78 : 1.0;
  o_color = vec4(v_rgba.rgb * (shade * v_rgba.a), v_rgba.a);
}
`

const PIN_TRI_VS = `#version 300 es
precision highp float;

// Interleaved 6 floats per vertex: anchor-relative SVG coords [rx, ry, r, g, b, a]
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_rgba;

uniform vec2 u_anchorOffset;
uniform vec2 u_camScale;
uniform vec2 u_invViewport2;

out vec4 v_rgba;

void main() {
  float sx = (a_pos.x + u_anchorOffset.x) * u_camScale.x;
  float sy = (a_pos.y + u_anchorOffset.y) * u_camScale.y;
  vec2 ndc = vec2(sx * u_invViewport2.x - 1.0, 1.0 - sy * u_invViewport2.y);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_rgba = a_rgba;
}
`

const PIN_TRI_FS = `#version 300 es
precision highp float;
in vec4 v_rgba;
out vec4 o_color;
void main() {
  o_color = vec4(v_rgba.rgb * v_rgba.a, v_rgba.a);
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
 * Robust ear-clipping triangulator for LEF rectilinear / 45° / simple polygons (including concave L/T/U/H shapes).
 */
export function triangulateSimplePolygon(flatPts: ArrayLike<number>): number[] {
  const nRaw = flatPts.length >> 1
  if (nRaw < 3) return []

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (let i = 0; i < nRaw; i++) {
    const x = flatPts[i * 2]
    const y = flatPts[i * 2 + 1]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  const span = Math.max(maxX - minX, maxY - minY, 1e-6)
  const posEps = span * 1e-7
  const posEps2 = posEps * posEps
  const areaEps = span * span * 1e-10

  const cleaned: number[] = []
  for (let i = 0; i < nRaw; i++) {
    if (cleaned.length > 0) {
      const prev = cleaned[cleaned.length - 1]
      const dx = flatPts[i * 2] - flatPts[prev * 2]
      const dy = flatPts[i * 2 + 1] - flatPts[prev * 2 + 1]
      if (dx * dx + dy * dy <= posEps2) continue
    }
    cleaned.push(i)
  }
  while (cleaned.length > 1) {
    const first = cleaned[0]
    const last = cleaned[cleaned.length - 1]
    const dx = flatPts[last * 2] - flatPts[first * 2]
    const dy = flatPts[last * 2 + 1] - flatPts[first * 2 + 1]
    if (dx * dx + dy * dy <= posEps2) cleaned.pop()
    else break
  }
  if (cleaned.length < 3) return []

  let changed = true
  while (changed && cleaned.length > 3) {
    changed = false
    for (let i = 0; i < cleaned.length && cleaned.length > 3; i++) {
      const m = cleaned.length
      const iPrev = cleaned[(i - 1 + m) % m]
      const iCur = cleaned[i]
      const iNext = cleaned[(i + 1) % m]
      const ax = flatPts[iPrev * 2], ay = flatPts[iPrev * 2 + 1]
      const bx = flatPts[iCur * 2], by = flatPts[iCur * 2 + 1]
      const cx = flatPts[iNext * 2], cy = flatPts[iNext * 2 + 1]
      const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
      if (Math.abs(cross) <= areaEps) {
        cleaned.splice(i, 1)
        changed = true
        i--
      }
    }
  }
  if (cleaned.length < 3) return []
  if (cleaned.length === 3) return [cleaned[0], cleaned[1], cleaned[2]]

  let area2 = 0
  for (let i = 0; i < cleaned.length; i++) {
    const a = cleaned[i]
    const b = cleaned[(i + 1) % cleaned.length]
    area2 += flatPts[a * 2] * flatPts[b * 2 + 1] - flatPts[b * 2] * flatPts[a * 2 + 1]
  }
  if (Math.abs(area2) <= areaEps) return []
  const indices = area2 > 0 ? cleaned : cleaned.reverse()

  const out: number[] = []
  let guard = indices.length * indices.length * 2 + 16
  let strictTol = areaEps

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
      if (cross <= strictTol) continue

      let hasInside = false
      for (let k = 0; k < m; k++) {
        const idx = indices[k]
        if (idx === iPrev || idx === iCur || idx === iNext) continue
        const px = flatPts[idx * 2], py = flatPts[idx * 2 + 1]
        if (
          (px - ax) * (px - ax) + (py - ay) * (py - ay) <= posEps2 ||
          (px - bx) * (px - bx) + (py - by) * (py - by) <= posEps2 ||
          (px - cx) * (px - cx) + (py - cy) * (py - cy) <= posEps2
        ) {
          continue
        }
        const kPrev = indices[(k - 1 + m) % m]
        const kNext = indices[(k + 1) % m]
        const kCross =
          (px - flatPts[kPrev * 2]) * (flatPts[kNext * 2 + 1] - flatPts[kPrev * 2 + 1]) -
          (py - flatPts[kPrev * 2 + 1]) * (flatPts[kNext * 2] - flatPts[kPrev * 2])
        if (kCross > areaEps) continue

        const c1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax)
        const c2 = (cx - bx) * (py - by) - (cy - by) * (px - bx)
        const c3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx)
        if (c1 >= -areaEps && c2 >= -areaEps && c3 >= -areaEps) {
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
    if (!clipped) {
      if (strictTol > 0) {
        strictTol = 0
        continue
      }
      let removedCollinear = false
      for (let i = 0; i < indices.length && indices.length > 3; i++) {
        const m2 = indices.length
        const a = indices[(i - 1 + m2) % m2]
        const b = indices[i]
        const c = indices[(i + 1) % m2]
        const cr =
          (flatPts[b * 2] - flatPts[a * 2]) * (flatPts[c * 2 + 1] - flatPts[a * 2 + 1]) -
          (flatPts[b * 2 + 1] - flatPts[a * 2 + 1]) * (flatPts[c * 2] - flatPts[a * 2])
        if (Math.abs(cr) <= areaEps * 10) {
          indices.splice(i, 1)
          removedCollinear = true
          break
        }
      }
      if (!removedCollinear) break
    }
  }
  if (indices.length === 3) {
    out.push(indices[0], indices[1], indices[2])
  } else if (indices.length > 3) {
    for (let i = 1; i + 1 < indices.length; i++) {
      out.push(indices[0], indices[i], indices[i + 1])
    }
  }
  return out
}

interface CachedTemplatePoly {
  tris: number[]
  /** Cleaned closed perimeter edges as index pairs `[a0, b0, a1, b1, ...]` into `sh.coordsUm`. */
  edges: number[]
  localBbox: [number, number, number, number]
}

const templatePolyCache = new WeakMap<DecodedPinShape, CachedTemplatePoly>()

function getCachedTemplatePoly(sh: DecodedPinShape): CachedTemplatePoly {
  const hit = templatePolyCache.get(sh)
  if (hit) return hit
  const coords = sh.coordsUm
  const n = coords.length >> 1
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (let i = 0; i < n; i++) {
    const x = coords[i * 2]
    const y = coords[i * 2 + 1]
    if (x < x0) x0 = x
    if (y < y0) y0 = y
    if (x > x1) x1 = x
    if (y > y1) y1 = y
  }
  const tris = triangulateSimplePolygon(coords)
  const span = Math.max(x1 - x0, y1 - y0, 1e-6)
  const eps2 = (span * 1e-7) ** 2
  const ring: number[] = []
  for (let i = 0; i < n; i++) {
    if (ring.length > 0) {
      const p = ring[ring.length - 1]
      const dx = coords[i * 2] - coords[p * 2]
      const dy = coords[i * 2 + 1] - coords[p * 2 + 1]
      if (dx * dx + dy * dy <= eps2) continue
    }
    ring.push(i)
  }
  while (ring.length > 1) {
    const f = ring[0], l = ring[ring.length - 1]
    const dx = coords[l * 2] - coords[f * 2]
    const dy = coords[l * 2 + 1] - coords[f * 2 + 1]
    if (dx * dx + dy * dy <= eps2) ring.pop()
    else break
  }
  const edges: number[] = []
  if (ring.length >= 3) {
    for (let i = 0; i < ring.length; i++) {
      edges.push(ring[i], ring[(i + 1) % ring.length])
    }
  }
  const entry: CachedTemplatePoly = {
    tris,
    edges,
    localBbox: x0 <= x1 ? [x0, y0, x1, y1] : [0, 0, 0, 0],
  }
  templatePolyCache.set(sh, entry)
  return entry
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
  hlRectVao: WebGLVertexArrayObject
  hlRectBuf: WebGLBuffer
  triVao: WebGLVertexArrayObject
  triBuf: WebGLBuffer
  edgeVao: WebGLVertexArrayObject
  edgeBuf: WebGLBuffer
  hlTriVao: WebGLVertexArrayObject
  hlTriBuf: WebGLBuffer
  hlOutlineVao: WebGLVertexArrayObject
  hlOutlineBuf: WebGLBuffer
  rLoc: {
    anchorOffset: WebGLUniformLocation | null
    camScale: WebGLUniformLocation | null
    viewportPx: WebGLUniformLocation | null
    invViewport2: WebGLUniformLocation | null
    minPx: WebGLUniformLocation | null
    dpr: WebGLUniformLocation | null
    fillAlphaScale: WebGLUniformLocation | null
  }
  tLoc: {
    anchorOffset: WebGLUniformLocation | null
    camScale: WebGLUniformLocation | null
    invViewport2: WebGLUniformLocation | null
  }
}

export class PinOverlayRenderer {
  private canvas: HTMLCanvasElement
  private glState: PinGlState | null = null
  private use2d = false
  private rectStaging = new Float32Array(16_384 * 8)
  private triStaging = new Float32Array(16_384 * 6)
  private edgeStaging = new Float32Array(8_192 * 6)
  private highlightStaging = new Float32Array(512 * 8)
  private hlTriStaging = new Float32Array(4_096 * 6)
  private hlOutlineTriStaging = new Float32Array(4_096 * 6)
  private maxViewportW = 8192
  private maxViewportH = 8192

  // Retained GPU build cache (avoids CPU rebuild & gl.bufferData on every pan/zoom frame)
  private cachedAnchorVbX = 0
  private cachedAnchorVbY = 0
  private cachedCadBox: [number, number, number, number] | null = null
  private cachedPxPerUm = 0
  private cachedBuildKey = ''
  private cachedPinStore: PinPackStore | null = null
  private cachedCellPackStore: CellPackStore | null = null
  private cachedMacrosRef: readonly EffectiveMacroBox[] | null = null
  private cachedMatchedRef: readonly MatchedNetPin[] | null = null
  private cachedHitCap = false
  private cachedRectCount = 0
  private cachedTriVertCount = 0
  private cachedEdgeVertCount = 0
  private cachedHlCount = 0
  private cachedHlTriVertCount = 0
  private cachedHlOutlineTriVertCount = 0

  public lastRenderedRectCount = 0
  public lastRenderedTriCount = 0
  private contextLost = false

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    let hadWebGlBinding = false
    try {
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        premultipliedAlpha: true,
        powerPreference: 'high-performance',
      })
      if (!gl) {
        this.use2d = true
        return
      }
      hadWebGlBinding = true
      if (gl.isContextLost()) {
        this.contextLost = true
        return
      }
      const rectProg = linkProgram(gl, PIN_RECT_VS, PIN_RECT_FS)
      const triProg = linkProgram(gl, PIN_TRI_VS, PIN_TRI_FS)

      const makeRectVao = () => {
        const vao = gl.createVertexArray()!
        const buf = gl.createBuffer()!
        gl.bindVertexArray(vao)
        gl.bindBuffer(gl.ARRAY_BUFFER, buf)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0)
        gl.vertexAttribDivisor(0, 1)
        gl.enableVertexAttribArray(1)
        gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16)
        gl.vertexAttribDivisor(1, 1)
        return { vao, buf }
      }

      const makeTriVao = () => {
        const vao = gl.createVertexArray()!
        const buf = gl.createBuffer()!
        gl.bindVertexArray(vao)
        gl.bindBuffer(gl.ARRAY_BUFFER, buf)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0)
        gl.enableVertexAttribArray(1)
        gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8)
        return { vao, buf }
      }

      const rMain = makeRectVao()
      const rHl = makeRectVao()
      const tMain = makeTriVao()
      const tEdge = makeTriVao()
      const tHl = makeTriVao()
      const tHlOut = makeTriVao()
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
        rectVao: rMain.vao,
        rectBuf: rMain.buf,
        hlRectVao: rHl.vao,
        hlRectBuf: rHl.buf,
        triVao: tMain.vao,
        triBuf: tMain.buf,
        edgeVao: tEdge.vao,
        edgeBuf: tEdge.buf,
        hlTriVao: tHl.vao,
        hlTriBuf: tHl.buf,
        hlOutlineVao: tHlOut.vao,
        hlOutlineBuf: tHlOut.buf,
        rLoc: {
          anchorOffset: gl.getUniformLocation(rectProg, 'u_anchorOffset'),
          camScale: gl.getUniformLocation(rectProg, 'u_camScale'),
          viewportPx: gl.getUniformLocation(rectProg, 'u_viewportPx'),
          invViewport2: gl.getUniformLocation(rectProg, 'u_invViewport2'),
          minPx: gl.getUniformLocation(rectProg, 'u_minPx'),
          dpr: gl.getUniformLocation(rectProg, 'u_dpr'),
          fillAlphaScale: gl.getUniformLocation(rectProg, 'u_fillAlphaScale'),
        },
        tLoc: {
          anchorOffset: gl.getUniformLocation(triProg, 'u_anchorOffset'),
          camScale: gl.getUniformLocation(triProg, 'u_camScale'),
          invViewport2: gl.getUniformLocation(triProg, 'u_invViewport2'),
        },
      }
    } catch {
      this.use2d = !hadWebGlBinding
      if (hadWebGlBinding) this.contextLost = true
      this.glState = null
    }
  }

  dispose(): void {
    this.cachedCadBox = null
    this.cachedBuildKey = ''
    this.cachedPinStore = null
    this.cachedCellPackStore = null
    this.cachedMacrosRef = null
    this.cachedMatchedRef = null
    if (this.glState) {
      const {
        gl,
        rectProg,
        triProg,
        rectVao,
        rectBuf,
        hlRectVao,
        hlRectBuf,
        triVao,
        triBuf,
        edgeVao,
        edgeBuf,
        hlTriVao,
        hlTriBuf,
        hlOutlineVao,
        hlOutlineBuf,
      } = this.glState
      gl.deleteBuffer(rectBuf)
      gl.deleteVertexArray(rectVao)
      gl.deleteBuffer(hlRectBuf)
      gl.deleteVertexArray(hlRectVao)
      gl.deleteBuffer(triBuf)
      gl.deleteVertexArray(triVao)
      gl.deleteBuffer(edgeBuf)
      gl.deleteVertexArray(edgeVao)
      gl.deleteBuffer(hlTriBuf)
      gl.deleteVertexArray(hlTriVao)
      gl.deleteBuffer(hlOutlineBuf)
      gl.deleteVertexArray(hlOutlineVao)
      gl.deleteProgram(rectProg)
      gl.deleteProgram(triProg)
      try { gl.getExtension('WEBGL_lose_context')?.loseContext() } catch { /* ignore */ }
      this.glState = null
    }
    try {
      this.canvas.width = 0
      this.canvas.height = 0
    } catch { /* ignore */ }
    this.contextLost = true
  }

  clear(): void {
    this.lastRenderedRectCount = 0
    this.lastRenderedTriCount = 0
    if (this.contextLost || (this.glState && this.glState.gl.isContextLost())) {
      this.contextLost = true
      return
    }
    if (this.glState) {
      const { gl } = this.glState
      gl.viewport(0, 0, this.canvas.width, this.canvas.height)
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

  private ensureEdgeCapacity(vertsNeeded: number): void {
    const floatsNeeded = vertsNeeded * 6
    if (this.edgeStaging.length >= floatsNeeded) return
    let next = this.edgeStaging.length
    while (next < floatsNeeded) next *= 2
    const expanded = new Float32Array(next)
    expanded.set(this.edgeStaging)
    this.edgeStaging = expanded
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

  private ensureHlTriCapacity(vertsNeeded: number): void {
    const floatsNeeded = vertsNeeded * 6
    if (this.hlTriStaging.length >= floatsNeeded) return
    let next = this.hlTriStaging.length
    while (next < floatsNeeded) next *= 2
    const expanded = new Float32Array(next)
    expanded.set(this.hlTriStaging)
    this.hlTriStaging = expanded
  }

  private ensureHlOutlineTriCapacity(vertsNeeded: number): void {
    const floatsNeeded = vertsNeeded * 6
    if (this.hlOutlineTriStaging.length >= floatsNeeded) return
    let next = this.hlOutlineTriStaging.length
    while (next < floatsNeeded) next *= 2
    const expanded = new Float32Array(next)
    expanded.set(this.hlOutlineTriStaging)
    this.hlOutlineTriStaging = expanded
  }

  private rebuildAndUploadGeometry(
    pinStore: PinPackStore,
    params: PinRenderParams,
    matchedPins: readonly MatchedNetPin[],
    pxPerUm: number,
  ): void {
    const { vbX, vbY, vbW, vbH } = params
    const padX = vbW * 0.35
    const padY = vbH * 0.35
    const cadX0 = vbX - padX
    const cadX1 = vbX + vbW + padX
    const cadY0 = -(vbY + vbH) - padY
    const cadY1 = -vbY + padY
    const anchorVbX = vbX
    const anchorVbY = vbY

    const baseAlpha = params.opacity ?? 0.88
    const colorMode = params.colorMode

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
    let edgeVertCount = 0
    const MAX_RECTS = 100_000
    const MAX_TRI_VERTS = 240_000
    const MAX_EDGE_VERTS = 120_000
    const tmpPoly: number[] = []
    const minPolySpanUm = 1.5 / Math.max(1e-4, pxPerUm)
    const drawPolyOutlines = pxPerUm >= 16

    const pushRect = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) => {
      if (rectCount >= MAX_RECTS) return
      this.ensureRectCapacity(rectCount + 1)
      const off = rectCount * 8
      // Anchor-relative SVG coordinates computed in Float64 before storing into Float32Array
      this.rectStaging[off] = x0 - anchorVbX
      this.rectStaging[off + 1] = -y1 - anchorVbY
      this.rectStaging[off + 2] = x1 - anchorVbX
      this.rectStaging[off + 3] = -y0 - anchorVbY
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
            if (box[2] < cadX0 || box[0] > cadX1 || box[3] < cadY0 || box[1] > cadY1) continue
            pushRect(box[0], box[1], box[2], box[3], r, g, b, alpha)
          } else {
            const cached = getCachedTemplatePoly(sh)
            const [lx0, ly0, lx1, ly1] = cached.localBbox
            const box = transformPinRectToWorld(lx0, ly0, lx1, ly1, tw, th, orient, llx, lly)
            if (box[2] < cadX0 || box[0] > cadX1 || box[3] < cadY0 || box[1] > cadY1) continue
            if (box[2] - box[0] < minPolySpanUm || box[3] - box[1] < minPolySpanUm || cached.tris.length === 0) {
              pushRect(box[0], box[1], box[2], box[3], r, g, b, alpha)
              continue
            }
            if (triVertCount + cached.tris.length <= MAX_TRI_VERTS) {
              const npts = sh.coordsUm.length >> 1
              tmpPoly.length = npts * 2
              for (let k = 0; k < npts; k++) {
                const [wx, wy] = transformLocalPoint(sh.coordsUm[k * 2], sh.coordsUm[k * 2 + 1], tw, th, orient, llx, lly)
                tmpPoly[k * 2] = wx - anchorVbX
                tmpPoly[k * 2 + 1] = -wy - anchorVbY
              }
              const tris = cached.tris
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
              if (drawPolyOutlines && cached.edges.length > 0 && edgeVertCount + cached.edges.length <= MAX_EDGE_VERTS) {
                const edges = cached.edges
                const er = r * 0.72
                const eg = g * 0.72
                const eb = b * 0.72
                const ea = Math.min(1.0, alpha * 1.05)
                this.ensureEdgeCapacity(edgeVertCount + edges.length)
                for (let e = 0; e < edges.length; e++) {
                  const vi = edges[e]
                  const off = edgeVertCount * 6
                  this.edgeStaging[off] = tmpPoly[vi * 2]
                  this.edgeStaging[off + 1] = tmpPoly[vi * 2 + 1]
                  this.edgeStaging[off + 2] = er
                  this.edgeStaging[off + 3] = eg
                  this.edgeStaging[off + 4] = eb
                  this.edgeStaging[off + 5] = ea
                  edgeVertCount++
                }
              }
            }
          }
        }
      }
    }

    if (params.showPhysicalPins) {
      if (pxPerUm >= 0.55 && pinStore.index.macro_templates.length > 0) {
        const macroAlpha = Math.min(1, baseAlpha * 0.92)
        const macroPad = Math.max(0.5, 2.0 / Math.max(0.1, pxPerUm))
        for (let mi = 0; mi < params.effectiveMacros.length; mi++) {
          const tid = mi < pinStore.index.macro_templates.length ? pinStore.index.macro_templates[mi] : -1
          if (tid < 0 || tid >= pinStore.templates.length) continue
          const m = params.effectiveMacros[mi]
          const [ow, oh] = orientedSize(m.width, m.height, m.orient)
          if (m.llx + ow + macroPad < cadX0 || m.llx - macroPad > cadX1 || m.lly + oh + macroPad < cadY0 || m.lly - macroPad > cadY1) continue
          pushTemplatePins(tid, m.llx, m.lly, m.orient, macroAlpha)
        }
      }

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

        for (let ci = 0; ci < metas.length && (rectCount < MAX_RECTS || triVertCount < MAX_TRI_VERTS); ci++) {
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
          for (let i = 0; i < n && (rectCount < MAX_RECTS || triVertCount < MAX_TRI_VERTS); i++) {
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
            const orient = CODE_TO_ORIENT[pinBlk.orients[i] & 7] ?? 'N'
            const cx0 = origX + cellBlk.xs[i] * qUm
            const cy0 = origY + cellBlk.ys[i] * qUm
            const [cw, ch] = orientedSize(sz[0] * invDbu, sz[1] * invDbu, orient)
            if (cx0 + cw < cadX0 || cx0 > cadX1 || cy0 + ch < cadY0 || cy0 > cadY1) continue
            pushTemplatePins(tid, cx0, cy0, orient, baseAlpha)
          }
        }
        if (neededPinChunkIndices.length > 0 && params.onDataReady) {
          pinStore.ensureChunks(neededPinChunkIndices, params.onDataReady)
        }
      }
    }

    let hlCount = 0
    let hlTriVertCount = 0
    let hlOutlineTriVertCount = 0
    if (matchedPins.length > 0) {
      const pushHlRect = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) => {
        this.ensureHighlightCapacity(hlCount + 1)
        const off = hlCount * 8
        this.highlightStaging[off] = x0 - anchorVbX
        this.highlightStaging[off + 1] = -y1 - anchorVbY
        this.highlightStaging[off + 2] = x1 - anchorVbX
        this.highlightStaging[off + 3] = -y0 - anchorVbY
        this.highlightStaging[off + 4] = r
        this.highlightStaging[off + 5] = g
        this.highlightStaging[off + 6] = b
        this.highlightStaging[off + 7] = a
        hlCount++
      }

      const pushHlOutlineRibbon = (
        ax: number,
        ay: number,
        bx: number,
        by: number,
        halfUm: number,
        r: number,
        g: number,
        b: number,
        a: number,
      ) => {
        const dx = bx - ax
        const dy = by - ay
        const len = Math.hypot(dx, dy)
        if (len <= 1e-9) return
        const ux = dx / len
        const uy = dy / len
        const nx = -uy * halfUm
        const ny = ux * halfUm
        const ex = ux * halfUm
        const ey = uy * halfUm
        const x0 = ax - ex, y0 = ay - ey
        const x1 = bx + ex, y1 = by + ey
        this.ensureHlOutlineTriCapacity(hlOutlineTriVertCount + 6)
        const buf = this.hlOutlineTriStaging
        let off = hlOutlineTriVertCount * 6
        const writeV = (vx: number, vy: number) => {
          buf[off] = vx
          buf[off + 1] = vy
          buf[off + 2] = r
          buf[off + 3] = g
          buf[off + 4] = b
          buf[off + 5] = a
          off += 6
        }
        writeV(x0 + nx, y0 + ny)
        writeV(x0 - nx, y0 - ny)
        writeV(x1 + nx, y1 + ny)
        writeV(x1 + nx, y1 + ny)
        writeV(x0 - nx, y0 - ny)
        writeV(x1 - nx, y1 - ny)
        hlOutlineTriVertCount += 6
      }

      const cullPadUm = 2.0 / Math.max(0.1, pxPerUm)
      for (let i = 0; i < matchedPins.length; i++) {
        const mp = matchedPins[i]
        const [mx0, my0, mx1, my1] = mp.bbox
        if (mx1 + cullPadUm < cadX0 || mx0 - cullPadUm > cadX1 || my1 + cullPadUm < cadY0 || my0 - cullPadUm > cadY1) continue
        const isFocused = params.focusedMatchedPinId === mp.id
        const hex = mp.use === 'CLOCK'
          ? '#a855f7'
          : mp.direction === 'OUTPUT'
            ? '#ef4444'
            : mp.direction === 'INPUT'
              ? '#2563eb'
              : '#f59e0b'
        const [r, g, b] = hexToRgb(hex)
        const strokeAlpha = isFocused ? 1.0 : 0.94
        const fillAlpha = isFocused ? 0.42 : 0.26
        const outlineHalfUm = (isFocused ? 1.45 : 0.95) / Math.max(1e-4, pxPerUm)

        const tmpl = mp.templateId >= 0 && mp.templateId < pinStore.templates.length
          ? pinStore.templates[mp.templateId]
          : undefined
        const pin = tmpl && mp.pinIndex >= 0 && mp.pinIndex < tmpl.pins.length
          ? tmpl.pins[mp.pinIndex]
          : undefined

        if (tmpl && pin && pin.shapes.length > 0) {
          const tw = tmpl.widthUm
          const th = tmpl.heightUm
          const ox = mp.originX
          const oy = mp.originY
          for (let si = 0; si < pin.shapes.length; si++) {
            const sh = pin.shapes[si]
            if (!sh.isPolygon) {
              const box = transformPinRectToWorld(
                sh.coordsUm[0], sh.coordsUm[1], sh.coordsUm[2], sh.coordsUm[3],
                tw, th, mp.orient, ox, oy,
              )
              if (box[2] + cullPadUm < cadX0 || box[0] - cullPadUm > cadX1 || box[3] + cullPadUm < cadY0 || box[1] - cullPadUm > cadY1) continue
              if (isFocused) {
                const haloUm = 1.6 / Math.max(1e-4, pxPerUm)
                const hr = params.darkMode ? 0.06 : 1.0
                const hg = params.darkMode ? 0.09 : 1.0
                const hb = params.darkMode ? 0.16 : 1.0
                pushHlRect(box[0] - haloUm, box[1] - haloUm, box[2] + haloUm, box[3] + haloUm, hr, hg, hb, 0.88)
              }
              pushHlRect(box[0], box[1], box[2], box[3], r, g, b, strokeAlpha)
            } else {
              const cached = getCachedTemplatePoly(sh)
              const [lx0, ly0, lx1, ly1] = cached.localBbox
              const box = transformPinRectToWorld(lx0, ly0, lx1, ly1, tw, th, mp.orient, ox, oy)
              if (box[2] + cullPadUm < cadX0 || box[0] - cullPadUm > cadX1 || box[3] + cullPadUm < cadY0 || box[1] - cullPadUm > cadY1) continue
              if (box[2] - box[0] < minPolySpanUm || box[3] - box[1] < minPolySpanUm || cached.tris.length === 0) {
                pushHlRect(box[0], box[1], box[2], box[3], r, g, b, strokeAlpha)
                continue
              }
              const npts = sh.coordsUm.length >> 1
              tmpPoly.length = npts * 2
              for (let k = 0; k < npts; k++) {
                const [wx, wy] = transformLocalPoint(sh.coordsUm[k * 2], sh.coordsUm[k * 2 + 1], tw, th, mp.orient, ox, oy)
                tmpPoly[k * 2] = wx - anchorVbX
                tmpPoly[k * 2 + 1] = -wy - anchorVbY
              }
              const tris = cached.tris
              this.ensureHlTriCapacity(hlTriVertCount + tris.length)
              for (let t = 0; t < tris.length; t++) {
                const vi = tris[t]
                const off = hlTriVertCount * 6
                this.hlTriStaging[off] = tmpPoly[vi * 2]
                this.hlTriStaging[off + 1] = tmpPoly[vi * 2 + 1]
                this.hlTriStaging[off + 2] = r
                this.hlTriStaging[off + 3] = g
                this.hlTriStaging[off + 4] = b
                this.hlTriStaging[off + 5] = fillAlpha
                hlTriVertCount++
              }
              const edges = cached.edges
              for (let e = 0; e + 1 < edges.length; e += 2) {
                const ia = edges[e]
                const ib = edges[e + 1]
                pushHlOutlineRibbon(
                  tmpPoly[ia * 2],
                  tmpPoly[ia * 2 + 1],
                  tmpPoly[ib * 2],
                  tmpPoly[ib * 2 + 1],
                  outlineHalfUm,
                  r,
                  g,
                  b,
                  strokeAlpha,
                )
              }
            }
          }
        } else {
          pushHlRect(mx0, my0, mx1, my1, r, g, b, strokeAlpha)
        }
      }
    }

    this.cachedAnchorVbX = anchorVbX
    this.cachedAnchorVbY = anchorVbY
    this.cachedCadBox = [cadX0, cadY0, cadX1, cadY1]
    this.cachedPxPerUm = pxPerUm
    this.cachedHitCap = rectCount >= MAX_RECTS || triVertCount >= MAX_TRI_VERTS
    this.cachedRectCount = rectCount
    this.cachedTriVertCount = triVertCount
    this.cachedEdgeVertCount = edgeVertCount
    this.cachedHlCount = hlCount
    this.cachedHlTriVertCount = hlTriVertCount
    this.cachedHlOutlineTriVertCount = hlOutlineTriVertCount

    if (this.glState && !this.use2d) {
      const { gl, rectBuf, triBuf, edgeBuf, hlRectBuf, hlTriBuf, hlOutlineBuf } = this.glState
      if (rectCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, rectBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.rectStaging.subarray(0, rectCount * 8), gl.STATIC_DRAW)
      }
      if (triVertCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, triBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.triStaging.subarray(0, triVertCount * 6), gl.STATIC_DRAW)
      }
      if (edgeVertCount >= 2) {
        gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.edgeStaging.subarray(0, edgeVertCount * 6), gl.STATIC_DRAW)
      }
      if (hlCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, hlRectBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.highlightStaging.subarray(0, hlCount * 8), gl.STATIC_DRAW)
      }
      if (hlTriVertCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, hlTriBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.hlTriStaging.subarray(0, hlTriVertCount * 6), gl.STATIC_DRAW)
      }
      if (hlOutlineTriVertCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, hlOutlineBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.hlOutlineTriStaging.subarray(0, hlOutlineTriVertCount * 6), gl.STATIC_DRAW)
      }
    }
  }

  render(pinStore: PinPackStore | null, params: PinRenderParams): void {
    if (this.contextLost || (this.glState && this.glState.gl.isContextLost())) {
      this.contextLost = true
      return
    }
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
    const avgCellH = params.cellPackStore?.avgCellHeightUm ?? 1.8
    const showMacroPins = params.showPhysicalPins && pxPerUm >= 0.55
    const showStdPins = params.showPhysicalPins && Boolean(params.cellPackStore) && avgCellH * pxPerUm >= 4.5
    const drawPolyOutlines = pxPerUm >= 16

    const buildKey = [
      params.showPhysicalPins ? 1 : 0,
      showMacroPins ? 1 : 0,
      showStdPins ? 1 : 0,
      drawPolyOutlines ? 1 : 0,
      params.colorMode,
      params.opacity ?? 0.88,
      params.kindMask ?? 7,
      params.focusedMatchedPinId ?? '',
      params.darkMode ? 1 : 0,
      params.dataRev ?? 0,
    ].join('|')

    const box = this.cachedCadBox
    const insideCachedBox = Boolean(
      box
      && cadX0 >= box[0]
      && cadX1 <= box[2]
      && cadY0 >= box[1]
      && cadY1 <= box[3],
    )
    const zoomRatio = this.cachedPxPerUm > 0 ? Math.max(pxPerUm / this.cachedPxPerUm, this.cachedPxPerUm / pxPerUm) : Infinity
    const needsRebuild =
      !insideCachedBox
      || buildKey !== this.cachedBuildKey
      || pinStore !== this.cachedPinStore
      || (params.cellPackStore ?? null) !== this.cachedCellPackStore
      || params.effectiveMacros !== this.cachedMacrosRef
      || matchedPins !== this.cachedMatchedRef
      || (this.cachedHitCap && zoomRatio > 1.35)
      || zoomRatio > 1.8

    if (needsRebuild) {
      this.cachedBuildKey = buildKey
      this.cachedPinStore = pinStore
      this.cachedCellPackStore = params.cellPackStore ?? null
      this.cachedMacrosRef = params.effectiveMacros
      this.cachedMatchedRef = matchedPins
      this.rebuildAndUploadGeometry(pinStore, params, matchedPins, pxPerUm)
    }

    const rectCount = this.cachedRectCount
    const triVertCount = this.cachedTriVertCount
    const edgeVertCount = this.cachedEdgeVertCount
    const hlCount = this.cachedHlCount
    const hlTriVertCount = this.cachedHlTriVertCount
    const hlOutlineTriVertCount = this.cachedHlOutlineTriVertCount

    this.lastRenderedRectCount = rectCount + hlCount
    this.lastRenderedTriCount = Math.floor((triVertCount + hlTriVertCount) / 3)

    // Tiny anchor-to-camera delta computed in Float64 on CPU for zero Float32 jitter
    const anchorOffX = this.cachedAnchorVbX - vbX
    const anchorOffY = this.cachedAnchorVbY - vbY

    if (this.use2d || !this.glState) {
      this.render2d(
        fbW,
        fbH,
        dpr,
        vbW,
        vbH,
        anchorOffX,
        anchorOffY,
        rectCount,
        triVertCount,
        edgeVertCount,
        hlCount,
        hlTriVertCount,
        hlOutlineTriVertCount,
      )
      return
    }

    const {
      gl,
      rectProg,
      triProg,
      rectVao,
      hlRectVao,
      triVao,
      edgeVao,
      hlTriVao,
      hlOutlineVao,
      rLoc,
      tLoc,
    } = this.glState
    const scaleX = fbW / vbW
    const scaleY = fbH / vbH
    const invFbW2 = 2.0 / fbW
    const invFbH2 = 2.0 / fbH

    gl.viewport(0, 0, fbW, fbH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    if (rectCount > 0) {
      gl.useProgram(rectProg)
      gl.uniform2f(rLoc.anchorOffset, anchorOffX, anchorOffY)
      gl.uniform2f(rLoc.camScale, scaleX, scaleY)
      gl.uniform2f(rLoc.viewportPx, fbW, fbH)
      gl.uniform2f(rLoc.invViewport2, invFbW2, invFbH2)
      gl.uniform1f(rLoc.minPx, 1.5 * dpr)
      gl.uniform1f(rLoc.dpr, dpr)
      gl.uniform1f(rLoc.fillAlphaScale, 1.0)
      gl.bindVertexArray(rectVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, rectCount)
    }

    if (triVertCount > 0) {
      gl.useProgram(triProg)
      gl.uniform2f(tLoc.anchorOffset, anchorOffX, anchorOffY)
      gl.uniform2f(tLoc.camScale, scaleX, scaleY)
      gl.uniform2f(tLoc.invViewport2, invFbW2, invFbH2)
      gl.bindVertexArray(triVao)
      gl.drawArrays(gl.TRIANGLES, 0, triVertCount)
      if (edgeVertCount >= 2) {
        gl.bindVertexArray(edgeVao)
        gl.drawArrays(gl.LINES, 0, edgeVertCount)
      }
    }

    if (hlCount > 0) {
      gl.useProgram(rectProg)
      gl.uniform2f(rLoc.anchorOffset, anchorOffX, anchorOffY)
      gl.uniform2f(rLoc.camScale, scaleX, scaleY)
      gl.uniform2f(rLoc.viewportPx, fbW, fbH)
      gl.uniform2f(rLoc.invViewport2, invFbW2, invFbH2)
      gl.uniform1f(rLoc.minPx, 3.5 * dpr)
      gl.uniform1f(rLoc.dpr, dpr)
      gl.uniform1f(rLoc.fillAlphaScale, 0.28)
      gl.bindVertexArray(hlRectVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, hlCount)
    }

    if (hlTriVertCount > 0 || hlOutlineTriVertCount > 0) {
      gl.useProgram(triProg)
      gl.uniform2f(tLoc.anchorOffset, anchorOffX, anchorOffY)
      gl.uniform2f(tLoc.camScale, scaleX, scaleY)
      gl.uniform2f(tLoc.invViewport2, invFbW2, invFbH2)
      if (hlTriVertCount > 0) {
        gl.bindVertexArray(hlTriVao)
        gl.drawArrays(gl.TRIANGLES, 0, hlTriVertCount)
      }
      if (hlOutlineTriVertCount > 0) {
        gl.bindVertexArray(hlOutlineVao)
        gl.drawArrays(gl.TRIANGLES, 0, hlOutlineTriVertCount)
      }
    }
    gl.bindVertexArray(null)
  }

  private render2d(
    fbW: number,
    fbH: number,
    dpr: number,
    vbW: number,
    vbH: number,
    anchorOffX: number,
    anchorOffY: number,
    rectCount: number,
    triVertCount: number,
    edgeVertCount: number,
    hlCount: number,
    hlTriVertCount: number,
    hlOutlineTriVertCount: number,
  ): void {
    const ctx = this.canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, fbW, fbH)

    const sx = (rx: number) => ((rx + anchorOffX) / vbW) * fbW
    const sy = (ry: number) => ((ry + anchorOffY) / vbH) * fbH

    const drawRectBuf = (buf: Float32Array, count: number, minPx: number, outlineOnlyScale: number) => {
      for (let i = 0; i < count; i++) {
        const off = i * 8
        const x0 = sx(buf[off])
        const y0 = sy(buf[off + 1])
        const x1 = sx(buf[off + 2])
        const y1 = sy(buf[off + 3])
        const w = Math.max(minPx, x1 - x0)
        const h = Math.max(minPx, y1 - y0)
        const cx = (x0 + x1) * 0.5 - w * 0.5
        const cy = (y0 + y1) * 0.5 - h * 0.5
        if (cx + w < -2 || cx > fbW + 2 || cy + h < -2 || cy > fbH + 2) continue
        const r = Math.round(buf[off + 4] * 255)
        const g = Math.round(buf[off + 5] * 255)
        const b = Math.round(buf[off + 6] * 255)
        const a = buf[off + 7]
        if (outlineOnlyScale < 0.99 && Math.min(w, h) > 4 * dpr) {
          ctx.fillStyle = `rgba(${r},${g},${b},${a * outlineOnlyScale})`
          ctx.fillRect(cx, cy, w, h)
          ctx.strokeStyle = `rgba(${r},${g},${b},${Math.min(1, a * 1.05)})`
          ctx.lineWidth = Math.max(1.4 * dpr, Math.min(2.5 * dpr, Math.min(w, h) * 0.16))
          ctx.strokeRect(cx, cy, w, h)
        } else {
          ctx.fillStyle = `rgba(${r},${g},${b},${a})`
          ctx.fillRect(cx, cy, w, h)
        }
      }
    }

    const drawTriBuf = (buf: Float32Array, count: number) => {
      for (let i = 0; i + 2 < count; i += 3) {
        const o0 = i * 6
        const o1 = (i + 1) * 6
        const o2 = (i + 2) * 6
        ctx.fillStyle = `rgba(${Math.round(buf[o0 + 2] * 255)},${Math.round(buf[o0 + 3] * 255)},${Math.round(buf[o0 + 4] * 255)},${buf[o0 + 5]})`
        ctx.beginPath()
        ctx.moveTo(sx(buf[o0]), sy(buf[o0 + 1]))
        ctx.lineTo(sx(buf[o1]), sy(buf[o1 + 1]))
        ctx.lineTo(sx(buf[o2]), sy(buf[o2 + 1]))
        ctx.closePath()
        ctx.fill()
      }
    }

    if (rectCount > 0) drawRectBuf(this.rectStaging, rectCount, 1.5 * dpr, 1.0)
    if (triVertCount >= 3) {
      drawTriBuf(this.triStaging, triVertCount)
      if (edgeVertCount >= 2) {
        ctx.lineWidth = Math.max(1, dpr)
        for (let i = 0; i + 1 < edgeVertCount; i += 2) {
          const o0 = i * 6
          const o1 = (i + 1) * 6
          ctx.strokeStyle = `rgba(${Math.round(this.edgeStaging[o0 + 2] * 255)},${Math.round(this.edgeStaging[o0 + 3] * 255)},${Math.round(this.edgeStaging[o0 + 4] * 255)},${this.edgeStaging[o0 + 5]})`
          ctx.beginPath()
          ctx.moveTo(sx(this.edgeStaging[o0]), sy(this.edgeStaging[o0 + 1]))
          ctx.lineTo(sx(this.edgeStaging[o1]), sy(this.edgeStaging[o1 + 1]))
          ctx.stroke()
        }
      }
    }
    if (hlCount > 0) drawRectBuf(this.highlightStaging, hlCount, 3.5 * dpr, 0.28)
    if (hlTriVertCount >= 3) drawTriBuf(this.hlTriStaging, hlTriVertCount)
    if (hlOutlineTriVertCount >= 3) drawTriBuf(this.hlOutlineTriStaging, hlOutlineTriVertCount)
  }
}
