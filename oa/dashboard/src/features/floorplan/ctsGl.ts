/**
 * Clean EDA-style WebGL2 Clock Tree Overlay Renderer (with Canvas2D fallback) +
 * Marching-Squares Sink Region Contour Builder.
 *
 * Visual design (uncluttered, sink-outline-first):
 *   1. Sink Cells (`sinkDisplay === 'cell_outline'`, default): crisp hollow/lightly-tinted
 *      rectangular standard-cell outlines colored by Depth, Clock, Latency, Skew, Slew, or Bound.
 *      Zero cartoon dots, triangles, hexagons, or concentric bullseye rings.
 *      Hard Macro CLK sinks are highlighted directly on the macro's own outline in FloorplanCanvas.
 *   2. Sink Region Contours (`sinkDisplay === 'contour'`): clean outer contour polygons wrapping
 *      each Depth / Clock / Timing-band / Bound sink cluster (`computeCtsSinkContours`).
 *   3. Optional Clock Cells (`showClockCells`, default OFF): crisp white-filled outlined cell boxes.
 *   4. Optional Clock Routing (`showTrunkRoutes` / `showLeafRoutes`, default OFF): clean thin wires.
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

export interface CtsSinkContourLayer {
  key: string
  label: string
  color: string
  pathD: string
  sinkCount: number
  emphasized: boolean
  dimmed: boolean
}

function hexToRgb(hex: string): [number, number, number] {
  const c = hex.replace('#', '')
  if (c.length >= 6) {
    return [parseInt(c.slice(0, 2), 16) / 255, parseInt(c.slice(2, 4), 16) / 255, parseInt(c.slice(4, 6), 16) / 255]
  }
  return [0.15, 0.45, 0.88]
}

function rgbToHex(rgb: [number, number, number]): string {
  const h = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0')
  return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`
}

/** Shared timing-range helper used by cell outlines, macro outlines, and contours. */
export function resolveCtsTimingBounds(store: CtsPackStore, clockId: number | null): {
  minLat: number
  latSpan: number
  maxAbsSkew: number
  maxSlew: number
} {
  const activeClocks = clockId === null
    ? store.index.clocks
    : store.index.clocks.filter(c => c.id === clockId)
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
  return { minLat, latSpan: Math.max(1, maxLat - minLat), maxAbsSkew, maxSlew }
}

/** Resolve crisp CTS color hex for a single sink or Hard Macro CLK pin. */
export function resolveCtsSinkColorHex(
  store: CtsPackStore,
  view: CtsViewState,
  opts: {
    clockId: number
    depth: number
    arrivalPs: number | null
    skewPs: number | null
    slewPs: number | null
    boundId: number
    outOfBound: boolean
  },
): string {
  const { minLat, latSpan, maxAbsSkew, maxSlew } = resolveCtsTimingBounds(store, view.clockId)
  if (view.colorBy === 'latency' && opts.arrivalPs !== null && Number.isFinite(opts.arrivalPs)) {
    return rgbToHex(spectrumRgb((opts.arrivalPs - minLat) / latSpan))
  }
  if (view.colorBy === 'skew' && opts.skewPs !== null && Number.isFinite(opts.skewPs)) {
    return rgbToHex(divergingSkewRgb(opts.skewPs / maxAbsSkew))
  }
  if (view.colorBy === 'slew' && opts.slewPs !== null && opts.slewPs > 0) {
    return rgbToHex(spectrumRgb(opts.slewPs / Math.max(1, maxSlew)))
  }
  if (view.colorBy === 'clock') {
    return clockColorHex(opts.clockId)
  }
  if (view.colorBy === 'bound') {
    if (opts.outOfBound) return '#dc2626'
    if (opts.boundId === CTS_NO_BOUND) return '#94a3b8'
    return clockColorHex(opts.boundId)
  }
  return depthColorHex(opts.depth)
}

// ── Marching-Squares Sink Region Contour Extractor (`sinkDisplay === 'contour'`) ──

function extractContourPathD(
  grid: Float32Array,
  nx: number,
  ny: number,
  x0: number,
  y0: number,
  dx: number,
  dy: number,
  threshold: number,
): string {
  // Segment stitching from marching squares on cell-centered scalar field
  const segs: [number, number, number, number][] = []
  const interp = (a: number, b: number) => {
    const den = b - a
    if (Math.abs(den) < 1e-6) return 0.5
    return Math.max(0.02, Math.min(0.98, (threshold - a) / den))
  }

  for (let gy = 0; gy < ny - 1; gy++) {
    const row0 = gy * nx
    const row1 = (gy + 1) * nx
    for (let gx = 0; gx < nx - 1; gx++) {
      const v00 = grid[row0 + gx]
      const v10 = grid[row0 + gx + 1]
      const v11 = grid[row1 + gx + 1]
      const v01 = grid[row1 + gx]
      const mask =
        (v00 >= threshold ? 1 : 0) |
        (v10 >= threshold ? 2 : 0) |
        (v11 >= threshold ? 4 : 0) |
        (v01 >= threshold ? 8 : 0)
      if (mask === 0 || mask === 15) continue

      const bx = x0 + (gx + 0.5) * dx
      const by = y0 + (gy + 0.5) * dy
      // Edge midpoints: 0=bottom(v00-v10), 1=right(v10-v11), 2=top(v01-v11), 3=left(v00-v01)
      const pt = (edge: number): [number, number] => {
        if (edge === 0) return [bx + interp(v00, v10) * dx, by]
        if (edge === 1) return [bx + dx, by + interp(v10, v11) * dy]
        if (edge === 2) return [bx + interp(v01, v11) * dx, by + dy]
        return [bx, by + interp(v00, v01) * dy]
      }

      const addPair = (eA: number, eB: number) => {
        const a = pt(eA)
        const b = pt(eB)
        segs.push([a[0], a[1], b[0], b[1]])
      }

      switch (mask) {
        case 1: case 14: addPair(3, 0); break
        case 2: case 13: addPair(0, 1); break
        case 3: case 12: addPair(3, 1); break
        case 4: case 11: addPair(1, 2); break
        case 5: {
          const avg = 0.25 * (v00 + v10 + v11 + v01)
          if (avg >= threshold) { addPair(3, 2); addPair(0, 1) }
          else { addPair(3, 0); addPair(1, 2) }
          break
        }
        case 6: case 9: addPair(0, 2); break
        case 7: case 8: addPair(3, 2); break
        case 10: {
          const avg = 0.25 * (v00 + v10 + v11 + v01)
          if (avg >= threshold) { addPair(3, 0); addPair(1, 2) }
          else { addPair(3, 2); addPair(0, 1) }
          break
        }
      }
    }
  }
  if (segs.length === 0) return ''

  // Stitch connected segments into clean closed polylines
  const keyOf = (x: number, y: number) => `${Math.round(x * 10)},${Math.round(y * 10)}`
  const adj = new Map<string, number[]>()
  for (let i = 0; i < segs.length; i++) {
    const k0 = keyOf(segs[i][0], segs[i][1])
    const k1 = keyOf(segs[i][2], segs[i][3])
    const l0 = adj.get(k0); if (l0) l0.push(i); else adj.set(k0, [i])
    const l1 = adj.get(k1); if (l1) l1.push(i); else adj.set(k1, [i])
  }

  const used = new Uint8Array(segs.length)
  const parts: string[] = []

  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue
    used[i] = 1
    const chain: [number, number][] = [[segs[i][0], segs[i][1]], [segs[i][2], segs[i][3]]]
    // Extend forward
    for (let guard = 0; guard < 2048; guard++) {
      const tail = chain[chain.length - 1]
      const list = adj.get(keyOf(tail[0], tail[1]))
      if (!list) break
      let nextIdx = -1
      for (const idx of list) {
        if (!used[idx]) { nextIdx = idx; break }
      }
      if (nextIdx < 0) break
      used[nextIdx] = 1
      const s = segs[nextIdx]
      const kTail = keyOf(tail[0], tail[1])
      if (keyOf(s[0], s[1]) === kTail) chain.push([s[2], s[3]])
      else chain.push([s[0], s[1]])
      if (keyOf(chain[chain.length - 1][0], chain[chain.length - 1][1]) === keyOf(chain[0][0], chain[0][1])) break
    }
    if (chain.length < 3) continue
    // SVG uses y = -CAD_y
    const d = chain.map(([cx, cy], idx) => `${idx === 0 ? 'M' : 'L'}${cx.toFixed(1)},${(-cy).toFixed(1)}`).join(' ')
    parts.push(`${d} Z`)
  }
  return parts.join(' ')
}

/** Build crisp vector outer contour outlines wrapping each sink group (Depth / Clock / Bound / Timing band). */
export function computeCtsSinkContours(
  store: CtsPackStore,
  view: CtsViewState,
  dieBbox: [number, number, number, number],
  subtreeNodeIds: Set<number> | null,
): CtsSinkContourLayer[] {
  if (!view.enabled || !view.showSinks) return []
  const s = store.sinks
  if (s.count === 0) return []

  const [bx0, by0, bx1, by1] = dieBbox
  const spanX = Math.max(1, bx1 - bx0)
  const spanY = Math.max(1, by1 - by0)
  const padX = spanX * 0.04
  const padY = spanY * 0.04
  const x0 = bx0 - padX
  const y0 = by0 - padY
  const w = spanX + padX * 2
  const h = spanY + padY * 2
  const nx = 76
  const ny = Math.max(48, Math.min(96, Math.round(nx * (h / w))))
  const dx = w / nx
  const dy = h / ny

  const { minLat, latSpan, maxAbsSkew, maxSlew } = resolveCtsTimingBounds(store, view.clockId)
  const hasSubtree = Boolean(subtreeNodeIds && subtreeNodeIds.size > 0)

  interface Bucket {
    key: string
    label: string
    color: string
    grid: Float32Array
    count: number
    emphasized: boolean
    dimmed: boolean
  }
  const buckets = new Map<string, Bucket>()

  const getBucket = (key: string, label: string, color: string, emphasized: boolean, dimmed: boolean): Bucket => {
    let b = buckets.get(key)
    if (!b) {
      b = { key, label, color, grid: new Float32Array(nx * ny), count: 0, emphasized, dimmed }
      buckets.set(key, b)
    }
    return b
  }

  for (let i = 0; i < s.count; i++) {
    const cid = s.clockId[i]
    if (view.clockId !== null && cid !== view.clockId) continue
    const flg = s.flags[i]
    if ((flg & CTS_SINK_FLAG_MACRO_CLK) !== 0) continue

    const dep = s.depth[i]
    const bid = s.boundId[i]
    const isOob = (flg & CTS_SINK_FLAG_OUT_OF_BOUND) !== 0
    const arr = s.arrivalPs[i]
    const skw = s.skewPs[i]
    const slw = s.slewPs[i]

    let active = true
    if (view.selectedDepth !== null && dep !== view.selectedDepth) active = false
    if (view.selectedBoundId !== null && bid !== view.selectedBoundId) active = false
    if (hasSubtree && !subtreeNodeIds!.has(s.parentNodeId[i])) active = false
    if (view.latencyRangePs && Number.isFinite(arr) && (arr < view.latencyRangePs[0] || arr > view.latencyRangePs[1])) active = false
    if (view.skewRangePs && Number.isFinite(skw) && (skw < view.skewRangePs[0] || skw > view.skewRangePs[1])) active = false
    if (!active && (view.selectedDepth !== null || view.selectedBoundId !== null || hasSubtree || view.latencyRangePs || view.skewRangePs)) {
      continue
    }

    let key: string
    let label: string
    let color: string
    let emphasized = false
    if (view.colorBy === 'clock') {
      key = `clk-${cid}`
      label = store.index.clocks.find(c => c.id === cid)?.name || `clk${cid}`
      color = clockColorHex(cid)
    } else if (view.colorBy === 'bound') {
      if (isOob) {
        key = 'bound-oob'
        label = 'Bound 이탈'
        color = '#dc2626'
        emphasized = true
      } else if (bid === CTS_NO_BOUND) {
        key = 'bound-none'
        label = '미지정'
        color = '#94a3b8'
      } else {
        key = `bound-${bid}`
        label = store.index.bounds.find(b => b.id === bid)?.name || `Bound ${bid}`
        color = clockColorHex(bid)
      }
    } else if (view.colorBy === 'latency' && Number.isFinite(arr)) {
      const band = Math.max(0, Math.min(4, Math.floor(((arr - minLat) / latSpan) * 5)))
      key = `lat-${band}`
      label = `Latency Q${band + 1}`
      color = rgbToHex(spectrumRgb((band + 0.5) / 5))
    } else if (view.colorBy === 'skew' && Number.isFinite(skw)) {
      const norm = Math.max(-1, Math.min(1, skw / maxAbsSkew))
      const band = Math.max(0, Math.min(4, Math.floor(((norm + 1) * 0.5) * 5)))
      key = `skew-${band}`
      label = `Skew B${band + 1}`
      color = rgbToHex(divergingSkewRgb(((band + 0.5) / 5) * 2 - 1))
      emphasized = band === 0 || band === 4
    } else if (view.colorBy === 'slew' && slw > 0) {
      const band = Math.max(0, Math.min(4, Math.floor((slw / Math.max(1, maxSlew)) * 5)))
      key = `slew-${band}`
      label = `Slew Q${band + 1}`
      color = rgbToHex(spectrumRgb((band + 0.5) / 5))
      emphasized = band === 4
    } else {
      key = `depth-${dep}`
      label = `L${dep}`
      color = depthColorHex(dep)
    }

    const bucket = getBucket(key, label, color, emphasized, false)
    const gx = Math.floor((s.xUm[i] - x0) / dx)
    const gy = Math.floor((s.yUm[i] - y0) / dy)
    if (gx >= 1 && gx < nx - 1 && gy >= 1 && gy < ny - 1) {
      const cIdx = gy * nx + gx
      bucket.grid[cIdx] += 1.0
      bucket.grid[cIdx - 1] += 0.45
      bucket.grid[cIdx + 1] += 0.45
      bucket.grid[cIdx - nx] += 0.45
      bucket.grid[cIdx + nx] += 0.45
      bucket.count++
    }
  }

  const out: CtsSinkContourLayer[] = []
  const tmp = new Float32Array(nx * ny)
  for (const b of buckets.values()) {
    if (b.count < (b.emphasized ? 1 : 3)) continue
    // Single lightweight 3x3 smoothing pass for clean closed contours
    tmp.fill(0)
    for (let gy = 1; gy < ny - 1; gy++) {
      const r = gy * nx
      for (let gx = 1; gx < nx - 1; gx++) {
        const idx = r + gx
        tmp[idx] = (
          b.grid[idx] * 4 +
          (b.grid[idx - 1] + b.grid[idx + 1] + b.grid[idx - nx] + b.grid[idx + nx]) * 2 +
          (b.grid[idx - nx - 1] + b.grid[idx - nx + 1] + b.grid[idx + nx - 1] + b.grid[idx + nx + 1])
        ) / 16
      }
    }
    const pathD = extractContourPathD(tmp, nx, ny, x0, y0, dx, dy, b.emphasized ? 0.22 : 0.36)
    if (pathD) {
      out.push({
        key: b.key,
        label: b.label,
        color: b.color,
        pathD,
        sinkCount: b.count,
        emphasized: b.emphasized,
        dimmed: b.dimmed,
      })
    }
  }
  // Draw emphasized layers (e.g. OOB / extreme skew) last so they stay crisp on top
  out.sort((a, b) => Number(a.emphasized) - Number(b.emphasized))
  return out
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

// Crisp rectangular cell outline shader (zero round dots / triangles / hexagons / rings)
// a_rect: cx_um, cy_um, w_css_px, h_css_px
// a_rgba: r, g, b, stroke_alpha
// a_style: border_css_px, fill_alpha (<0 => crisp white interior for optional clock cells), unused, unused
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
    // Crisp white interior for optional clock buffer/ICG cells so outline reads cleanly
    o_color = vec4(1.0, 1.0, 1.0, min(0.92, v_rgba.a));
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

    const { minLat, latSpan, maxAbsSkew, maxSlew } = resolveCtsTimingBounds(store, view.clockId)
    const depthRgb = Array.from({ length: 16 }, (_, i) => hexToRgb(depthColorHex(i)))
    const metalRgb = store.index.metal_layers.map((m, i) => hexToRgb(metalColorHex(m, i)))
    const clkRgb = Array.from({ length: 16 }, (_, i) => hexToRgb(clockColorHex(i)))

    const padX = vbW * 0.05
    const padY = vbH * 0.05
    const visX0 = vbX - padX
    const visX1 = vbX + vbW + padX
    const visY0 = -(vbY + vbH) - padY
    const visY1 = -vbY + padY
    const hasSubtree = Boolean(subtreeNodeIds && subtreeNodeIds.size > 0)
    const sinkDisplay = view.sinkDisplay || 'contour'

    // ── 1. Optional Clock Routing wires (OFF by default) ─────────────────────
    const r = store.routes
    const maxWires = (view.showTrunkRoutes || view.showLeafRoutes) ? r.count : 0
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
          rgb = [0.92, 0.22, 0.60]
        } else if (view.routeColorBy === 'metal') {
          rgb = metalRgb[r.layerIdx[i]] || [0.2, 0.5, 0.85]
        } else if (view.routeColorBy === 'clock') {
          rgb = clkRgb[cid % clkRgb.length]
        } else if (view.routeColorBy === 'trunk_leaf') {
          rgb = isTrunk ? [0.11, 0.35, 0.88] : [0.05, 0.62, 0.55]
        } else {
          rgb = depthRgb[Math.min(dep, depthRgb.length - 1)]
        }

        let alpha = isTrunk ? 0.68 : 0.30
        let wpx = isTrunk ? (isNdr ? 2.2 : 1.55) * zoomBoost : 0.85 * zoomBoost
        if (!depthMatch || hasSubtree) {
          alpha *= hasSubtree ? 0.18 : 0.12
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
    const drawSinkOutlines = view.showSinks && sinkDisplay === 'cell_outline'
    const maxBoxes = (drawSinkOutlines ? s.count : 0) + (view.showClockCells ? nd.count + 4 : 4)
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

    if (drawSinkOutlines) {
      // Scale physical FF cell rectangle (~3.2 x 1.8 um) smoothly with zoom, compact crisp minimum
      const pxPerUm = width / Math.max(1, vbW)
      const baseW = Math.min(26, Math.max(3.8, 3.2 * pxPerUm))
      const baseH = Math.min(16, Math.max(2.6, 1.8 * pxPerUm))
      const baseBorder = Math.min(1.6, Math.max(1.0, 0.95 + (zoom - 1) * 0.08))

      for (let i = 0; i < s.count; i++) {
        const cid = s.clockId[i]
        if (view.clockId !== null && cid !== view.clockId) continue
        const x = s.xUm[i], y = s.yUm[i]
        if (x < visX0 || x > visX1 || y < visY0 || y > visY1) continue
        const flg = s.flags[i]
        // Hard Macro CLK sinks are highlighted directly on the macro's own outline in FloorplanCanvas
        if ((flg & CTS_SINK_FLAG_MACRO_CLK) !== 0) continue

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
          if (isOob) rgb = [0.86, 0.15, 0.15]
          else if (bid === CTS_NO_BOUND) rgb = [0.58, 0.64, 0.72]
          else rgb = clkRgb[bid % clkRgb.length]
        } else {
          rgb = depthRgb[Math.min(dep, depthRgb.length - 1)]
        }

        const isEmph = active && (
          (isOob && view.colorBy === 'bound') ||
          ((flg & CTS_SINK_FLAG_SKEW_OUTLIER) !== 0 && view.colorBy === 'skew') ||
          ((flg & CTS_SINK_FLAG_SLEW_VIOL) !== 0 && view.colorBy === 'slew')
        )
        const wPx = isEmph ? baseW * 1.18 : baseW
        const hPx = isEmph ? baseH * 1.18 : baseH
        const borderPx = isEmph ? Math.max(1.6, baseBorder * 1.35) : baseBorder
        const strokeAlpha = active ? (isEmph ? 0.98 : 0.88) : 0.10
        const fillAlpha = active ? (isEmph ? 0.16 : 0.08) : 0.0

        pushBox(x, y, wPx, hPx, rgb[0], rgb[1], rgb[2], strokeAlpha, borderPx, fillAlpha)
      }
    }

    if (view.showClockCells) {
      const pxPerUm = width / Math.max(1, vbW)
      const cW = Math.min(24, Math.max(7.0, 4.6 * pxPerUm))
      const cH = Math.min(16, Math.max(5.0, 3.0 * pxPerUm))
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

        const isRoot = role === CTS_ROLE_ROOT
        const isFocus = nid === view.selectedNodeId || nid === hoveredNodeId
        const wPx = isRoot ? cW * 1.35 : cW
        const hPx = isRoot ? cH * 1.35 : cH
        const alpha = active || isFocus ? 0.95 : 0.16
        pushBox(x, y, wPx, hPx, rgb[0], rgb[1], rgb[2], alpha, isRoot ? 2.0 : 1.5, -1.0)
        if (isFocus) {
          pushBox(x, y, wPx + 5, hPx + 5, 0.06, 0.09, 0.16, 0.98, 1.8, 0.0)
        }
      }
    } else if (view.selectedNodeId !== null || hoveredNodeId !== null) {
      // Even when Clock Cells layer is OFF, highlight a node hovered/selected from the Schematic Dock
      for (let i = 0; i < nd.count; i++) {
        const nid = nd.nodeId[i]
        if (nid !== view.selectedNodeId && nid !== hoveredNodeId) continue
        const x = nd.xUm[i], y = nd.yUm[i]
        if (x < visX0 || x > visX1 || y < visY0 || y > visY1) continue
        pushBox(x, y, 12, 9, 0.06, 0.09, 0.16, 0.98, 2.0, -1.0)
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
        ctx.fillStyle = `rgba(255,255,255,${Math.min(0.92, aC)})`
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
