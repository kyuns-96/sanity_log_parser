/**
 * High-performance WebGL2 Instanced Data-Route & ECO-Diff Overlay Renderer (with Canvas2D fallback).
 *
 * Key performance design for 200K-500K segments at 60-120fps (1920x1080 & 5120x2160):
 *  - Zero-copy swapchain presentation (`preserveDrawingBuffer: false`, `antialias: false`,
 *    `depth: false`, `stencil: false`, `premultipliedAlpha: true`, `powerPreference: 'high-performance'`).
 *  - On VBO upload, segments & vias are counting-sorted into spatially coherent `(diffGroup, layer, 4x4 tile)`
 *    buckets with exact tight world AABBs and uploaded once with `gl.STATIC_DRAW`.
 *  - Pan/zoom frames cull hidden layers, disabled diff-context, and off-screen tiles on CPU, coalesce
 *    adjacent visible buckets, and issue a single `multiDrawArraysInstancedBaseInstanceWEBGL` call
 *    (with automatic universal WebGL2 fallback) — zero buffer re-upload and high GPU L2 tile-cache locality.
 *  - Division-free vertex shader projection and premultiplied-alpha fragment shaders with analytical AA.
 */

import { metalColorHex } from './ctsPack'
import { clearGlOr2dCanvas, hexToRgbTuple, linkProgram, loseGlContextSafely } from './glUtils'
import {
  NET_ROUTE_TAG_NORMAL,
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
  /** True during active wheel zoom / pan drag so GPU can shed sub-pixel overdraw until settle. */
  interactive?: boolean
}

const MAX_METAL_SLOTS = 24
const TILE_GRID = 8
const LOCAL_TILE_COUNT = TILE_GRID * TILE_GRID
const SPAN_TILE = LOCAL_TILE_COUNT
const WIRE_TILE_STRIDE = LOCAL_TILE_COUNT + 1
const MAX_MULTI_DRAW_RUNS = 4096

const DIFF_COLORS_DARK = new Float32Array([
  0.58, 0.64, 0.72, // 0: context slate
  0.20, 0.83, 0.60, // 1: added emerald
  0.97, 0.44, 0.44, // 2: removed rose
  0.13, 0.83, 0.93, // 3: modified new cyan
  0.98, 0.57, 0.24, // 4: modified old orange
])

const DIFF_COLORS_LIGHT = new Float32Array([
  0.45, 0.52, 0.62, // 0: context slate
  0.06, 0.68, 0.46, // 1: added emerald
  0.88, 0.20, 0.25, // 2: removed rose
  0.02, 0.58, 0.80, // 3: modified new cyan
  0.92, 0.42, 0.08, // 4: modified old orange
])

interface WebGLMultiDrawInstancedBaseVertexBaseInstance {
  multiDrawArraysInstancedBaseInstanceWEBGL(
    mode: GLenum,
    firstsList: Int32Array,
    firstsOffset: GLuint,
    countsList: Int32Array,
    countsOffset: GLuint,
    instanceCountsList: Int32Array,
    instanceCountsOffset: GLuint,
    baseInstancesList: Uint32Array,
    baseInstancesOffset: GLuint,
    drawcount: GLsizei,
  ): void
}

interface DrawBucket {
  offset: number
  count: number
  layerMask: number
  isContext: boolean
  minX: number
  minY: number
  maxX: number
  maxY: number
}

const ROUTE_WIRE_VS = `#version 300 es
precision highp float;

// Interleaved 6 floats per instance: [x0, y0, x1, y1, width_um, packed_layer_and_tag]
layout(location = 0) in vec4 a_seg;
layout(location = 1) in vec2 a_meta;

uniform vec2 u_vbOrigin;      // vbX, vbY (SVG y = -CAD y)
uniform vec2 u_camScale;      // fbW / vbW, fbH / vbH
uniform vec2 u_viewportPx;    // fbW, fbH
uniform vec2 u_invViewport2;  // 2.0 / fbW, 2.0 / fbH
uniform float u_dpr;
uniform int u_layerMask;
uniform float u_opacity;
uniform int u_colorMode;      // 0 = metal, 1 = diff
uniform int u_showDiffContext;
uniform float u_minWirePx;
uniform float u_minSegLenPx;
uniform vec3 u_metalColors[24];
uniform vec3 u_diffColors[5]; // 0=context, 1=added, 2=removed, 3=mod_new, 4=mod_old

out vec4 v_rgba;
out vec2 v_localPx;
out vec2 v_sizePx;

void main() {
  int packed = int(a_meta.y + 0.5);
  int layerIdx = packed & 255;
  int tag = (packed >> 8) & 255;

  // GPU-side metal layer mask guard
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
    (a_seg.x - u_vbOrigin.x) * u_camScale.x,
    (-a_seg.y - u_vbOrigin.y) * u_camScale.y
  );
  vec2 p1 = vec2(
    (a_seg.z - u_vbOrigin.x) * u_camScale.x,
    (-a_seg.w - u_vbOrigin.y) * u_camScale.y
  );

  float physPx = a_meta.x * u_camScale.x;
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
  // Exact physical half-width endcaps when zoomed in (zero L-notch at 90 deg corners),
  // tight cap when zoomed out to cut dense overdraw.
  float maxSynthExt = physPx < u_dpr ? (0.75 * u_dpr) : (1.6 * u_dpr);
  float endExt = max(physPx * 0.5, min(halfW, maxSynthExt));

  // Frustum rejection padded by actual wire half-width so wide upper-metal wires near edges never pop out
  float cullPad = max(4.0, halfW + 2.0);
  if (max(p0.x, p1.x) < -cullPad || min(p0.x, p1.x) > u_viewportPx.x + cullPad ||
      max(p0.y, p1.y) < -cullPad || min(p0.y, p1.y) > u_viewportPx.y + cullPad) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_localPx = vec2(0.0);
    v_sizePx = vec2(0.0);
    return;
  }

  vec2 dir = p1 - p0;
  float lenSq = dot(dir, dir);
  if (u_minSegLenPx > 0.0 && lenSq < u_minSegLenPx * u_minSegLenPx && physPx < 0.75 * u_dpr && (u_colorMode == 0 || tag == 0)) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_rgba = vec4(0.0);
    v_localPx = vec2(0.0);
    v_sizePx = vec2(0.0);
    return;
  }
  float len = sqrt(lenSq);
  vec2 fwd = len > 1e-4 ? dir / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-fwd.y, fwd.x);

  float along = float(gl_VertexID & 1);
  float side = float((gl_VertexID >> 1) & 1) * 2.0 - 1.0;
  vec2 ext = fwd * (along * 2.0 - 1.0) * endExt;
  vec2 pos = mix(p0, p1, along) + ext + nrm * (side * halfW);
  vec2 ndc = vec2(pos.x * u_invViewport2.x - 1.0, 1.0 - pos.y * u_invViewport2.y);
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
  float wPx = v_sizePx.y;
  // Thin zoomed-out lines: crisp readable premultiplied stroke without solid clutter
  if (wPx <= 3.2 * u_dpr) {
    float a = v_rgba.a * 0.78;
    o_color = vec4(v_rgba.rgb * a, a);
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
  float a = mix(fillAlpha, edgeAlpha, borderMask);
  o_color = vec4(v_rgba.rgb * a, a);
}
`

const ROUTE_VIA_VS = `#version 300 es
precision highp float;

// Interleaved 4 floats per instance: [x, y, from_layer, to_layer | (tag << 8)]
layout(location = 0) in vec4 a_via;

uniform vec2 u_vbOrigin;
uniform vec2 u_camScale;
uniform vec2 u_viewportPx;
uniform vec2 u_invViewport2;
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

  float viaUm = max(u_layerWidthsUm[flSlot], u_layerWidthsUm[tlSlot]);
  // Scale physically with the connected wire width with NO artificial 24px ceiling
  float sz = max(2.6 * u_dpr, viaUm * 1.05 * u_camScale.x);
  float cullPad = max(6.0, sz * 0.6);

  vec2 c = vec2(
    (a_via.x - u_vbOrigin.x) * u_camScale.x,
    (-a_via.y - u_vbOrigin.y) * u_camScale.y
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
  vec2 ndc = vec2(pos.x * u_invViewport2.x - 1.0, 1.0 - pos.y * u_invViewport2.y);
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
  float edgePx = min(min(v_uv.x, 1.0 - v_uv.x), min(v_uv.y, 1.0 - v_uv.y)) * v_szPx;
  if (v_szPx < 7.0 * u_dpr) {
    if (edgePx < max(0.9 * u_dpr, v_szPx * 0.24)) {
      o_color = vec4(v_rgba.rgb * v_rgba.a, v_rgba.a);
    } else {
      float a = v_rgba.a * 0.78;
      o_color = vec4(a, a, a, a);
    }
    return;
  }
  // Authentic EDA via enclosure frame + crisp X-cross cut with translucent interior
  float borderPx = clamp(v_szPx * 0.14, 1.35 * u_dpr, 3.5 * u_dpr);
  if (edgePx <= borderPx) {
    o_color = vec4(v_rgba.rgb * v_rgba.a, v_rgba.a);
    return;
  }
  float d1 = abs(v_uv.x - v_uv.y) * v_szPx * 0.70710678;
  float d2 = abs(v_uv.x + v_uv.y - 1.0) * v_szPx * 0.70710678;
  float crossPx = clamp(v_szPx * 0.06, 0.85 * u_dpr, 2.2 * u_dpr);
  if (min(d1, d2) <= crossPx) {
    vec3 c = mix(v_rgba.rgb, vec3(1.0), 0.35);
    float a = min(1.0, v_rgba.a * 0.96);
    o_color = vec4(c * a, a);
    return;
  }
  vec3 fillC = mix(v_rgba.rgb, vec3(1.0), 0.55);
  float fillA = v_rgba.a * 0.28;
  o_color = vec4(fillC * fillA, fillA);
}
`

function parseFlatBuckets(flat: number[]): DrawBucket[] {
  const n = Math.floor(flat.length / 8)
  const out = new Array<DrawBucket>(n)
  for (let i = 0; i < n; i++) {
    const o = i * 8
    out[i] = {
      offset: flat[o],
      count: flat[o + 1],
      layerMask: flat[o + 2],
      isContext: flat[o + 3] !== 0,
      minX: flat[o + 4],
      minY: flat[o + 5],
      maxX: flat[o + 6],
      maxY: flat[o + 7],
    }
  }
  return out
}

/**
 * Counting-sort segments into spatially coherent `(diffGroup, layerSlot, 8x8 tile + span bucket)`
 * buckets with exact tight AABBs so pan/zoom/layer toggles cull off-layer & off-screen work on CPU
 * without long spanning wires polluting local tile AABBs.
 */
function buildSortedSegmentBuffer(
  src: Float32Array,
  count: number,
  isDiffMode: boolean,
): { sorted: Float32Array; buckets: DrawBucket[]; maxWidthUm: number } {
  if (count <= 0) {
    return { sorted: new Float32Array(0), buckets: [], maxWidthUm: 0 }
  }
  let gMinX = Infinity
  let gMinY = Infinity
  let gMaxX = -Infinity
  let gMaxY = -Infinity
  let maxWidthUm = 0
  for (let i = 0; i < count; i++) {
    const b = i * 6
    const x0 = src[b]
    const y0 = src[b + 1]
    const x1 = src[b + 2]
    const y1 = src[b + 3]
    const w = src[b + 4]
    if (w > maxWidthUm) maxWidthUm = w
    const lx0 = x0 < x1 ? x0 : x1
    const lx1 = x0 > x1 ? x0 : x1
    const ly0 = y0 < y1 ? y0 : y1
    const ly1 = y0 > y1 ? y0 : y1
    if (lx0 < gMinX) gMinX = lx0
    if (ly0 < gMinY) gMinY = ly0
    if (lx1 > gMaxX) gMaxX = lx1
    if (ly1 > gMaxY) gMaxY = ly1
  }

  const spanX = Math.max(1e-4, gMaxX - gMinX)
  const spanY = Math.max(1e-4, gMaxY - gMinY)
  const invSpanX = TILE_GRID / spanX
  const invSpanY = TILE_GRID / spanY
  const longThreshX = spanX * (1.5 / TILE_GRID)
  const longThreshY = spanY * (1.5 / TILE_GRID)
  const diffGroups = isDiffMode ? 2 : 1
  const totalBuckets = diffGroups * MAX_METAL_SLOTS * WIRE_TILE_STRIDE

  const counts = new Int32Array(totalBuckets)
  const bMinX = new Float32Array(totalBuckets).fill(Infinity)
  const bMinY = new Float32Array(totalBuckets).fill(Infinity)
  const bMaxX = new Float32Array(totalBuckets).fill(-Infinity)
  const bMaxY = new Float32Array(totalBuckets).fill(-Infinity)
  const assign = new Uint16Array(count)

  for (let i = 0; i < count; i++) {
    const b = i * 6
    const x0 = src[b]
    const y0 = src[b + 1]
    const x1 = src[b + 2]
    const y1 = src[b + 3]
    const packed = Math.round(src[b + 5])
    const slot = Math.min(MAX_METAL_SLOTS - 1, Math.max(0, packed & 0xff))
    const tag = (packed >> 8) & 0xff
    const dg = isDiffMode ? (tag === 0 ? 0 : 1) : 0
    const lx0 = x0 < x1 ? x0 : x1
    const lx1 = x0 > x1 ? x0 : x1
    const ly0 = y0 < y1 ? y0 : y1
    const ly1 = y0 > y1 ? y0 : y1
    let tile: number
    if ((lx1 - lx0) > longThreshX || (ly1 - ly0) > longThreshY) {
      tile = SPAN_TILE
    } else {
      const mx = (x0 + x1) * 0.5
      const my = (y0 + y1) * 0.5
      const tx = Math.min(TILE_GRID - 1, Math.max(0, Math.floor((mx - gMinX) * invSpanX)))
      const ty = Math.min(TILE_GRID - 1, Math.max(0, Math.floor((my - gMinY) * invSpanY)))
      tile = ty * TILE_GRID + tx
    }
    const bid = (dg * MAX_METAL_SLOTS + slot) * WIRE_TILE_STRIDE + tile
    assign[i] = bid
    counts[bid]++

    if (lx0 < bMinX[bid]) bMinX[bid] = lx0
    if (ly0 < bMinY[bid]) bMinY[bid] = ly0
    if (lx1 > bMaxX[bid]) bMaxX[bid] = lx1
    if (ly1 > bMaxY[bid]) bMaxY[bid] = ly1
  }

  const offsets = new Int32Array(totalBuckets)
  const buckets: DrawBucket[] = []
  let cur = 0
  for (let bid = 0; bid < totalBuckets; bid++) {
    const c = counts[bid]
    offsets[bid] = cur
    if (c > 0) {
      const layerGroup = Math.floor(bid / WIRE_TILE_STRIDE)
      const dg = Math.floor(layerGroup / MAX_METAL_SLOTS)
      const slot = layerGroup % MAX_METAL_SLOTS
      buckets.push({
        offset: cur,
        count: c,
        layerMask: 1 << slot,
        isContext: isDiffMode && dg === 0,
        minX: bMinX[bid],
        minY: bMinY[bid],
        maxX: bMaxX[bid],
        maxY: bMaxY[bid],
      })
      cur += c
    }
  }

  const writeCursor = new Int32Array(offsets)
  const sorted = new Float32Array(count * 6)
  for (let i = 0; i < count; i++) {
    const bid = assign[i]
    const dst = writeCursor[bid]++ * 6
    const s = i * 6
    sorted[dst] = src[s]
    sorted[dst + 1] = src[s + 1]
    sorted[dst + 2] = src[s + 2]
    sorted[dst + 3] = src[s + 3]
    sorted[dst + 4] = src[s + 4]
    sorted[dst + 5] = src[s + 5]
  }
  return { sorted, buckets, maxWidthUm }
}

function buildSortedViaBuffer(
  src: Float32Array,
  count: number,
  isDiffMode: boolean,
): { sorted: Float32Array; buckets: DrawBucket[] } {
  if (count <= 0) {
    return { sorted: new Float32Array(0), buckets: [] }
  }
  let gMinX = Infinity
  let gMinY = Infinity
  let gMaxX = -Infinity
  let gMaxY = -Infinity
  for (let i = 0; i < count; i++) {
    const b = i * 4
    const x = src[b]
    const y = src[b + 1]
    if (x < gMinX) gMinX = x
    if (y < gMinY) gMinY = y
    if (x > gMaxX) gMaxX = x
    if (y > gMaxY) gMaxY = y
  }

  const spanX = Math.max(1e-4, gMaxX - gMinX)
  const spanY = Math.max(1e-4, gMaxY - gMinY)
  const invSpanX = TILE_GRID / spanX
  const invSpanY = TILE_GRID / spanY
  const diffGroups = isDiffMode ? 2 : 1
  const totalBuckets = diffGroups * MAX_METAL_SLOTS * LOCAL_TILE_COUNT

  const counts = new Int32Array(totalBuckets)
  const bLayerMask = new Int32Array(totalBuckets)
  const bMinX = new Float32Array(totalBuckets).fill(Infinity)
  const bMinY = new Float32Array(totalBuckets).fill(Infinity)
  const bMaxX = new Float32Array(totalBuckets).fill(-Infinity)
  const bMaxY = new Float32Array(totalBuckets).fill(-Infinity)
  const assign = new Uint16Array(count)

  for (let i = 0; i < count; i++) {
    const b = i * 4
    const x = src[b]
    const y = src[b + 1]
    const fl = Math.min(MAX_METAL_SLOTS - 1, Math.max(0, Math.round(src[b + 2]) & 0xff))
    const packed = Math.round(src[b + 3])
    const tl = Math.min(MAX_METAL_SLOTS - 1, Math.max(0, packed & 0xff))
    const tag = (packed >> 8) & 0xff
    const dg = isDiffMode ? (tag === 0 ? 0 : 1) : 0
    const primarySlot = fl > tl ? fl : tl
    const tx = Math.min(TILE_GRID - 1, Math.max(0, Math.floor((x - gMinX) * invSpanX)))
    const ty = Math.min(TILE_GRID - 1, Math.max(0, Math.floor((y - gMinY) * invSpanY)))
    const bid = (dg * MAX_METAL_SLOTS + primarySlot) * LOCAL_TILE_COUNT + ty * TILE_GRID + tx
    assign[i] = bid
    counts[bid]++
    bLayerMask[bid] |= (1 << fl) | (1 << tl)
    if (x < bMinX[bid]) bMinX[bid] = x
    if (y < bMinY[bid]) bMinY[bid] = y
    if (x > bMaxX[bid]) bMaxX[bid] = x
    if (y > bMaxY[bid]) bMaxY[bid] = y
  }

  const offsets = new Int32Array(totalBuckets)
  const buckets: DrawBucket[] = []
  let cur = 0
  for (let bid = 0; bid < totalBuckets; bid++) {
    const c = counts[bid]
    offsets[bid] = cur
    if (c > 0) {
      const layerGroup = Math.floor(bid / LOCAL_TILE_COUNT)
      const dg = Math.floor(layerGroup / MAX_METAL_SLOTS)
      buckets.push({
        offset: cur,
        count: c,
        layerMask: bLayerMask[bid],
        isContext: isDiffMode && dg === 0,
        minX: bMinX[bid],
        minY: bMinY[bid],
        maxX: bMaxX[bid],
        maxY: bMaxY[bid],
      })
      cur += c
    }
  }

  const writeCursor = new Int32Array(offsets)
  const sorted = new Float32Array(count * 4)
  for (let i = 0; i < count; i++) {
    const bid = assign[i]
    const dst = writeCursor[bid]++ * 4
    const s = i * 4
    sorted[dst] = src[s]
    sorted[dst + 1] = src[s + 1]
    sorted[dst + 2] = src[s + 2]
    sorted[dst + 3] = src[s + 3]
  }
  return { sorted, buckets }
}

interface NetRouteGlState {
  gl: WebGL2RenderingContext
  multiDrawInstancedExt: WebGLMultiDrawInstancedBaseVertexBaseInstance | null
  wireProg: WebGLProgram
  viaProg: WebGLProgram
  wireVao: WebGLVertexArrayObject
  wireBuf: WebGLBuffer
  viaVao: WebGLVertexArrayObject
  viaBuf: WebGLBuffer
  // Cached uniform locations
  wLoc: {
    vbOrigin: WebGLUniformLocation | null
    camScale: WebGLUniformLocation | null
    viewportPx: WebGLUniformLocation | null
    invViewport2: WebGLUniformLocation | null
    dpr: WebGLUniformLocation | null
    layerMask: WebGLUniformLocation | null
    opacity: WebGLUniformLocation | null
    colorMode: WebGLUniformLocation | null
    showDiffContext: WebGLUniformLocation | null
    minWirePx: WebGLUniformLocation | null
    minSegLenPx: WebGLUniformLocation | null
    metalColors: WebGLUniformLocation | null
    diffColors: WebGLUniformLocation | null
  }
  vLoc: {
    vbOrigin: WebGLUniformLocation | null
    camScale: WebGLUniformLocation | null
    viewportPx: WebGLUniformLocation | null
    invViewport2: WebGLUniformLocation | null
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
  private wireBuckets: DrawBucket[] = []
  private viaBuckets: DrawBucket[] = []
  private maxWireWidthUm = 0.2
  private maxViaWidthUm = 0.2
  private metalColorVec = new Float32Array(MAX_METAL_SLOTS * 3)
  private metalWidthVec = new Float32Array(MAX_METAL_SLOTS).fill(0.08)
  private metalPaletteKey = ''
  private wireStaticDirty = true
  private viaStaticDirty = true
  private lastDarkMode: boolean | null = null
  private lastRunInstances = 0
  private maxViewportW = 8192
  private maxViewportH = 8192
  // Reusable multi-draw scratch arrays (zero per-frame heap allocation)
  private mdFirsts = new Int32Array(MAX_MULTI_DRAW_RUNS)
  private mdCounts = new Int32Array(MAX_MULTI_DRAW_RUNS).fill(4)
  private mdInstCounts = new Int32Array(MAX_MULTI_DRAW_RUNS)
  private mdBaseInsts = new Uint32Array(MAX_MULTI_DRAW_RUNS)
  private lastRenderData: NetRouteRenderBuffer | null = null
  private lastRenderParams: NetRouteRenderParams | null = null
  public lastDrawMs = 0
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
      const multiDrawInstancedExt = gl.getExtension(
        'WEBGL_multi_draw_instanced_base_vertex_base_instance',
      ) as WebGLMultiDrawInstancedBaseVertexBaseInstance | null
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
        multiDrawInstancedExt,
        wireProg,
        viaProg,
        wireVao,
        wireBuf,
        viaVao,
        viaBuf,
        wLoc: {
          vbOrigin: gl.getUniformLocation(wireProg, 'u_vbOrigin'),
          camScale: gl.getUniformLocation(wireProg, 'u_camScale'),
          viewportPx: gl.getUniformLocation(wireProg, 'u_viewportPx'),
          invViewport2: gl.getUniformLocation(wireProg, 'u_invViewport2'),
          dpr: gl.getUniformLocation(wireProg, 'u_dpr'),
          layerMask: gl.getUniformLocation(wireProg, 'u_layerMask'),
          opacity: gl.getUniformLocation(wireProg, 'u_opacity'),
          colorMode: gl.getUniformLocation(wireProg, 'u_colorMode'),
          showDiffContext: gl.getUniformLocation(wireProg, 'u_showDiffContext'),
          minWirePx: gl.getUniformLocation(wireProg, 'u_minWirePx'),
          minSegLenPx: gl.getUniformLocation(wireProg, 'u_minSegLenPx'),
          metalColors: gl.getUniformLocation(wireProg, 'u_metalColors[0]'),
          diffColors: gl.getUniformLocation(wireProg, 'u_diffColors[0]'),
        },
        vLoc: {
          vbOrigin: gl.getUniformLocation(viaProg, 'u_vbOrigin'),
          camScale: gl.getUniformLocation(viaProg, 'u_camScale'),
          viewportPx: gl.getUniformLocation(viaProg, 'u_viewportPx'),
          invViewport2: gl.getUniformLocation(viaProg, 'u_invViewport2'),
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
      this.use2d = !hadWebGlBinding
      if (hadWebGlBinding) this.contextLost = true
    }
  }

  public isWebGl2(): boolean {
    return this.glState !== null && !this.use2d && !this.contextLost
  }

  public clear(): void {
    this.lastRenderData = null
    if (this.contextLost || (this.glState && this.glState.gl.isContextLost())) {
      this.contextLost = true
      return
    }
    clearGlOr2dCanvas(this.canvas, this.glState?.gl)
  }

  public redrawLast(): void {
    if (this.lastRenderParams) {
      this.render(this.lastRenderData, this.lastRenderParams.interactive
        ? { ...this.lastRenderParams, interactive: false }
        : this.lastRenderParams)
    }
  }

  /** Re-render last frame at full quality after active zoom/pan settles (no React re-render). */
  public redrawSettled(): void {
    if (this.lastRenderParams && this.lastRenderParams.interactive) {
      this.render(this.lastRenderData, { ...this.lastRenderParams, interactive: false })
    }
  }

  /** Direct GPU-only camera redraw bypassing React during active wheel-zoom / pan motion. */
  public redrawWithCamera(vbX: number, vbY: number, vbW: number, vbH: number, interactive?: boolean): void {
    if (this.lastRenderParams) {
      this.render(this.lastRenderData, {
        ...this.lastRenderParams,
        vbX,
        vbY,
        vbW,
        vbH,
        ...(interactive !== undefined ? { interactive } : {}),
      })
    }
  }

  private ensureMetalPalette(layers: string[], darkMode = false): void {
    const key = `${darkMode ? 'D' : 'L'}:${layers.join('|')}`
    if (key === this.metalPaletteKey) return
    this.metalPaletteKey = key
    this.wireStaticDirty = true
    this.viaStaticDirty = true
    for (let i = 0; i < MAX_METAL_SLOTS; i++) {
      const name = layers[i] || `M${i + 1}`
      const [r, g, b] = hexToRgbTuple(metalColorHex(name, i, darkMode))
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
    let maxViaW = 0.08
    for (let i = 0; i < MAX_METAL_SLOTS; i++) {
      const w = widths && i < widths.length ? widths[i] : 0
      const resolved = w > 0 ? w : (inferredMinW[i] > 0 ? inferredMinW[i] : 0.08)
      this.metalWidthVec[i] = resolved
      if (resolved > maxViaW) maxViaW = resolved
    }
    this.maxViaWidthUm = maxViaW
    this.viaStaticDirty = true

    if (!this.glState) {
      this.wireBuckets = []
      this.viaBuckets = []
      return
    }
    const { gl, wireBuf, viaBuf } = this.glState
    const isDiffMode = data.meta.mode === 'diff'

    const hasServerBuckets =
      data.prebucketed
      && Array.isArray(data.meta.wire_buckets_flat)
      && Array.isArray(data.meta.via_buckets_flat)
      && (data.segCount === 0 || data.meta.wire_buckets_flat.length >= 8)
      && (data.viaCount === 0 || data.meta.via_buckets_flat.length >= 8)

    if (hasServerBuckets) {
      // Zero-copy upload: Rust already counting-sorted segments & vias into 8x8+span buckets
      this.wireBuckets = parseFlatBuckets(data.meta.wire_buckets_flat!)
      this.viaBuckets = parseFlatBuckets(data.meta.via_buckets_flat!)
      this.maxWireWidthUm = Math.max(0.1, data.meta.max_wire_width_um ?? 0.2)
      gl.bindBuffer(gl.ARRAY_BUFFER, wireBuf)
      gl.bufferData(gl.ARRAY_BUFFER, data.segFloats, gl.STATIC_DRAW)
      gl.bindBuffer(gl.ARRAY_BUFFER, viaBuf)
      gl.bufferData(gl.ARRAY_BUFFER, data.viaFloats, gl.STATIC_DRAW)
    } else {
      const segBuilt = buildSortedSegmentBuffer(data.segFloats, data.segCount, isDiffMode)
      this.wireBuckets = segBuilt.buckets
      this.maxWireWidthUm = Math.max(0.1, segBuilt.maxWidthUm)
      gl.bindBuffer(gl.ARRAY_BUFFER, wireBuf)
      gl.bufferData(gl.ARRAY_BUFFER, segBuilt.sorted, gl.STATIC_DRAW)

      const viaBuilt = buildSortedViaBuffer(data.viaFloats, data.viaCount, isDiffMode)
      this.viaBuckets = viaBuilt.buckets
      gl.bindBuffer(gl.ARRAY_BUFFER, viaBuf)
      gl.bufferData(gl.ARRAY_BUFFER, viaBuilt.sorted, gl.STATIC_DRAW)
    }
  }

  private collectVisibleRuns(
    buckets: DrawBucket[],
    layerMask: number,
    skipContext: boolean,
    viewX0: number,
    viewY0: number,
    viewX1: number,
    viewY1: number,
  ): number {
    let runCount = 0
    let totalInst = 0
    let curStart = -1
    let curLen = 0
    const firsts = this.mdFirsts
    const instCounts = this.mdInstCounts
    const baseInsts = this.mdBaseInsts
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i]
      if ((b.layerMask & layerMask) === 0) continue
      if (skipContext && b.isContext) continue
      if (b.maxX < viewX0 || b.minX > viewX1 || b.maxY < viewY0 || b.minY > viewY1) continue
      if (curStart >= 0 && curStart + curLen === b.offset) {
        curLen += b.count
      } else {
        if (curStart >= 0) {
          firsts[runCount] = 0
          instCounts[runCount] = curLen
          baseInsts[runCount] = curStart
          totalInst += curLen
          runCount++
          if (runCount >= MAX_MULTI_DRAW_RUNS - 1) break
        }
        curStart = b.offset
        curLen = b.count
      }
    }
    if (curStart >= 0 && runCount < MAX_MULTI_DRAW_RUNS) {
      firsts[runCount] = 0
      instCounts[runCount] = curLen
      baseInsts[runCount] = curStart
      totalInst += curLen
      runCount++
    }
    this.lastRunInstances = totalInst
    return runCount
  }

  public render(data: NetRouteRenderBuffer | null, params: NetRouteRenderParams): void {
    this.lastRenderData = data
    this.lastRenderParams = params
    if (this.contextLost || (this.glState && this.glState.gl.isContextLost())) {
      this.contextLost = true
      return
    }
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
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    const darkFlag = Boolean(params.darkMode)
    if (this.lastDarkMode !== darkFlag) {
      this.lastDarkMode = darkFlag
      this.wireStaticDirty = true
      this.viaStaticDirty = true
    }
    const diffColors = darkFlag ? DIFF_COLORS_DARK : DIFF_COLORS_LIGHT
    const colorModeInt = params.colorMode === 'diff' ? 1 : 0
    const showDiffCtxInt = params.showDiffContext ? 1 : 0
    const minWirePx = params.minWirePx ?? 1.25
    const interactive = Boolean(params.interactive)

    const safeVbW = Math.max(1e-4, params.vbW)
    const safeVbH = Math.max(1e-4, params.vbH)
    const scaleX = fbW / safeVbW
    const scaleY = fbH / safeVbH
    const invFbW2 = 2.0 / fbW
    const invFbH2 = 2.0 / fbH

    // CAD viewport bounds padded generously for wide wires & min-pixel endcaps
    const umPerFbPx = safeVbW / fbW
    const wirePadUm = Math.max(this.maxWireWidthUm, 6.0 * dpr * umPerFbPx)
    const cadX0 = params.vbX - wirePadUm
    const cadX1 = params.vbX + safeVbW + wirePadUm
    const cadY0 = -(params.vbY + safeVbH) - wirePadUm
    const cadY1 = -params.vbY + wirePadUm
    const skipContext = colorModeInt === 1 && showDiffCtxInt === 0

    if (this.uploadedSegCount > 0 && params.layerMask !== 0) {
      const wireRuns = this.collectVisibleRuns(
        this.wireBuckets,
        params.layerMask,
        skipContext,
        cadX0,
        cadY0,
        cadX1,
        cadY1,
      )
      if (wireRuns > 0) {
        const minSegLenPx =
          interactive && this.lastRunInstances > 45_000
            ? (this.lastRunInstances > 120_000 ? 1.6 * dpr : 1.0 * dpr)
            : 0.0
        gl.useProgram(st.wireProg)
        gl.uniform2f(st.wLoc.vbOrigin, params.vbX, params.vbY)
        gl.uniform2f(st.wLoc.camScale, scaleX, scaleY)
        gl.uniform2f(st.wLoc.viewportPx, fbW, fbH)
        gl.uniform2f(st.wLoc.invViewport2, invFbW2, invFbH2)
        gl.uniform1f(st.wLoc.dpr, dpr)
        gl.uniform1i(st.wLoc.layerMask, params.layerMask)
        gl.uniform1f(st.wLoc.opacity, params.opacity)
        gl.uniform1i(st.wLoc.colorMode, colorModeInt)
        gl.uniform1i(st.wLoc.showDiffContext, showDiffCtxInt)
        gl.uniform1f(st.wLoc.minWirePx, minWirePx)
        gl.uniform1f(st.wLoc.minSegLenPx, minSegLenPx)
        if (this.wireStaticDirty) {
          gl.uniform3fv(st.wLoc.metalColors, this.metalColorVec)
          gl.uniform3fv(st.wLoc.diffColors, diffColors)
          this.wireStaticDirty = false
        }
        gl.bindVertexArray(st.wireVao)
        if (wireRuns === 1 && this.mdBaseInsts[0] === 0) {
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.mdInstCounts[0])
        } else if (st.multiDrawInstancedExt) {
          st.multiDrawInstancedExt.multiDrawArraysInstancedBaseInstanceWEBGL(
            gl.TRIANGLE_STRIP,
            this.mdFirsts,
            0,
            this.mdCounts,
            0,
            this.mdInstCounts,
            0,
            this.mdBaseInsts,
            0,
            wireRuns,
          )
        } else {
          gl.bindBuffer(gl.ARRAY_BUFFER, st.wireBuf)
          for (let r = 0; r < wireRuns; r++) {
            const byteOff = this.mdBaseInsts[r] * 24
            gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, byteOff)
            gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, byteOff + 16)
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.mdInstCounts[r])
          }
          if (this.mdBaseInsts[wireRuns - 1] !== 0) {
            gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, 0)
            gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 16)
          }
        }
      }
    }

    // Draw vias when requested and zoom makes them distinguishable (skip dense via overdraw during active zoom/pan,
    // including deep zoom where coarse buckets can still queue >8K large via quads per wheel tick).
    const cssPxPerUm = params.width / safeVbW
    const viaZoomOk = this.uploadedViaCount <= 25_000
      ? true
      : this.uploadedViaCount <= 60_000
        ? cssPxPerUm >= 0.8
        : cssPxPerUm >= (colorModeInt === 1 ? 0.8 : 1.8)
    const skipLowZoomInteractiveVias = interactive && this.uploadedViaCount > 12_000 && cssPxPerUm < 14
    const drawVias = params.showVias && !skipLowZoomInteractiveVias && this.uploadedViaCount > 0 && params.layerMask !== 0 && viaZoomOk
    if (drawVias) {
      const viaPadUm = Math.max(this.maxViaWidthUm * 1.2, 8.0 * dpr * umPerFbPx)
      const viaRuns = this.collectVisibleRuns(
        this.viaBuckets,
        params.layerMask,
        skipContext,
        params.vbX - viaPadUm,
        -(params.vbY + safeVbH) - viaPadUm,
        params.vbX + safeVbW + viaPadUm,
        -params.vbY + viaPadUm,
      )
      if (viaRuns > 0 && !(interactive && this.lastRunInstances > 8_000)) {
        gl.useProgram(st.viaProg)
        gl.uniform2f(st.vLoc.vbOrigin, params.vbX, params.vbY)
        gl.uniform2f(st.vLoc.camScale, scaleX, scaleY)
        gl.uniform2f(st.vLoc.viewportPx, fbW, fbH)
        gl.uniform2f(st.vLoc.invViewport2, invFbW2, invFbH2)
        gl.uniform1f(st.vLoc.dpr, dpr)
        gl.uniform1i(st.vLoc.layerMask, params.layerMask)
        gl.uniform1f(st.vLoc.opacity, params.opacity)
        gl.uniform1i(st.vLoc.colorMode, colorModeInt)
        gl.uniform1i(st.vLoc.showDiffContext, showDiffCtxInt)
        if (this.viaStaticDirty) {
          gl.uniform3fv(st.vLoc.metalColors, this.metalColorVec)
          gl.uniform3fv(st.vLoc.diffColors, diffColors)
          gl.uniform1fv(st.vLoc.layerWidthsUm, this.metalWidthVec)
          this.viaStaticDirty = false
        }
        gl.bindVertexArray(st.viaVao)
        if (viaRuns === 1 && this.mdBaseInsts[0] === 0) {
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.mdInstCounts[0])
        } else if (st.multiDrawInstancedExt) {
          st.multiDrawInstancedExt.multiDrawArraysInstancedBaseInstanceWEBGL(
            gl.TRIANGLE_STRIP,
            this.mdFirsts,
            0,
            this.mdCounts,
            0,
            this.mdInstCounts,
            0,
            this.mdBaseInsts,
            0,
            viaRuns,
          )
        } else {
          gl.bindBuffer(gl.ARRAY_BUFFER, st.viaBuf)
          for (let r = 0; r < viaRuns; r++) {
            const byteOff = this.mdBaseInsts[r] * 16
            gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, byteOff)
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.mdInstCounts[r])
          }
          if (this.mdBaseInsts[viaRuns - 1] !== 0) {
            gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0)
          }
        }
      }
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
    this.lastRenderData = null
    this.lastRenderParams = null
    if (this.glState) {
      const { gl, wireProg, viaProg, wireVao, wireBuf, viaVao, viaBuf } = this.glState
      gl.deleteBuffer(wireBuf)
      gl.deleteBuffer(viaBuf)
      gl.deleteVertexArray(wireVao)
      gl.deleteVertexArray(viaVao)
      gl.deleteProgram(wireProg)
      gl.deleteProgram(viaProg)
      loseGlContextSafely(gl)
      this.glState = null
    }
    try {
      this.canvas.width = 0
      this.canvas.height = 0
    } catch { /* ignore */ }
    this.contextLost = true
    this.uploadedBuffer = null
    this.wireBuckets = []
    this.viaBuckets = []
  }
}
