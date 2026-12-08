/**
 * Clean WebGL2 Clock Tree Overlay Renderer (with Canvas2D fallback).
 *
 * Renders crisp, uncluttered rectangular Sink Cell outlines directly on the physical Floorplan:
 *   1. Sink Cells (`showSinks`, default ON): crisp rectangular outlines for both standard-cell FFs and
 *      SRAM / Hard Macro CLK pins (`showMacroSinks`, default ON) colored by Depth, Latency, Skew, Slew,
 *      Clock, or Bound — zero cartoon dots, triangles, hexagons, concentric rings, or amoeba blobs.
 *      Hard Macro / SRAM CLK sinks also highlight the macro's own polygon/rectangle directly in FloorplanCanvas.
 *      When a specific Sink Pin is selected in the Sink Pins window or on canvas, sibling sinks
 *      under the same leaf driver stay bright while unrelated sinks softly dim.
 *   2. Optional Clock Cells (`showClockCells`, default OFF): crisp white-interior outlined cell boxes.
 *   3. Optional Clock Routing (`showTrunkRoutes` / `showLeafRoutes`, default OFF): clean thin wires.
 */

import {
  CTS_NO_BOUND,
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
  branchColorHex,
  clockColorHex,
  depthColorHex,
  divergingSkewRgb,
  metalColorHex,
  rgbToHex,
  spectrumRgb,
} from './ctsPack'

import type { CtsLongestPathSinkScale } from './canvas/ctsLongestPath'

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
  hoveredSinkIdx: number | null
  darkMode?: boolean
  longestPathSinkClockMap?: Map<number, number> | null
  longestPathSinkScale?: CtsLongestPathSinkScale | null
  focusedLongestClockId?: number | null
}

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace('#', '')
  if (c.length >= 6) {
    return [parseInt(c.slice(0, 2), 16) / 255, parseInt(c.slice(2, 4), 16) / 255, parseInt(c.slice(4, 6), 16) / 255]
  }
  return [0.15, 0.45, 0.88]
}

/** Shared timing-range helper used by cell outlines, macro outlines, and Sink Pins table (P2..P98 percentile scaled). */
export function resolveCtsTimingBounds(store: CtsPackStore, activeClockIds: Set<number> | null): {
  minLat: number
  latSpan: number
  maxAbsSkew: number
  minSlew: number
  maxSlew: number
  slewSpan: number
} {
  if (activeClockIds === null) {
    const ts = store.resolveTimingScale({ clockId: null, includeDerivedClocks: true })
    return {
      minLat: ts.minLat,
      latSpan: ts.latSpan,
      maxAbsSkew: ts.maxAbsSkew,
      minSlew: ts.minSlew,
      maxSlew: ts.maxSlew,
      slewSpan: ts.slewSpan,
    }
  }
  const activeClocks = store.index.clocks.filter(c => activeClockIds.has(c.id))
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
  return { minLat, latSpan: Math.max(1, maxLat - minLat), maxAbsSkew, minSlew: 0, maxSlew, slewSpan: Math.max(1, maxSlew) }
}

function resolveColorClockId(store: CtsPackStore, view: CtsViewState, rawClockId: number): number {
  if (view.clockId !== null && store.clockSetById.has(rawClockId)) {
    const members = store.getMemberClockIds(rawClockId)
    if (members.includes(view.clockId)) return view.clockId
  }
  return store.getPrimaryClockId(rawClockId)
}

/** Resolve crisp CTS color hex for a single sink or Hard Macro CLK pin. */
export function resolveCtsSinkColorHex(
  store: CtsPackStore,
  view: CtsViewState,
  opts: {
    clockId: number
    depth: number
    parentNodeId?: number
    arrivalPs: number | null
    skewPs: number | null
    slewPs: number | null
    boundId: number
    outOfBound: boolean
  },
  darkMode = false,
): string {
  const timing = store.resolveTimingScale(view)
  if (view.colorBy === 'subtree') {
    const sub = store.resolveSubtreeColoring(view)
    const pIdx = opts.parentNodeId !== undefined ? store.nodeIdxById.get(opts.parentNodeId) : undefined
    const g = pIdx !== undefined ? sub.nodeIdxToGroup[pIdx] : -1
    return branchColorHex(g, darkMode)
  }
  if (view.colorBy === 'icg') {
    const icg = store.resolveIcgColoring(view)
    const pIdx = opts.parentNodeId !== undefined ? store.nodeIdxById.get(opts.parentNodeId) : undefined
    const g = pIdx !== undefined ? icg.nodeIdxToGroup[pIdx] : -1
    return branchColorHex(g, darkMode)
  }
  if (view.colorBy === 'latency' && opts.arrivalPs !== null && Number.isFinite(opts.arrivalPs)) {
    return rgbToHex(spectrumRgb((opts.arrivalPs - timing.minLat) / timing.latSpan, darkMode))
  }
  if (view.colorBy === 'skew' && opts.skewPs !== null && Number.isFinite(opts.skewPs)) {
    return rgbToHex(divergingSkewRgb(opts.skewPs / timing.maxAbsSkew, darkMode))
  }
  if (view.colorBy === 'slew' && opts.slewPs !== null && opts.slewPs > 0) {
    return rgbToHex(spectrumRgb((opts.slewPs - timing.minSlew) / timing.slewSpan, darkMode))
  }
  if (view.colorBy === 'clock') {
    return clockColorHex(resolveColorClockId(store, view, opts.clockId), darkMode)
  }
  if (view.colorBy === 'bound') {
    if (opts.outOfBound) return darkMode ? '#f87171' : '#dc2626'
    if (opts.boundId === CTS_NO_BOUND) return '#94a3b8'
    return clockColorHex(opts.boundId, darkMode)
  }
  const dScale = store.resolveDepthScale(view)
  return depthColorHex(store.getEffectiveDepth(opts.clockId, opts.depth, view.clockId), darkMode, {
    min: dScale.scaleMin,
    max: dScale.scaleMax,
  })
}

// ── WebGL2 Shaders ───────────────────────────────────────────────────────────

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
  float halfW = max(0.55, a_wpx * u_dpr * 0.5);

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

const BOX_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 a_rect;
layout(location = 1) in vec4 a_rgba;
layout(location = 2) in vec4 a_style;

uniform vec4 u_vb;
uniform vec2 u_viewportPx;
uniform float u_dpr;

out vec4 v_rgba;
out vec2 v_localPx;
out vec2 v_sizePx;
out float v_borderPx;
out float v_fillAlpha;

void main() {
  vec2 c = vec2(
    (a_rect.x - u_vb.x) / u_vb.z * u_viewportPx.x,
    (-a_rect.y - u_vb.y) / u_vb.w * u_viewportPx.y
  );
  vec2 sz = max(vec2(3.0), a_rect.zw * u_dpr);
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 pos = (c - sz * 0.5) + corner * sz;
  vec2 ndc = vec2((pos.x / u_viewportPx.x) * 2.0 - 1.0, 1.0 - (pos.y / u_viewportPx.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_rgba = a_rgba;
  v_localPx = corner * sz;
  v_sizePx = sz;
  v_borderPx = max(1.0, a_style.x * u_dpr);
  v_fillAlpha = a_style.y;
}
`

const BOX_FS = `#version 300 es
precision highp float;
uniform vec3 u_cellFillRgb;
in vec4 v_rgba;
in vec2 v_localPx;
in vec2 v_sizePx;
in float v_borderPx;
in float v_fillAlpha;
out vec4 o_color;

void main() {
  float dx = min(v_localPx.x, v_sizePx.x - v_localPx.x);
  float dy = min(v_localPx.y, v_sizePx.y - v_localPx.y);
  float edge = min(dx, dy);
  if (edge <= v_borderPx) {
    o_color = v_rgba;
  } else if (v_fillAlpha < 0.0) {
    o_color = vec4(u_cellFillRgb, min(0.92, v_rgba.a));
  } else if (v_fillAlpha > 0.004) {
    o_color = vec4(v_rgba.rgb, v_fillAlpha * v_rgba.a);
  } else {
    discard;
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
  boxProg: WebGLProgram
  wireVao: WebGLVertexArrayObject
  wireSegBuf: WebGLBuffer
  wireRgbaBuf: WebGLBuffer
  wireWBuf: WebGLBuffer
  boxVao: WebGLVertexArrayObject
  boxRectBuf: WebGLBuffer
  boxRgbaBuf: WebGLBuffer
  boxStyleBuf: WebGLBuffer
}

export class CtsOverlayRenderer {
  private canvas: HTMLCanvasElement
  private glState: GlState | null = null
  private use2d = false

  private wireSegData = new Float32Array(0)
  private wireRgbaData = new Float32Array(0)
  private wireWData = new Float32Array(0)
  private boxRectData = new Float32Array(0)
  private boxRgbaData = new Float32Array(0)
  private boxStyleData = new Float32Array(0)

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas
    try {
      const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, preserveDrawingBuffer: true, premultipliedAlpha: false })
      if (!gl) {
        this.use2d = true
        return
      }
      const wireProg = linkProgram(gl, WIRE_VS, WIRE_FS)
      const boxProg = linkProgram(gl, BOX_VS, BOX_FS)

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

      const boxVao = gl.createVertexArray()!
      const boxRectBuf = gl.createBuffer()!
      const boxRgbaBuf = gl.createBuffer()!
      const boxStyleBuf = gl.createBuffer()!
      gl.bindVertexArray(boxVao)
      gl.bindBuffer(gl.ARRAY_BUFFER, boxRectBuf)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.bindBuffer(gl.ARRAY_BUFFER, boxRgbaBuf)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(1, 1)
      gl.bindBuffer(gl.ARRAY_BUFFER, boxStyleBuf)
      gl.enableVertexAttribArray(2)
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0)
      gl.vertexAttribDivisor(2, 1)
      gl.bindVertexArray(null)

      this.glState = { gl, wireProg, boxProg, wireVao, wireSegBuf, wireRgbaBuf, wireWBuf, boxVao, boxRectBuf, boxRgbaBuf, boxStyleBuf }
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
    gl.deleteBuffer(st.boxRectBuf)
    gl.deleteBuffer(st.boxRgbaBuf)
    gl.deleteBuffer(st.boxStyleBuf)
    gl.deleteVertexArray(st.boxVao)
    gl.deleteProgram(st.wireProg)
    gl.deleteProgram(st.boxProg)
    try { gl.getExtension('WEBGL_lose_context')?.loseContext() } catch { /* ignore */ }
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
    const {
      width,
      height,
      vbX,
      vbY,
      vbW,
      vbH,
      zoom,
      view,
      subtreeNodeIds,
      hoveredNodeId,
      hoveredSinkIdx,
      darkMode = false,
      longestPathSinkClockMap = null,
      longestPathSinkScale = null,
      focusedLongestClockId = null,
    } = params
    if (width <= 0 || height <= 0) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const fbW = Math.max(1, Math.round(width * dpr))
    const fbH = Math.max(1, Math.round(height * dpr))
    if (this.canvas.width !== fbW || this.canvas.height !== fbH) {
      this.canvas.width = fbW
      this.canvas.height = fbH
    }

    const showFullSinks = view.enabled && view.showSinks
    const drawLongestPathSinks = Boolean(
      !showFullSinks
      && view.showLongestPathSinks !== false
      && longestPathSinkClockMap
      && longestPathSinkClockMap.size > 0,
    )

    if (!view.enabled && !drawLongestPathSinks) {
      this.clear()
      return
    }

    const activeClockIds = store.resolveActiveClockIds(view)
    const timing = store.resolveTimingScale(view)
    const { minLat, latSpan, maxAbsSkew, minSlew, slewSpan } = timing
    const dScale = store.resolveDepthScale(view)
    const sinkDepthRange = { min: dScale.scaleMin, max: dScale.scaleMax }
    const treeDepthRange = { min: 0, max: Math.max(1, dScale.maxNodeDepth) }
    const sinkDepthRgb = Array.from({ length: 256 }, (_, i) => hexToRgb(depthColorHex(i, darkMode, sinkDepthRange)))
    const treeDepthRgb = Array.from({ length: 256 }, (_, i) => hexToRgb(depthColorHex(i, darkMode, treeDepthRange)))
    const metalRgb = store.index.metal_layers.map((m, i) => hexToRgb(metalColorHex(m, i, darkMode)))
    const clkRgb = Array.from({ length: 16 }, (_, i) => hexToRgb(clockColorHex(i, darkMode)))
    const branchRgb = Array.from({ length: 16 }, (_, i) => hexToRgb(branchColorHex(i, darkMode)))
    const ungroupedRgb = hexToRgb(branchColorHex(-1, darkMode))
    const groupColoring = view.colorBy === 'subtree'
      ? store.resolveSubtreeColoring(view)
      : view.colorBy === 'icg'
        ? store.resolveIcgColoring(view)
        : null
    const focusRgb: [number, number, number] = darkMode ? [0.95, 0.97, 1.0] : [0.06, 0.09, 0.16]
    const cellFillRgb: [number, number, number] = darkMode ? [0.078, 0.125, 0.192] : [1.0, 1.0, 1.0]

    const padX = vbW * 0.05
    const padY = vbH * 0.05
    const visX0 = vbX - padX
    const visX1 = vbX + vbW + padX
    const visY0 = -(vbY + vbH) - padY
    const visY1 = -vbY + padY
    const hasSubtree = Boolean(subtreeNodeIds && subtreeNodeIds.size > 0)
    const selSinkIdx = view.selectedSinkIdx
    const selSinkParent = selSinkIdx !== null && selSinkIdx >= 0 && selSinkIdx < store.sinks.count
      ? store.sinks.parentNodeId[selSinkIdx]
      : null

    // ── 1. Optional Clock Routing wires (OFF by default) ─────────────────────
    const r = store.routes
    const maxWires = (view.enabled && (view.showTrunkRoutes || view.showLeafRoutes)) ? r.count : 0
    if (this.wireSegData.length < maxWires * 4) {
      this.wireSegData = new Float32Array(Math.max(maxWires * 4, 4096))
      this.wireRgbaData = new Float32Array(Math.max(maxWires * 4, 4096))
      this.wireWData = new Float32Array(Math.max(maxWires, 1024))
    }

    let wireCount = 0
    if (maxWires > 0) {
      const zoomBoost = Math.min(1.9, Math.max(0.85, Math.sqrt(zoom)))
      for (let i = 0; i < r.count; i++) {
        const cid = r.clockId[i]
        if (activeClockIds !== null && !activeClockIds.has(cid)) continue
        const flg = r.flags[i]
        const isTrunk = (flg & CTS_ROUTE_FLAG_TRUNK) !== 0
        const isLeaf = (flg & CTS_ROUTE_FLAG_LEAF) !== 0
        if (isTrunk && !view.showTrunkRoutes) continue
        if (isLeaf && !isTrunk && !view.showLeafRoutes) continue

        const x0 = r.x0Um[i], y0 = r.y0Um[i], x1 = r.x1Um[i], y1 = r.y1Um[i]
        if (Math.max(x0, x1) < visX0 || Math.min(x0, x1) > visX1 || Math.max(y0, y1) < visY0 || Math.min(y0, y1) > visY1) {
          continue
        }

        const dep = store.getEffectiveDepth(cid, r.depth[i], view.clockId)
        const depthMatch = view.selectedDepth === null || dep === view.selectedDepth || dep === view.selectedDepth - 1
        const isNdr = (flg & (CTS_ROUTE_FLAG_NDR | CTS_ROUTE_FLAG_SHIELD)) !== 0

        let rgb: [number, number, number]
        if (view.highlightNdrShield && isNdr) {
          rgb = darkMode ? [0.96, 0.45, 0.71] : [0.92, 0.22, 0.60]
        } else if (view.routeColorBy === 'metal') {
          rgb = metalRgb[r.layerIdx[i]] || (darkMode ? [0.38, 0.65, 0.98] : [0.2, 0.5, 0.85])
        } else if (view.routeColorBy === 'clock') {
          rgb = clkRgb[resolveColorClockId(store, view, cid) % clkRgb.length]
        } else if (view.routeColorBy === 'trunk_leaf') {
          rgb = isTrunk
            ? (darkMode ? [0.38, 0.65, 0.98] : [0.11, 0.35, 0.88])
            : (darkMode ? [0.18, 0.83, 0.75] : [0.05, 0.62, 0.55])
        } else {
          rgb = treeDepthRgb[Math.max(0, Math.min(255, dep))]
        }

        let alpha = isTrunk ? 0.68 : 0.30
        let wpx = isTrunk ? (isNdr ? 2.2 : 1.55) * zoomBoost : 0.85 * zoomBoost
        if (!depthMatch || hasSubtree || selSinkIdx !== null) {
          alpha *= 0.16
        }
        if (view.highlightNdrShield && isNdr) {
          alpha = 0.92
          wpx *= 1.3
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

    // ── 2. Crisp Rectangular Cell Outlines (Sinks + optional Clock Cells) ────
    const s = store.sinks
    const nd = store.nodes
    const maxBoxes = ((showFullSinks || drawLongestPathSinks) ? s.count + 4 : 4)
      + (view.enabled && view.showClockCells ? nd.count + 4 : 4)
    if (this.boxRectData.length < maxBoxes * 4) {
      this.boxRectData = new Float32Array(Math.max(maxBoxes * 4, 4096))
      this.boxRgbaData = new Float32Array(Math.max(maxBoxes * 4, 4096))
      this.boxStyleData = new Float32Array(Math.max(maxBoxes * 4, 4096))
    }

    let boxCount = 0
    const pushBox = (
      x: number,
      y: number,
      wPx: number,
      hPx: number,
      rC: number,
      gC: number,
      bC: number,
      aC: number,
      borderPx: number,
      fillAlpha: number,
    ) => {
      const o4 = boxCount * 4
      this.boxRectData[o4] = x
      this.boxRectData[o4 + 1] = y
      this.boxRectData[o4 + 2] = wPx
      this.boxRectData[o4 + 3] = hPx
      this.boxRgbaData[o4] = rC
      this.boxRgbaData[o4 + 1] = gC
      this.boxRgbaData[o4 + 2] = bC
      this.boxRgbaData[o4 + 3] = aC
      this.boxStyleData[o4] = borderPx
      this.boxStyleData[o4 + 1] = fillAlpha
      this.boxStyleData[o4 + 2] = 0
      this.boxStyleData[o4 + 3] = 0
      boxCount++
    }

    if (showFullSinks) {
      const pxPerUm = width / Math.max(1, vbW)
      const baseW = Math.min(26, Math.max(3.8, 3.2 * pxPerUm))
      const baseH = Math.min(16, Math.max(2.6, 1.8 * pxPerUm))
      const baseBorder = Math.min(1.6, Math.max(1.0, 0.95 + (zoom - 1) * 0.08))

      for (let i = 0; i < s.count; i++) {
        const cid = s.clockId[i]
        if (activeClockIds !== null && !activeClockIds.has(cid)) continue
        const x = s.xUm[i], y = s.yUm[i]
        if (x < visX0 || x > visX1 || y < visY0 || y > visY1) continue
        const flg = s.flags[i]
        const isMacroSink = (flg & CTS_SINK_FLAG_MACRO_CLK) !== 0
        if (isMacroSink && !view.showMacroSinks) continue

        const dep = store.getEffectiveDepth(cid, s.depth[i], view.clockId)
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

        const isSel = i === selSinkIdx
        const isHov = i === hoveredSinkIdx
        const isSibling = selSinkParent !== null && s.parentNodeId[i] === selSinkParent

        let rgb: [number, number, number]
        if (groupColoring) {
          const pIdx = store.nodeIdxById.get(s.parentNodeId[i])
          const g = pIdx !== undefined ? groupColoring.nodeIdxToGroup[pIdx] : -1
          rgb = g >= 0 ? branchRgb[g % branchRgb.length] : ungroupedRgb
        } else if (view.colorBy === 'latency' && Number.isFinite(arr)) {
          rgb = spectrumRgb((arr - minLat) / latSpan, darkMode)
        } else if (view.colorBy === 'skew' && Number.isFinite(skw)) {
          rgb = divergingSkewRgb(skw / maxAbsSkew, darkMode)
        } else if (view.colorBy === 'slew' && slw > 0) {
          rgb = spectrumRgb((slw - minSlew) / slewSpan, darkMode)
        } else if (view.colorBy === 'clock') {
          rgb = clkRgb[resolveColorClockId(store, view, cid) % clkRgb.length]
        } else if (view.colorBy === 'bound') {
          if (isOob) rgb = darkMode ? [0.97, 0.44, 0.44] : [0.86, 0.15, 0.15]
          else if (bid === CTS_NO_BOUND) rgb = [0.58, 0.64, 0.72]
          else rgb = clkRgb[bid % clkRgb.length]
        } else {
          rgb = sinkDepthRgb[Math.max(0, Math.min(255, dep))]
        }

        const isEmph = active && (
          isSel || isHov ||
          (isOob && view.colorBy === 'bound') ||
          ((flg & CTS_SINK_FLAG_SKEW_OUTLIER) !== 0 && view.colorBy === 'skew') ||
          ((flg & CTS_SINK_FLAG_SLEW_VIOL) !== 0 && view.colorBy === 'slew')
        )
        const dimmedBySel = selSinkIdx !== null && !isSel && !isHov && !isSibling
        const macroBaseW = isMacroSink ? Math.max(baseW * 1.45, 7.0) : baseW
        const macroBaseH = isMacroSink ? Math.max(baseH * 1.45, 5.5) : baseH
        const wPx = (isSel || isHov) ? Math.max(macroBaseW * 1.5, 9) : (isEmph ? macroBaseW * 1.2 : macroBaseW)
        const hPx = (isSel || isHov) ? Math.max(macroBaseH * 1.5, 7) : (isEmph ? macroBaseH * 1.2 : macroBaseH)
        const borderPx = (isSel || isHov)
          ? 2.1
          : isMacroSink
            ? Math.max(1.6, baseBorder * 1.35)
            : (isEmph ? Math.max(1.5, baseBorder * 1.3) : baseBorder)
        const strokeAlpha = !active ? 0.10 : dimmedBySel ? 0.22 : (isEmph || isMacroSink ? 0.98 : 0.88)
        const fillAlpha = !active || dimmedBySel ? 0.0 : (isSel ? 0.34 : isMacroSink ? 0.26 : isEmph ? 0.14 : 0.07)

        pushBox(x, y, wPx, hPx, rgb[0], rgb[1], rgb[2], strokeAlpha, borderPx, fillAlpha)
      }
    } else if (drawLongestPathSinks && longestPathSinkClockMap) {
      const pxPerUm = width / Math.max(1, vbW)
      const baseW = Math.min(24, Math.max(3.8, 3.0 * pxPerUm))
      const baseH = Math.min(15, Math.max(2.8, 1.7 * pxPerUm))
      const baseBorder = Math.min(1.4, Math.max(0.95, 0.9 + (zoom - 1) * 0.06))
      const lpHasLat = Boolean(longestPathSinkScale?.hasLatency)
      const lpMinLat = longestPathSinkScale ? longestPathSinkScale.minLat : minLat
      const lpLatSpan = longestPathSinkScale ? longestPathSinkScale.latSpan : latSpan
      const lpDepthRgb = longestPathSinkScale && !lpHasLat
        ? Array.from({ length: 256 }, (_, i) => hexToRgb(depthColorHex(i, darkMode, {
            min: longestPathSinkScale.minDepth,
            max: longestPathSinkScale.maxDepth,
          })))
        : sinkDepthRgb

      for (let i = 0; i < s.count; i++) {
        const ownerCid = longestPathSinkClockMap.get(s.clockId[i])
        if (ownerCid === undefined) continue
        const x = s.xUm[i], y = s.yUm[i]
        if (x < visX0 || x > visX1 || y < visY0 || y > visY1) continue
        const flg = s.flags[i]
        const isMacroSink = (flg & CTS_SINK_FLAG_MACRO_CLK) !== 0
        const arr = s.arrivalPs[i]
        const dep = s.depth[i]
        const rgb: [number, number, number] = lpHasLat && Number.isFinite(arr)
          ? spectrumRgb((arr - lpMinLat) / lpLatSpan, darkMode)
          : lpDepthRgb[Math.max(0, Math.min(255, dep))]
        const isSel = i === selSinkIdx
        const isHov = i === hoveredSinkIdx
        const isSibling = selSinkParent !== null && s.parentNodeId[i] === selSinkParent
        const dimmedByFocus =
          focusedLongestClockId !== null
          && focusedLongestClockId !== undefined
          && ownerCid !== focusedLongestClockId
          && !isSel
          && !isHov
        const dimmedBySel = selSinkIdx !== null && !isSel && !isHov && !isSibling
        const dimmed = dimmedByFocus || dimmedBySel

        const macroBaseW = isMacroSink ? Math.max(baseW * 1.45, 7.0) : baseW
        const macroBaseH = isMacroSink ? Math.max(baseH * 1.45, 5.5) : baseH
        const wPx = (isSel || isHov) ? Math.max(macroBaseW * 1.5, 9.5) : macroBaseW
        const hPx = (isSel || isHov) ? Math.max(macroBaseH * 1.5, 7.5) : macroBaseH
        const borderPx = (isSel || isHov)
          ? 2.1
          : isMacroSink
            ? Math.max(1.45, baseBorder * 1.25)
            : baseBorder
        // Soft heatmap contrast so sink pins/cells clearly show latency gradient
        // while keeping the bold Longest Path clock route unmistakable on top.
        const strokeAlpha = dimmed ? 0.10 : (isSel || isHov ? 0.96 : isMacroSink ? 0.80 : 0.62)
        const fillAlpha = dimmed ? 0.01 : (isSel ? 0.36 : isMacroSink ? 0.28 : 0.16)

        pushBox(x, y, wPx, hPx, rgb[0], rgb[1], rgb[2], strokeAlpha, borderPx, fillAlpha)
      }
    }

    if (view.enabled && view.showClockCells) {
      const pxPerUm = width / Math.max(1, vbW)
      const cW = Math.min(24, Math.max(7.0, 4.6 * pxPerUm))
      const cH = Math.min(16, Math.max(5.0, 3.0 * pxPerUm))
      for (let i = 0; i < nd.count; i++) {
        const cid = nd.clockId[i]
        if (activeClockIds !== null && !activeClockIds.has(cid)) continue
        const x = nd.xUm[i], y = nd.yUm[i]
        if (x < visX0 || x > visX1 || y < visY0 || y > visY1) continue

        const nid = nd.nodeId[i]
        const dep = store.getEffectiveDepth(cid, nd.depth[i], view.clockId)
        const role = nd.role[i]
        const arr = nd.arrivalPs[i]
        const active =
          (view.selectedDepth === null || dep === view.selectedDepth) &&
          (!hasSubtree || subtreeNodeIds!.has(nid)) &&
          (view.selectedBoundId === null || nd.boundId[i] === view.selectedBoundId)

        let rgb: [number, number, number]
        if (groupColoring) {
          const g = groupColoring.nodeIdxToGroup[i]
          rgb = g >= 0 ? branchRgb[g % branchRgb.length] : ungroupedRgb
        } else if (view.colorBy === 'latency' && Number.isFinite(arr)) {
          rgb = spectrumRgb((arr - minLat) / latSpan, darkMode)
        } else if (view.colorBy === 'clock') {
          rgb = clkRgb[resolveColorClockId(store, view, cid) % clkRgb.length]
        } else {
          rgb = treeDepthRgb[Math.max(0, Math.min(255, dep))]
        }

        const isRoot = role === CTS_ROLE_ROOT
        const isFocus = nid === view.selectedNodeId || nid === hoveredNodeId
        const wPx = isRoot ? cW * 1.35 : cW
        const hPx = isRoot ? cH * 1.35 : cH
        const alpha = active || isFocus ? 0.95 : 0.16
        pushBox(x, y, wPx, hPx, rgb[0], rgb[1], rgb[2], alpha, isRoot ? 2.0 : 1.5, -1.0)
        if (isFocus) {
          pushBox(x, y, wPx + 5, hPx + 5, focusRgb[0], focusRgb[1], focusRgb[2], 0.98, 1.8, 0.0)
        }
      }
    } else if (view.enabled && (view.selectedNodeId !== null || hoveredNodeId !== null)) {
      for (let i = 0; i < nd.count; i++) {
        const nid = nd.nodeId[i]
        if (nid !== view.selectedNodeId && nid !== hoveredNodeId) continue
        const x = nd.xUm[i], y = nd.yUm[i]
        if (x < visX0 || x > visX1 || y < visY0 || y > visY1) continue
        pushBox(x, y, 12, 9, focusRgb[0], focusRgb[1], focusRgb[2], 0.98, 2.0, -1.0)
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

      if (boxCount > 0) {
        gl.useProgram(st.boxProg)
        gl.uniform4f(gl.getUniformLocation(st.boxProg, 'u_vb'), vbX, vbY, vbW, vbH)
        gl.uniform2f(gl.getUniformLocation(st.boxProg, 'u_viewportPx'), fbW, fbH)
        gl.uniform1f(gl.getUniformLocation(st.boxProg, 'u_dpr'), dpr)
        gl.uniform3f(gl.getUniformLocation(st.boxProg, 'u_cellFillRgb'), cellFillRgb[0], cellFillRgb[1], cellFillRgb[2])
        gl.bindVertexArray(st.boxVao)
        gl.bindBuffer(gl.ARRAY_BUFFER, st.boxRectBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.boxRectData.subarray(0, boxCount * 4), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, st.boxRgbaBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.boxRgbaData.subarray(0, boxCount * 4), gl.DYNAMIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, st.boxStyleBuf)
        gl.bufferData(gl.ARRAY_BUFFER, this.boxStyleData.subarray(0, boxCount * 4), gl.DYNAMIC_DRAW)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, boxCount)
      }

      gl.bindVertexArray(null)
      return
    }

    // Canvas2D crisp fallback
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
    for (let i = 0; i < boxCount; i++) {
      const o4 = i * 4
      const cx = toSx(this.boxRectData[o4])
      const cy = toSy(this.boxRectData[o4 + 1])
      const bw = this.boxRectData[o4 + 2] * dpr
      const bh = this.boxRectData[o4 + 3] * dpr
      const rC = Math.round(this.boxRgbaData[o4] * 255)
      const gC = Math.round(this.boxRgbaData[o4 + 1] * 255)
      const bC = Math.round(this.boxRgbaData[o4 + 2] * 255)
      const aC = this.boxRgbaData[o4 + 3]
      const bPx = this.boxStyleData[o4] * dpr
      const fA = this.boxStyleData[o4 + 1]
      if (fA < 0) {
        ctx.fillStyle = `rgba(${Math.round(cellFillRgb[0] * 255)},${Math.round(cellFillRgb[1] * 255)},${Math.round(cellFillRgb[2] * 255)},${Math.min(0.92, aC)})`
        ctx.fillRect(cx - bw * 0.5, cy - bh * 0.5, bw, bh)
      } else if (fA > 0.004) {
        ctx.fillStyle = `rgba(${rC},${gC},${bC},${fA * aC})`
        ctx.fillRect(cx - bw * 0.5, cy - bh * 0.5, bw, bh)
      }
      ctx.strokeStyle = `rgba(${rC},${gC},${bC},${aC})`
      ctx.lineWidth = Math.max(1, bPx)
      ctx.strokeRect(cx - bw * 0.5, cy - bh * 0.5, bw, bh)
    }
  }
}
