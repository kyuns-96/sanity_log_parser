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

interface PlacedLabelBox {
  x0: number
  y0: number
  x1: number
  y1: number
}

function boxesOverlap(a: PlacedLabelBox, b: PlacedLabelBox): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0
}

/** Pick a clean screen-space offset `(dx, dy)` in CSS px so callout pills avoid colliding. */
function allocatePillOffset(
  anchorX: number,
  anchorY: number,
  pillW: number,
  pillH: number,
  k: number,
  placed: PlacedLabelBox[],
  candidates: readonly [number, number][],
): [number, number] {
  const sx = anchorX / Math.max(k, 1e-6)
  const sy = -anchorY / Math.max(k, 1e-6)
  for (const [dx, dy] of candidates) {
    const box: PlacedLabelBox = {
      x0: sx + dx - 2,
      y0: sy + dy - 2,
      x1: sx + dx + pillW + 2,
      y1: sy + dy + pillH + 2,
    }
    if (!placed.some(p => boxesOverlap(p, box))) {
      placed.push(box)
      return [dx, dy]
    }
  }
  const [fx, fy] = candidates[0]
  placed.push({ x0: sx + fx, y0: sy + fy, x1: sx + fx + pillW, y1: sy + fy + pillH })
  return [fx, fy]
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

  const laneGapUm = paths.length > 1 ? px(5.2) : 0
  const placedLabels: PlacedLabelBox[] = []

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

  return (
    <svg
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      preserveAspectRatio="xMidYMid meet"
      className="fp-cts-longest-overlay"
      aria-label="CTS Target Clock Longest Path 오버레이"
    >
      {/* 1. Orthogonal Routing Paths (halo + solid wire + directional chevrons) */}
      {orderedPaths.map(({ path: p, origIdx }) => {
        const isFocused = p.clockId === activeFocusId
        const isDimmed = activeFocusId !== null && !isFocused
        const laneShift = paths.length > 1
          ? (origIdx - (paths.length - 1) * 0.5) * laneGapUm
          : 0
        const shiftedPoly = buildOffsetPolylinePath(p.routedPolyline, laneShift)
        const pathD = polylineToSvgD(shiftedPoly)
        const chevrons = computeRoutingChevrons(shiftedPoly, k)
        const mainW = px(isFocused ? 4.6 : 3.6)
        const haloW = px(isFocused ? 8.0 : 6.6)
        const rimW = px(isFocused ? 10.0 : 8.4)
        const rimColor = isDarkTheme ? 'rgba(2, 6, 23, 0.78)' : 'rgba(15, 23, 42, 0.26)'
        const opacity = isDimmed ? 0.22 : (isFocused ? 1 : 0.97)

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
                      d="M -2.6 -2.1 L 1.6 0 L -2.6 2.1"
                      fill="none"
                      stroke="#ffffff"
                      strokeWidth={1.65}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      opacity={0.94}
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
        const [ox, oy] = allocatePillOffset(
          rt.xUm,
          rt.yUm,
          pillW,
          pillH,
          k,
          placedLabels,
          [[10, -22], [10, 8], [-pillW - 10, -22], [-pillW - 10, 8]],
        )
        return (
          <g key={`cts-lp-root-${ri}`} transform={screen(rt.xUm, -rt.yUm)} opacity={isDimmed ? 0.35 : 1} pointerEvents="none">
            <circle r={6.4} fill={haloColor} stroke={rt.color} strokeWidth={2.2} />
            <circle r={2.8} fill={rt.color} />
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
        const [ox, oy] = allocatePillOffset(
          gp.xUm,
          gp.yUm,
          pillW,
          pillH,
          k,
          placedLabels,
          [
            [12, -pillH - 4],
            [12, 8],
            [-pillW - 12, -pillH - 4],
            [-pillW - 12, 8],
            [-pillW * 0.5, -pillH - 14],
            [-pillW * 0.5, 14],
          ],
        )
        const leaderEndX = ox >= 0 ? ox : ox + pillW
        const leaderEndY = oy + pillH * 0.5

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
        const [ox, oy] = allocatePillOffset(
          p.endPoint.xUm,
          p.endPoint.yUm,
          pillW,
          pillH,
          k,
          placedLabels,
          [
            [11, -10],
            [-pillW - 11, -10],
            [11, 10],
            [-pillW - 11, 10],
            [-pillW * 0.5, -28],
            [-pillW * 0.5, 14],
          ],
        )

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
            {/* High-contrast crosshair ring (endpoint sink) */}
            <circle r={6.2} fill={haloColor} fillOpacity={0.94} stroke={p.color} strokeWidth={2.1} />
            <line x1={-10} y1={0} x2={-6.2} y2={0} stroke={p.color} strokeWidth={1.6} strokeLinecap="round" />
            <line x1={6.2} y1={0} x2={10} y2={0} stroke={p.color} strokeWidth={1.6} strokeLinecap="round" />
            <line x1={0} y1={-10} x2={0} y2={-6.2} stroke={p.color} strokeWidth={1.6} strokeLinecap="round" />
            <line x1={0} y1={6.2} x2={0} y2={10} stroke={p.color} strokeWidth={1.6} strokeLinecap="round" />
            <circle r={2.3} fill={p.color} />

            {/* Endpoint summary pill */}
            {(isFocused || paths.length <= 8) && (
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
  const [collapsed, setCollapsed] = useState(false)
  if (paths.length === 0) return null

  return (
    <div
      className={`fp-cts-lp-bar${elevatedAboveHud ? ' is-above-hud' : ''}${collapsed ? ' is-collapsed' : ''}`}
      role="region"
      aria-label="선택된 Target Clock Longest Path 요약"
      onPointerDown={e => e.stopPropagation()}
    >
      <div className="fp-cts-lp-bar-head">
        <button
          type="button"
          className="fp-cts-lp-bar-title"
          aria-expanded={!collapsed}
          title={collapsed ? 'Target Clock 목록 펼치기' : 'Target Clock 목록 접기'}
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
            title="Generated Point 마커 표시 켜기/끄기"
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
              title="선택된 Clock의 Sink Pin · Cell 표시 켜기/끄기"
              onClick={onTogglePathSinks}
            >
              <Cpu size={11} aria-hidden="true" />
              <span>Sink</span>
            </button>
          )}
          <button
            type="button"
            className="fp-cts-lp-bar-btn"
            title="선택된 Longest Path 전체 화면 맞춤"
            onClick={onFitAll}
          >
            <Crosshair size={11} aria-hidden="true" />
            <span>맞춤</span>
          </button>
          <button
            type="button"
            className="fp-cts-lp-bar-btn is-clear"
            title="Longest Path 모두 지우기"
            onClick={onClearAll}
          >
            <X size={11} aria-hidden="true" />
            <span>해제</span>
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
                title={`${p.clockName} · Longest ${metric} (L${p.depth}, ${Math.round(p.totalManhattanUm)}µm) · Sink ${p.sinkCount.toLocaleString()}개${p.macroSinkCount > 0 ? ` (Macro ${p.macroSinkCount})` : ''} · Gen Points ${p.generatedPoints.length}개 · 클릭: 강조 / 더블클릭: 줌`}
                onClick={() => onToggleFocus(p.clockId)}
                onDoubleClick={() => onFocusPath(p.clockId)}
              >
                <i className="fp-cts-dot" style={{ background: p.color }} aria-hidden="true" />
                <em className={`fp-cts-mg-badge ${p.isGenerated ? 'is-g' : 'is-m'}`}>{p.isGenerated ? 'G' : 'M'}</em>
                <strong className="fp-cts-lp-chip-name">{p.clockName}</strong>
                <span className="fp-cts-lp-chip-metric">{metric}</span>
                <span className="fp-cts-lp-chip-len">{Math.round(p.totalManhattanUm)}µm</span>
                {p.generatedPoints.length > 0 && (
                  <span className="fp-cts-lp-chip-gen" title={`Generated Point ${p.generatedPoints.length}개`}>
                    ◆{p.generatedPoints.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="fp-cts-lp-chip-act"
                aria-label={`${p.clockName} 경로로 줌`}
                title={`${p.clockName} 경로로 화면 맞춤`}
                onClick={() => onFocusPath(p.clockId)}
              >
                <Crosshair size={10} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="fp-cts-lp-chip-act is-del"
                aria-label={`${p.clockName} 제거`}
                title="선택 해제"
                onClick={() => onRemoveClock(p.clockId)}
              >
                <X size={10} aria-hidden="true" />
              </button>
            </div>
          )
        })}
      </div>}
      {!collapsed && showPathSinks && sinkScale && (
        <div className="fp-cts-lp-sink-legend" aria-label={sinkScale.hasLatency ? 'Sink Latency 색상 범례' : 'Sink Depth 색상 범례'}>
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
