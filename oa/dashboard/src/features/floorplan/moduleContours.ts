/**
 * Multi-resolution EDA-style Level-of-Detail (LOD) geometry & canvas renderer
 * for std-cell hierarchy placement regions (`ModuleRegionSummary`).
 *
 * Backward-compatible with both:
 *  - New parser format: 64×64 absolute tile occupancy (`bin_metric === 'occ_permille'`,
 *    0..1000 = 0..100% of tile area occupied by this module's std cells) +
 *    anonymized uint16 quantized cell point cloud (`sample_points_b64`).
 *  - Legacy DB format: 32×32 per-module relative bins (`bin_metric === 'rel_pct'`),
 *    reconstructed into physical tile occupancy via `area_um2 / tile_area`.
 *
 * Zoom LOD progression (like Innovus / ICC2 / KLayout):
 *  - coarse   (zoom < 2.2) : 32×32 downsampled smooth contours (absolute occupancy thresholds,
 *                            no 6× blur inflation; tiny modules shown as true compact markers/dots)
 *  - regional (2.2..5.5)   : native 64×64 crisp contours + subtle viewport-culled occupancy tiles
 *  - detail   (zoom >= 5.5): faded reference outline + crisp occupancy tiles + cell scatter points
 */

import { orientedSize, type EffectiveMacroBox, type ModuleRegionSummary } from './floorplanApi'
import i18n from '@/lib/i18n'

/** High-contrast EDA highlight palette unified with cell paint swatches, distinguishable on light & dark canvases. */
export const MODULE_PALETTE = [
  '#ef4444', '#2563eb', '#22c55e', '#f97316', '#8b5cf6',
  '#06b6d4', '#eab308', '#ec4899', '#14b8a6', '#f43f5e',
]

export type ModuleLodTier = 'coarse' | 'regional' | 'detail'

export const LOD_LABEL: Record<ModuleLodTier, string> = {
  get coarse() { return i18n.t('광역 (뭉갬)') },
  get regional() { return i18n.t('구역 (64×64)') },
  get detail() { return i18n.t('정밀 (타일·셀)') },
}

export function getLodTier(zoom: number): ModuleLodTier {
  if (zoom < 2.2) return 'coarse'
  if (zoom < 5.5) return 'regional'
  return 'detail'
}

export interface ModuleContour {
  /** Outline of the placed region (svg coordinates, y flipped). */
  outer: string
  /** Dense core of the region. */
  core: string
  /** Physical area (µm²) enclosed by the outer contour. */
  outerAreaUm2: number
  /** Opacity multiplier [0.42..1.0] scaled by actual peak occupancy. */
  fillScale: number
}

export interface PreparedModuleRegion {
  gridSize: number
  metric: 'rel_pct' | 'occ_permille'
  /** Absolute tile occupancy [0..1] on the native grid (row-major gy * gridSize + gx). */
  nativeOcc: Float32Array
  /** Peak tile occupancy across the die [0..1]. */
  peakOcc: number
  /** Interleaved [x0, y0, x1, y1, ...] in CAD µm coordinates, or null if absent. */
  pointsUm: Float32Array | null
  /** True when pointsUm contains 100% of this module's std cells (small modules). */
  isExactPoints: boolean
  /** Physical equivalent-area radius (µm) at 70% utilization (for compact tiny-module indicator). */
  equivRadiusUm: number
  /** LOD 0 (zoom-out): 32×32 downsampled smooth contour. */
  coarse: ModuleContour
  /** LOD 1/2 (zoom-in): native-resolution crisp contour. */
  fine: ModuleContour
}

export type ColorFillStyle = 'outline' | 'fill'

/** A std-cell hierarchy region (or Hard Macro/Memory) shown on the canvas with its own or grouped colour. */
export interface ModuleLayer {
  path: string
  color: string
  /** Optional group ID shared by multiple instances/memories colored and labeled as one unit. */
  groupId?: string
  /** Display name for the shared group (shown on the canvas pill & legend). */
  groupName?: string
  /** True when `path` explicitly targets a Hard Macro / Memory instance name. */
  isMacro?: boolean
  /** True when `path` targets a block boundary IO Pin pattern (e.g. `pin:axi_r*`). */
  isPin?: boolean
  /** Wildcard/substring search pattern that added this item to its group (for cross-project reuse). */
  matchPattern?: string
  /**
   * Optional explicit fill style override.
   * When omitted, Macros default to `'outline'` (border-only) and STD-cells default to `'fill'` (full fill).
   */
  fillStyle?: ColorFillStyle
}

export function moduleLayerFocusKey(layer: Pick<ModuleLayer, 'path' | 'groupId'>): string {
  return layer.groupId ? `grp:${layer.groupId}` : layer.path
}

const UPSAMPLE_COARSE = 3
const UPSAMPLE_FINE = 2
// Absolute physical occupancy thresholds (fraction of tile area occupied by this module):
// Keeps filled contours tightly proportional to real cell area (~1.2–1.5× at typical PnR util),
// while sparse fringe tiles (<12%) and tiny modules stay compact via exact canvas dots / tiles.
const OUTER_OCC_COARSE = 0.12
const CORE_OCC_COARSE = 0.38
const OUTER_OCC_FINE = 0.14
const CORE_OCC_FINE = 0.42

function blurKernel(src: Float32Array, n: number, centerWeight: number): Float32Array {
  const out = new Float32Array(n * n)
  const k = [1, centerWeight, 1]
  const tmp = new Float32Array(n * n)
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      let s = 0
      let w = 0
      for (let d = -1; d <= 1; d++) {
        const ii = i + d
        if (ii < 0 || ii >= n) continue
        s += src[j * n + ii] * k[d + 1]
        w += k[d + 1]
      }
      tmp[j * n + i] = s / w
    }
  }
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      let s = 0
      let w = 0
      for (let d = -1; d <= 1; d++) {
        const jj = j + d
        if (jj < 0 || jj >= n) continue
        s += tmp[jj * n + i] * k[d + 1]
        w += k[d + 1]
      }
      out[j * n + i] = s / w
    }
  }
  return out
}

function downsample2x(src: Float32Array, g: number): { data: Float32Array; g: number } {
  const ng = Math.floor(g / 2)
  const out = new Float32Array(ng * ng)
  for (let gy = 0; gy < ng; gy++) {
    const sy = gy * 2
    for (let gx = 0; gx < ng; gx++) {
      const sx = gx * 2
      out[gy * ng + gx] = (
        src[sy * g + sx]
        + src[sy * g + sx + 1]
        + src[(sy + 1) * g + sx]
        + src[(sy + 1) * g + sx + 1]
      ) * 0.25
    }
  }
  return { data: out, g: ng }
}

function upsample(src: Float32Array, n: number, s: number): { data: Float32Array; m: number } {
  const m = (n - 1) * s + 1
  const out = new Float32Array(m * m)
  for (let j = 0; j < m; j++) {
    const fy = j / s
    const y0 = Math.min(Math.floor(fy), n - 2)
    const ty = fy - y0
    for (let i = 0; i < m; i++) {
      const fx = i / s
      const x0 = Math.min(Math.floor(fx), n - 2)
      const tx = fx - x0
      const a = src[y0 * n + x0]
      const b = src[y0 * n + x0 + 1]
      const c = src[(y0 + 1) * n + x0 + 1]
      const d = src[(y0 + 1) * n + x0]
      out[j * m + i] = (a * (1 - tx) + b * tx) * (1 - ty) + (d * (1 - tx) + c * tx) * ty
    }
  }
  return { data: out, m }
}

/** Marching squares → closed loops in field coordinates. */
function traceLoops(v: Float32Array, m: number, t: number): [number, number][][] {
  const pointCache = new Map<number, [number, number]>()
  const edgePoint = (key: number): [number, number] => {
    const hit = pointCache.get(key)
    if (hit) return hit
    const node = key >> 1
    const i = node % m
    const j = Math.floor(node / m)
    let pt: [number, number]
    if ((key & 1) === 0) {
      const a = v[j * m + i]
      const b = v[j * m + i + 1]
      const f = Math.max(0, Math.min(1, (t - a) / ((b - a) || 1e-9)))
      pt = [i + f, j]
    } else {
      const a = v[j * m + i]
      const d = v[(j + 1) * m + i]
      const f = Math.max(0, Math.min(1, (t - a) / ((d - a) || 1e-9)))
      pt = [i, j + f]
    }
    pointCache.set(key, pt)
    return pt
  }

  const segA: number[] = []
  const segB: number[] = []
  const byEdge = new Map<number, number[]>()
  const addSeg = (e1: number, e2: number) => {
    const idx = segA.length
    segA.push(e1)
    segB.push(e2)
    const l1 = byEdge.get(e1)
    if (l1) l1.push(idx)
    else byEdge.set(e1, [idx])
    const l2 = byEdge.get(e2)
    if (l2) l2.push(idx)
    else byEdge.set(e2, [idx])
  }

  for (let j = 0; j < m - 1; j++) {
    for (let i = 0; i < m - 1; i++) {
      const a = v[j * m + i]
      const b = v[j * m + i + 1]
      const c = v[(j + 1) * m + i + 1]
      const d = v[(j + 1) * m + i]
      const code = (a >= t ? 1 : 0) | (b >= t ? 2 : 0) | (c >= t ? 4 : 0) | (d >= t ? 8 : 0)
      if (code === 0 || code === 15) continue
      const node = j * m + i
      const e0 = node * 2 // bottom
      const e1 = (node + 1) * 2 + 1 // right
      const e2 = (node + m) * 2 // top
      const e3 = node * 2 + 1 // left
      const center = (a + b + c + d) / 4 >= t
      switch (code) {
        case 1: case 14: addSeg(e3, e0); break
        case 2: case 13: addSeg(e0, e1); break
        case 3: case 12: addSeg(e3, e1); break
        case 4: case 11: addSeg(e1, e2); break
        case 6: case 9: addSeg(e0, e2); break
        case 7: case 8: addSeg(e3, e2); break
        case 5:
          if (center) { addSeg(e0, e1); addSeg(e2, e3) } else { addSeg(e3, e0); addSeg(e1, e2) }
          break
        case 10:
          if (center) { addSeg(e3, e0); addSeg(e1, e2) } else { addSeg(e0, e1); addSeg(e2, e3) }
          break
      }
    }
  }

  const used = new Uint8Array(segA.length)
  const loops: [number, number][][] = []
  for (let s = 0; s < segA.length; s++) {
    if (used[s]) continue
    used[s] = 1
    const startEdge = segA[s]
    let edge = segB[s]
    const loop: [number, number][] = [edgePoint(startEdge)]
    let guard = segA.length + 2
    while (edge !== startEdge && guard-- > 0) {
      loop.push(edgePoint(edge))
      const next = (byEdge.get(edge) || []).find(idx => !used[idx])
      if (next === undefined) break
      used[next] = 1
      edge = segA[next] === edge ? segB[next] : segA[next]
    }
    if (loop.length >= 3) loops.push(loop)
  }
  return loops
}

function simplify(loop: [number, number][], minDist: number): [number, number][] {
  const out: [number, number][] = []
  for (const p of loop) {
    const last = out[out.length - 1]
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= minDist) out.push(p)
  }
  return out.length >= 3 ? out : loop
}

function loopArea(loop: [number, number][]) {
  let a = 0
  for (let i = 0; i < loop.length; i++) {
    const [x1, y1] = loop[i]
    const [x2, y2] = loop[(i + 1) % loop.length]
    a += x1 * y2 - x2 * y1
  }
  return Math.abs(a / 2)
}

/** Closed Catmull-Rom spline through the points as cubic Béziers. */
function smoothPath(pts: [number, number][]) {
  const n = pts.length
  const f = (v: number) => Number(v.toFixed(2))
  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n]
    const p1 = pts[i]
    const p2 = pts[(i + 1) % n]
    const p3 = pts[(i + 2) % n]
    const c1x = p1[0] + (p2[0] - p0[0]) / 6
    const c1y = p1[1] + (p2[1] - p0[1]) / 6
    const c2x = p2[0] - (p3[0] - p1[0]) / 6
    const c2y = p2[1] - (p3[1] - p1[1]) / 6
    d += `C${f(c1x)} ${f(c1y)} ${f(c2x)} ${f(c2y)} ${f(p2[0])} ${f(p2[1])}`
  }
  return `${d}Z`
}

function buildContourFromGrid(
  occGrid: Float32Array,
  g: number,
  dieBbox: [number, number, number, number],
  opts: {
    centerWeight: number
    upsampleFactor: number
    outerLevel: number
    coreLevel: number
    peakOcc: number
  },
): ModuleContour {
  const fillScale = Math.max(0.45, Math.min(1, opts.peakOcc / 0.55))
  if (opts.peakOcc < opts.outerLevel * 0.85) {
    return { outer: '', core: '', outerAreaUm2: 0, fillScale }
  }
  // Two zero rings keep every iso-line closed after the 3×3 blur.
  const n = g + 4
  const field = new Float32Array(n * n)
  for (let gy = 0; gy < g; gy++) {
    const srcOff = gy * g
    const dstOff = (gy + 2) * n + 2
    for (let gx = 0; gx < g; gx++) field[dstOff + gx] = occGrid[srcOff + gx]
  }
  const blurred = blurKernel(field, n, opts.centerWeight)
  let blurredMax = 0
  for (let i = 0; i < blurred.length; i++) if (blurred[i] > blurredMax) blurredMax = blurred[i]
  if (blurredMax < opts.outerLevel) {
    return { outer: '', core: '', outerAreaUm2: 0, fillScale }
  }

  const s = opts.upsampleFactor
  const { data, m } = upsample(blurred, n, s)
  const [x0, y0, x1, y1] = dieBbox
  const tw = (x1 - x0) / g
  const th = (y1 - y0) / g
  const toSvg = ([fx, fy]: [number, number]): [number, number] => [
    x0 + (fx / s - 1.5) * tw,
    -(y0 + (fy / s - 1.5) * th),
  ]

  const minLoopArea = s * s * 0.22
  const build = (level: number) => {
    if (blurredMax < level) return ''
    return traceLoops(data, m, level)
      .filter(loop => loopArea(loop) >= minLoopArea)
      .map(loop => smoothPath(simplify(loop, s * 0.42).map(toSvg)))
      .join(' ')
  }

  const outer = build(opts.outerLevel)
  const core = build(opts.coreLevel)

  // Measure actual area enclosed by outer contour (including holes) directly on the upsampled field.
  let aboveCount = 0
  if (outer) {
    for (let i = 0; i < data.length; i++) if (data[i] >= opts.outerLevel) aboveCount++
  }
  const outerAreaUm2 = aboveCount * (tw / s) * (th / s)
  return { outer, core, outerAreaUm2, fillScale }
}

/** Decode base64 little-endian uint16 pairs into CAD µm coordinates on dieBbox. */
export function decodeSamplePoints(
  b64: string | null | undefined,
  dieBbox: [number, number, number, number],
): Float32Array | null {
  if (!b64 || typeof atob !== 'function') return null
  try {
    const raw = atob(b64)
    const count = Math.floor(raw.length / 4)
    if (count <= 0) return null
    const [x0, y0, x1, y1] = dieBbox
    const dw = x1 - x0
    const dh = y1 - y0
    const invQ = 1 / 65535
    const out = new Float32Array(count * 2)
    for (let i = 0; i < count; i++) {
      const o = i * 4
      const qx = raw.charCodeAt(o) | (raw.charCodeAt(o + 1) << 8)
      const qy = raw.charCodeAt(o + 2) | (raw.charCodeAt(o + 3) << 8)
      out[i * 2] = x0 + qx * invQ * dw
      out[i * 2 + 1] = y0 + qy * invQ * dh
    }
    return out
  } catch {
    return null
  }
}

/** Reconstruct absolute tile occupancy + multi-resolution contours + cell point cloud for one module. */
export function prepareModuleRegion(
  mr: ModuleRegionSummary,
  dieBbox: [number, number, number, number],
): PreparedModuleRegion {
  const [x0, y0, x1, y1] = dieBbox
  const dw = Math.max(x1 - x0, 1)
  const dh = Math.max(y1 - y0, 1)
  const g = Math.max(8, Math.min(128, Math.round(Number(mr.bins_grid_size) || 32)))
  const metric: 'rel_pct' | 'occ_permille' = mr.bin_metric === 'occ_permille' ? 'occ_permille' : 'rel_pct'
  const tileArea = Math.max((dw / g) * (dh / g), 1e-6)
  const nativeOcc = new Float32Array(g * g)
  const bins = mr.bins || []

  if (metric === 'occ_permille') {
    for (const bin of bins) {
      const gx = Number(bin[0])
      const gy = Number(bin[1])
      const val = Number(bin[2])
      if (gx >= 0 && gx < g && gy >= 0 && gy < g && Number.isFinite(val) && val > 0) {
        nativeOcc[gy * g + gx] = Math.min(1, val / 1000)
      }
    }
  } else {
    // Legacy 32×32 relative-to-module-max bins: reconstruct physical tile occupancy from area_um2.
    let sumRel = 0
    for (const bin of bins) {
      const val = Number(bin[2])
      if (Number.isFinite(val) && val > 0) sumRel += val
    }
    if (sumRel > 0 && mr.area_um2 > 0) {
      const scale = mr.area_um2 / (sumRel * tileArea)
      for (const bin of bins) {
        const gx = Number(bin[0])
        const gy = Number(bin[1])
        const val = Number(bin[2])
        if (gx >= 0 && gx < g && gy >= 0 && gy < g && Number.isFinite(val) && val > 0) {
          nativeOcc[gy * g + gx] = Math.min(1, val * scale)
        }
      }
    }
  }

  let peakOcc = 0
  for (let i = 0; i < nativeOcc.length; i++) if (nativeOcc[i] > peakOcc) peakOcc = nativeOcc[i]

  // LOD 0 (coarse): downsample 64×64 -> 32×32 (exact area average) so zoom-out stays smooth & readable.
  let coarseGrid: Float32Array = nativeOcc
  let coarseG = g
  while (coarseG >= 64) {
    const ds = downsample2x(coarseGrid, coarseG)
    coarseGrid = ds.data
    coarseG = ds.g
  }
  let coarsePeak = 0
  for (let i = 0; i < coarseGrid.length; i++) if (coarseGrid[i] > coarsePeak) coarsePeak = coarseGrid[i]

  const coarse = buildContourFromGrid(coarseGrid, coarseG, dieBbox, {
    centerWeight: 3,
    upsampleFactor: UPSAMPLE_COARSE,
    outerLevel: OUTER_OCC_COARSE,
    coreLevel: CORE_OCC_COARSE,
    peakOcc: coarsePeak,
  })
  const fine = buildContourFromGrid(nativeOcc, g, dieBbox, {
    centerWeight: 5,
    upsampleFactor: UPSAMPLE_FINE,
    outerLevel: OUTER_OCC_FINE,
    coreLevel: CORE_OCC_FINE,
    peakOcc,
  })

  const pointsUm = decodeSamplePoints(mr.sample_points_b64, dieBbox)
  const sampleCount = mr.sample_point_count || (pointsUm ? pointsUm.length / 2 : 0)
  const isExactPoints = sampleCount > 0 && mr.cell_count > 0 && sampleCount >= mr.cell_count
  const equivRadiusUm = Math.sqrt(Math.max(mr.area_um2, 1) / (0.7 * Math.PI))

  return {
    gridSize: g,
    metric,
    nativeOcc,
    peakOcc,
    pointsUm,
    isExactPoints,
    equivRadiusUm,
    coarse,
    fine,
  }
}

export interface CanvasModuleEntry {
  layer: ModuleLayer
  mr: ModuleRegionSummary
  prepared: PreparedModuleRegion
}

/**
 * Render viewport-culled EDA detail overlay (occupancy tiles + cell scatter point cloud)
 * onto an aligned HTML5 Canvas, clipped to the die polygon and punched out of Hard Macros.
 */
export function drawModuleDetailCanvas(
  canvas: HTMLCanvasElement,
  params: {
    width: number
    height: number
    vbX: number
    vbY: number
    vbW: number
    vbH: number
    k: number
    zoom: number
    lod: ModuleLodTier
    dieBbox: [number, number, number, number]
    diePolygon: [number, number][]
    macros: EffectiveMacroBox[]
    entries: CanvasModuleEntry[]
    selectedModule: string
  },
): void {
  const { width, height, vbX, vbY, vbW, vbH, k, zoom, lod, dieBbox, diePolygon, macros, entries, selectedModule } = params
  const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
  const targetW = Math.max(1, Math.round(width * dpr))
  const targetH = Math.max(1, Math.round(height * dpr))
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW
    canvas.height = targetH
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  if (!entries.length || !(k > 0)) return

  // Quick check: at LOD 0 (coarse), only draw if at least one tiny/sparse module needs exact dots.
  const needsCanvasAtCoarse = entries.some(e => !e.prepared.coarse.outer && e.prepared.pointsUm && e.prepared.pointsUm.length > 0)
  if (lod === 'coarse' && !needsCanvasAtCoarse) return

  const invK = 1 / k
  const [x0, y0, x1, y1] = dieBbox
  const dw = Math.max(x1 - x0, 1)
  const dh = Math.max(y1 - y0, 1)
  // Viewport bounds in CAD µm coordinates (note SVG y = -CAD y)
  const vx0 = vbX
  const vx1 = vbX + vbW
  const vy0 = -(vbY + vbH)
  const vy1 = -vbY

  ctx.save()
  if (diePolygon.length >= 3) {
    ctx.beginPath()
    for (let i = 0; i < diePolygon.length; i++) {
      const sx = (diePolygon[i][0] - vbX) * invK
      const sy = (-diePolygon[i][1] - vbY) * invK
      if (i === 0) ctx.moveTo(sx, sy)
      else ctx.lineTo(sx, sy)
    }
    ctx.closePath()
    ctx.clip()
  }

  for (const { layer, prepared } of entries) {
    const focused = layer.path === selectedModule
    const g = prepared.gridSize
    const tw = dw / g
    const th = dh / g
    const tilePxW = tw * invK
    const tilePxH = th * invK
    const isTiny = !prepared.coarse.outer

    // 1. Native occupancy tiles (regional: subtle emergence; detail: crisp tile grid)
    if (lod !== 'coarse') {
      const gxMin = Math.max(0, Math.floor((vx0 - x0) / tw))
      const gxMax = Math.min(g - 1, Math.ceil((vx1 - x0) / tw))
      const gyMin = Math.max(0, Math.floor((vy0 - y0) / th))
      const gyMax = Math.min(g - 1, Math.ceil((vy1 - y0) / th))
      const tileMinOcc = lod === 'detail' ? 0.004 : 0.012
      const alphaMul = lod === 'detail' ? (focused ? 0.86 : 0.72) : (focused ? 0.62 : 0.48)
      const showGridStroke = lod === 'detail' && Math.min(tilePxW, tilePxH) >= 12

      ctx.fillStyle = layer.color
      for (let gy = gyMin; gy <= gyMax; gy++) {
        const rowOff = gy * g
        const uyTop = y0 + (gy + 1) * th
        const sy = (-uyTop - vbY) * invK
        for (let gx = gxMin; gx <= gxMax; gx++) {
          const occ = prepared.nativeOcc[rowOff + gx]
          if (occ < tileMinOcc) continue
          const sx = (x0 + gx * tw - vbX) * invK
          // High-visibility curve so highlighted modules stand out clearly like painted cells
          ctx.globalAlpha = Math.min(0.86, 0.36 + Math.sqrt(occ) * alphaMul)
          ctx.fillRect(sx, sy, tilePxW + 0.4, tilePxH + 0.4)
          if (showGridStroke && occ >= 0.02) {
            ctx.globalAlpha = focused ? 0.45 : 0.28
            ctx.strokeStyle = layer.color
            ctx.lineWidth = 0.85
            ctx.strokeRect(sx + 0.35, sy + 0.35, Math.max(0, tilePxW - 0.7), Math.max(0, tilePxH - 0.7))
          }
        }
      }
    }

    // 2. Cell position point cloud (exact 100% for small modules; stratified samples for large modules)
    const pts = prepared.pointsUm
    if (pts && pts.length >= 2) {
      const showPoints = lod === 'detail' || isTiny || (lod === 'regional' && (prepared.isExactPoints || focused))
      if (showPoints) {
        const dotSize = lod === 'detail'
          ? Math.max(3.0, Math.min(5.2, 2.8 + Math.log2(Math.max(1, zoom / 4.5)) * 0.75))
          : lod === 'regional'
            ? (isTiny ? 3.2 : 2.6)
            : 3.0
        const half = dotSize * 0.5
        ctx.fillStyle = layer.color
        ctx.globalAlpha = lod === 'detail'
          ? (focused ? 0.96 : 0.90)
          : lod === 'regional'
            ? (isTiny ? 0.92 : 0.72)
            : (focused ? 0.94 : 0.88)
        const margin = dotSize * k
        for (let i = 0; i < pts.length; i += 2) {
          const ux = pts[i]
          const uy = pts[i + 1]
          if (ux < vx0 - margin || ux > vx1 + margin || uy < vy0 - margin || uy > vy1 + margin) continue
          const sx = (ux - vbX) * invK
          const sy = (-uy - vbY) * invK
          ctx.fillRect(sx - half, sy - half, dotSize, dotSize)
        }
      }
    }
  }

  // 3. Punch out Hard Macros so std-cell tiles & dots never bleed over macro blocks
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'destination-out'
  ctx.fillStyle = '#000'
  for (const m of macros) {
    const [ow, oh] = orientedSize(m.width, m.height, m.orient)
    if (m.llx + ow < vx0 || m.llx > vx1 || m.lly + oh < vy0 || m.lly > vy1) continue
    const sx = (m.llx - vbX) * invK
    const sy = (-(m.lly + oh) - vbY) * invK
    ctx.fillRect(sx, sy, ow * invK, oh * invK)
  }

  ctx.restore()
}
