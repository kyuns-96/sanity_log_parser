import { useEffect, useRef, useState, type MouseEvent, type MutableRefObject } from 'react'
import { macroWorldPolygon, type EffectiveMacroBox } from '../floorplanApi'
import type { CtsViewState } from '../ctsPack'
import {
  USER_BOUND_PALETTE,
  USER_BOUND_TYPE_LABELS,
  allBoundPolygons,
  boundBbox,
  isAxisAlignedRect,
  pointInBound,
  userBoundToolLabel,
  type BoundContainmentSummary,
  type BoundResizeHandle,
  type UserFloorplanBound,
} from '../boundCommands'
import type { CanvasTool, DragState, LayerKey } from './types'
import type { RegionStdUtilResult } from '../stdUtilization'
import {
  DASH_CLIP_THRESHOLD_PX,
  formatUm,
  makeSvgClipRect,
  polylinePerimeter,
  renderClippedDashedPolyline,
  svgRectCorners,
} from './helpers'

export interface BoundTransformDraft {
  boundId: string
  points: [number, number][]
  extra_polygons?: [number, number][][]
}

export interface UserBoundsOverlayProps {
  layers: Record<LayerKey, boolean>
  ctsView?: CtsViewState | null
  userBounds?: UserFloorplanBound[]
  boundDrawDraft: [number, number, number, number] | null
  boundTransformDraft: BoundTransformDraft | null
  showUserBoundViolations?: boolean
  effectiveMacros: EffectiveMacroBox[]
  isOffscreenCapture: boolean
  canWrite: boolean
  tool: CanvasTool
  boundDrawMode?: boolean
  boundDrawFfOnly?: boolean
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  k: number
  px: (n: number) => number
  screen: (x: number, y: number) => string
  selectedUserBoundId?: string | null
  boundAnalyses?: Map<string, BoundContainmentSummary>
  boundStdUtils?: Map<string, RegionStdUtilResult>
  isDarkTheme: boolean
  spaceRef: MutableRefObject<boolean>
  onSelectUserBound?: (boundId: string) => void
  clientToUm: (clientX: number, clientY: number) => [number, number]
  stopArrowPan: () => void
  setCanvasDrag: (next: DragState | null) => void
}

export function UserBoundsOverlay({
  layers,
  ctsView,
  userBounds,
  boundDrawDraft,
  boundTransformDraft,
  showUserBoundViolations,
  effectiveMacros,
  isOffscreenCapture,
  canWrite,
  tool,
  boundDrawMode,
  boundDrawFfOnly,
  vbX,
  vbY,
  vbW,
  vbH,
  k,
  px,
  screen,
  selectedUserBoundId,
  boundAnalyses,
  boundStdUtils,
  isDarkTheme,
  spaceRef,
  onSelectUserBound,
  clientToUm,
  stopArrowPan,
  setCanvasDrag,
}: UserBoundsOverlayProps) {
  const sandbox = { effectiveMacros }
  const [svgEl, setSvgEl] = useState<SVGSVGElement | null>(null)
  const [hoverLabel, setHoverLabel] = useState<{ id: string; x: number; y: number } | null>(null)
  const hoverEnabled = !isOffscreenCapture && !boundDrawMode && (layers.bounds || Boolean(ctsView?.enabled && ctsView.showBounds))
  const hoverBoundsRef = useRef<UserFloorplanBound[]>([])
  hoverBoundsRef.current = hoverEnabled && userBounds ? userBounds.filter(b => b.visible !== false) : []
  const clientToUmRef = useRef(clientToUm)
  clientToUmRef.current = clientToUm

  // Bound labels are hover pop-overs: hit-test the pointer against every visible bound
  // from a passive stage listener so the bound interior never intercepts cell/macro clicks.
  useEffect(() => {
    if (!hoverEnabled) {
      setHoverLabel(null)
      return
    }
    const stage = svgEl?.parentElement
    if (!stage) return
    const onMove = (e: PointerEvent) => {
      const list = hoverBoundsRef.current
      if (!list.length) return
      const target = e.target as Element | null
      if (target?.closest?.('button, input, textarea, [role="region"], [role="dialog"]')) {
        setHoverLabel(prev => (prev ? null : prev))
        return
      }
      const [ux, uy] = clientToUmRef.current(e.clientX, e.clientY)
      let hit: UserFloorplanBound | null = null
      for (let i = list.length - 1; i >= 0; i--) {
        if (pointInBound(ux, uy, list[i])) { hit = list[i]; break }
      }
      setHoverLabel(prev => {
        if (!hit) return prev ? null : prev
        return { id: hit.id, x: ux, y: uy }
      })
    }
    const onLeave = () => setHoverLabel(null)
    stage.addEventListener('pointermove', onMove, { passive: true })
    stage.addEventListener('pointerleave', onLeave)
    return () => {
      stage.removeEventListener('pointermove', onMove)
      stage.removeEventListener('pointerleave', onLeave)
    }
  }, [hoverEnabled, svgEl])

  return (
    <>
        {/* User Command Bounds Overlay SVG (sits above std-cell WebGL canvas; root is pointer-events:none so macros/pan stay unobstructed) */}
        {(() => {
          const showLayer = (layers.bounds || Boolean(ctsView?.enabled && ctsView.showBounds)) && Boolean(userBounds?.length)
          if (!showLayer && !boundDrawDraft) return null
          const visibleBounds = showLayer && userBounds ? userBounds.filter(b => b.visible !== false) : []
          if (!visibleBounds.length && !boundDrawDraft) return null
          const macroByName = showUserBoundViolations
            ? new Map(sandbox.effectiveMacros.map(m => [m.inst_name, m]))
            : null
          const HANDLE_CURSORS: Record<BoundResizeHandle, string> = {
            nw: 'nwse-resize',
            se: 'nwse-resize',
            ne: 'nesw-resize',
            sw: 'nesw-resize',
            n: 'ns-resize',
            s: 'ns-resize',
            e: 'ew-resize',
            w: 'ew-resize',
          }
          const popHolder: { v: { sx: number; sy: number; text: string; color: string; fail: boolean } | null } = { v: null }
          const allowEdit = !isOffscreenCapture && canWrite && tool === 'inspect' && !boundDrawMode
          const allowSelect = !isOffscreenCapture && tool === 'inspect' && !boundDrawMode
          const clipRect = makeSvgClipRect(vbX, vbY, vbW, vbH, Math.max(k * 16, 2))

          return (
            <>
            <svg
              ref={setSvgEl}
              viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
              preserveAspectRatio="none"
              className="fp-ubound-overlay-svg"
              aria-hidden="true"
            >
              {visibleBounds.map((ub, bi) => {
                const isTransforming = boundTransformDraft?.boundId === ub.id
                const effBound: UserFloorplanBound = isTransforming && boundTransformDraft
                  ? { ...ub, points: boundTransformDraft.points, extra_polygons: boundTransformDraft.extra_polygons }
                  : ub
                const color = ub.color || USER_BOUND_PALETTE[bi % USER_BOUND_PALETTE.length]
                const isSelected = selectedUserBoundId === ub.id
                const analysis = boundAnalyses?.get(ub.id)
                const stdUtil = boundStdUtils?.get(ub.id)
                const polys = allBoundPolygons(effBound)
                const [bx0, by0, bx1, by1] = boundBbox(effBound)
                if (
                  !isSelected
                  && !isTransforming
                  && (bx1 < vbX || bx0 > vbX + vbW || -by0 < vbY || -by1 > vbY + vbH)
                ) {
                  return null
                }
                const rect = polys.length === 1 ? isAxisAlignedRect(polys[0]) : null
                const dash =
                  ub.bound_type === 'guide' || ub.bound_type === 'region'
                    ? `${px(7)} ${px(4)}`
                    : ub.bound_type === 'soft'
                      ? `${px(3)} ${px(3)}`
                      : `${px(6)} ${px(3.5)}`
                const dashPeriod =
                  ub.bound_type === 'guide' || ub.bound_type === 'region'
                    ? px(11)
                    : ub.bound_type === 'soft'
                      ? px(6)
                      : px(9.5)
                const pctPart =
                  !isTransforming && analysis && analysis.insidePct !== null
                    ? ` · ${analysis.insidePct.toFixed(1)}%${analysis.outsideMacros.length > 0 ? ` (M-${analysis.outsideMacros.length})` : ''}`
                    : isTransforming
                      ? ` · ${formatUm(bx1 - bx0)}×${formatUm(by1 - by0)}µm`
                      : ''
                const utilPart =
                  !isTransforming && stdUtil && stdUtil.effectiveUtilPct !== null
                    ? ` · STD ${stdUtil.effectiveUtilPct.toFixed(1)}%`
                    : ''
                const ffTag = ub.ff_only ? '·FF' : ''
                const badgeText = `${ub.name} [${userBoundToolLabel(ub.source_tool)}·${USER_BOUND_TYPE_LABELS[ub.bound_type]}${ffTag}]${pctPart}${utilPart}`
                const badgeW = Math.max(76, badgeText.length * 6.5 + 14)
                const hasFail = !isTransforming && analysis?.status === 'fail'
                const showHandles = isSelected && allowEdit && rect !== null && !(effBound.extra_polygons?.length)

                const startMove = (e: MouseEvent<SVGElement>) => {
                  if (!allowSelect || e.button !== 0 || spaceRef.current) return
                  e.stopPropagation()
                  onSelectUserBound?.(ub.id)
                  if (!allowEdit) return
                  const [ux, uy] = clientToUm(e.clientX, e.clientY)
                  stopArrowPan()
                  setCanvasDrag({
                    kind: 'bound-move',
                    boundId: ub.id,
                    startUmX: ux,
                    startUmY: uy,
                    origPoints: ub.points.map(([x, y]) => [x, y] as [number, number]),
                    origExtra: ub.extra_polygons?.map(ep => ep.map(([x, y]) => [x, y] as [number, number])),
                    moved: false,
                  })
                }

                return (
                  <g key={ub.id} data-user-bound-id={ub.id} data-user-bound-name={ub.name}>
                    {/* Out-of-bound std-cell warning zones */}
                    {showUserBoundViolations && !isTransforming && analysis && analysis.outsideZones.length > 0 && (
                      <g pointerEvents="none" className="fp-ubound-oob-layer">
                        {analysis.outsideZones.map((z, zi) => (
                          <rect
                            key={`oz-${zi}`}
                            x={z.x0}
                            y={-z.y1}
                            width={Math.max(px(2), z.x1 - z.x0)}
                            height={Math.max(px(2), z.y1 - z.y0)}
                            fill="#ef4444"
                            fillOpacity={0.18 + 0.24 * z.intensity}
                            stroke="#dc2626"
                            strokeOpacity={0.78}
                            strokeWidth={px(1.1)}
                          />
                        ))}
                      </g>
                    )}

                    {/* Out-of-bound Hard Macro warning outlines */}
                    {showUserBoundViolations && !isTransforming && analysis && macroByName && analysis.outsideMacros.map(mName => {
                      const m = macroByName.get(mName)
                      if (!m) return null
                      const mSvgPts = macroWorldPolygon(m).map(([pxu, pyu]) => [pxu, -pyu] as [number, number])
                      const mPts = mSvgPts.map(([pxu, pyu]) => `${pxu},${pyu}`).join(' ')
                      const clipOobDash = polylinePerimeter(mSvgPts, true) / k > DASH_CLIP_THRESHOLD_PX
                      return (
                        <g key={`om-${mName}`} pointerEvents="none">
                          <polygon
                            points={mPts}
                            fill="#ef4444"
                            fillOpacity={0.18}
                            stroke={clipOobDash ? 'none' : '#dc2626'}
                            strokeWidth={clipOobDash ? undefined : px(2.2)}
                            strokeDasharray={clipOobDash ? undefined : `${px(4)} ${px(3)}`}
                          />
                          {clipOobDash && renderClippedDashedPolyline({
                            keyPrefix: `om-${ub.id}-${mName}`,
                            svgPts: mSvgPts,
                            closed: true,
                            clipRect,
                            stroke: '#dc2626',
                            strokeWidth: px(2.2),
                            dashArray: `${px(4)} ${px(3)}`,
                            dashPeriod: px(7),
                          })}
                        </g>
                      )
                    })}

                    {/* Bound polygons */}
                    {polys.map((poly, pi) => {
                      const svgPts = poly.map(([pxu, pyu]) => [pxu, -pyu] as [number, number])
                      const ptsStr = svgPts.map(([pxu, pyu]) => `${pxu},${pyu}`).join(' ')
                      const strokeW = px(isSelected ? 2.0 : (ub.bound_type === 'fence' || ub.bound_type === 'exclusive' ? 1.6 : 1.3))
                      const strokeOp = isSelected ? 0.95 : 0.8
                      const clipBoundDash = polylinePerimeter(svgPts, true) / k > DASH_CLIP_THRESHOLD_PX
                      return (
                        <g key={`p-${pi}`}>
                          <polygon
                            points={ptsStr}
                            fill={color}
                            fillOpacity={isSelected ? (isDarkTheme ? 0.17 : 0.12) : (isDarkTheme ? 0.11 : 0.08)}
                            stroke={clipBoundDash ? 'none' : color}
                            strokeWidth={clipBoundDash ? undefined : strokeW}
                            strokeOpacity={clipBoundDash ? undefined : strokeOp}
                            strokeDasharray={clipBoundDash ? undefined : dash}
                            pointerEvents="none"
                          />
                          {clipBoundDash && renderClippedDashedPolyline({
                            keyPrefix: `ub-${ub.id}-${pi}`,
                            svgPts,
                            closed: true,
                            clipRect,
                            stroke: color,
                            strokeOpacity: strokeOp,
                            strokeWidth: strokeW,
                            dashArray: dash,
                            dashPeriod,
                          })}
                          {allowSelect && (
                            <polygon
                              points={ptsStr}
                              fill="none"
                              stroke="transparent"
                              strokeWidth={px(11)}
                              pointerEvents="stroke"
                              style={{ cursor: allowEdit ? 'move' : 'pointer' }}
                              onMouseDown={startMove}
                            />
                          )}
                        </g>
                      )
                    })}

                    {/* Label pop-over: only while the pointer is over this bound (or while it is being resized/moved) */}
                    {(() => {
                      const isHovered = hoverLabel?.id === ub.id
                      if (!isHovered && !isTransforming) return null
                      const stageW = vbW / k
                      const stageH = vbH / k
                      let sx: number
                      let sy: number
                      if (isHovered && hoverLabel && !isTransforming) {
                        const cx = (hoverLabel.x - vbX) / k
                        const cy = (-hoverLabel.y - vbY) / k
                        sx = cx + 14 + badgeW > stageW - 4 ? cx - 14 - badgeW : cx + 14
                        // Above the pointer so it never collides with the macro/cell hover card (bottom-right)
                        sy = cy - 14 - 19 < 4 ? cy + 16 : cy - 14 - 19
                      } else {
                        sx = (bx0 - vbX) / k
                        const topScreenPx = (-by1 - vbY) / k
                        sy = topScreenPx >= 26 ? topScreenPx - 23 : topScreenPx + 4
                      }
                      sx = Math.max(4, Math.min(stageW - badgeW - 4, sx))
                      sy = Math.max(4, Math.min(stageH - 23, sy))
                      popHolder.v = { sx, sy, text: badgeText, color, fail: hasFail }
                      return null
                    })()}

                    {/* 8 interactive resize handles for selected rectangular bound */}
                    {showHandles && rect && (() => {
                      const [rx0, ry0, rx1, ry1] = rect
                      const rmx = (rx0 + rx1) * 0.5
                      const rmy = (ry0 + ry1) * 0.5
                      const handles: { key: BoundResizeHandle; hx: number; hy: number }[] = [
                        { key: 'nw', hx: rx0, hy: ry1 },
                        { key: 'n', hx: rmx, hy: ry1 },
                        { key: 'ne', hx: rx1, hy: ry1 },
                        { key: 'e', hx: rx1, hy: rmy },
                        { key: 'se', hx: rx1, hy: ry0 },
                        { key: 's', hx: rmx, hy: ry0 },
                        { key: 'sw', hx: rx0, hy: ry0 },
                        { key: 'w', hx: rx0, hy: rmy },
                      ]
                      return (
                        <g className="fp-ubound-interactive-only">
                          {handles.map(h => (
                            <g
                              key={h.key}
                              transform={screen(h.hx, -h.hy)}
                              pointerEvents="all"
                              style={{ cursor: HANDLE_CURSORS[h.key] }}
                              data-bound-handle={h.key}
                              onMouseDown={e => {
                                if (e.button !== 0 || spaceRef.current) return
                                e.stopPropagation()
                                stopArrowPan()
                                setCanvasDrag({
                                  kind: 'bound-resize',
                                  boundId: ub.id,
                                  handle: h.key,
                                  origBbox: rect,
                                  moved: false,
                                })
                              }}
                            >
                              <rect x={-7} y={-7} width={14} height={14} fill="transparent" />
                              {(() => {
                                // Quiet affordances: corners read as thin L-brackets that continue the bound edge,
                                // edge-midpoint handles stay invisible until hovered (hit area unchanged).
                                const cx = h.key.includes('w') ? 1 : h.key.includes('e') ? -1 : 0
                                const cy = h.key.includes('n') ? 1 : h.key.includes('s') ? -1 : 0
                                if (cx !== 0 && cy !== 0) {
                                  return (
                                    <path
                                      d={`M ${-cx * 3 + cx * 9} ${-cy * 3} L ${-cx * 3} ${-cy * 3} L ${-cx * 3} ${-cy * 3 + cy * 9}`}
                                      fill="none"
                                      stroke={color}
                                      strokeWidth={1.8}
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      className="fp-ubound-handle-mark"
                                    />
                                  )
                                }
                                const horiz = cy !== 0
                                return (
                                  <rect
                                    x={horiz ? -5 : -1.5}
                                    y={horiz ? -1.5 : -5}
                                    width={horiz ? 10 : 3}
                                    height={horiz ? 3 : 10}
                                    rx={1.5}
                                    fill={color}
                                    className="fp-ubound-handle-mark is-edge"
                                  />
                                )
                              })()}
                            </g>
                          ))}
                        </g>
                      )
                    })()}
                  </g>
                )
              })}

              {/* Live drag-create preview box */}
              {boundDrawDraft && (() => {
                const [dx0, dy0, dx1, dy1] = boundDrawDraft
                const dwBox = dx1 - dx0
                const dhBox = dy1 - dy0
                const dimLbl = `${boundDrawFfOnly ? '[FF only] ' : ''}(${formatUm(dx0)}, ${formatUm(dy0)}) ~ (${formatUm(dx1)}, ${formatUm(dy1)}) · ${formatUm(dwBox)}×${formatUm(dhBox)} µm`
                const lblW = Math.max(120, dimLbl.length * 6.4 + 14)
                const clipDraftDash = (2 * (dwBox + dhBox)) / k > DASH_CLIP_THRESHOLD_PX
                return (
                  <g pointerEvents="none" className="fp-ubound-interactive-only">
                    <rect
                      x={dx0}
                      y={-dy1}
                      width={Math.max(px(1), dwBox)}
                      height={Math.max(px(1), dhBox)}
                      fill="#f59e0b"
                      fillOpacity={0.14}
                      stroke={clipDraftDash ? 'none' : '#f59e0b'}
                      strokeWidth={clipDraftDash ? undefined : px(2.2)}
                      strokeDasharray={clipDraftDash ? undefined : `${px(6)} ${px(4)}`}
                    />
                    {clipDraftDash && renderClippedDashedPolyline({
                      keyPrefix: 'ub-draft',
                      svgPts: svgRectCorners(dx0, -dy1, dx0 + Math.max(px(1), dwBox), -dy1 + Math.max(px(1), dhBox)),
                      closed: true,
                      clipRect,
                      stroke: '#f59e0b',
                      strokeWidth: px(2.2),
                      dashArray: `${px(6)} ${px(4)}`,
                      dashPeriod: px(10),
                    })}
                    <g transform={screen(dx0, -dy1)}>
                      <rect
                        x={0}
                        y={-23}
                        width={lblW}
                        height={19}
                        rx={4}
                        fill="#0f172a"
                        stroke="#f59e0b"
                        strokeWidth={1.2}
                      />
                      <text x={7} y={-10} className="fp-ubound-badge-txt" fill="#fef3c7">
                        {dimLbl}
                      </text>
                    </g>
                  </g>
                )
              })()}
            </svg>
            {popHolder.v && (
              <div
                className={`fp-ubound-popover${popHolder.v.fail ? ' is-fail' : ''}`}
                style={{ left: popHolder.v.sx, top: popHolder.v.sy, borderColor: popHolder.v.fail ? undefined : popHolder.v.color }}
                role="tooltip"
              >
                {popHolder.v.text}
              </div>
            )}
            </>
          )
        })()}
    </>
  )
}
