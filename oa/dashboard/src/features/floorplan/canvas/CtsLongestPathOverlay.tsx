/**
 * SVG Routing-Shape Longest Path & Generated Point Overlay for CTS Review.
 *
 * Sits in an overlay `<svg className="fp-cts-longest-overlay">` above the WebGL
 * std-cell / CTS / net-route canvases (z-index 7) with `pointer-events: none` on
 * the root container so pan/zoom/macro selection remain unobstructed.
 */

import { useState, type MouseEvent as ReactMouseEvent } from 'react'
import { ChevronDown, ChevronUp, Cpu, Crosshair, Diamond, Route, X } from 'lucide-react'
import {
  buildOffsetPolylinePath,
  type CtsClockLongestPath,
  type CtsGeneratedPointMarker,
  type CtsLongestPathSinkScale,
  type CtsRoutePoint,
} from './ctsLongestPath'
import type { CanvasTool } from './types'
import { useTranslation } from 'react-i18next'

export interface CtsLongestPathHoverInfo {
  kind: 'path' | 'gen'
  path: CtsClockLongestPath
  genPoint?: CtsGeneratedPointMarker
  clientX: number
  clientY: number
}

export interface CtsLongestPathOverlayProps {
  paths: CtsClockLongestPath[]
  showGenPoints: boolean
  focusedClockId: number | null
  onSelectClockId: (clockId: number | null) => void
  onHoverInfo: (info: CtsLongestPathHoverInfo | null) => void
  tool: CanvasTool
  isOffscreenCapture: boolean
  isDarkTheme: boolean
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  k: number
  px: (n: number) => number
  screen: (x: number, y: number) => string
}

export interface PlacedLabelBox {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface RouteScreenSegment {
  x0: number
  y0: number
  x1: number
  y1: number
}

function boxOverlapArea(a: PlacedLabelBox, b: PlacedLabelBox): number {
  const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)
  if (ox <= 0) return 0
  const oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)
  if (oy <= 0) return 0
  return ox * oy
}

/** Exact Liang-Barsky clipped overlap length of a route segment against a padded AABB (in CSS px). */
function segmentBoxOverlapPx(seg: RouteScreenSegment, box: PlacedLabelBox, pad: number): number {
  const rx0 = box.x0 - pad
  const ry0 = box.y0 - pad
  const rx1 = box.x1 + pad
  const ry1 = box.y1 + pad
  const dx = seg.x1 - seg.x0
  const dy = seg.y1 - seg.y0
  let t0 = 0
  let t1 = 1
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q >= 0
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
    !clip(-dx, seg.x0 - rx0)
    || !clip(dx, rx1 - seg.x0)
    || !clip(-dy, seg.y0 - ry0)
    || !clip(dy, ry1 - seg.y0)
  ) {
    return 0
  }
  if (t1 < t0) return 0
  const segLen = Math.hypot(dx, dy)
  return Math.max(1, (t1 - t0) * segLen)
}

function segmentsProperlyCross(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  seg: RouteScreenSegment,
): boolean {
  // Ignore route segments that start/end right at the marker anchor itself
  if (
    Math.hypot(seg.x0 - ax, seg.y0 - ay) < 10
    || Math.hypot(seg.x1 - ax, seg.y1 - ay) < 10
  ) {
    return false
  }
  const cross = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    (px - ox) * (qy - oy) - (py - oy) * (qx - ox)
  const d1 = cross(ax, ay, bx, by, seg.x0, seg.y0)
  const d2 = cross(ax, ay, bx, by, seg.x1, seg.y1)
  const d3 = cross(seg.x0, seg.y0, seg.x1, seg.y1, ax, ay)
  const d4 = cross(seg.x0, seg.y0, seg.x1, seg.y1, bx, by)
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

/** Exact nearest border point on pill `[ox, oy, ox+pillW, oy+pillH]` to anchor `(0, 0)`. */
export function computePillLeaderEndpoint(ox: number, oy: number, pillW: number, pillH: number): [number, number] {
  return [
    Math.max(ox, Math.min(ox + pillW, 0)),
    Math.max(oy, Math.min(oy + pillH, 0)),
  ]
}

/**
 * Pick a clean screen-space offset `(dx, dy)` in CSS px so callout pills
 * (ROOT, GEN, final Sink END) avoid overlapping clock routing wires, markers,
 * other labels, and stay inside the visible viewport.
 */
export function allocateRouteSafePillOffset(params: {
  anchorSx: number
  anchorSy: number
  pillW: number
  pillH: number
  placedLabels: PlacedLabelBox[]
  routeSegments: readonly RouteScreenSegment[]
  markerBoxes: readonly PlacedLabelBox[]
  viewportBox?: PlacedLabelBox | null
  wirePadPx?: number
}): [number, number] {
  const {
    anchorSx,
    anchorSy,
    pillW,
    pillH,
    placedLabels,
    routeSegments,
    markerBoxes,
    viewportBox = null,
    wirePadPx = 7.5,
  } = params

  const rings = [14, 26, 42, 62, 86, 114]
  let bestDx = 14
  let bestDy = -pillH - 8
  let bestScore = Infinity

  const evaluate = (dx: number, dy: number) => {
    const box: PlacedLabelBox = {
      x0: anchorSx + dx,
      y0: anchorSy + dy,
      x1: anchorSx + dx + pillW,
      y1: anchorSy + dy + pillH,
    }
    const paddedBox: PlacedLabelBox = {
      x0: box.x0 - 3,
      y0: box.y0 - 3,
      x1: box.x1 + 3,
      y1: box.y1 + 3,
    }

    let score = 0
    // 1. Avoid covering any clock routing wire (highest priority)
    for (let i = 0; i < routeSegments.length; i++) {
      const ov = segmentBoxOverlapPx(routeSegments[i], box, wirePadPx)
      if (ov > 0) score += 600 + ov * 40
    }
    // 2. Avoid colliding with already-placed labels
    for (let i = 0; i < placedLabels.length; i++) {
      const area = boxOverlapArea(placedLabels[i], paddedBox)
      if (area > 0) score += 900 + area * 8
    }
    // 3. Avoid covering Root / Generated Point / Endpoint markers
    for (let i = 0; i < markerBoxes.length; i++) {
      const area = boxOverlapArea(markerBoxes[i], paddedBox)
      if (area > 0) score += 450 + area * 6
    }
    // 4. Keep inside visible canvas viewport
    if (viewportBox) {
      const outL = Math.max(0, viewportBox.x0 + 6 - box.x0)
      const outR = Math.max(0, box.x1 - (viewportBox.x1 - 6))
      const outT = Math.max(0, viewportBox.y0 + 6 - box.y0)
      const outB = Math.max(0, box.y1 - (viewportBox.y1 - 6))
      const outSum = outL + outR + outT + outB
      if (outSum > 0) score += 500 + outSum * 25
    }
    // 5. Prefer a side where the leader line does not cross a clock wire
    const [lx, ly] = computePillLeaderEndpoint(dx, dy, pillW, pillH)
    for (let i = 0; i < routeSegments.length; i++) {
      if (segmentsProperlyCross(anchorSx, anchorSy, anchorSx + lx, anchorSy + ly, routeSegments[i])) {
        score += 18
      }
    }
    // 6. Tie-breaker: stay compactly close to the anchor point
    score += Math.hypot(lx, ly) * 0.45

    if (score < bestScore) {
      bestScore = score
      bestDx = dx
      bestDy = dy
    }
  }

  for (const r of rings) {
    const diagY = Math.round(r * 0.5)
    evaluate(r, -pillH - diagY)
    evaluate(r, diagY)
    evaluate(-pillW - r, -pillH - diagY)
    evaluate(-pillW - r, diagY)
    evaluate(-pillW * 0.5, -pillH - r)
    evaluate(-pillW * 0.5, r)
    evaluate(r + 2, -pillH * 0.5)
    evaluate(-pillW - r - 2, -pillH * 0.5)
    // Horizontally shifted clearance for stepping past vertical trunks
    evaluate(r + 18, -pillH - r)
    evaluate(r + 18, r)
    evaluate(-pillW - r - 18, -pillH - r)
    evaluate(-pillW - r - 18, r)
  }

  placedLabels.push({
    x0: anchorSx + bestDx - 2,
    y0: anchorSy + bestDy - 2,
    x1: anchorSx + bestDx + pillW + 2,
    y1: anchorSy + bestDy + pillH + 2,
  })
  return [bestDx, bestDy]
}

function polylineToSvgD(pts: readonly CtsRoutePoint[]): string {
  if (pts.length === 0) return ''
  let d = `M ${pts[0].x} ${-pts[0].y}`
  for (let i = 1; i < pts.length; i++) {
    d += ` L ${pts[i].x} ${-pts[i].y}`
  }
  return d
}

interface ChevronMark {
  x: number
  y: number
  angleDeg: number
}

function computeRoutingChevrons(pts: readonly CtsRoutePoint[], k: number): ChevronMark[] {
  const out: ChevronMark[] = []
  const minSegPx = 44
  const stepPx = 115
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lenUm = Math.hypot(dx, dy)
    const lenPx = lenUm / Math.max(k, 1e-6)
    if (lenPx < minSegPx) continue
    const angleDeg = (Math.atan2(-dy, dx) * 180) / Math.PI
    const count = Math.min(4, Math.max(1, Math.floor(lenPx / stepPx)))
    for (let c = 1; c <= count; c++) {
      const t = c / (count + 1)
      out.push({
        x: a.x + dx * t,
        y: a.y + dy * t,
        angleDeg,
      })
    }
  }
  return out
}

export function CtsLongestPathOverlay({
  paths,
  showGenPoints,
  focusedClockId,
  onSelectClockId,
  onHoverInfo,
  tool,
  isOffscreenCapture,
  isDarkTheme,
  vbX,
  vbY,
  vbW,
  vbH,
  k,
  px,
  screen,
}: CtsLongestPathOverlayProps) {
  const { t } = useTranslation()
  const [hoveredClockId, setHoveredClockId] = useState<number | null>(null)
  if (paths.length === 0) return null

  const activeFocusId = hoveredClockId ?? focusedClockId
  const interactive = !isOffscreenCapture && tool === 'inspect'
  const haloColor = isDarkTheme ? '#090f1d' : '#ffffff'
  const genFill = isDarkTheme ? '#fbbf24' : '#f59e0b'
  const genInk = isDarkTheme ? '#0f172a' : '#1e293b'
  const pillBg = isDarkTheme ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.95)'
  const pillText = isDarkTheme ? '#f8fafc' : '#0f172a'
  const pillSub = isDarkTheme ? '#cbd5e1' : '#475569'

  // Render unfocused paths first, focused/hovered path last so it sits cleanly on top
  const indexedPaths = paths.map((p, idx) => ({ path: p, origIdx: idx }))
  const orderedPaths = [...indexedPaths].sort((a, b) => {
    const af = a.path.clockId === activeFocusId ? 1 : 0
    const bf = b.path.clockId === activeFocusId ? 1 : 0
    return af - bf
  })

  const laneGapUm = paths.length > 1 ? px(4.0) : 0
  const invK = 1 / Math.max(k, 1e-6)
  const toSx = (ux: number) => ux * invK
  const toSy = (uy: number) => -uy * invK
  const viewportBox: PlacedLabelBox = {
    x0: vbX * invK,
    y0: vbY * invK,
    x1: (vbX + vbW) * invK,
    y1: (vbY + vbH) * invK,
  }
  const placedLabels: PlacedLabelBox[] = []

  // Precompute shifted polylines & screen-space route segments so labels never cover clock routing
  const preparedPaths = orderedPaths.map(({ path: p, origIdx }) => {
    const laneShift = paths.length > 1
      ? (origIdx - (paths.length - 1) * 0.5) * laneGapUm
      : 0
    const shiftedPoly = buildOffsetPolylinePath(p.routedPolyline, laneShift)
    return { path: p, origIdx, shiftedPoly }
  })

  const routeScreenSegments: RouteScreenSegment[] = []
  for (const { shiftedPoly } of preparedPaths) {
    for (let i = 1; i < shiftedPoly.length; i++) {
      const a = shiftedPoly[i - 1]
      const b = shiftedPoly[i]
      routeScreenSegments.push({
        x0: toSx(a.x),
        y0: toSy(a.y),
        x1: toSx(b.x),
        y1: toSy(b.y),
      })
    }
  }

  // Deduplicate shared Root markers across selected paths
  const rootGroups = new Map<string, { xUm: number; yUm: number; clockName: string; rootPin: string; color: string; isFocused: boolean }>()
  for (const p of paths) {
    const rk = `${Math.round(p.rootPoint.xUm * 2)},${Math.round(p.rootPoint.yUm * 2)}`
    const isF = p.clockId === activeFocusId
    const prev = rootGroups.get(rk)
    if (!prev || isF) {
      rootGroups.set(rk, {
        xUm: p.rootPoint.xUm,
        yUm: p.rootPoint.yUm,
        clockName: p.rootPoint.clockName,
        rootPin: p.rootPoint.rootPin,
        color: p.color,
        isFocused: isF || Boolean(prev?.isFocused),
      })
    }
  }

  // Deduplicate shared Generated Point markers across selected paths (keeping target-clock priority)
  const genEntries: { gp: CtsGeneratedPointMarker; ownerPath: CtsClockLongestPath; isFocused: boolean }[] = []
  if (showGenPoints) {
    const genMap = new Map<number, { gp: CtsGeneratedPointMarker; ownerPath: CtsClockLongestPath; isFocused: boolean }>()
    for (const p of orderedPaths.map(x => x.path)) {
      const pFocused = p.clockId === activeFocusId
      for (const gp of p.generatedPoints) {
        const prev = genMap.get(gp.clockId)
        const promote =
          !prev ||
          (pFocused && !prev.isFocused) ||
          (gp.isTargetClock && !prev.gp.isTargetClock)
        if (promote) {
          genMap.set(gp.clockId, {
            gp: prev ? { ...gp, isTargetClock: gp.isTargetClock || prev.gp.isTargetClock } : gp,
            ownerPath: p,
            isFocused: pFocused || Boolean(prev?.isFocused),
          })
        }
      }
    }
    for (const entry of genMap.values()) genEntries.push(entry)
    genEntries.sort((a, b) => Number(a.isFocused) - Number(b.isFocused) || Number(a.gp.isTargetClock) - Number(b.gp.isTargetClock))
  }

  const showDetailedGenPins = paths.length <= 4

  // Collect all marker screen bounding boxes so no label covers a Root / Gen / Sink marker
  const markerBoxes: PlacedLabelBox[] = []
  for (const rt of rootGroups.values()) {
    const sx = toSx(rt.xUm)
    const sy = toSy(rt.yUm)
    markerBoxes.push({ x0: sx - 9, y0: sy - 9, x1: sx + 9, y1: sy + 9 })
  }
  for (const { gp } of genEntries) {
    const sx = toSx(gp.xUm)
    const sy = toSy(gp.yUm)
    markerBoxes.push({ x0: sx - 11, y0: sy - 11, x1: sx + 11, y1: sy + 11 })
  }
  for (const p of paths) {
    const sx = toSx(p.endPoint.xUm)
    const sy = toSy(p.endPoint.yUm)
    markerBoxes.push({ x0: sx - 11, y0: sy - 11, x1: sx + 11, y1: sy + 11 })
  }

  return (
    <svg
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      preserveAspectRatio="xMidYMid meet"
      className="fp-cts-longest-overlay"
      aria-label={t('CTS Target Clock Longest Path 오버레이')}
    >
      {/* 1. Orthogonal Routing Paths (halo + solid wire + directional chevrons) */}
      {preparedPaths.map(({ path: p, shiftedPoly }) => {
        const isFocused = p.clockId === activeFocusId
        const isDimmed = activeFocusId !== null && !isFocused
        const pathD = polylineToSvgD(shiftedPoly)
        const chevrons = computeRoutingChevrons(shiftedPoly, k)
        const mainW = px(isFocused ? 3.2 : 2.5)
        const haloW = px(isFocused ? 5.2 : 4.3)
        const rimW = px(isFocused ? 6.2 : 5.2)
        const rimColor = isDarkTheme ? 'rgba(2, 6, 23, 0.65)' : 'rgba(15, 23, 42, 0.18)'
        const opacity = isDimmed ? 0.22 : (isFocused ? 1 : 0.96)

        const handleMove = (e: ReactMouseEvent<SVGElement>) => {
          if (!interactive) return
          setHoveredClockId(p.clockId)
          onHoverInfo({ kind: 'path', path: p, clientX: e.clientX, clientY: e.clientY })
        }
        const handleLeave = () => {
          setHoveredClockId(prev => (prev === p.clockId ? null : prev))
          onHoverInfo(null)
        }
        const handleClick = (e: ReactMouseEvent<SVGElement>) => {
          if (!interactive) return
          e.stopPropagation()
          onSelectClockId(focusedClockId === p.clockId ? null : p.clockId)
        }

        return (
          <g key={`cts-lp-${p.clockId}`} opacity={opacity} className={`fp-cts-lp-group${isFocused ? ' is-focused' : ''}`}>
            {pathD && (
              <>
                {/* Wide invisible hit target for effortless hover/click */}
                {interactive && (
                  <path
                    d={pathD}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={px(14)}
                    strokeLinecap="square"
                    strokeLinejoin="miter"
                    style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                    onMouseMove={handleMove}
                    onMouseLeave={handleLeave}
                    onClick={handleClick}
                  />
                )}
                {/* Outer contrast shadow rim so the clock route pops over latency sinks & macros */}
                <path
                  d={pathD}
                  fill="none"
                  stroke={rimColor}
                  strokeWidth={rimW}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  pointerEvents="none"
                />
                {/* Crisp solid knockout casing */}
                <path
                  d={pathD}
                  fill="none"
                  stroke={haloColor}
                  strokeWidth={haloW}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  opacity={0.96}
                  pointerEvents="none"
                />
                {/* Bold main EDA clock route core */}
                <path
                  d={pathD}
                  fill="none"
                  stroke={p.color}
                  strokeWidth={mainW}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  pointerEvents="none"
                />
                {/* Crisp white directional chevrons embedded inside the bold route wire */}
                {chevrons.map((ch, ci) => (
                  <g key={`chv-${ci}`} transform={`${screen(ch.x, -ch.y)} rotate(${ch.angleDeg})`} pointerEvents="none">
                    <path
                      d="M -2.2 -1.7 L 1.3 0 L -2.2 1.7"
                      fill="none"
                      stroke="#ffffff"
                      strokeWidth={1.35}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      opacity={0.92}
                    />
                  </g>
                ))}
              </>
            )}
          </g>
        )
      })}

      {/* 2. Clock Root Source Markers (M / ROOT) */}
      {[...rootGroups.values()].map((rt, ri) => {
        const isDimmed = activeFocusId !== null && !rt.isFocused
        const label = `ROOT · ${rt.clockName}`
        const pillW = Math.min(180, Math.max(66, label.length * 6.3 + 14))
        const pillH = 18
        const [ox, oy] = allocateRouteSafePillOffset({
          anchorSx: toSx(rt.xUm),
          anchorSy: toSy(rt.yUm),
          pillW,
          pillH,
          placedLabels,
          routeSegments: routeScreenSegments,
          markerBoxes,
          viewportBox,
        })
        const [leaderEndX, leaderEndY] = computePillLeaderEndpoint(ox, oy, pillW, pillH)
        const showLeader = Math.hypot(leaderEndX, leaderEndY) > 7
        return (
          <g key={`cts-lp-root-${ri}`} transform={screen(rt.xUm, -rt.yUm)} opacity={isDimmed ? 0.35 : 1} pointerEvents="none">
            {showLeader && (
              <line
                x1={0}
                y1={0}
                x2={leaderEndX}
                y2={leaderEndY}
                stroke={rt.color}
                strokeWidth={1.2}
                strokeDasharray="2.5 2"
                opacity={0.78}
              />
            )}
            <circle r={5.4} fill={haloColor} stroke={rt.color} strokeWidth={1.9} />
            <circle r={2.4} fill={rt.color} />
            <g transform={`translate(${ox}, ${oy})`}>
              <rect x={0} y={0} width={pillW} height={pillH} rx={4} fill={pillBg} stroke={rt.color} strokeWidth={1.2} />
              <text x={6} y={12.5} fontSize={10} fontWeight={700} fill={pillText} fontFamily="var(--font-mono)">
                {label.length > 26 ? `${label.slice(0, 25)}…` : label}
              </text>
            </g>
          </g>
        )
      })}

      {/* 3. Generated Point Markers (G / GEN — crisp high-visibility diamond + pin callout) */}
      {showGenPoints && genEntries.map(({ gp, ownerPath, isFocused }) => {
        const isDimmed = activeFocusId !== null && !isFocused
        const sz = gp.isTargetClock || isFocused ? 8.5 : 6.8
        const ruleTxt = gp.genRule ? ` (${gp.genRule})` : ''
        const titleTxt = `GEN · ${gp.clockName}${ruleTxt}`
        const subTxt = (isFocused || showDetailedGenPins) && gp.rootPin ? gp.rootPin : ''
        const line1Len = Math.min(28, titleTxt.length)
        const line2Len = Math.min(30, subTxt.length)
        const pillW = Math.min(206, Math.max(76, Math.max(line1Len * 6.3, line2Len * 5.6) + 16))
        const pillH = subTxt ? 30 : 18
        const [ox, oy] = allocateRouteSafePillOffset({
          anchorSx: toSx(gp.xUm),
          anchorSy: toSy(gp.yUm),
          pillW,
          pillH,
          placedLabels,
          routeSegments: routeScreenSegments,
          markerBoxes,
          viewportBox,
        })
        const [leaderEndX, leaderEndY] = computePillLeaderEndpoint(ox, oy, pillW, pillH)

        return (
          <g
            key={`cts-lp-gen-${gp.clockId}`}
            transform={screen(gp.xUm, -gp.yUm)}
            opacity={isDimmed ? 0.3 : 1}
            style={interactive ? { pointerEvents: 'auto', cursor: 'pointer' } : { pointerEvents: 'none' }}
            onMouseMove={e => {
              if (!interactive) return
              setHoveredClockId(ownerPath.clockId)
              onHoverInfo({ kind: 'gen', path: ownerPath, genPoint: gp, clientX: e.clientX, clientY: e.clientY })
            }}
            onMouseLeave={() => {
              setHoveredClockId(prev => (prev === ownerPath.clockId ? null : prev))
              onHoverInfo(null)
            }}
            onClick={e => {
              if (!interactive) return
              e.stopPropagation()
              onSelectClockId(focusedClockId === ownerPath.clockId ? null : ownerPath.clockId)
            }}
          >
            {/* Leader connector from Generated Point diamond to callout pill */}
            <line
              x1={0}
              y1={0}
              x2={leaderEndX}
              y2={leaderEndY}
              stroke={genFill}
              strokeWidth={1.2}
              strokeDasharray="2.5 2"
              opacity={0.85}
            />
            {/* Outer target halo ring for target clock's own Generated Point */}
            {(gp.isTargetClock || isFocused) && (
              <circle
                cx={0}
                cy={0}
                r={sz + 4.5}
                fill={genFill}
                fillOpacity={0.12}
                stroke={genFill}
                strokeOpacity={0.7}
                strokeWidth={1.1}
              />
            )}
            {/* High-contrast diamond marker */}
            <polygon
              points={`0,${-sz - 1.5} ${sz + 1.5},0 0,${sz + 1.5} ${-sz - 1.5},0`}
              fill={haloColor}
            />
            <polygon
              points={`0,${-sz} ${sz},0 0,${sz} ${-sz},0`}
              fill={genFill}
              stroke={ownerPath.color}
              strokeWidth={1.8}
            />
            <text
              x={0}
              y={3.2}
              textAnchor="middle"
              fontSize={9}
              fontWeight={800}
              fill={genInk}
              fontFamily="var(--font-mono)"
            >
              G
            </text>
            {/* Generated Point callout pill */}
            <g transform={`translate(${ox}, ${oy})`}>
              <rect
                x={0}
                y={0}
                width={pillW}
                height={pillH}
                rx={4}
                fill={pillBg}
                stroke={genFill}
                strokeOpacity={gp.isTargetClock || isFocused ? 0.85 : 0.55}
                strokeWidth={gp.isTargetClock || isFocused ? 1.2 : 1}
              />
              <rect x={0} y={0} width={3.5} height={pillH} rx={2} fill={genFill} />
              <text x={8} y={12.5} fontSize={10} fontWeight={700} fill={pillText} fontFamily="var(--font-mono)">
                {titleTxt.length > 28 ? `${titleTxt.slice(0, 27)}…` : titleTxt}
              </text>
              {subTxt && (
                <text x={8} y={24.5} fontSize={9} fill={pillSub} fontFamily="var(--font-mono)">
                  {subTxt.length > 30 ? `${subTxt.slice(0, 29)}…` : subTxt}
                </text>
              )}
            </g>
          </g>
        )
      })}

      {/* 4. Longest Sink Endpoint Markers (END + Latency pill) */}
      {orderedPaths.map(({ path: p }) => {
        const isFocused = p.clockId === activeFocusId
        const isDimmed = activeFocusId !== null && !isFocused
        const metricTxt = p.arrivalPs !== null
          ? `${p.arrivalPs.toFixed(0)}ps · L${p.depth}`
          : `${Math.round(p.totalManhattanUm)}µm · L${p.depth}`
        const endTxt = `${p.clockName} · ${metricTxt}`
        const pillW = Math.min(208, Math.max(78, endTxt.length * 6.2 + 16))
        const pillH = 19
        const showEndPill = isFocused || paths.length <= 8
        const [ox, oy] = showEndPill
          ? allocateRouteSafePillOffset({
              anchorSx: toSx(p.endPoint.xUm),
              anchorSy: toSy(p.endPoint.yUm),
              pillW,
              pillH,
              placedLabels,
              routeSegments: routeScreenSegments,
              markerBoxes,
              viewportBox,
            })
          : [14, -10]
        const [endLeaderX, endLeaderY] = computePillLeaderEndpoint(ox, oy, pillW, pillH)
        const showEndLeader = showEndPill && Math.hypot(endLeaderX, endLeaderY) > 7

        return (
          <g
            key={`cts-lp-end-${p.clockId}`}
            transform={screen(p.endPoint.xUm, -p.endPoint.yUm)}
            opacity={isDimmed ? 0.28 : 1}
            style={interactive ? { pointerEvents: 'auto', cursor: 'pointer' } : { pointerEvents: 'none' }}
            onMouseMove={e => {
              if (!interactive) return
              setHoveredClockId(p.clockId)
              onHoverInfo({ kind: 'path', path: p, clientX: e.clientX, clientY: e.clientY })
            }}
            onMouseLeave={() => {
              setHoveredClockId(prev => (prev === p.clockId ? null : prev))
              onHoverInfo(null)
            }}
            onClick={e => {
              if (!interactive) return
              e.stopPropagation()
              onSelectClockId(focusedClockId === p.clockId ? null : p.clockId)
            }}
          >
            {showEndLeader && (
              <line
                x1={0}
                y1={0}
                x2={endLeaderX}
                y2={endLeaderY}
                stroke={p.color}
                strokeWidth={1.3}
                strokeDasharray="2.5 2"
                opacity={0.85}
              />
            )}
            {/* High-contrast crosshair ring (endpoint sink) */}
            <circle r={5.4} fill={haloColor} fillOpacity={0.94} stroke={p.color} strokeWidth={1.8} />
            <line x1={-8.8} y1={0} x2={-5.4} y2={0} stroke={p.color} strokeWidth={1.4} strokeLinecap="round" />
            <line x1={5.4} y1={0} x2={8.8} y2={0} stroke={p.color} strokeWidth={1.4} strokeLinecap="round" />
            <line x1={0} y1={-8.8} x2={0} y2={-5.4} stroke={p.color} strokeWidth={1.4} strokeLinecap="round" />
            <line x1={0} y1={5.4} x2={0} y2={8.8} stroke={p.color} strokeWidth={1.4} strokeLinecap="round" />
            <circle r={2.0} fill={p.color} />

            {/* Endpoint summary pill */}
            {showEndPill && (
              <g transform={`translate(${ox}, ${oy})`}>
                <rect x={0} y={0} width={pillW} height={pillH} rx={4} fill={p.color} stroke={haloColor} strokeWidth={1.3} />
                <text x={7} y={13} fontSize={10} fontWeight={700} fill="#ffffff" fontFamily="var(--font-mono)">
                  {endTxt.length > 30 ? `${endTxt.slice(0, 29)}…` : endTxt}
                </text>
              </g>
            )}
          </g>
        )
      })}
    </svg>
  )
}

export interface CtsLongestPathBarProps {
  paths: CtsClockLongestPath[]
  showGenPoints: boolean
  showPathSinks?: boolean
  sinkScale?: CtsLongestPathSinkScale | null
  focusedClockId: number | null
  onToggleFocus: (clockId: number) => void
  onFocusPath: (clockId: number) => void
  onRemoveClock: (clockId: number) => void
  onToggleGenPoints: () => void
  onTogglePathSinks?: () => void
  onFitAll: () => void
  onClearAll: () => void
  elevatedAboveHud?: boolean
}

export function CtsLongestPathBar({
  paths,
  showGenPoints,
  showPathSinks = true,
  sinkScale = null,
  focusedClockId,
  onToggleFocus,
  onFocusPath,
  onRemoveClock,
  onToggleGenPoints,
  onTogglePathSinks,
  onFitAll,
  onClearAll,
  elevatedAboveHud = false,
}: CtsLongestPathBarProps) {
  const { t } = useTranslation()
  const [collapsed, setCollapsed] = useState(false)
  if (paths.length === 0) return null

  return (
    <div
      className={`fp-cts-lp-bar${elevatedAboveHud ? ' is-above-hud' : ''}${collapsed ? ' is-collapsed' : ''}`}
      role="region"
      aria-label={t('선택된 Target Clock Longest Path 요약')}
      onPointerDown={e => e.stopPropagation()}
    >
      <div className="fp-cts-lp-bar-head">
        <button
          type="button"
          className="fp-cts-lp-bar-title"
          aria-expanded={!collapsed}
          title={collapsed ? t('Target Clock 목록 펼치기') : t('Target Clock 목록 접기')}
          onClick={() => setCollapsed(v => !v)}
        >
          <Route size={12} aria-hidden="true" />
          <span>Longest Path ({paths.length})</span>
          {collapsed ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        </button>
        <div className="fp-cts-lp-bar-actions">
          <button
            type="button"
            className={`fp-cts-lp-bar-btn${showGenPoints ? ' is-on' : ''}`}
            aria-pressed={showGenPoints}
            title={t('Generated Point 마커 표시 켜기/끄기')}
            onClick={onToggleGenPoints}
          >
            <Diamond size={11} aria-hidden="true" />
            <span>Gen Point</span>
          </button>
          {onTogglePathSinks && (
            <button
              type="button"
              className={`fp-cts-lp-bar-btn${showPathSinks ? ' is-on' : ''}`}
              aria-pressed={showPathSinks}
              title={t('선택된 Clock의 Sink Pin · Cell 표시 켜기/끄기')}
              onClick={onTogglePathSinks}
            >
              <Cpu size={11} aria-hidden="true" />
              <span>Sink</span>
            </button>
          )}
          <button
            type="button"
            className="fp-cts-lp-bar-btn"
            title={t('선택된 Longest Path 전체 화면 맞춤')}
            onClick={onFitAll}
          >
            <Crosshair size={11} aria-hidden="true" />
            <span>{t('맞춤')}</span>
          </button>
          <button
            type="button"
            className="fp-cts-lp-bar-btn is-clear"
            title={t('Longest Path 모두 지우기')}
            onClick={onClearAll}
          >
            <X size={11} aria-hidden="true" />
            <span>{t('해제')}</span>
          </button>
        </div>
      </div>

      {!collapsed && <div className="fp-cts-lp-chips">
        {paths.map(p => {
          const isF = focusedClockId === p.clockId
          const metric = p.arrivalPs !== null
            ? `${p.arrivalPs.toFixed(0)}ps`
            : `${Math.round(p.totalManhattanUm)}µm`
          return (
            <div
              key={p.clockId}
              className={`fp-cts-lp-chip${isF ? ' is-focused' : ''}`}
              style={{ borderColor: isF ? p.color : undefined }}
            >
              <button
                type="button"
                className="fp-cts-lp-chip-main"
                title={t('{{clockName}} · Longest {{metric}} (L{{depth}}, {{totalManhattanUm}}µm) · Sink {{sinkCount}}개{{macroSinkCount}} · Gen Points {{generatedPointCount}}개 · 클릭: 강조 / 더블클릭: 줌', { clockName: p.clockName, metric, depth: p.depth, totalManhattanUm: Math.round(p.totalManhattanUm), sinkCount: p.sinkCount.toLocaleString(), macroSinkCount: p.macroSinkCount > 0 ? ` (Macro ${p.macroSinkCount})` : '', generatedPointCount: p.generatedPoints.length })}
                onClick={() => onToggleFocus(p.clockId)}
                onDoubleClick={() => onFocusPath(p.clockId)}
              >
                <i className="fp-cts-dot" style={{ background: p.color }} aria-hidden="true" />
                <em className={`fp-cts-mg-badge ${p.isGenerated ? 'is-g' : 'is-m'}`}>{p.isGenerated ? 'G' : 'M'}</em>
                <strong className="fp-cts-lp-chip-name">{p.clockName}</strong>
                <span className="fp-cts-lp-chip-metric">{metric}</span>
                <span className="fp-cts-lp-chip-len">{Math.round(p.totalManhattanUm)}µm</span>
                {p.generatedPoints.length > 0 && (
                  <span className="fp-cts-lp-chip-gen" title={t('Generated Point {{count}}개', { count: p.generatedPoints.length })}>
                    ◆{p.generatedPoints.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="fp-cts-lp-chip-act"
                aria-label={t('{{clockName}} 경로로 줌', { clockName: p.clockName })}
                title={t('{{clockName}} 경로로 화면 맞춤', { clockName: p.clockName })}
                onClick={() => onFocusPath(p.clockId)}
              >
                <Crosshair size={10} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="fp-cts-lp-chip-act is-del"
                aria-label={t('{{path}} 제거', { path: p.clockName })}
                title={t('선택 해제')}
                onClick={() => onRemoveClock(p.clockId)}
              >
                <X size={10} aria-hidden="true" />
              </button>
            </div>
          )
        })}
      </div>}
      {!collapsed && showPathSinks && sinkScale && (
        <div className="fp-cts-lp-sink-legend" aria-label={sinkScale.hasLatency ? t('Sink Latency 색상 범례') : t('Sink Depth 색상 범례')}>
          <span className="fp-cts-lp-sink-legend-lbl">
            {sinkScale.hasLatency ? 'Sink Latency' : 'Sink Depth'}
          </span>
          <span className="fp-cts-lp-sink-legend-val">
            {sinkScale.hasLatency ? `${Math.round(sinkScale.minLat)}ps` : `L${sinkScale.minDepth}`}
          </span>
          <span className="fp-cts-lp-sink-legend-bar" aria-hidden="true" />
          <span className="fp-cts-lp-sink-legend-val">
            {sinkScale.hasLatency ? `${Math.round(sinkScale.maxLat)}ps` : `L${sinkScale.maxDepth}`}
          </span>
        </div>
      )}
    </div>
  )
}
