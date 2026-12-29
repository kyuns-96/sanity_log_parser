import type { ReactNode } from 'react'

export interface SvgClipRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface ClippedDashSegment {
  x1: number
  y1: number
  x2: number
  y2: number
  /** Distance from polyline start to (x1, y1) in SVG world units, used to keep dash phase locked during pan/zoom. */
  offsetDist: number
}

/**
 * Screen-space perimeter threshold above which dashed strokes are viewport-clipped.
 * Below this threshold the browser generates at most ~500 dash segments; above it
 * (e.g. zoom up to 2000x where a single block perimeter reaches 10^6 screen px),
 * unclipped SVG `stroke-dasharray` forces Skia to tessellate 100k+ off-screen dashes per frame.
 */
export const DASH_CLIP_THRESHOLD_PX = 4096

export function makeSvgClipRect(
  vbX: number,
  vbY: number,
  vbW: number,
  vbH: number,
  padUm: number,
): SvgClipRect {
  return {
    x0: vbX - padUm,
    y0: vbY - padUm,
    x1: vbX + vbW + padUm,
    y1: vbY + vbH + padUm,
  }
}

export function bboxIntersectsRect(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rect: SvgClipRect,
): boolean {
  return x1 >= rect.x0 && x0 <= rect.x1 && y1 >= rect.y0 && y0 <= rect.y1
}

export function pointInRect(x: number, y: number, rect: SvgClipRect): boolean {
  return x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1
}

export function clipSegmentToRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: SvgClipRect,
): { x1: number; y1: number; x2: number; y2: number; startDist: number } | null {
  const dx = x2 - x1
  const dy = y2 - y1
  let t0 = 0
  let t1 = 1

  const clipEdge = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0
    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    return true
  }

  if (
    !clipEdge(-dx, x1 - rect.x0) ||
    !clipEdge(dx, rect.x1 - x1) ||
    !clipEdge(-dy, y1 - rect.y0) ||
    !clipEdge(dy, rect.y1 - y1)
  ) {
    return null
  }
  if (t0 > t1) return null
  const len = Math.hypot(dx, dy)
  return {
    x1: x1 + t0 * dx,
    y1: y1 + t0 * dy,
    x2: x1 + t1 * dx,
    y2: y1 + t1 * dy,
    startDist: t0 * len,
  }
}

export function clipPolylineToRect(
  pts: readonly [number, number][],
  closed: boolean,
  rect: SvgClipRect,
): ClippedDashSegment[] {
  const n = pts.length
  if (n < 2) return []
  const segCount = closed ? n : n - 1
  const out: ClippedDashSegment[] = []
  let cumDist = 0
  for (let i = 0; i < segCount; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % n]
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (segLen > 1e-9) {
      const clipped = clipSegmentToRect(a[0], a[1], b[0], b[1], rect)
      if (clipped) {
        out.push({
          x1: clipped.x1,
          y1: clipped.y1,
          x2: clipped.x2,
          y2: clipped.y2,
          offsetDist: cumDist + clipped.startDist,
        })
      }
      cumDist += segLen
    }
  }
  return out
}

export function polylinePerimeter(pts: readonly [number, number][], closed: boolean): number {
  const n = pts.length
  if (n < 2) return 0
  const segCount = closed ? n : n - 1
  let total = 0
  for (let i = 0; i < segCount; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % n]
    total += Math.hypot(b[0] - a[0], b[1] - a[1])
  }
  return total
}

export function svgRectCorners(x0: number, y0: number, x1: number, y1: number): [number, number][] {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ]
}

/**
 * Sutherland-Hodgman polygon clip against an axis-aligned SVG viewport rect.
 * Intended for fill-only overlays (e.g. diagonal hatch patterns) so huge off-screen
 * polygons are never rasterized at 2000x zoom.
 */
export function clipPolygonToRect(
  pts: readonly [number, number][],
  rect: SvgClipRect,
): [number, number][] {
  if (pts.length < 3) return []
  let current: [number, number][] = pts.map(([x, y]) => [x, y])

  const clipSide = (
    inside: (p: [number, number]) => boolean,
    intersect: (a: [number, number], b: [number, number]) => [number, number],
  ) => {
    if (current.length === 0) return
    const next: [number, number][] = []
    let prev = current[current.length - 1]
    let prevIn = inside(prev)
    for (let i = 0; i < current.length; i++) {
      const curr = current[i]
      const currIn = inside(curr)
      if (currIn) {
        if (!prevIn) next.push(intersect(prev, curr))
        next.push(curr)
      } else if (prevIn) {
        next.push(intersect(prev, curr))
      }
      prev = curr
      prevIn = currIn
    }
    current = next
  }

  clipSide(
    p => p[0] >= rect.x0,
    (a, b) => {
      const dx = b[0] - a[0]
      const t = Math.abs(dx) < 1e-12 ? 0 : (rect.x0 - a[0]) / dx
      return [rect.x0, a[1] + t * (b[1] - a[1])]
    },
  )
  clipSide(
    p => p[0] <= rect.x1,
    (a, b) => {
      const dx = b[0] - a[0]
      const t = Math.abs(dx) < 1e-12 ? 0 : (rect.x1 - a[0]) / dx
      return [rect.x1, a[1] + t * (b[1] - a[1])]
    },
  )
  clipSide(
    p => p[1] >= rect.y0,
    (a, b) => {
      const dy = b[1] - a[1]
      const t = Math.abs(dy) < 1e-12 ? 0 : (rect.y0 - a[1]) / dy
      return [a[0] + t * (b[0] - a[0]), rect.y0]
    },
  )
  clipSide(
    p => p[1] <= rect.y1,
    (a, b) => {
      const dy = b[1] - a[1]
      const t = Math.abs(dy) < 1e-12 ? 0 : (rect.y1 - a[1]) / dy
      return [a[0] + t * (b[0] - a[0]), rect.y1]
    },
  )

  return current.length >= 3 ? current : []
}

export function svgPointsAttr(pts: readonly [number, number][]): string {
  return pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ')
}

export function renderClippedDashedPolyline(opts: {
  keyPrefix: string
  svgPts: readonly [number, number][]
  closed: boolean
  clipRect: SvgClipRect
  dashArray: string
  dashPeriod: number
  strokeWidth: number
  stroke?: string
  strokeOpacity?: number
  className?: string
  strokeLinecap?: 'round' | 'butt' | 'square'
  strokeLinejoin?: 'round' | 'miter' | 'bevel'
}) {
  const segs = clipPolylineToRect(opts.svgPts, opts.closed, opts.clipRect)
  if (segs.length === 0) return null
  const { dashPeriod } = opts
  return segs.map((seg, i) => (
    <line
      key={`${opts.keyPrefix}-${i}`}
      x1={seg.x1}
      y1={seg.y1}
      x2={seg.x2}
      y2={seg.y2}
      className={opts.className}
      fill="none"
      stroke={opts.stroke}
      strokeOpacity={opts.strokeOpacity}
      strokeWidth={opts.strokeWidth}
      strokeDasharray={opts.dashArray}
      strokeDashoffset={dashPeriod > 0 ? -(seg.offsetDist % dashPeriod) : undefined}
      strokeLinecap={opts.strokeLinecap}
      strokeLinejoin={opts.strokeLinejoin}
      pointerEvents="none"
    />
  ))
}

export function renderClippedDashedSegment(opts: {
  key?: string | number
  x1: number
  y1: number
  x2: number
  y2: number
  clipRect?: SvgClipRect | null
  k: number
  dashArray?: string
  dashPeriod?: number
  strokeWidth: number
  stroke?: string
  strokeOpacity?: number
  className?: string
  strokeLinecap?: 'round' | 'butt' | 'square'
  pointerEvents?: 'none' | 'auto' | 'stroke' | 'all'
}) {
  const len = Math.hypot(opts.x2 - opts.x1, opts.y2 - opts.y1)
  const needsClip = Boolean(opts.dashArray && opts.clipRect && opts.k > 0 && len / opts.k > DASH_CLIP_THRESHOLD_PX)
  const clipped = needsClip && opts.clipRect
    ? clipSegmentToRect(opts.x1, opts.y1, opts.x2, opts.y2, opts.clipRect)
    : { x1: opts.x1, y1: opts.y1, x2: opts.x2, y2: opts.y2, startDist: 0 }
  if (!clipped) return null
  const period = opts.dashPeriod ?? 0
  return (
    <line
      key={opts.key}
      x1={clipped.x1}
      y1={clipped.y1}
      x2={clipped.x2}
      y2={clipped.y2}
      className={opts.className}
      stroke={opts.stroke}
      strokeOpacity={opts.strokeOpacity}
      strokeWidth={opts.strokeWidth}
      strokeDasharray={opts.dashArray}
      strokeDashoffset={opts.dashArray && clipped.startDist > 0 && period > 0 ? -(clipped.startDist % period) : undefined}
      strokeLinecap={opts.strokeLinecap}
      pointerEvents={opts.pointerEvents ?? 'none'}
    />
  )
}

export function renderClippedHatchPolygon(opts: {
  svgPts: readonly [number, number][]
  svgPointsStr: string
  svgBbox: SvgClipRect
  fillUrl: string
  vbW: number
  vbH: number
  clipRect: SvgClipRect
  className?: string
}) {
  const { svgBbox, clipRect } = opts
  if (!bboxIntersectsRect(svgBbox.x0, svgBbox.y0, svgBbox.x1, svgBbox.y1, clipRect)) return null
  if (svgBbox.x1 - svgBbox.x0 <= opts.vbW * 2 && svgBbox.y1 - svgBbox.y0 <= opts.vbH * 2) {
    return (
      <polygon
        points={opts.svgPointsStr}
        className={opts.className}
        fill={opts.fillUrl}
        stroke="none"
        pointerEvents="none"
      />
    )
  }
  const clipped = clipPolygonToRect(opts.svgPts, clipRect)
  if (clipped.length < 3) return null
  return (
    <polygon
      points={svgPointsAttr(clipped)}
      className={opts.className}
      fill={opts.fillUrl}
      stroke="none"
      pointerEvents="none"
    />
  )
}

export function renderClippedHatchRect(opts: {
  x: number
  y: number
  width: number
  height: number
  fillUrl: string
  vbW: number
  vbH: number
  clipRect: SvgClipRect
  className?: string
}) {
  const x0 = opts.x
  const y0 = opts.y
  const x1 = opts.x + opts.width
  const y1 = opts.y + opts.height
  const { clipRect } = opts
  if (!bboxIntersectsRect(x0, y0, x1, y1, clipRect)) return null
  if (opts.width <= opts.vbW * 2 && opts.height <= opts.vbH * 2) {
    return (
      <rect
        x={x0}
        y={y0}
        width={opts.width}
        height={opts.height}
        className={opts.className}
        fill={opts.fillUrl}
        stroke="none"
        pointerEvents="none"
      />
    )
  }
  const ix0 = Math.max(x0, clipRect.x0)
  const iy0 = Math.max(y0, clipRect.y0)
  const ix1 = Math.min(x1, clipRect.x1)
  const iy1 = Math.min(y1, clipRect.y1)
  if (ix1 <= ix0 || iy1 <= iy0) return null
  return (
    <rect
      x={ix0}
      y={iy0}
      width={ix1 - ix0}
      height={iy1 - iy0}
      className={opts.className}
      fill={opts.fillUrl}
      stroke="none"
      pointerEvents="none"
    />
  )
}

/** Shared `<defs>` grid & hatch patterns for the Block Floorplan SVG world. */
export function FloorplanSvgGridAndHatchDefs(props: {
  uid: string
  gridMinor: number
  gridMajor: number
  k: number
  strokeWidthUm: number
  diePoints: string
  children?: ReactNode
}) {
  const { uid, gridMinor, gridMajor, k, strokeWidthUm, diePoints, children } = props
  return (
    <defs>
      <pattern id={`${uid}-grid-minor`} width={gridMinor} height={gridMinor} patternUnits="userSpaceOnUse">
        <path d={`M ${gridMinor} 0 L 0 0 0 ${gridMinor}`} className="fp-grid-minor" strokeWidth={strokeWidthUm} />
      </pattern>
      <pattern id={`${uid}-grid-major`} width={gridMajor} height={gridMajor} patternUnits="userSpaceOnUse">
        <path d={`M ${gridMajor} 0 L 0 0 0 ${gridMajor}`} className="fp-grid-major" strokeWidth={strokeWidthUm} />
      </pattern>
      <pattern id={`${uid}-hatch-danger`} width={6} height={6} patternUnits="userSpaceOnUse" patternTransform={`scale(${k}) rotate(45)`}>
        <line x1={0} y1={0} x2={0} y2={6} className="fp-hatch-danger" strokeWidth={1.25} />
      </pattern>
      <pattern id={`${uid}-hatch-warn`} width={7} height={7} patternUnits="userSpaceOnUse" patternTransform={`scale(${k}) rotate(45)`}>
        <line x1={0} y1={0} x2={0} y2={7} className="fp-hatch-warn" strokeWidth={1} />
      </pattern>
      <pattern id={`${uid}-hatch-partial`} width={9} height={9} patternUnits="userSpaceOnUse" patternTransform={`scale(${k})`}>
        <circle cx={2.5} cy={2.5} r={1.1} className="fp-hatch-partial" />
        <circle cx={7} cy={7} r={1.1} className="fp-hatch-partial" />
      </pattern>
      <clipPath id={`${uid}-die`}>
        <polygon points={diePoints} />
      </clipPath>
      {children}
    </defs>
  )
}

/** Shared `<defs>` diagonal hatch patterns for TOP Floorplan SVG stage. */
export function TopSvgHatchDefs(props: {
  invScale: number
  isDark: boolean
  blackboxPatternId?: string
  errorPatternId?: string
}) {
  const {
    invScale,
    isDark,
    blackboxPatternId = 'fp-top-bb-hatch',
    errorPatternId = 'fp-top-err-hatch',
  } = props
  return (
    <defs>
      <pattern id={blackboxPatternId} width={14} height={14} patternUnits="userSpaceOnUse" patternTransform={`scale(${invScale}) rotate(45)`}>
        <line x1="0" y1="0" x2="0" y2={14} stroke={isDark ? 'rgba(148,163,184,0.2)' : 'rgba(71,85,105,0.14)'} strokeWidth={1.5} />
      </pattern>
      <pattern id={errorPatternId} width={10} height={10} patternUnits="userSpaceOnUse" patternTransform={`scale(${invScale}) rotate(-45)`}>
        <line x1="0" y1="0" x2="0" y2={10} stroke="rgba(220,38,38,0.45)" strokeWidth={2.5} />
      </pattern>
    </defs>
  )
}
