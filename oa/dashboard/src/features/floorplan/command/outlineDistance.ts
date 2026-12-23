/**
 * Manhattan distance between two points along paths that stay inside the die outline, so the two arms of a
 * U-shaped block are not "close" across the empty space between them.
 *
 * The outline corners cut the die into a grid of cells. Two cells joined by a monotone staircase of inside
 * cells are at plain Manhattan distance; any other shortest path bends at reflex corners.
 */
import { pointInPolygon, type FloorplanScene } from '../floorplanApi'

type Point = [number, number]

export interface OutlineDistance {
  between: (a: Point, b: Point) => number
  /** The nearest location inside the outline. */
  inside: (p: Point) => Point
}

const manhattan = (a: Point, b: Point) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])
const NUDGE_UM = 0.01

export function outlineDistance(scene: FloorplanScene): OutlineDistance {
  const poly = scene.die_polygon
  if (!poly || poly.length <= 4) return { between: manhattan, inside: p => p }

  const axis = (k: 0 | 1) => [...new Set(poly.map(p => p[k]))].sort((a, b) => a - b)
  const xs = axis(0)
  const ys = axis(1)
  const nx = xs.length - 1
  const ny = ys.length - 1
  const free = new Uint8Array(nx * ny)
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      if (pointInPolygon((xs[i] + xs[i + 1]) / 2, (ys[j] + ys[j + 1]) / 2, poly)) free[i * ny + j] = 1
    }
  }
  const isFree = (i: number, j: number) => i >= 0 && j >= 0 && i < nx && j < ny && free[i * ny + j] === 1
  const slot = (v: number, at: readonly number[]) => {
    let i = 0
    while (i < at.length - 2 && at[i + 1] <= v) i++
    return i
  }
  const cellOf = (p: Point) => slot(p[0], xs) * ny + slot(p[1], ys)

  /** Cells reachable from `c` without ever turning back in x or y. */
  const seen: Uint8Array[] = []
  const reach = (c: number): Uint8Array => {
    if (seen[c]) return seen[c]
    const out = new Uint8Array(nx * ny)
    const i0 = Math.floor(c / ny)
    const j0 = c % ny
    for (const si of [1, -1]) {
      for (const sj of [1, -1]) {
        for (let i = i0; i >= 0 && i < nx; i += si) {
          for (let j = j0; j >= 0 && j < ny; j += sj) {
            if (!isFree(i, j)) continue
            if ((i === i0 && j === j0)
              || (i !== i0 && out[(i - si) * ny + j]) || (j !== j0 && out[i * ny + j - sj])) out[i * ny + j] = 1
          }
        }
      }
    }
    seen[c] = out
    return out
  }

  const corners: { p: Point; cells: number[] }[] = []
  for (const p of poly) {
    const i = xs.indexOf(p[0])
    const j = ys.indexOf(p[1])
    const cells = [[i - 1, j - 1], [i, j - 1], [i - 1, j], [i, j]].filter(([a, b]) => isFree(a, b)).map(([a, b]) => a * ny + b)
    if (cells.length === 3) corners.push({ p, cells })
  }
  if (!corners.length) return { between: manhattan, inside: p => p }
  const sees = (v: { cells: number[] }, c: number) => v.cells.some(k => reach(k)[c])
  const via = corners.map(a => corners.map(b => (b.cells.some(c => sees(a, c)) ? manhattan(a.p, b.p) : Infinity)))
  for (let k = 0; k < corners.length; k++) {
    for (let a = 0; a < corners.length; a++) {
      for (let b = 0; b < corners.length; b++) via[a][b] = Math.min(via[a][b], via[a][k] + via[k][b])
    }
  }

  /** First and last bend of every path that can be shortest between two cells. */
  const bends = new Map<number, { a: Point; b: Point; d: number }[]>()
  const bendsOf = (ca: number, cb: number) => {
    const key = ca * nx * ny + cb
    let list = bends.get(key)
    if (list) return list
    const all: { a: Point; b: Point; d: number }[] = []
    corners.forEach((v, i) => {
      if (!sees(v, ca)) return
      corners.forEach((w, j) => {
        if (via[i][j] < Infinity && sees(w, cb)) all.push({ a: v.p, b: w.p, d: via[i][j] })
      })
    })
    // Every length is linear inside a pair of cells, so comparing their corners settles which one can win.
    const cornersOf = (c: number): Point[] => {
      const i = Math.floor(c / ny)
      const j = c % ny
      return [[xs[i], ys[j]], [xs[i + 1], ys[j]], [xs[i], ys[j + 1]], [xs[i + 1], ys[j + 1]]]
    }
    const lengths = all.map(e => {
      const to = cornersOf(cb).map(q => manhattan(e.b, q))
      return cornersOf(ca).flatMap(p => to.map(t => manhattan(p, e.a) + e.d + t))
    })
    const kept: number[] = []
    lengths.forEach((l, i) => {
      if (kept.some(k => lengths[k].every((v, n) => v <= l[n]))) return
      for (let k = kept.length - 1; k >= 0; k--) if (l.every((v, n) => v <= lengths[kept[k]][n])) kept.splice(k, 1)
      kept.push(i)
    })
    list = kept.map(i => all[i])
    bends.set(key, list)
    return list
  }

  return {
    between: (a, b) => {
      const ca = cellOf(a)
      const cb = cellOf(b)
      // A trial position outside the outline is rejected by the legality check, not here.
      if (!free[ca] || !free[cb] || reach(ca)[cb]) return manhattan(a, b)
      let best = Infinity
      for (const e of bendsOf(ca, cb)) best = Math.min(best, manhattan(a, e.a) + e.d + manhattan(e.b, b))
      return best < Infinity ? best : manhattan(a, b)
    },
    inside: p => {
      if (free[cellOf(p)] && p[0] >= xs[0] && p[0] <= xs[nx] && p[1] >= ys[0] && p[1] <= ys[ny]) return p
      let best = p
      let bestD = Infinity
      for (let i = 0; i < nx; i++) {
        for (let j = 0; j < ny; j++) {
          if (!isFree(i, j)) continue
          const q: Point = [
            Math.min(xs[i + 1] - NUDGE_UM, Math.max(xs[i] + NUDGE_UM, p[0])),
            Math.min(ys[j + 1] - NUDGE_UM, Math.max(ys[j] + NUDGE_UM, p[1])),
          ]
          const d = manhattan(p, q)
          if (d < bestD) {
            best = q
            bestD = d
          }
        }
      }
      return best
    },
  }
}
