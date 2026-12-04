/**
 * High-performance WebGL2 Instanced Data-Route & ECO-Diff Overlay Renderer (with Canvas2D fallback).
 *
 * Key performance design for 200K-500K segments at 60fps (1920x1080 & 5120x2160):
 *  - Zero-copy Float32Array VBO upload ONLY when `NetRouteRenderBuffer` reference changes.
 *  - Pan/zoom camera frames update ONLY uniforms and issue a single `gl.drawArraysInstanced` call (<1ms).
 *  - Metal layer visibility toggling (`M1..M16`) happens 100% inside the Vertex Shader via `u_layerMask`
 *    with ZERO CPU iteration and ZERO buffer re-upload.
 *  - Supports physical wire-width scaling with crisp minimum screen-pixel clamp + ECO Diff semantic colors.
 */

import { metalColorHex } from './ctsPack'
import {
  NET_ROUTE_TAG_ADDED,
  NET_ROUTE_TAG_MODIFIED_NEW,
  NET_ROUTE_TAG_MODIFIED_OLD,
  NET_ROUTE_TAG_NDR,
  NET_ROUTE_TAG_NORMAL,
  NET_ROUTE_TAG_REMOVED,
  type NetRouteRenderBuffer,
} from './netRoutePack'

export interface NetRouteRenderParams {
  width: number
  height: number
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  /** Bitmask of visible metal layers (bit i = metal_layers[i]). */
  layerMask: number
  /** Overall overlay alpha (0.1..1.0). */
  opacity: number
  /** Show via markers when zoomed in or in search/diff mode. */
  showVias: boolean
  /** In ECO Diff mode, whether to also render unchanged context segments of modified nets. */
  showDiffContext: boolean
  /** Color by metal layer or ECO diff status. */
  colorMode: 'metal' | 'diff'
  /** Minimum wire thickness in CSS pixels. */
  minWirePx?: number
  darkMode?: boolean
}

const MAX_METAL_SLOTS = 24

const ROUTE_WIRE_VS = `#version 300 es
precision highp float;

// Interleaved 6 floats per instance: [x0, y0, x1, y1, width_um, packed_layer_and_tag]
layout(location = 0) in vec4 a_seg;
layout(location = 1) in vec2 a_meta;

uniform vec4 u_vb;            // vbX, vbY, vbW, vbH (SVG y = -CAD y)
uniform vec2 u_viewportPx;    // fbW, fbH
uniform float u_dpr;
uniform int u_layerMask;
uniform float u_opacity;
uniform int u_colorMode;      // 0 = metal, 1 = diff
uniform int u_showDiffContext;
uniform float u_minWirePx;
uniform vec3 u_metalColors[24];
uniform vec3 u_diffColors[5]; // 0=context, 1=added, 2=removed, 3=mod_new, 4=mod_old

out vec4 v_rgba;
out vec2 v_localPx;
out vec2 v_sizePx;

void main() {
  int packed = int(a_meta.y + 0.5);
  int layerIdx = packed & 255;
  int tag = (packed >> 8) & 255;

  // GPU-side metal layer mask culling (0 CPU cost on layer toggle)
  int slot = min(23, max(0, layerIdx));
  if ((u_layerMask & (1 << slot)) == 0) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_localPx = vec2(0.0);
    v_sizePx = vec2(0.0);
    return;
  }
  if (u_colorMode == 1 && tag == 0 && u_showDiffContext == 0) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_localPx = vec2(0.0);
    v_sizePx = vec2(0.0);
    return;
  }

  vec2 p0 = vec2(
    (a_seg.x - u_vb.x) / u_vb.z * u_viewportPx.x,
    (-a_seg.y - u_vb.y) / u_vb.w * u_viewportPx.y
  );
  vec2 p1 = vec2(
    (a_seg.z - u_vb.x) / u_vb.z * u_viewportPx.x,
    (-a_seg.w - u_vb.y) / u_vb.w * u_viewportPx.y
  );

  float pxPerUm = u_viewportPx.x / max(1e-4, u_vb.z);
  float physPx = a_meta.x * pxPerUm;
  float minPx = u_minWirePx * u_dpr;
  float alpha = u_opacity;
  vec3 rgb;

  if (u_colorMode == 1) {
    int dt = min(4, max(0, tag));
    rgb = u_diffColors[dt];
    if (tag == 0) {
      alpha *= 0.34;
    } else if (tag == 4) {
      alpha *= 0.85;
      minPx = max(minPx, 2.1 * u_dpr);
    } else {
      alpha = min(1.0, alpha * 1.08);
      minPx = max(minPx, 2.4 * u_dpr);
    }
  } else {
    rgb = u_metalColors[slot];
    if (tag == 5) {
      // NDR wire gets slight crisp emphasis
      minPx = max(minPx, 1.8 * u_dpr);
      alpha = min(1.0, alpha * 1.08);
    }
  }

  float halfW = max(minPx * 0.5, physPx * 0.5);
  // Extend endcaps by exact physical half-width when zoomed in (zero L-notch at 90° corners),
  // while capping synthetic minPx expansion when zoomed out.
  float endExt = max(physPx * 0.5, min(halfW, 1.6 * u_dpr));

  // Frustum rejection padded by actual wire half-width so wide upper-metal wires near edges never pop out
  float cullPad = max(4.0, halfW + 2.0);
  float maxX = max(p0.x, p1.x);
  float minX = min(p0.x, p1.x);
  float maxY = max(p0.y, p1.y);
  float minY = min(p0.y, p1.y);
  if (maxX < -cullPad || minX > u_viewportPx.x + cullPad || maxY < -cullPad || minY > u_viewportPx.y + cullPad) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_localPx = vec2(0.0);
    v_sizePx = vec2(0.0);
    return;
  }

  vec2 dir = p1 - p0;
  float len = length(dir);
  vec2 fwd = len > 1e-4 ? dir / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-fwd.y, fwd.x);

  float along = float(gl_VertexID & 1);
  float side = float((gl_VertexID >> 1) & 1) * 2.0 - 1.0;
  vec2 ext = fwd * (along * 2.0 - 1.0) * endExt;
  vec2 pos = mix(p0, p1, along) + ext + nrm * (side * halfW);
  vec2 ndc = vec2((pos.x / u_viewportPx.x) * 2.0 - 1.0, 1.0 - (pos.y / u_viewportPx.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_rgba = vec4(rgb, alpha);
  float totalLenPx = len + 2.0 * endExt;
  float totalWidthPx = 2.0 * halfW;
  v_localPx = vec2(along * totalLenPx, (side * 0.5 + 0.5) * totalWidthPx);
  v_sizePx = vec2(totalLenPx, totalWidthPx);
}
`

const ROUTE_WIRE_FS = `#version 300 es
precision highp float;
uniform float u_dpr;
in vec4 v_rgba;
in vec2 v_localPx;
in vec2 v_sizePx;
out vec4 o_color;
void main() {
  if (v_rgba.a <= 0.004) discard;
  float wPx = v_sizePx.y;
  // Thin zoomed-out lines: keep crisp readable stroke without solid clutter
  if (wPx <= 3.2 * u_dpr) {
    o_color = vec4(v_rgba.rgb, v_rgba.a * 0.78);
    return;
  }
  // Wide physical metal tracks: translucent interior + razor-sharp CAD outline
  float distSide = min(v_localPx.y, v_sizePx.y - v_localPx.y);
  float distEnd = min(v_localPx.x, v_sizePx.x - v_localPx.x);
  float edgeDist = min(distSide, distEnd);
  float borderPx = clamp(wPx * 0.12, 1.15 * u_dpr, 1.9 * u_dpr);
  float aa = 0.65 * u_dpr;
  float borderMask = 1.0 - smoothstep(borderPx - aa, borderPx + aa, edgeDist);
  float wideT = clamp((wPx - 3.2 * u_dpr) / (5.5 * u_dpr), 0.0, 1.0);
  float fillAlpha = v_rgba.a * mix(0.60, 0.16, wideT);
  float edgeAlpha = min(1.0, v_rgba.a * 1.05);
  o_color = vec4(v_rgba.rgb, mix(fillAlpha, edgeAlpha, borderMask));
}
`

const ROUTE_VIA_VS = `#version 300 es
precision highp float;

// Interleaved 4 floats per instance: [x, y, from_layer, to_layer | (tag << 8)]
layout(location = 0) in vec4 a_via;

uniform vec4 u_vb;
uniform vec2 u_viewportPx;
uniform float u_dpr;
uniform int u_layerMask;
uniform float u_opacity;
uniform int u_colorMode;
uniform int u_showDiffContext;
uniform vec3 u_metalColors[24];
uniform vec3 u_diffColors[5];
uniform float u_layerWidthsUm[24];

out vec4 v_rgba;
out vec2 v_uv;
out float v_szPx;

void main() {
  int fl = int(a_via.z + 0.5) & 255;
  int packed = int(a_via.w + 0.5);
  int tl = packed & 255;
  int tag = (packed >> 8) & 255;

  int flSlot = min(23, max(0, fl));
  int tlSlot = min(23, max(0, tl));
  if (((u_layerMask & (1 << flSlot)) == 0) && ((u_layerMask & (1 << tlSlot)) == 0)) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_uv = vec2(0.0);
    v_szPx = 0.0;
    return;
  }
  if (u_colorMode == 1 && tag == 0 && u_showDiffContext == 0) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_uv = vec2(0.0);
    v_szPx = 0.0;
    return;
  }

  float pxPerUm = u_viewportPx.x / max(1e-4, u_vb.z);
  float viaUm = max(u_layerWidthsUm[flSlot], u_layerWidthsUm[tlSlot]);
  // Scale physically with the connected wire width with NO artificial 24px ceiling
  float sz = max(2.6 * u_dpr, viaUm * 1.05 * pxPerUm);
  float cullPad = max(6.0, sz * 0.6);

  vec2 c = vec2(
    (a_via.x - u_vb.x) / u_vb.z * u_viewportPx.x,
    (-a_via.y - u_vb.y) / u_vb.w * u_viewportPx.y
  );
  if (c.x < -cullPad || c.x > u_viewportPx.x + cullPad || c.y < -cullPad || c.y > u_viewportPx.y + cullPad) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_uv = vec2(0.0);
    v_szPx = 0.0;
    return;
  }

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 pos = (c - sz * 0.5) + corner * sz;
  vec2 ndc = vec2((pos.x / u_viewportPx.x) * 2.0 - 1.0, 1.0 - (pos.y / u_viewportPx.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);

  vec3 rgb = u_colorMode == 1 ? u_diffColors[min(4, max(0, tag))] : mix(u_metalColors[flSlot], u_metalColors[tlSlot], 0.5);
  float alpha = u_colorMode == 1 && tag == 0 ? u_opacity * 0.45 : min(1.0, u_opacity * 0.95);
  v_rgba = vec4(rgb, alpha);
  v_uv = corner;
  v_szPx = sz;
}
`

const ROUTE_VIA_FS = `#version 300 es
precision highp float;
uniform float u_dpr;
in vec4 v_rgba;
in vec2 v_uv;
in float v_szPx;
out vec4 o_color;
void main() {
  if (v_rgba.a <= 0.004) discard;
  float edgePx = min(min(v_uv.x, 1.0 - v_uv.x), min(v_uv.y, 1.0 - v_uv.y)) * v_szPx;
  if (v_szPx < 7.0 * u_dpr) {
    if (edgePx < max(0.9 * u_dpr, v_szPx * 0.24)) {
      o_color = v_rgba;
    } else {
      o_color = vec4(1.0, 1.0, 1.0, v_rgba.a * 0.78);
    }
    return;
  }
  // Authentic EDA via enclosure frame + crisp X-cross cut with translucent interior
  float borderPx = clamp(v_szPx * 0.14, 1.35 * u_dpr, 3.5 * u_dpr);
  if (edgePx <= borderPx) {
    o_color = v_rgba;
    return;
  }
  float d1 = abs(v_uv.x - v_uv.y) * v_szPx * 0.70710678;
  float d2 = abs(v_uv.x + v_uv.y - 1.0) * v_szPx * 0.70710678;
  float crossPx = clamp(v_szPx * 0.06, 0.85 * u_dpr, 2.2 * u_dpr);
  if (min(d1, d2) <= crossPx) {
    o_color = vec4(mix(v_rgba.rgb, vec3(1.0), 0.35), min(1.0, v_rgba.a * 0.96));
    return;
  }
  o_color = vec4(mix(v_rgba.rgb, vec3(1.0), 0.55), v_rgba.a * 0.28);
}
`

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace('#', '')
  if (c.length >= 6) {
    return [parseInt(c.slice(0, 2), 16) / 255, parseInt(c.slice(2, 4), 16) / 255, parseInt(c.slice(4, 6), 16) / 255]
  }
  return [0.22, 0.56, 0.92]
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'shader compile error'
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
    const log = gl.getProgramInfoLog(prog) || 'program link error'
    gl.deleteProgram(prog)
    throw new Error(log)
  }
  return prog
}

interface NetRouteGlState {
  gl: WebGL2RenderingContext
  wireProg: WebGLProgram
  viaProg: WebGLProgram
  wireVao: WebGLVertexArrayObject
  wireBuf: WebGLBuffer
  viaVao: WebGLVertexArrayObject
  viaBuf: WebGLBuffer
  // Cached uniform locations
  wLoc: {
    vb: WebGLUniformLocation | null
    viewportPx: WebGLUniformLocation | null
    dpr: WebGLUniformLocation | null
    layerMask: WebGLUniformLocation | null
    opacity: WebGLUniformLocation | null
    colorMode: WebGLUniformLocation | null
    showDiffContext: WebGLUniformLocation | null
    minWirePx: WebGLUniformLocation | null
    metalColors: WebGLUniformLocation | null
    diffColors: WebGLUniformLocation | null
  }
  vLoc: {
    vb: WebGLUniformLocation | null
    viewportPx: WebGLUniformLocation | null
    dpr: WebGLUniformLocation | null
    layerMask: WebGLUniformLocation | null
    opacity: WebGLUniformLocation | null
    colorMode: WebGLUniformLocation | null
    showDiffContext: WebGLUniformLocation | null
    metalColors: WebGLUniformLocation | null
    diffColors: WebGLUniformLocation | null
    layerWidthsUm: WebGLUniformLocation | null
  }
}

export class NetRouteOverlayRenderer {
  private canvas: HTMLCanvasElement
  private glState: NetRouteGlState | null = null
  private use2d = false
  private uploadedBuffer: NetRouteRenderBuffer | null = null
  private uploadedSegCount = 0
  private uploadedViaCount = 0
  private metalColorVec = new Float32Array(MAX_METAL_SLOTS * 3)
  private metalWidthVec = new Float32Array(MAX_METAL_SLOTS).fill(0.08)
  private metalPaletteKey = ''
  private maxViewportW = 8192
  private maxViewportH = 8192
  public lastDrawMs = 0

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
      const wireProg = linkProgram(gl, ROUTE_WIRE_VS, ROUTE_WIRE_FS)
      const viaProg = linkProgram(gl, ROUTE_VIA_VS, ROUTE_VIA_FS)

      const wireVao = gl.createVertexArray()!
      const wireBuf = gl.createBuffer()!
      gl.bindVertexArray(wireVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, wireBuf)
      // Stride = 6 * 4 = 24 bytes: [x0, y0, x1, y1, width_um, packed]
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 16)
      gl.vertexAttribDivisor(1, 1)

      const viaVao = gl.createVertexArray()!
      const viaBuf = gl.createBuffer()!
      gl.bindVertexArray(viaVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, viaBuf)
      // Stride = 4 * 4 = 16 bytes: [x, y, fl, tl|(tag<<8)]
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0)
      gl.vertexAttribDivisor(0, 1)

      gl.bindVertexArray(null)
      const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array | null
      if (dims && dims.length >= 2) {
        this.maxViewportW = Math.max(1024, dims[0])
        this.maxViewportH = Math.max(1024, dims[1])
      }

      this.glState = {
        gl,
        wireProg,
        viaProg,
        wireVao,
        wireBuf,
        viaVao,
        viaBuf,
        wLoc: {
          vb: gl.getUniformLocation(wireProg, 'u_vb'),
          viewportPx: gl.getUniformLocation(wireProg, 'u_viewportPx'),
          dpr: gl.getUniformLocation(wireProg, 'u_dpr'),
          layerMask: gl.getUniformLocation(wireProg, 'u_layerMask'),
          opacity: gl.getUniformLocation(wireProg, 'u_opacity'),
          colorMode: gl.getUniformLocation(wireProg, 'u_colorMode'),
          showDiffContext: gl.getUniformLocation(wireProg, 'u_showDiffContext'),
          minWirePx: gl.getUniformLocation(wireProg, 'u_minWirePx'),
          metalColors: gl.getUniformLocation(wireProg, 'u_metalColors[0]'),
          diffColors: gl.getUniformLocation(wireProg, 'u_diffColors[0]'),
        },
        vLoc: {
          vb: gl.getUniformLocation(viaProg, 'u_vb'),
          viewportPx: gl.getUniformLocation(viaProg, 'u_viewportPx'),
          dpr: gl.getUniformLocation(viaProg, 'u_dpr'),
          layerMask: gl.getUniformLocation(viaProg, 'u_layerMask'),
          opacity: gl.getUniformLocation(viaProg, 'u_opacity'),
          colorMode: gl.getUniformLocation(viaProg, 'u_colorMode'),
          showDiffContext: gl.getUniformLocation(viaProg, 'u_showDiffContext'),
          metalColors: gl.getUniformLocation(viaProg, 'u_metalColors[0]'),
          diffColors: gl.getUniformLocation(viaProg, 'u_diffColors[0]'),
          layerWidthsUm: gl.getUniformLocation(viaProg, 'u_layerWidthsUm[0]'),
        },
      }
    } catch {
      this.use2d = true
    }
  }

  public isWebGl2(): boolean {
    return this.glState !== null && !this.use2d
  }

  public clear(): void {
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

  private ensureMetalPalette(layers: string[], darkMode = false): void {
    const key = `${darkMode ? 'D' : 'L'}:${layers.join('|')}`
    if (key === this.metalPaletteKey) return
    this.metalPaletteKey = key
    for (let i = 0; i < MAX_METAL_SLOTS; i++) {
      const name = layers[i] || `M${i + 1}`
      const [r, g, b] = hexToRgb(metalColorHex(name, i, darkMode))
      this.metalColorVec[i * 3] = r
      this.metalColorVec[i * 3 + 1] = g
      this.metalColorVec[i * 3 + 2] = b
    }
  }

  private uploadIfChanged(data: NetRouteRenderBuffer): void {
    if (this.uploadedBuffer === data) return
    this.uploadedBuffer = data
    this.uploadedSegCount = data.segCount
    this.uploadedViaCount = data.viaCount
    const widths = data.meta.layer_default_widths_um
    // Fallback per-layer wire widths inferred from actual segments when meta omits layer_default_widths_um
    const inferredMinW = new Float32Array(MAX_METAL_SLOTS)
    if (!widths || widths.length === 0) {
      const segs = data.segFloats
      const sampleLim = Math.min(data.segCount, 8192)
      for (let i = 0; i < sampleLim; i++) {
        const base = i * 6
        const w = segs[base + 4]
        if (!(w > 0)) continue
        const li = Math.min(MAX_METAL_SLOTS - 1, Math.max(0, Math.round(segs[base + 5]) & 0xff))
        if (inferredMinW[li] === 0 || w < inferredMinW[li]) inferredMinW[li] = w
      }
    }
    for (let i = 0; i < MAX_METAL_SLOTS; i++) {
      const w = widths && i < widths.length ? widths[i] : 0
      this.metalWidthVec[i] = w > 0 ? w : (inferredMinW[i] > 0 ? inferredMinW[i] : 0.08)
    }
    if (!this.glState) return
    const { gl, wireBuf, viaBuf } = this.glState
    gl.bindBuffer(gl.ARRAY_BUFFER, wireBuf)
    gl.bufferData(gl.ARRAY_BUFFER, data.segFloats, gl.DYNAMIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, viaBuf)
    gl.bufferData(gl.ARRAY_BUFFER, data.viaFloats, gl.DYNAMIC_DRAW)
  }

  public render(data: NetRouteRenderBuffer | null, params: NetRouteRenderParams): void {
    const t0 = performance.now()
    let dpr = Math.min(2, window.devicePixelRatio || 1)
    let fbW = Math.max(1, Math.round(params.width * dpr))
    let fbH = Math.max(1, Math.round(params.height * dpr))
    if (this.glState && !this.use2d) {
      if (fbW > this.maxViewportW || fbH > this.maxViewportH) {
        const shrink = Math.min(this.maxViewportW / fbW, this.maxViewportH / fbH)
        dpr *= shrink
        fbW = Math.max(1, Math.floor(fbW * shrink))
        fbH = Math.max(1, Math.floor(fbH * shrink))
      }
    }
    if (this.canvas.width !== fbW || this.canvas.height !== fbH) {
      this.canvas.width = fbW
      this.canvas.height = fbH
    }

    if (!data || (data.segCount === 0 && data.viaCount === 0)) {
      this.clear()
      this.lastDrawMs = 0
      return
    }

    this.ensureMetalPalette(data.meta.metal_layers, Boolean(params.darkMode))
    this.uploadIfChanged(data)

    if (this.glState && !this.use2d) {
      this.renderGl(fbW, fbH, dpr, params)
    } else {
      this.render2d(data, fbW, fbH, dpr, params)
    }
    this.lastDrawMs = Math.max(0.01, performance.now() - t0)
  }

  private renderGl(fbW: number, fbH: number, dpr: number, params: NetRouteRenderParams): void {
    const st = this.glState!
    const { gl } = st
    gl.viewport(0, 0, fbW, fbH)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    const diffColors = params.darkMode
      ? new Float32Array([
          0.58, 0.64, 0.72, // 0: context slate
          0.20, 0.83, 0.60, // 1: added emerald
          0.97, 0.44, 0.44, // 2: removed rose
          0.13, 0.83, 0.93, // 3: modified new cyan
          0.98, 0.57, 0.24, // 4: modified old orange
        ])
      : new Float32Array([
          0.45, 0.52, 0.62, // 0: context slate
          0.06, 0.68, 0.46, // 1: added emerald
          0.88, 0.20, 0.25, // 2: removed rose
          0.02, 0.58, 0.80, // 3: modified new cyan
          0.92, 0.42, 0.08, // 4: modified old orange
        ])
    const colorModeInt = params.colorMode === 'diff' ? 1 : 0
    const showDiffCtxInt = params.showDiffContext ? 1 : 0
    const minWirePx = params.minWirePx ?? 1.25

    if (this.uploadedSegCount > 0) {
      gl.useProgram(st.wireProg)
      gl.uniform4f(st.wLoc.vb, params.vbX, params.vbY, params.vbW, params.vbH)
      gl.uniform2f(st.wLoc.viewportPx, fbW, fbH)
      gl.uniform1f(st.wLoc.dpr, dpr)
      gl.uniform1i(st.wLoc.layerMask, params.layerMask)
      gl.uniform1f(st.wLoc.opacity, params.opacity)
      gl.uniform1i(st.wLoc.colorMode, colorModeInt)
      gl.uniform1i(st.wLoc.showDiffContext, showDiffCtxInt)
      gl.uniform1f(st.wLoc.minWirePx, minWirePx)
      gl.uniform3fv(st.wLoc.metalColors, this.metalColorVec)
      gl.uniform3fv(st.wLoc.diffColors, diffColors)
      gl.bindVertexArray(st.wireVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.uploadedSegCount)
    }

    // Draw vias when requested and zoom isn't completely macro-out (unless diff/small set)
    const pxPerUm = fbW / Math.max(1e-4, params.vbW)
    const drawVias = params.showVias && this.uploadedViaCount > 0 && (pxPerUm >= 0.5 || this.uploadedViaCount <= 25_000)
    if (drawVias) {
      gl.useProgram(st.viaProg)
      gl.uniform4f(st.vLoc.vb, params.vbX, params.vbY, params.vbW, params.vbH)
      gl.uniform2f(st.vLoc.viewportPx, fbW, fbH)
      gl.uniform1f(st.vLoc.dpr, dpr)
      gl.uniform1i(st.vLoc.layerMask, params.layerMask)
      gl.uniform1f(st.vLoc.opacity, params.opacity)
      gl.uniform1i(st.vLoc.colorMode, colorModeInt)
      gl.uniform1i(st.vLoc.showDiffContext, showDiffCtxInt)
      gl.uniform3fv(st.vLoc.metalColors, this.metalColorVec)
      gl.uniform3fv(st.vLoc.diffColors, diffColors)
      gl.uniform1fv(st.vLoc.layerWidthsUm, this.metalWidthVec)
      gl.bindVertexArray(st.viaVao)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.uploadedViaCount)
    }

    gl.bindVertexArray(null)
  }

  private render2d(data: NetRouteRenderBuffer, fbW: number, fbH: number, dpr: number, params: NetRouteRenderParams): void {
    const ctx = this.canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, fbW, fbH)
    const { vbX, vbY, vbW, vbH, layerMask, opacity, colorMode, showDiffContext } = params
    const sx = fbW / Math.max(1e-4, vbW)
    const sy = fbH / Math.max(1e-4, vbH)
    const diffHex = ['#64748b', '#10b981', '#ef4444', '#06b6d4', '#f97316']
    const layers = data.meta.metal_layers
    const arr = data.segFloats
    // Cap Canvas2D fallback at 40K segments so software rendering never freezes UI
    const limit = Math.min(data.segCount, 40_000)
    ctx.lineCap = 'square'
    for (let i = 0; i < limit; i++) {
      const base = i * 6
      const packed = Math.round(arr[base + 5])
      const li = packed & 0xff
      const tag = (packed >> 8) & 0xff
      if ((layerMask & (1 << Math.min(23, li))) === 0) continue
      if (colorMode === 'diff' && tag === NET_ROUTE_TAG_NORMAL && !showDiffContext) continue
      const x0 = (arr[base] - vbX) * sx
      const y0 = (-arr[base + 1] - vbY) * sy
      const x1 = (arr[base + 2] - vbX) * sx
      const y1 = (-arr[base + 3] - vbY) * sy
      const lw = Math.max((params.minWirePx ?? 1.25) * dpr, arr[base + 4] * sx)
      const pad = Math.max(4, lw * 0.6)
      if (Math.max(x0, x1) < -pad || Math.min(x0, x1) > fbW + pad || Math.max(y0, y1) < -pad || Math.min(y0, y1) > fbH + pad) continue
      const baseAlpha = colorMode === 'diff' && tag === NET_ROUTE_TAG_NORMAL ? opacity * 0.35 : opacity
      const wireHex = colorMode === 'diff'
        ? diffHex[Math.min(4, tag)]
        : metalColorHex(layers[li] || `M${li + 1}`, li, Boolean(params.darkMode))
      if (lw <= 3.2 * dpr) {
        ctx.globalAlpha = baseAlpha * 0.78
        ctx.strokeStyle = wireHex
        ctx.lineWidth = lw
        ctx.beginPath()
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y1)
        ctx.stroke()
      } else {
        const dx = x1 - x0
        const dy = y1 - y0
        const segLen = Math.hypot(dx, dy)
        const halfW = lw * 0.5
        const totalLen = segLen + lw
        const borderPx = Math.max(1.15 * dpr, Math.min(1.9 * dpr, lw * 0.12))
        const wideT = Math.max(0, Math.min(1, (lw - 3.2 * dpr) / (5.5 * dpr)))
        ctx.save()
        ctx.translate(x0, y0)
        if (segLen > 1e-4) ctx.rotate(Math.atan2(dy, dx))
        ctx.globalAlpha = baseAlpha * (0.60 + (0.16 - 0.60) * wideT)
        ctx.fillStyle = wireHex
        ctx.fillRect(-halfW, -halfW, totalLen, lw)
        ctx.globalAlpha = Math.min(1, baseAlpha * 1.05)
        ctx.strokeStyle = wireHex
        ctx.lineWidth = borderPx
        ctx.strokeRect(-halfW, -halfW, totalLen, lw)
        ctx.restore()
      }
    }
    // Draw vias in Canvas2D fallback as well (matching WebGL2 physical width & X-cut symbol)
    if (params.showVias && data.viaCount > 0 && (sx >= 0.5 || data.viaCount <= 25_000)) {
      const vias = data.viaFloats
      const viaLim = Math.min(data.viaCount, 20_000)
      for (let i = 0; i < viaLim; i++) {
        const base = i * 4
        const fl = Math.min(MAX_METAL_SLOTS - 1, Math.max(0, Math.round(vias[base + 2]) & 0xff))
        const packed = Math.round(vias[base + 3])
        const tl = Math.min(MAX_METAL_SLOTS - 1, Math.max(0, packed & 0xff))
        const tag = (packed >> 8) & 0xff
        if (((layerMask & (1 << fl)) === 0) && ((layerMask & (1 << tl)) === 0)) continue
        if (colorMode === 'diff' && tag === NET_ROUTE_TAG_NORMAL && !showDiffContext) continue
        const cx = (vias[base] - vbX) * sx
        const cy = (-vias[base + 1] - vbY) * sy
        const viaUm = Math.max(this.metalWidthVec[fl], this.metalWidthVec[tl])
        const sz = Math.max(2.6 * dpr, viaUm * 1.05 * sx)
        const half = sz * 0.5
        if (cx + half < -4 || cx - half > fbW + 4 || cy + half < -4 || cy - half > fbH + 4) continue
        const strokeHex = colorMode === 'diff'
          ? diffHex[Math.min(4, tag)]
          : metalColorHex(layers[tl] || `M${tl + 1}`, tl, Boolean(params.darkMode))
        const alpha = colorMode === 'diff' && tag === NET_ROUTE_TAG_NORMAL ? opacity * 0.45 : Math.min(1, opacity * 0.95)
        ctx.globalAlpha = alpha * 0.28
        ctx.fillStyle = strokeHex
        ctx.fillRect(cx - half, cy - half, sz, sz)
        ctx.globalAlpha = alpha
        ctx.strokeStyle = strokeHex
        ctx.lineWidth = Math.max(1.2 * dpr, Math.min(3.5 * dpr, sz * 0.14))
        ctx.strokeRect(cx - half, cy - half, sz, sz)
        if (sz >= 7 * dpr) {
          ctx.lineWidth = Math.max(0.85 * dpr, Math.min(2.0 * dpr, sz * 0.06))
          ctx.beginPath()
          ctx.moveTo(cx - half, cy - half)
          ctx.lineTo(cx + half, cy + half)
          ctx.moveTo(cx + half, cy - half)
          ctx.lineTo(cx - half, cy + half)
          ctx.stroke()
        }
      }
    }
    ctx.globalAlpha = 1
  }

  public dispose(): void {
    if (!this.glState) return
    const { gl, wireProg, viaProg, wireVao, wireBuf, viaVao, viaBuf } = this.glState
    gl.deleteBuffer(wireBuf)
    gl.deleteBuffer(viaBuf)
    gl.deleteVertexArray(wireVao)
    gl.deleteVertexArray(viaVao)
    gl.deleteProgram(wireProg)
    gl.deleteProgram(viaProg)
    this.glState = null
    this.uploadedBuffer = null
  }
}

export const NET_ROUTE_DIFF_LEGEND: ReadonlyArray<{ tag: number; label: string; color: string }> = [
  { tag: NET_ROUTE_TAG_ADDED, label: 'Added', color: '#10b981' },
  { tag: NET_ROUTE_TAG_MODIFIED_NEW, label: 'Mod (New)', color: '#06b6d4' },
  { tag: NET_ROUTE_TAG_MODIFIED_OLD, label: 'Mod (Old)', color: '#f97316' },
  { tag: NET_ROUTE_TAG_REMOVED, label: 'Removed', color: '#ef4444' },
  { tag: NET_ROUTE_TAG_NDR, label: 'NDR', color: '#a855f7' },
]
