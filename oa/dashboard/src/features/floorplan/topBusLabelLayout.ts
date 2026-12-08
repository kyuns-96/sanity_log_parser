/**
 * Review-oriented layout helpers for the TOP bus overlay.
 *
 * - `computeBusTrackPitchUm`: closest parallel neighbour distance per bus, so the canvas can cap
 *   stroke widths and keep dense channels readable instead of merging into one thick band.
 * - `layoutTopBusLabels`: greedy collision-avoiding placement of bus pills ("NAME | 128b") along
 *   each routed polyline, falling back to a compact bit-count chip and finally hiding the label
 *   when no free spot exists.
 *
 * All geometry here is in SVG coordinates (x right, y down; `ySvg = dieH - yWorld`).
 */

export type SvgPt = [number, number]

export interface SvgRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface BusLabelRequest {
  busId: string
  /** Polyline in SVG coordinates (orthogonal when routed, a single diagonal when not). */
  points: SvgPt[]
  /** Full pill size in world units. */
  fullW: number
  compactW: number
  h: number
  /** Higher places first and wins the best spots. */
  priority: number
  /** Preferred position along the route (0..1), e.g. near the peer block for a selected block. */
  preferT: number
}

export interface BusLabelPlacement {
  busId: string
  cx: number
  cy: number
  w: number
  h: number
  compact: boolean
  /** Thin connector from the route to a pill pushed away from it (crowded channels only). */
  leader: [SvgPt, SvgPt] | null
}

const EPS = 1e-6

function rectOverlapArea(a: SvgRect, b: SvgRect): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)
  return w > 0 && h > 0 ? w * h : 0
}

/** Length of an axis-aligned segment lying inside the rect (diagonals use their bbox overlap). */
function segmentCoverInRect(a: SvgPt, b: SvgPt, r: SvgRect): number {
  const sx0 = Math.min(a[0], b[0])
  const sx1 = Math.max(a[0], b[0])
  const sy0 = Math.min(a[1], b[1])
  const sy1 = Math.max(a[1], b[1])
  const ix = Math.min(sx1, r.x1) - Math.max(sx0, r.x0)
  const iy = Math.min(sy1, r.y1) - Math.max(sy0, r.y0)
  if (ix < -EPS || iy < -EPS) return 0
  return Math.max(ix, 0) + Math.max(iy, 0)
}

interface Seg {
  busId: string
  a: SvgPt
  b: SvgPt
  horizontal: boolean
  vertical: boolean
}

function toSegments(busId: string, pts: SvgPt[]): Seg[] {
  const out: Seg[] = []
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    if (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) < EPS) continue
    out.push({
      busId,
      a,
      b,
      horizontal: Math.abs(a[1] - b[1]) < EPS,
      vertical: Math.abs(a[0] - b[0]) < EPS,
    })
  }
  return out
}

/**
 * For every bus, the smallest perpendicular distance (µm) to a parallel segment of another bus that
 * runs alongside it for at least `minOverlap` µm. Buses without close neighbours get `Infinity`.
 * Segments closer than `sharedTol` share one track on purpose (unrelated buses in one channel, or
 * buses leaving the same port together); thinning the lines cannot separate them, so they are
 * ignored instead of shrinking the whole bus to a hairline.
 */
export function computeBusTrackPitchUm(
  routes: { busId: string; points: SvgPt[] }[],
  minOverlap: number,
  sharedTol = 0,
): Map<string, number> {
  const segs: Seg[] = []
  for (const r of routes) segs.push(...toSegments(r.busId, r.points))
  const pitch = new Map<string, number>()
  for (const r of routes) pitch.set(r.busId, Infinity)
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]
    if (!s.horizontal && !s.vertical) continue
    for (let j = i + 1; j < segs.length; j++) {
      const t = segs[j]
      if (t.busId === s.busId) continue
      let along: number
      let dist: number
      if (s.horizontal && t.horizontal) {
        along = Math.min(Math.max(s.a[0], s.b[0]), Math.max(t.a[0], t.b[0])) - Math.max(Math.min(s.a[0], s.b[0]), Math.min(t.a[0], t.b[0]))
        dist = Math.abs(s.a[1] - t.a[1])
      } else if (s.vertical && t.vertical) {
        along = Math.min(Math.max(s.a[1], s.b[1]), Math.max(t.a[1], t.b[1])) - Math.max(Math.min(s.a[1], s.b[1]), Math.min(t.a[1], t.b[1]))
        dist = Math.abs(s.a[0] - t.a[0])
      } else {
        continue
      }
      if (along < minOverlap || dist < sharedTol) continue
      if (dist < (pitch.get(s.busId) ?? Infinity)) pitch.set(s.busId, dist)
      if (dist < (pitch.get(t.busId) ?? Infinity)) pitch.set(t.busId, dist)
    }
  }
  return pitch
}

const LABEL_T_STEPS = [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9]
/** Ring 0 = on the line (hides it), 1 = flush beside it (preferred), 2+ = pushed out with a leader line. */
const RING_COST = [15, 10, 70, 120]

/**
 * Greedy label placement: candidates sit on the bus or just beside each segment; scoring forbids
 * overlapping already-placed labels and penalises covering other buses, avoid-zones (block names)
 * and leaving the die.
 */
export function layoutTopBusLabels(params: {
  requests: BusLabelRequest[]
  avoidZones: SvgRect[]
  /** Rects labels must never cover (e.g. selection handles drawn above the overlay). */
  obstacles?: SvgRect[]
  bounds: SvgRect
  /** World units per screen pixel (the canvas `invS`). */
  pxUm: number
}): Map<string, BusLabelPlacement> {
  const { requests, avoidZones, obstacles = [], bounds, pxUm } = params
  const allSegs: Seg[] = []
  for (const r of requests) allSegs.push(...toSegments(r.busId, r.points))
  const placed: SvgRect[] = [...obstacles]
  const out = new Map<string, BusLabelPlacement>()
  const gap = 3 * pxUm

  const ordered = [...requests].sort((a, b) => b.priority - a.priority || a.busId.localeCompare(b.busId))
  for (const req of ordered) {
    const segs = toSegments(req.busId, req.points)
    if (segs.length === 0) continue
    const lens = segs.map(s => Math.abs(s.a[0] - s.b[0]) + Math.abs(s.a[1] - s.b[1]))
    const total = lens.reduce((s, l) => s + l, 0)

    type Cand = { rect: SvgRect; cost: number; anchor: SvgPt; ring: number }
    const tryPlace = (w: number): Cand | null => {
      let best: Cand | null = null
      let acc = 0
      for (let si = 0; si < segs.length; si++) {
        const s = segs[si]
        const len = lens[si]
        for (const t of LABEL_T_STEPS) {
          const px = s.a[0] + (s.b[0] - s.a[0]) * t
          const py = s.a[1] + (s.b[1] - s.a[1]) * t
          const routeT = total > EPS ? (acc + len * t) / total : 0.5
          // On the line, then beside it (above/below horizontal runs, left/right of vertical runs).
          const offsets: [number, number, number][] = [[0, 0, 0]]
          for (let ring = 1; ring < RING_COST.length; ring++) {
            const extra = (ring - 1) * 1.3 * req.h
            const d = (s.vertical ? w / 2 : req.h / 2) + gap + extra
            if (s.vertical) offsets.push([d, 0, ring], [-d, 0, ring])
            else offsets.push([0, -d, ring], [0, d, ring])
          }
          for (const [ox, oy, ring] of offsets) {
            const cx = px + ox
            const cy = py + oy
            const rect = { x0: cx - w / 2, y0: cy - req.h / 2, x1: cx + w / 2, y1: cy + req.h / 2 }
            if (rect.x0 < bounds.x0 || rect.y0 < bounds.y0 || rect.x1 > bounds.x1 || rect.y1 > bounds.y1) continue
            let labelHit = 0
            for (const p of placed) labelHit += rectOverlapArea(rect, p)
            let lineHit = 0
            // Covering other buses, or another run of this same bus, hides lines the label explains.
            for (const o of allSegs) {
              if (o.busId === req.busId) continue
              lineHit += segmentCoverInRect(o.a, o.b, rect)
            }
            for (let oj = 0; oj < segs.length; oj++) {
              if (oj !== si) lineHit += segmentCoverInRect(segs[oj].a, segs[oj].b, rect)
            }
            let zoneHit = 0
            for (const z of avoidZones) zoneHit += rectOverlapArea(rect, z)
            // A pill shorter than its segment reads as attached to that run.
            const fitsSeg = len >= (s.vertical ? req.h : w) ? 0 : 1
            const cost =
              (labelHit / (pxUm * pxUm)) * 1000 +
              (lineHit / pxUm) * 6 +
              (zoneHit / (pxUm * pxUm)) * 0.5 +
              Math.abs(routeT - req.preferT) * 120 +
              RING_COST[ring] +
              fitsSeg * 40
            if (!best || cost < best.cost) best = { rect, cost, anchor: [px, py], ring }
          }
        }
        acc += len
      }
      return best
    }

    const freeOf = (rect: SvgRect): boolean => placed.every(p => rectOverlapArea(rect, p) <= EPS)
    let chosen = tryPlace(req.fullW)
    let compact = false
    if (!chosen || !freeOf(chosen.rect)) {
      const small = tryPlace(req.compactW)
      if (small && freeOf(small.rect)) {
        chosen = small
        compact = true
      } else {
        chosen = null
      }
    }
    if (!chosen) continue
    const { rect, anchor, ring } = chosen
    const leaderEnd: SvgPt = [
      Math.min(Math.max(anchor[0], rect.x0), rect.x1),
      Math.min(Math.max(anchor[1], rect.y0), rect.y1),
    ]
    placed.push({ x0: rect.x0 - pxUm, y0: rect.y0 - pxUm, x1: rect.x1 + pxUm, y1: rect.y1 + pxUm })
    out.set(req.busId, {
      busId: req.busId,
      cx: 0.5 * (rect.x0 + rect.x1),
      cy: 0.5 * (rect.y0 + rect.y1),
      w: rect.x1 - rect.x0,
      h: rect.y1 - rect.y0,
      compact,
      leader: ring >= 2 ? [anchor, leaderEnd] : null,
    })
  }
  return out
}

let measureCtx: CanvasRenderingContext2D | null | undefined
const widthCache = new Map<string, number>()

/** Pixel width of `text` at `fontPx` (bold UI font), cached; falls back to an estimate without canvas. */
export function measureLabelTextPx(text: string, fontPx: number): number {
  const key = `${fontPx}|${text}`
  const hit = widthCache.get(key)
  if (hit !== undefined) return hit
  if (measureCtx === undefined) {
    try {
      measureCtx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null
    } catch {
      measureCtx = null
    }
  }
  let w: number
  if (measureCtx) {
    measureCtx.font = `700 ${fontPx}px Pretendard, system-ui, sans-serif`
    w = measureCtx.measureText(text).width
  } else {
    w = text.length * fontPx * 0.62
  }
  if (widthCache.size > 4000) widthCache.clear()
  widthCache.set(key, w)
  return w
}

/** Dark or white text, whichever has the higher contrast on `hex`. */
export function readableTextOn(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return '#ffffff'
  const n = parseInt(m[1], 16)
  const lin = (c: number) => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
  // Equal WCAG contrast against #0f172a (L ≈ 0.0089) and white sits near L = 0.18.
  return L > 0.18 ? '#0f172a' : '#ffffff'
}

export function formatBusBits(bits: number): string {
  return `${Math.max(1, Math.round(bits))}b`
}
