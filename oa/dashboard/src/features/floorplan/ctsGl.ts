/**
 * Hardware-accelerated WebGL2 EDA Clock Tree Overlay Renderer (with Canvas2D fallback).
 *
 * Renders directly onto the physical Floorplan canvas with `preserveDrawingBuffer: true` so
 * live pan/zoom AND Confluence auto-capture both show crystal-clear clock visuals:
 *   1. FULL Clock Routing segments (Trunk/Branch + Leaf + NDR/Shield) as instanced oriented quads
 *      with zoom-adaptive pixel widths — colored by Metal Layer, Depth, Clock, or Trunk/Leaf.
 *   2. Clock Sink-Pins (FF / Latch / Macro CLK) as instanced SDF glyphs — colored by Depth,
 *      Latency (Insertion Delay ps), Skew (early/late), Slew, Clock domain, or Bound violation.
 *   3. Clock Tree Cells (Root ◆, ICG ⬡, MUX/DIV ⏢, BUF/INV ▶) as crisp SDF symbols colored by Depth
 *      or Latency, with subtree isolation and selection rings for Schematic ↔ Layout cross-probing.
 */

import {
  CTS_NO_BOUND,
  CTS_ROLE_BUF,
  CTS_ROLE_DIV,
  CTS_ROLE_ICG,
  CTS_ROLE_INV,
  CTS_ROLE_MUX,
  CTS_ROLE_ROOT,
  CTS_ROUTE_FLAG_LEAF,
  CTS_ROUTE_FLAG_NDR,
  CTS_ROUTE_FLAG_SHIELD,
  CTS_ROUTE_FLAG_TRUNK,
  CTS_SINK_FLAG_MACRO_CLK,
  CTS_SINK_FLAG_OUT_OF_BOUND,
  CTS_SINK_FLAG_SKEW_OUTLIER,
  CTS_SINK_FLAG_SLEW_VIOL,
  type CtsPackStore,
  type CtsViewState,
  clockColorHex,
  depthColorHex,
  divergingSkewRgb,
  metalColorHex,
  spectrumRgb,
} from './ctsPack'

export interface CtsRenderParams {
  width: number
  height: number
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  zoom: number
  view: CtsViewState
  subtreeNodeIds: Set<number> | null
  hoveredNodeId: number | null
}

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace('#', '')
  if (c.length >= 6) {
    return [parseInt(c.slice(0, 2), 16) / 255, parseInt(c.slice(2, 4), 16) / 255, parseInt(c.slice(4, 6), 16) / 255]
  }
  return [0.15, 0.45, 0.88]
}

// ── WebGL2 Shaders ───────────────────────────────────────────────────────────

// Oriented thick wire quad shader (6 vertices per segment instance)
const WIRE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 a_seg;   // x0, y0, x1, y1 (CAD um)
layout(location = 1) in vec4 a_rgba;  // r, g, b, a
layout(location = 2) in float a_wpx;  // desired screen width in CSS px

uniform vec4 u_vb;         // vbX, vbY, vbW, vbH (SVG y = -CAD y)
uniform vec2 u_viewportPx; // fbW, fbH
uniform float u_dpr;

out vec4 v_rgba;

void main() {
  vec2 p0 = vec2(
    (a_seg.x - u_vb.x) / u_vb.z * u_viewportPx.x,
    (-a_seg.y - u_vb.y) / u_vb.w * u_viewportPx.y
  );
  vec2 p1 = vec2(
    (a_seg.z - u_vb.x) / u_vb.z * u_viewportPx.x,
    (-a_seg.w - u_vb.y) / u_vb.w * u_viewportPx.y
  );
  vec2 dir = p1 - p0;
  float len = length(dir);
  vec2 fwd = len > 1e-4 ? dir / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-fwd.y, fwd.x);
  float halfW = max(0.6, a_wpx * u_dpr * 0.5);

  // Quad corners via gl_VertexID (triangle strip: 0,1,2,3)
  float along = float(gl_VertexID & 1);
  float side = float((gl_VertexID >> 1) & 1) * 2.0 - 1.0;
  vec2 pos = mix(p0, p1, along) + nrm * (side * halfW);
  vec2 ndc = vec2((pos.x / u_viewportPx.x) * 2.0 - 1.0, 1.0 - (pos.y / u_viewportPx.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_rgba = a_rgba;
}
`

const WIRE_FS = `#version 300 es
precision highp float;
in vec4 v_rgba;
out vec4 o_color;
void main() {
  o_color = v_rgba;
}
`

// SDF Marker shader for Sink-Pins & Clock Tree Cells (shapes: 0=circle/sink, 1=diamond/root, 2=triangle/buf, 3=hex/icg, 4=ring/macro-or-oob, 5=trapezoid/mux)
const GLYPH_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 a_posSzShape; // x_um, y_um, size_px, shape_id
layout(location = 1) in vec4 a_rgba;       // r, g, b, a

uniform vec4 u_vb;
uniform vec2 u_viewportPx;
uniform float u_dpr;

out vec4 v_rgba;
out vec2 v_local;
out float v_shape;

void main() {
  vec2 c = vec2(
    (a_posSzShape.x - u_vb.x) / u_vb.z * u_viewportPx.x,
    (-a_posSzShape.y - u_vb.y) / u_vb.w * u_viewportPx.y
  );
  float halfSz = max(1.5, a_posSzShape.z * u_dpr * 0.5);
  vec2 uv = vec2(float(gl_VertexID & 1) * 2.0 - 1.0, float((gl_VertexID >> 1) & 1) * 2.0 - 1.0);
  vec2 pos = c + uv * halfSz;
  vec2 ndc = vec2((pos.x / u_viewportPx.x) * 2.0 - 1.0, 1.0 - (pos.y / u_viewportPx.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_rgba = a_rgba;
  v_local = uv;
  v_shape = a_posSzShape.w;
}
`

const GLYPH_FS = `#version 300 es
precision highp float;
in vec4 v_rgba;
in vec2 v_local;
in float v_shape;
out vec4 o_color;

void main() {
  vec2 p = v_local;
  int sh = int(v_shape + 0.5);
  float d = 0.0;
  bool outline = false;

  if (sh == 0) {
    // Sink dot (crisp circle)
    d = length(p) - 0.82;
  } else if (sh == 1) {
    // Root diamond
    d = (abs(p.x) + abs(p.y)) - 0.92;
    outline = abs(d) < 0.20;
  } else if (sh == 2) {
    // Buffer/Inverter right-pointing triangle
    vec2 q = vec2(p.x + 0.1, abs(p.y));
    float e1 = q.x * 0.5 + q.y * 0.866 - 0.55;
    float e2 = -p.x - 0.72;
    d = max(e1, e2);
    outline = abs(d) < 0.16;
  } else if (sh == 3) {
    // ICG hexagon
    vec2 a = abs(p);
    d = max(a.y * 0.866025 + a.x * 0.5, a.x) - 0.82;
    outline = abs(d) < 0.18;
  } else if (sh == 4) {
    // Ring highlight (Macro CLK or Out-of-Bound violation or Selected node)
    float r = length(p);
    if (r > 0.96 || r < 0.48) discard;
    o_color = v_rgba;
    return;
  } else {
    // MUX/DIV square-diamond
    d = max(abs(p.x), abs(p.y)) - 0.78;
    outline = abs(d) < 0.18;
  }

  if (d > 0.0) discard;
  if (outline && sh != 0) {
    o_color = vec4(mix(v_rgba.rgb * 0.35, vec3(1.0), 0.18), v_rgba.a);
  } else {
    o_color = v_rgba;
  }
}
`

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'shader error'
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
    const log = gl.getProgramInfoLog(prog) || 'link error'
    gl.deleteProgram(prog)
    throw new Error(log)
  }
  return prog
}

interface GlState {
  gl: WebGL2RenderingContext
  wireProg: WebGLProgram
  glyphProg: WebGLProgram
  wireVao: WebGLVertexArrayObject
  wireSegBuf: WebGLBuffer
  wireRgbaBuf: WebGLBuffer
  wireWBuf: WebGLBuffer
  glyphVao: WebGLVertexArrayObject
  glyphPosBuf: WebGLBuffer
  glyphRgbaBuf: WebGLBuffer
}

export class CtsOverlayRenderer {
  private canvas: HTMLCanvasElement
  private glState: GlState | null = null
  private use2d = false

  // Reusable typed staging buffers (avoid per-frame GC churn)
  private wireSegData = new Float32Array(0)
  private wireRgbaData = new Float32Array(0)
  private wireWData = new Float32Array(0)
  private glyphPosData = new Float32Array(0)
  private glyphRgbaData = new Float32Array(0)

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    try {
      const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, preserveDrawingBuffer: true, premultipliedAlpha: false })
      if (!gl) {
        this.use2d = true
        return
      }
      const wireProg = linkProgram(gl, WIRE_VS, WIRE_FS)
      const glyphProg = linkProgram(gl, GLYPH_VS, GLYPH_FS)

      const wireVao = gl.createVertexArray()!
      const wireSegBuf = gl.createBuffer()!
      const wireRgbaBuf = gl.createBuffer()!
      const wireWBuf = gl.createBuffer()!
      gl.bindVertexArray(wireVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, wireSegBuf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.bindBuffer(gl.ARRAY_BUFFER, wireRgbaBuf)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(1, 1)
      gl.bindBuffer(gl.ARRAY_BUFFER, wireWBuf)
      gl.enableVertexAttribArray(2)
      gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(2, 1)

      const glyphVao = gl.createVertexArray()!
      const glyphPosBuf = gl.createBuffer()!
      const glyphRgbaBuf = gl.createBuffer()!
      gl.bindVertexArray(glyphVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, glyphPosBuf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.bindBuffer(gl.ARRAY_BUFFER, glyphRgbaBuf)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(1, 1)
      gl.bindVertexArray(null)

      this.glState = { gl, wireProg, glyphProg, wireVao, wireSegBuf, wireRgbaBuf, wireWBuf, glyphVao, glyphPosBuf, glyphRgbaBuf }
    } catch {
      this.use2d = true
    }
  }

  dispose(): void {
    const st = this.glState
    if (!st) return
    const { gl } = st
    gl.deleteBuffer(st.wireSegBuf)
    gl.deleteBuffer(st.wireRgbaBuf)
    gl.deleteBuffer(st.wireWBuf)
    gl.deleteVertexArray(st.wireVao)
    gl.deleteBuffer(st.glyphPosBuf)
    gl.deleteBuffer(st.glyphRgbaBuf)
    gl.deleteVertexArray(st.glyphVao)
    gl.deleteProgram(st.wireProg)
    gl.deleteProgram(st.glyphProg)
    this.glState = null
  }

  clear(): void {
    if (this.glState) {
      const { gl } = this.glState
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
    } else {
      const ctx = this.canvas.getContext('2d')
      if (ctx) ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
    }
  }

  render(store: CtsPackStore, params: CtsRenderParams): void {
    const { width, height, vbX, vbY, vbW, vbH, zoom, view, subtreeNodeIds, hoveredNodeId } = params
    if (width <= 0 || height <= 0) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const fbW = Math.max(1, Math.round(width * dpr))
    const fbH = Math.max(1, Math.round(height * dpr))
    if (this.canvas.width !== fbW || this.canvas.height !== fbH) {
      this.canvas.width = fbW
      this.canvas.height = fbH
    }

    if (!view.enabled) {
      this.clear()
      return
    }

    // Determine active timing bounds for latency/skew/slew normalization
    const activeClocks = view.clockId === null
      ? store.index.clocks
      : store.index.clocks.filter(c => c.id === view.clockId)
    let minLat = Infinity
    let maxLat = -Infinity
    let maxAbsSkew = 20
    let maxSlew = 40
    for (const c of activeClocks) {
      if (c.min_latency_ps !== null && c.min_latency_ps < minLat) minLat = c.min_latency_ps
      if (c.max_latency_ps !== null && c.max_latency_ps > maxLat) maxLat = c.max_latency_ps
      if (c.global_skew_ps !== null && c.global_skew_ps * 0.6 > maxAbsSkew) maxAbsSkew = c.global_skew_ps * 0.6
      if (c.max_slew_ps !== null && c.max_slew_ps > maxSlew) maxSlew = c.max_slew_ps
    }
    if (!Number.isFinite(minLat) || !Number.isFinite(maxLat) || maxLat <= minLat) {
      minLat = 0
      maxLat = 100
    }
    const latSpan = Math.max(1, maxLat - minLat)

    // Pre-cache RGB palettes
    const depthRgb = Array.from({ length: 16 }, (_, i) => hexToRgb(depthColorHex(i)))
    const metalRgb = store.index.metal_layers.map((m, i) => hexToRgb(metalColorHex(m, i)))
    const clkRgb = Array.from({ length: 16 }, (_, i) => hexToRgb(clockColorHex(i)))

    // Viewport culling bounds in CAD µm (SVG y = -CAD y -> CAD y in [-(vbY+vbH), -vbY])
    const padX = vbW * 0.05
    const padY = vbH * 0.05
    const visX0 = vbX - padX
    const visX1 = vbX + vbW + padX
    const visY0 = -(vbY + vbH) - padY
    const visY1 = -vbY + padY

    const hasSubtree = Boolean(subtreeNodeIds && subtreeNodeIds.size > 0)

    // ── 1. Collect visible clock routing wire segments ───────────────────────
    const r = store.routes
    const maxWires = (view.showTrunkRoutes || view.showLeafRoutes) ? r.count : 0
    if (this.wireSegData.length < maxWires * 4) {
      this.wireSegData = new Float32Array(Math.max(maxWires * 4, 4096))
      this.wireRgbaData = new Float32Array(Math.max(maxWires * 4, 4096))
      this.wireWData = new Float32Array(Math.max(maxWires, 1024))
    }

    let wireCount = 0
    if (maxWires > 0) {
      const zoomBoost = Math.min(2.2, Math.max(0.85, Math.sqrt(zoom)))
      for (let i = 0; i < r.count; i++) {
        const cid = r.clockId[i]
        if (view.clockId !== null && cid !== view.clockId) continue
        const flg = r.flags[i]
        const isTrunk = (flg & CTS_ROUTE_FLAG_TRUNK) !== 0
        const isLeaf = (flg & CTS_ROUTE_FLAG_LEAF) !== 0
        if (isTrunk && !view.showTrunkRoutes) continue
        if (isLeaf && !isTrunk && !view.showLeafRoutes) continue

        const x0 = r.x0Um[i], y0 = r.y0Um[i], x1 = r.x1Um[i], y1 = r.y1Um[i]
        if (Math.max(x0, x1) < visX0 || Math.min(x0, x1) > visX1 || Math.max(y0, y1) < visY0 || Math.min(y0, y1) > visY1) {
          continue
        }

        const dep = r.depth[i]
        const depthMatch = view.selectedDepth === null || dep === view.selectedDepth || dep === view.selectedDepth - 1
        const isNdr = (flg & (CTS_ROUTE_FLAG_NDR | CTS_ROUTE_FLAG_SHIELD)) !== 0

        let rgb: [number, number, number]
        if (view.highlightNdrShield && isNdr) {
          rgb = [0.95, 0.25, 0.65]
        } else if (view.routeColorBy === 'metal') {
          rgb = metalRgb[r.layerIdx[i]] || [0.2, 0.5, 0.85]
        } else if (view.routeColorBy === 'clock') {
          rgb = clkRgb[cid % clkRgb.length]
        } else if (view.routeColorBy === 'trunk_leaf') {
          rgb = isTrunk ? [0.11, 0.35, 0.88] : [0.05, 0.62, 0.55]
        } else {
          rgb = depthRgb[Math.min(dep, depthRgb.length - 1)]
        }

        let alpha = isTrunk ? 0.82 : 0.42
        let wpx = isTrunk ? (isNdr ? 2.8 : 2.1) * zoomBoost : 1.05 * zoomBoost
        if (!depthMatch || hasSubtree) {
          alpha *= hasSubtree ? 0.22 : 0.14
        }
        if (view.highlightNdrShield && isNdr) {
          alpha = 0.96
          wpx *= 1.35
        }

        const o4 = wireCount * 4
        this.wireSegData[o4] = x0
        this.wireSegData[o4 + 1] = y0
        this.wireSegData[o4 + 2] = x1
        this.wireSegData[o4 + 3] = y1
        this.wireRgbaData[o4] = rgb[0]
        this.wireRgbaData[o4 + 1] = rgb[1]
        this.wireRgbaData[o4 + 2] = rgb[2]
        this.wireRgbaData[o4 + 3] = alpha
        this.wireWData[wireCount] = wpx
        wireCount++
      }
    }

    // ── 2. Collect visible Sink-Pins & Clock Tree Cells as SDF Glyphs ────────
    const s = store.sinks
    const nd = store.nodes
    const maxGlyphs = (view.showSinks ? s.count * 2 : 0) + (view.showClockCells ? nd.count * 2 : 0) + 16
    if (this.glyphPosData.length < maxGlyphs * 4) {
      this.glyphPosData = new Float32Array(Math.max(maxGlyphs * 4, 4096))
      this.glyphRgbaData = new Float32Array(Math.max(maxGlyphs * 4, 4096))
    }

    let glyphCount = 0
    const pushGlyph = (x: number, y: number, szPx: number, shape: number, rC: number, gC: number, bC: number, aC: number) => {
      const o4 = glyphCount * 4
      this.glyphPosData[o4] = x
      this.glyphPosData[o4 + 1] = y
      this.glyphPosData[o4 + 2] = szPx
      this.glyphPosData[o4 + 3] = shape
      this.glyphRgbaData[o4] = rC
      this.glyphRgbaData[o4 + 1] = gC
      this.glyphRgbaData[o4 + 2] = bC
      this.glyphRgbaData[o4 + 3] = aC
      glyphCount++
    }

    if (view.showSinks) {
      const sinkPx = Math.min(7.5, Math.max(3.2, 3.4 * Math.pow(zoom, 0.35)))
      for (let i = 0; i < s.count; i++) {
        const cid = s.clockId[i]
        if (view.clockId !== null && cid !== view.clockId) continue
        const x = s.xUm[i], y = s.yUm[i]
        if (x < visX0 || x > visX1 || y < visY0 || y > visY1) continue
        const flg = s.flags[i]
        const isMacro = (flg & CTS_SINK_FLAG_MACRO_CLK) !== 0
        if (isMacro && !view.showMacroSinks) continue

        const dep = s.depth[i]
        const arr = s.arrivalPs[i]
        const skw = s.skewPs[i]
        const slw = s.slewPs[i]
        const bid = s.boundId[i]
        const isOob = (flg & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0

        let active = true
        if (view.selectedDepth !== null && dep !== view.selectedDepth) active = false
        if (view.selectedBoundId !== null && bid !== view.selectedBoundId) active = false
        if (hasSubtree && !subtreeNodeIds!.has(s.parentNodeId[i])) active = false
        if (view.latencyRangePs && Number.isFinite(arr)) {
          if (arr < view.latencyRangePs[0] || arr > view.latencyRangePs[1]) active = false
        }
        if (view.skewRangePs && Number.isFinite(skw)) {
          if (skw < view.skewRangePs[0] || skw > view.skewRangePs[1]) active = false
        }

        let rgb: [number, number, number]
        if (view.colorBy === 'latency' && Number.isFinite(arr)) {
          rgb = spectrumRgb((arr - minLat) / latSpan)
        } else if (view.colorBy === 'skew' && Number.isFinite(skw)) {
          rgb = divergingSkewRgb(skw / maxAbsSkew)
        } else if (view.colorBy === 'slew' && slw > 0) {
          rgb = spectrumRgb(slw / Math.max(1, maxSlew))
        } else if (view.colorBy === 'clock') {
          rgb = clkRgb[cid % clkRgb.length]
        } else if (view.colorBy === 'bound') {
          if (isOob) rgb = [0.92, 0.11, 0.18]
          else if (bid === CTS_NO_BOUND) rgb = [0.58, 0.64, 0.72]
          else rgb = clkRgb[bid % clkRgb.length]
        } else {
          rgb = depthRgb[Math.min(dep, depthRgb.length - 1)]
        }

        const alpha = active ? (isOob && view.colorBy === 'bound' ? 0.98 : 0.88) : 0.12
        const sz = isMacro ? sinkPx * 1.9 : (isOob && view.colorBy === 'bound' ? sinkPx * 1.45 : sinkPx)
        pushGlyph(x, y, sz, 0, rgb[0], rgb[1], rgb[2], alpha)

        if (active && isMacro) {
          pushGlyph(x, y, sz * 1.55, 4, 0.08, 0.12, 0.25, 0.95)
        } else if (active && isOob && (view.colorBy === 'bound' || view.showBounds)) {
          pushGlyph(x, y, sz * 1.8, 4, 0.92, 0.11, 0.18, 0.95)
        } else if (active && (flg & CTS_SINK_FLAG_SKEW_OUTLIER) && view.colorBy === 'skew') {
          pushGlyph(x, y, sz * 1.65, 4, rgb[0], rgb[1], rgb[2], 0.92)
        } else if (active && (flg & CTS_SINK_FLAG_SLEW_VIOL) && view.colorBy === 'slew') {
          pushGlyph(x, y, sz * 1.65, 4, 0.92, 0.35, 0.05, 0.94)
        }
      }
    }

    if (view.showClockCells) {
      const cellBasePx = Math.min(16, Math.max(8, 9.5 * Math.pow(zoom, 0.25)))
      for (let i = 0; i < nd.count; i++) {
        const cid = nd.clockId[i]
        if (view.clockId !== null && cid !== view.clockId) continue
        const x = nd.xUm[i], y = nd.yUm[i]
        if (x < visX0 || x > visX1 || y < visY0 || y > visY1) continue

        const nid = nd.nodeId[i]
        const dep = nd.depth[i]
        const role = nd.role[i]
        const arr = nd.arrivalPs[i]
        const active =
          (view.selectedDepth === null || dep === view.selectedDepth) &&
          (!hasSubtree || subtreeNodeIds!.has(nid)) &&
          (view.selectedBoundId === null || nd.boundId[i] === view.selectedBoundId)

        let rgb: [number, number, number]
        if (view.colorBy === 'latency' && Number.isFinite(arr)) {
          rgb = spectrumRgb((arr - minLat) / latSpan)
        } else if (view.colorBy === 'clock') {
          rgb = clkRgb[cid % clkRgb.length]
        } else {
          rgb = depthRgb[Math.min(dep, depthRgb.length - 1)]
        }

        const shape = role === CTS_ROLE_ROOT ? 1
          : role === CTS_ROLE_ICG ? 3
          : (role === CTS_ROLE_MUX || role === CTS_ROLE_DIV) ? 5
          : (role === CTS_ROLE_BUF || role === CTS_ROLE_INV) ? 2
          : 5
        const sz = role === CTS_ROLE_ROOT ? cellBasePx * 1.45
          : role === CTS_ROLE_ICG ? cellBasePx * 1.18
          : cellBasePx
        const alpha = active ? 0.96 : 0.18
        pushGlyph(x, y, sz, shape, rgb[0], rgb[1], rgb[2], alpha)

        if (nid === view.selectedNodeId || nid === hoveredNodeId) {
          pushGlyph(x, y, sz * 1.75, 4, 0.06, 0.09, 0.16, 0.98)
        }
      }
    }

    // ── 3. Execute WebGL2 draw (or Canvas2D fallback) ────────────────────────
    if (this.glState && !this.use2d) {
      const st = this.glState
      const { gl } = st
      gl.viewport(0, 0, fbW, fbH)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.enable(gl.BLEND)
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

      if (wireCount > 0) {
        gl.useProgram(st.wireProg)
        gl.uniform4f(gl.getUniformLocation(st.wireProg, 'u_vb'), vbX, vbY, vbW, vbH)
        gl.uniform2f(gl.getUniformLocation(st.wireProg, 'u_viewportPx'), fbW, fbH)
        gl.uniform1f(gl.getUniformLocation(st.wireProg, 'u_dpr'), dpr)
        gl.bindVertexArray(st.wireVao)
        gl.bindBuffer(gl.ARRAY_BUFFER, st.wireSegBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.wireSegData.subarray(0, wireCount * 4), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, st.wireRgbaBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.wireRgbaData.subarray(0, wireCount * 4), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, st.wireWBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.wireWData.subarray(0, wireCount), gl.DYNAMIC_DRAW)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, wireCount)
      }

      if (glyphCount > 0) {
        gl.useProgram(st.glyphProg)
        gl.uniform4f(gl.getUniformLocation(st.glyphProg, 'u_vb'), vbX, vbY, vbW, vbH)
        gl.uniform2f(gl.getUniformLocation(st.glyphProg, 'u_viewportPx'), fbW, fbH)
        gl.uniform1f(gl.getUniformLocation(st.glyphProg, 'u_dpr'), dpr)
        gl.bindVertexArray(st.glyphVao)
        gl.bindBuffer(gl.ARRAY_BUFFER, st.glyphPosBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.glyphPosData.subarray(0, glyphCount * 4), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, st.glyphRgbaBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.glyphRgbaData.subarray(0, glyphCount * 4), gl.DYNAMIC_DRAW)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, glyphCount)
      }

      gl.bindVertexArray(null)
      return
    }

    // Canvas2D graceful fallback
    const ctx = this.canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, fbW, fbH)
    const toSx = (ux: number) => ((ux - vbX) / vbW) * fbW
    const toSy = (uy: number) => ((-uy - vbY) / vbH) * fbH

    for (let i = 0; i < wireCount; i++) {
      const o4 = i * 4
      ctx.strokeStyle = `rgba(${Math.round(this.wireRgbaData[o4] * 255)},${Math.round(this.wireRgbaData[o4 + 1] * 255)},${Math.round(this.wireRgbaData[o4 + 2] * 255)},${this.wireRgbaData[o4 + 3]})`
      ctx.lineWidth = Math.max(1, this.wireWData[i] * dpr)
      ctx.beginPath()
      ctx.moveTo(toSx(this.wireSegData[o4]), toSy(this.wireSegData[o4 + 1]))
      ctx.lineTo(toSx(this.wireSegData[o4 + 2]), toSy(this.wireSegData[o4 + 3]))
      ctx.stroke()
    }
    for (let i = 0; i < glyphCount; i++) {
      const o4 = i * 4
      const sx = toSx(this.glyphPosData[o4])
      const sy = toSy(this.glyphPosData[o4 + 1])
      const rad = this.glyphPosData[o4 + 2] * dpr * 0.45
      ctx.fillStyle = `rgba(${Math.round(this.glyphRgbaData[o4] * 255)},${Math.round(this.glyphRgbaData[o4 + 1] * 255)},${Math.round(this.glyphRgbaData[o4 + 2] * 255)},${this.glyphRgbaData[o4 + 3]})`
      ctx.beginPath()
      ctx.arc(sx, sy, rad, 0, Math.PI * 2)
      ctx.fill()
    }
  }
}
