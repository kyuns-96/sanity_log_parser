/** Shortest boundary-to-boundary distance between two axis-aligned cell rectangles (µm). */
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

/** Distance overlay data when exactly two cells are selected, otherwise `null`. */
export function selectedCellsPairDistance(cells: ReadonlyMap<string, CellRectLike>): CellPairDistance | null {
  if (cells.size !== 2) return null
  const [a, b] = [...cells.values()]
  return computeCellPairDistance(a, b)
}
