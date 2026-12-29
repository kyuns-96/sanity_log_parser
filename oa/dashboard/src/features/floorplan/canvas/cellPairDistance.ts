/** Shortest boundary-to-boundary distance between two selected shapes (cell rectangles / macro polygons, µm). */
export interface CellPairDistance {
  /** Euclidean gap between the two outlines; `0` when they touch or overlap. */
  distUm: number
  /** Horizontal / vertical gap components (each `0` when the rectangles overlap on that axis). */
  dxUm: number
  dyUm: number
  /** Closest point on rectangle A / B (µm). For overlapping axes the midpoint of the shared span is used. */
  a: [number, number]
  b: [number, number]
  touching: boolean
}

export interface CellRectLike {
  llx: number
  lly: number
  width: number
  height: number
}

function axisGap(a0: number, a1: number, b0: number, b1: number): { gap: number; pa: number; pb: number } {
  if (a1 < b0) return { gap: b0 - a1, pa: a1, pb: b0 }
  if (b1 < a0) return { gap: a0 - b1, pa: a0, pb: b1 }
  const lo = Math.max(a0, b0)
  const hi = Math.min(a1, b1)
  const mid = (lo + hi) / 2
  return { gap: 0, pa: mid, pb: mid }
}

export function computeCellPairDistance(a: CellRectLike, b: CellRectLike): CellPairDistance {
  const gx = axisGap(a.llx, a.llx + a.width, b.llx, b.llx + b.width)
  const gy = axisGap(a.lly, a.lly + a.height, b.lly, b.lly + b.height)
  const distUm = Math.hypot(gx.gap, gy.gap)
  return {
    distUm,
    dxUm: gx.gap,
    dyUm: gy.gap,
    a: [gx.pa, gy.pa],
    b: [gx.pb, gy.pb],
    touching: distUm < 1e-6,
  }
}

type Pt = [number, number]

function rectPolygon(r: CellRectLike): Pt[] {
  return [[r.llx, r.lly], [r.llx + r.width, r.lly], [r.llx + r.width, r.lly + r.height], [r.llx, r.lly + r.height]]
}

/** Axis-aligned 4-point polygon → rectangle, otherwise `null`. */
function asRect(poly: readonly Pt[]): CellRectLike | null {
  if (poly.length !== 4) return null
  const xs = poly.map(p => p[0])
  const ys = poly.map(p => p[1])
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys)
  const eps = 1e-6
  const onCorner = poly.every(([x, y]) => (Math.abs(x - x0) < eps || Math.abs(x - x1) < eps) && (Math.abs(y - y0) < eps || Math.abs(y - y1) < eps))
  return onCorner ? { llx: x0, lly: y0, width: x1 - x0, height: y1 - y0 } : null
}

function closestOnSegment(px: number, py: number, a: Pt, b: Pt): Pt {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len2 = dx * dx + dy * dy
  const t = len2 <= 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len2))
  return [a[0] + t * dx, a[1] + t * dy]
}

function segmentsCross(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o = (p: Pt, q: Pt, r: Pt) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d)
  return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0))
}

function pointInPoly(x: number, y: number, poly: readonly Pt[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

/** Shortest distance between two simple polygons; `0` (touching) when they overlap or share a boundary point. */
export function computePolygonPairDistance(a: readonly Pt[], b: readonly Pt[]): CellPairDistance {
  const ra = asRect(a)
  const rb = asRect(b)
  if (ra && rb) return computeCellPairDistance(ra, rb)
  const overlap = () => {
    for (let i = 0; i < a.length; i++) {
      for (let j = 0; j < b.length; j++) {
        if (segmentsCross(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true
      }
    }
    return pointInPoly(a[0][0], a[0][1], b) || pointInPoly(b[0][0], b[0][1], a)
  }
  let best = { d: Infinity, pa: a[0], pb: b[0] }
  const scan = (from: readonly Pt[], to: readonly Pt[], swap: boolean) => {
    for (const p of from) {
      for (let j = 0; j < to.length; j++) {
        const q = closestOnSegment(p[0], p[1], to[j], to[(j + 1) % to.length])
        const d = Math.hypot(p[0] - q[0], p[1] - q[1])
        if (d < best.d) best = swap ? { d, pa: q, pb: p } : { d, pa: p, pb: q }
      }
    }
  }
  scan(a, b, false)
  scan(b, a, true)
  if (best.d < 1e-6 || overlap()) {
    return { distUm: 0, dxUm: 0, dyUm: 0, a: best.pa, b: best.pb, touching: true }
  }
  return {
    distUm: best.d,
    dxUm: Math.abs(best.pa[0] - best.pb[0]),
    dyUm: Math.abs(best.pa[1] - best.pb[1]),
    a: best.pa,
    b: best.pb,
    touching: false,
  }
}

/**
 * Distance overlay data when exactly two items are selected in total (std cells and/or Hard Macros), otherwise `null`.
 * `macros` are the selected macro outlines in world µm.
 */
export function selectedPairDistance(
  cells: ReadonlyMap<string, CellRectLike>,
  macros: ReadonlyArray<readonly Pt[]>,
): CellPairDistance | null {
  if (cells.size + macros.length !== 2) return null
  const shapes: Array<readonly Pt[]> = [...[...cells.values()].map(rectPolygon), ...macros]
  return computePolygonPairDistance(shapes[0], shapes[1])
}
