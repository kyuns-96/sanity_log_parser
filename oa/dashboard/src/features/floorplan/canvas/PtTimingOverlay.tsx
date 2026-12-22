import type { Dispatch, MouseEvent, SetStateAction } from 'react'
import { formatPtTime, type ResolvedPtTimingPath } from '../ptTiming'
import {
  DASH_CLIP_THRESHOLD_PX,
  renderClippedDashedPolyline,
  svgRectCorners,
  type SvgClipRect,
} from './helpers'
import type { CanvasTool } from './types'

export interface PtTimingOverlayProps {
  visiblePtPaths: ResolvedPtTimingPath[]
  hoveredPtPathId: string
  selectedPtPathId: string
  tool: CanvasTool
  ptShowWaypoints: boolean
  ptPanelOpen: boolean
  k: number
  px: (n: number) => number
  screen: (x: number, y: number) => string
  clipRect?: SvgClipRect
  onPtPathHover: (e: MouseEvent<SVGElement>, pathId: string) => void
  setHoveredPtOnCanvas: Dispatch<SetStateAction<boolean>>
  setHoveredPtPathId: Dispatch<SetStateAction<string>>
  setSelectedPtPathId: Dispatch<SetStateAction<string>>
  setPtPanelOpen: Dispatch<SetStateAction<boolean>>
  setFrontLegend: Dispatch<SetStateAction<'mod' | 'cts' | 'pt'>>
}

export function PtTimingOverlay({
  visiblePtPaths,
  hoveredPtPathId,
  selectedPtPathId,
  tool,
  ptShowWaypoints,
  ptPanelOpen,
  k,
  px,
  screen,
  clipRect,
  onPtPathHover,
  setHoveredPtOnCanvas,
  setHoveredPtPathId,
  setSelectedPtPathId,
  setPtPanelOpen,
  setFrontLegend,
}: PtTimingOverlayProps) {
  return (
    <>
          {/* Imported PrimeTime Timing Paths (Start → End / optional intermediate waypoints) */}
          {visiblePtPaths.length > 0 && (() => {
            const activePtId = hoveredPtPathId || selectedPtPathId
            // Count overlapping Start-End pairs so duplicate pairs fan out gently with Bezier bow
            const pairTotals = new Map<string, number>()
            const pairIndex = new Map<string, number>()
            for (const rp of visiblePtPaths) {
              const key = `${Math.round(rp.start.x!)},${Math.round(rp.start.y!)}:${Math.round(rp.end.x!)},${Math.round(rp.end.y!)}`
              pairTotals.set(key, (pairTotals.get(key) || 0) + 1)
            }
            // Render unfocused paths first, focused/hovered path last so it sits crisply on top
            const ordered = [...visiblePtPaths].sort((a, b) => {
              const aFocus = a.path.id === activePtId ? 1 : 0
              const bFocus = b.path.id === activePtId ? 1 : 0
              return aFocus - bFocus
            })
            const multiVisible = visiblePtPaths.length > 1
            const interactive = tool === 'inspect'

            return (
              <g className="fp-pt-paths-layer">
                {ordered.map(rp => {
                  const sx = rp.start.x!
                  const sy = rp.start.y!
                  const ex = rp.end.x!
                  const ey = rp.end.y!
                  const isSelected = rp.path.id === selectedPtPathId
                  const isHovered = rp.path.id === hoveredPtPathId
                  const isFocused = isSelected || isHovered
                  const isDimmed = Boolean(activePtId && !isFocused)
                  const pathOpacity = isDimmed ? 0.24 : 1

                  const pairKey = `${Math.round(sx)},${Math.round(sy)}:${Math.round(ex)},${Math.round(ey)}`
                  const slot = pairIndex.get(pairKey) || 0
                  pairIndex.set(pairKey, slot + 1)
                  const totalOnPair = pairTotals.get(pairKey) || 1
                  const bowSign = totalOnPair > 1 ? slot - (totalOnPair - 1) * 0.5 : 0

                  const useHops = ptShowWaypoints && rp.waypoints.length > 2
                  const numTag = `#${rp.path.index + 1}`
                  const slackShort = rp.path.slack !== null ? formatPtTime(rp.path.slack, rp.path.timeUnit, true) : ''
                  const distUm = useHops ? rp.hopManhattanUm : rp.manhattanUm
                  const distShort = distUm !== null
                    ? `${distUm >= 10 ? Math.round(distUm).toLocaleString() : Number(distUm.toFixed(1))} µm`
                    : ''
                  const pillText = [numTag, slackShort, distShort].filter(Boolean).join(' · ')
                  const pillW = Math.max(54, pillText.length * 6.5 + 14)
                  const segSpanPx = Math.hypot(ex - sx, ey - sy) / Math.max(k, 1e-6)
                  const pillTopY = segSpanPx < pillW + 28 ? -29 : -22

                  const handleMouseMove = (e: MouseEvent<SVGElement>) => {
                    if (!interactive) return
                    onPtPathHover(e, rp.path.id)
                  }
                  const handleMouseLeave = () => {
                    setHoveredPtOnCanvas(false)
                    setHoveredPtPathId(prev => (prev === rp.path.id ? '' : prev))
                  }
                  const handleClick = (e: MouseEvent<SVGElement>) => {
                    if (!interactive) return
                    e.stopPropagation()
                    setSelectedPtPathId(prev => (prev === rp.path.id ? '' : rp.path.id))
                    if (!ptPanelOpen) {
                      setPtPanelOpen(true)
                      setFrontLegend('pt')
                    }
                  }

                  // Compute geometry for direct Start->End (straight or gentle bow for overlapping pairs) vs waypoints
                  let pathD = ''
                  let midX = (sx + ex) * 0.5
                  let midY = (sy + ey) * 0.5
                  let endAngleDeg = 0

                  if (!rp.sameLocation) {
                    if (useHops) {
                      pathD = rp.waypoints.map((wp, wi) => `${wi === 0 ? 'M' : 'L'} ${wp.x} ${-wp.y}`).join(' ')
                      const midIdx = Math.floor(rp.waypoints.length / 2)
                      const pA = rp.waypoints[Math.max(0, midIdx - 1)]
                      const pB = rp.waypoints[midIdx]
                      midX = (pA.x + pB.x) * 0.5
                      midY = (pA.y + pB.y) * 0.5
                      const prevWp = rp.waypoints[rp.waypoints.length - 2]
                      endAngleDeg = (Math.atan2(-(ey - prevWp.y), ex - prevWp.x) * 180) / Math.PI
                    } else {
                      const vx = ex - sx
                      const vy = -(ey - sy)
                      const len = Math.max(Math.hypot(vx, vy), 1e-6)
                      const nx = -vy / len
                      const ny = vx / len
                      const bowUm = bowSign * Math.min(len * 0.18, Math.max(len * 0.08, px(26)))
                      if (Math.abs(bowUm) > 1e-3) {
                        const cx = (sx + ex) * 0.5 + nx * bowUm
                        const cySvg = -((sy + ey) * 0.5) + ny * bowUm
                        pathD = `M ${sx} ${-sy} Q ${cx} ${cySvg} ${ex} ${-ey}`
                        // Point at t = 0.5 on quadratic Bezier
                        midX = 0.25 * sx + 0.5 * cx + 0.25 * ex
                        midY = -(0.25 * (-sy) + 0.5 * cySvg + 0.25 * (-ey))
                        endAngleDeg = (Math.atan2(-ey - cySvg, ex - cx) * 180) / Math.PI
                      } else {
                        pathD = `M ${sx} ${-sy} L ${ex} ${-ey}`
                        endAngleDeg = (Math.atan2(vy, vx) * 180) / Math.PI
                      }
                    }
                  }

                  const sBadge = multiVisible ? `S${rp.path.index + 1}` : 'S'
                  const eBadge = multiVisible ? `E${rp.path.index + 1}` : 'E'
                  const sPillW = Math.max(20, sBadge.length * 7 + 8)
                  const ePillW = Math.max(20, eBadge.length * 7 + 8)
                  const showMidPill = isFocused || visiblePtPaths.length <= 6

                  return (
                    <g key={rp.path.id} opacity={pathOpacity} className={`fp-pt-path${isFocused ? ' is-focused' : ''}`}>
                      {/* Focused Start / End physical footprint highlight */}
                      {isFocused && rp.start.bbox && (() => {
                        const bx = rp.start.bbox[0]
                        const by = -rp.start.bbox[3]
                        const bw = Math.max(1, rp.start.bbox[2] - rp.start.bbox[0])
                        const bh = Math.max(1, rp.start.bbox[3] - rp.start.bbox[1])
                        const clipDash = Boolean(clipRect && k > 0 && (2 * (bw + bh)) / k > DASH_CLIP_THRESHOLD_PX)
                        return (
                          <>
                            <rect
                              x={bx}
                              y={by}
                              width={bw}
                              height={bh}
                              className="fp-pt-bbox is-start"
                              stroke={clipDash ? 'none' : rp.color}
                              strokeWidth={clipDash ? undefined : px(1.75)}
                              strokeDasharray={clipDash ? undefined : `${px(5)} ${px(3)}`}
                              pointerEvents="none"
                            />
                            {clipDash && clipRect && renderClippedDashedPolyline({
                              keyPrefix: `pt-sb-${rp.path.id}`,
                              svgPts: svgRectCorners(bx, by, bx + bw, by + bh),
                              closed: true,
                              clipRect,
                              className: 'fp-pt-bbox is-start',
                              stroke: rp.color,
                              strokeWidth: px(1.75),
                              dashArray: `${px(5)} ${px(3)}`,
                              dashPeriod: px(8),
                            })}
                          </>
                        )
                      })()}
                      {isFocused && rp.end.bbox && (() => {
                        const bx = rp.end.bbox[0]
                        const by = -rp.end.bbox[3]
                        const bw = Math.max(1, rp.end.bbox[2] - rp.end.bbox[0])
                        const bh = Math.max(1, rp.end.bbox[3] - rp.end.bbox[1])
                        const clipDash = Boolean(clipRect && k > 0 && (2 * (bw + bh)) / k > DASH_CLIP_THRESHOLD_PX)
                        return (
                          <>
                            <rect
                              x={bx}
                              y={by}
                              width={bw}
                              height={bh}
                              className="fp-pt-bbox is-end"
                              stroke={clipDash ? 'none' : rp.color}
                              strokeWidth={clipDash ? undefined : px(1.75)}
                              strokeDasharray={clipDash ? undefined : `${px(5)} ${px(3)}`}
                              pointerEvents="none"
                            />
                            {clipDash && clipRect && renderClippedDashedPolyline({
                              keyPrefix: `pt-eb-${rp.path.id}`,
                              svgPts: svgRectCorners(bx, by, bx + bw, by + bh),
                              closed: true,
                              clipRect,
                              className: 'fp-pt-bbox is-end',
                              stroke: rp.color,
                              strokeWidth: px(1.75),
                              dashArray: `${px(5)} ${px(3)}`,
                              dashPeriod: px(8),
                            })}
                          </>
                        )
                      })()}

                      {rp.sameLocation ? (
                        <g
                          transform={screen(sx, -sy)}
                          style={{ cursor: interactive ? 'pointer' : undefined }}
                          pointerEvents={interactive ? 'all' : 'none'}
                          onMouseMove={handleMouseMove}
                          onMouseLeave={handleMouseLeave}
                          onClick={handleClick}
                        >
                          <circle r={isFocused ? 18 : 14} fill="none" stroke="var(--fp-die)" strokeWidth={4} opacity={0.9} />
                          <circle r={isFocused ? 18 : 14} fill={rp.color} fillOpacity={0.14} stroke={rp.color} strokeWidth={2} strokeDasharray="4 3" />
                          <rect x={-24} y={-9} width={48} height={18} rx={9} fill={rp.color} stroke="var(--fp-die)" strokeWidth={1.6} />
                          <text x={0} y={3.5} textAnchor="middle" className="fp-pt-badge-txt">
                            {multiVisible ? `S→E ${numTag}` : 'S → E'}
                          </text>
                        </g>
                      ) : (
                        <>
                          {/* Wide transparent hit area for easy hover & click */}
                          {interactive && (
                            <path
                              d={pathD}
                              fill="none"
                              stroke="transparent"
                              strokeWidth={px(13)}
                              pointerEvents="stroke"
                              style={{ cursor: 'pointer' }}
                              onMouseMove={handleMouseMove}
                              onMouseLeave={handleMouseLeave}
                              onClick={handleClick}
                            />
                          )}
                          {/* Contrast halo */}
                          <path
                            d={pathD}
                            fill="none"
                            stroke="var(--fp-die)"
                            strokeWidth={px(isFocused ? 5.2 : 3.8)}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            opacity={0.9}
                            pointerEvents="none"
                          />
                          {/* Primary Start -> End vector */}
                          <path
                            d={pathD}
                            fill="none"
                            stroke={rp.color}
                            strokeWidth={px(isFocused ? 2.8 : 2.1)}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            pointerEvents="none"
                          />
                          {/* Intermediate waypoint markers when waypoint mode is active (FF=square, LAT=diamond, STD=dot) */}
                          {useHops && rp.waypoints.slice(1, -1).map((wp, wi) => (
                            <g key={wi} transform={screen(wp.x, -wp.y)} pointerEvents="none">
                              {wp.kind === 'cell_ff' ? (
                                <rect
                                  x={isFocused ? -4.5 : -3.5}
                                  y={isFocused ? -4.5 : -3.5}
                                  width={isFocused ? 9 : 7}
                                  height={isFocused ? 9 : 7}
                                  rx={1.5}
                                  fill="#2563eb"
                                  stroke="var(--fp-die)"
                                  strokeWidth={1.6}
                                />
                              ) : wp.kind === 'cell_lat' ? (
                                <polygon
                                  points={isFocused ? '0,-5.5 5.5,0 0,5.5 -5.5,0' : '0,-4.5 4.5,0 0,4.5 -4.5,0'}
                                  fill="#d97706"
                                  stroke="var(--fp-die)"
                                  strokeWidth={1.6}
                                />
                              ) : (
                                <circle r={isFocused ? 4.2 : 3.2} fill="var(--fp-die)" stroke={rp.color} strokeWidth={1.8} />
                              )}
                            </g>
                          ))}
                          {/* Directional arrowhead at End */}
                          <g transform={`${screen(ex, -ey)} rotate(${endAngleDeg})`} pointerEvents="none">
                            <path d="M-21 -5.5 L-10 0 L-21 5.5 Z" fill="var(--fp-die)" stroke="var(--fp-die)" strokeWidth={2} strokeLinejoin="round" />
                            <path d="M-20 -4.8 L-10 0 L-20 4.8 Z" fill={rp.color} />
                          </g>
                          {/* Start marker (S) */}
                          <g
                            transform={screen(sx, -sy)}
                            pointerEvents={interactive ? 'all' : 'none'}
                            style={{ cursor: interactive ? 'pointer' : undefined }}
                            onMouseMove={handleMouseMove}
                            onMouseLeave={handleMouseLeave}
                            onClick={handleClick}
                          >
                            <rect
                              x={-sPillW / 2}
                              y={-9.5}
                              width={sPillW}
                              height={19}
                              rx={9.5}
                              fill="var(--fp-die)"
                              stroke="#16a34a"
                              strokeWidth={isFocused ? 2.4 : 1.9}
                            />
                            <text x={0} y={3.5} textAnchor="middle" className="fp-pt-node-txt is-start">{sBadge}</text>
                          </g>
                          {/* End marker (E) */}
                          <g
                            transform={screen(ex, -ey)}
                            pointerEvents={interactive ? 'all' : 'none'}
                            style={{ cursor: interactive ? 'pointer' : undefined }}
                            onMouseMove={handleMouseMove}
                            onMouseLeave={handleMouseLeave}
                            onClick={handleClick}
                          >
                            <rect
                              x={-ePillW / 2}
                              y={-9.5}
                              width={ePillW}
                              height={19}
                              rx={4}
                              fill={rp.color}
                              stroke="var(--fp-die)"
                              strokeWidth={isFocused ? 2.2 : 1.7}
                            />
                            <text x={0} y={3.5} textAnchor="middle" className="fp-pt-badge-txt">{eBadge}</text>
                          </g>
                          {/* Midpoint slack & distance pill */}
                          {showMidPill && pillText && (
                            <g
                              transform={screen(midX, -midY)}
                              pointerEvents={interactive ? 'all' : 'none'}
                              style={{ cursor: interactive ? 'pointer' : undefined }}
                              onMouseMove={handleMouseMove}
                              onMouseLeave={handleMouseLeave}
                              onClick={handleClick}
                            >
                              <rect
                                x={-pillW / 2}
                                y={pillTopY}
                                width={pillW}
                                height={18}
                                rx={9}
                                fill="var(--fp-die)"
                                stroke={rp.color}
                                strokeWidth={isFocused ? 1.8 : 1.2}
                              />
                              <text x={0} y={pillTopY + 12.5} textAnchor="middle" className="fp-pt-mid-txt" fill={rp.color}>
                                {pillText}
                              </text>
                            </g>
                          )}
                        </>
                      )}
                    </g>
                  )
                })}
              </g>
            )
          })()}
    </>
  )
}
