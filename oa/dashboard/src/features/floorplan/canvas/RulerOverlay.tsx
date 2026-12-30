import {
  formatRulerDim,
  getRulerElbow,
  type ChopSegment,
  type RulerItem,
  type RulerSnapResult,
} from '../rulerGeometry'
import { formatUm, niceStep } from './helpers'
import type { CanvasTool } from './types'
import {
  clipSegmentToRect,
  DASH_CLIP_THRESHOLD_PX,
  type SvgClipRect,
} from './svgViewportPrimitives'
import { useTranslation } from 'react-i18next'

export interface ComputedRulerLeg {
  x1: number
  y1: number
  x2: number
  y2: number
  allSegs: ChopSegment[]
  visibleSegs: ChopSegment[]
}

export interface ComputedRulerEntry {
  ruler: RulerItem
  legs: ComputedRulerLeg[]
  totalUm: number
}

export interface RulerOverlayProps {
  computedRulers: ComputedRulerEntry[]
  draftComputed: ComputedRulerEntry | null
  rulerSnapPreview: RulerSnapResult | null
  chopHover: { rulerId: string; x: number; y: number; t: number } | null
  chopBox: { x1: number; y1: number; x2: number; y2: number } | null
  tool: CanvasTool
  rulerSubMode: 'measure' | 'chop'
  k: number
  px: (n: number) => number
  screen: (x: number, y: number) => string
  commitRulers: (updater: (prev: RulerItem[]) => RulerItem[]) => void
  /** Optional viewport clip rect in this overlay's SVG coords `(x, -y)` to avoid huge off-screen dashed strokes at high zoom. */
  clipRect?: SvgClipRect
}

export function RulerOverlay({
  computedRulers,
  draftComputed,
  rulerSnapPreview,
  chopHover,
  chopBox,
  tool,
  rulerSubMode,
  k,
  px,
  screen,
  commitRulers,
  clipRect,
}: RulerOverlayProps) {
  const { t } = useTranslation()
  return (
    <>
          {/* EDA Measurement Rulers + Auto-Chop / Manual Chop Overlay */}
          {(computedRulers.length > 0 || draftComputed || rulerSnapPreview || chopHover || chopBox) && (
            <g className="fp-ruler-layer">
              {(() => {
                const renderRuler = (
                  keyId: string,
                  ruler: RulerItem,
                  legs: ComputedRulerLeg[],
                  totalUm: number,
                  isDraft: boolean,
                  onDelete?: () => void,
                ) => {
                  const dx = ruler.x2 - ruler.x1
                  const dy = ruler.y2 - ruler.y1
                  const absDx = Math.abs(dx)
                  const absDy = Math.abs(dy)
                  if (Math.hypot(dx, dy) < 0.05) return null
                  const isManhattan = Boolean(ruler.manhattan && legs.length === 2)
                  const elbow = isManhattan ? getRulerElbow(ruler) : null
                  const isDiagonal = !isManhattan && absDx > 0.25 && absDy > 0.25
                  const rulerKind = isManhattan ? 'manhattan' : isDiagonal ? 'diagonal' : 'ortho'
                  const capUm = px(6)
                  const cutUm = px(5)
                  const tickUm = px(3)
                  const tickStep = niceStep(k * 20)
                  const showTotalPill = isManhattan || legs.some(l => l.visibleSegs.length > 1)

                  return (
                    <g
                      key={keyId}
                      data-ruler-id={keyId}
                      data-ruler-kind={rulerKind}
                      className={`fp-ruler-item${isDraft ? ' is-draft' : ''}${isManhattan ? ' is-manhattan' : ''}`}
                    >
                      {legs.map((leg, li) => {
                        const ldx = leg.x2 - leg.x1
                        const ldy = leg.y2 - leg.y1
                        const llen = Math.hypot(ldx, ldy)
                        if (llen < 0.05) return null
                        const ux = ldx / llen
                        const uy = ldy / llen
                        // Perpendicular normal in SVG coords (x right, -y down)
                        const nx = uy
                        const ny = ux
                        const segs = leg.visibleSegs
                        const legIsMulti = segs.length > 1
                        const legIsHoriz = Math.abs(ldx) >= Math.abs(ldy)
                        const legIsPureVert = Math.abs(ldy) > Math.abs(ldx) * 4

                        return (
                          <g key={`${keyId}-leg-${li}`} data-ruler-leg={li}>
                            {/* Guide baseline when multi-chopped or channelsOnly hides obstacle spans */}
                            {(legIsMulti || (ruler.autoChop && ruler.channelsOnly && leg.allSegs.length > segs.length)) && (() => {
                              const needsClip = Boolean(clipRect && llen / k > DASH_CLIP_THRESHOLD_PX)
                              const clipped = needsClip && clipRect
                                ? clipSegmentToRect(leg.x1, -leg.y1, leg.x2, -leg.y2, clipRect)
                                : { x1: leg.x1, y1: -leg.y1, x2: leg.x2, y2: -leg.y2, startDist: 0 }
                              if (!clipped) return null
                              const dashPeriod = px(6)
                              return (
                                <line
                                  x1={clipped.x1}
                                  y1={clipped.y1}
                                  x2={clipped.x2}
                                  y2={clipped.y2}
                                  stroke="#94a3b8"
                                  strokeOpacity={0.35}
                                  strokeWidth={px(1)}
                                  strokeDasharray={`${px(3)} ${px(3)}`}
                                  strokeDashoffset={clipped.startDist > 0 && dashPeriod > 0 ? -(clipped.startDist % dashPeriod) : undefined}
                                  pointerEvents="none"
                                />
                              )
                            })()}

                            {segs.map((seg, si) => {
                              const sdx = seg.x2 - seg.x1
                              const sdy = seg.y2 - seg.y1
                              const slen = Math.hypot(sdx, sdy)
                              if (slen < 0.05) return null
                              const sPx = slen / k
                              const midX = (seg.x1 + seg.x2) * 0.5
                              const midY = (seg.y1 + seg.y2) * 0.5
                              const cls = seg.kind === 'macro'
                                ? 'fp-ruler-line-macro'
                                : seg.kind === 'blockage'
                                  ? 'fp-ruler-line-blockage'
                                  : 'fp-ruler-line-channel'
                              const pillCls = seg.kind === 'macro'
                                ? 'fp-ruler-pill is-macro'
                                : seg.kind === 'blockage'
                                  ? 'fp-ruler-pill is-blockage'
                                  : 'fp-ruler-pill'
                              const showTicks = seg.kind === 'channel' && sPx >= 24
                              const tickCount = showTicks ? Math.min(50, Math.floor(slen / tickStep)) : 0
                              const labelText = !isManhattan && !legIsMulti && isDiagonal
                                ? `${formatRulerDim(seg.lengthUm)} (Δx ${formatUm(Math.abs(sdx))} · Δy ${formatUm(Math.abs(sdy))})`
                                : formatRulerDim(seg.lengthUm)
                              const pillW = Math.max(46, labelText.length * 6.8 + 12)
                              const pillH = 18

                              let labelOffX = 0
                              let labelOffY = -14
                              if (isManhattan && elbow) {
                                const touchesElbow = (li === 0 && si === segs.length - 1) || (li === 1 && si === 0)
                                if (legIsHoriz) {
                                  const otherY = li === 0 ? ruler.y2 : ruler.y1
                                  const outerYSign = otherY > leg.y1 ? 1 : -1
                                  const sideSign = !touchesElbow && legIsMulti && si % 2 === 1 ? -outerYSign : outerYSign
                                  labelOffX = 0
                                  labelOffY = 15 * sideSign
                                } else {
                                  const otherX = li === 0 ? ruler.x2 : ruler.x1
                                  const outerXSign = otherX < leg.x1 ? 1 : -1
                                  const sideSign = !touchesElbow && legIsMulti && si % 2 === 1 ? -outerXSign : outerXSign
                                  labelOffX = (pillW / 2 + 8) * sideSign
                                  labelOffY = 0
                                }
                              } else if (legIsPureVert) {
                                const sideSign = legIsMulti && si % 2 === 1 ? -1 : 1
                                labelOffX = (pillW / 2 + 8) * sideSign
                                labelOffY = 0
                              } else {
                                const sideSign = legIsMulti && si % 2 === 1 ? 1 : -1
                                const offPx = legIsMulti ? 15 * sideSign : -14
                                labelOffX = nx * offPx
                                labelOffY = ny * offPx
                              }

                              const skipStartCap = isManhattan && li === 1 && si === 0
                              const skipEndCap = isManhattan && li === 0 && si === segs.length - 1

                              return (
                                <g key={`${keyId}-l${li}-s${si}`} pointerEvents="none">
                                  {(() => {
                                    const isDashed = seg.kind !== 'channel'
                                    const needsClip = Boolean(isDashed && clipRect && sPx > DASH_CLIP_THRESHOLD_PX)
                                    const clipped = needsClip && clipRect
                                      ? clipSegmentToRect(seg.x1, -seg.y1, seg.x2, -seg.y2, clipRect)
                                      : { x1: seg.x1, y1: -seg.y1, x2: seg.x2, y2: -seg.y2, startDist: 0 }
                                    if (!clipped) return null
                                    const dashPeriod = px(7)
                                    return (
                                      <line
                                        x1={clipped.x1}
                                        y1={clipped.y1}
                                        x2={clipped.x2}
                                        y2={clipped.y2}
                                        className={cls}
                                        strokeWidth={px(seg.kind === 'channel' ? 2 : 1.5)}
                                        strokeDasharray={isDashed ? `${px(4)} ${px(3)}` : undefined}
                                        strokeDashoffset={isDashed && clipped.startDist > 0 && dashPeriod > 0 ? -(clipped.startDist % dashPeriod) : undefined}
                                      />
                                    )
                                  })()}
                                  {/* Segment start / chop boundary tick */}
                                  {!skipStartCap && (
                                    <line
                                      x1={seg.x1 - nx * (si === 0 ? capUm : cutUm)}
                                      y1={-seg.y1 - ny * (si === 0 ? capUm : cutUm)}
                                      x2={seg.x1 + nx * (si === 0 ? capUm : cutUm)}
                                      y2={-seg.y1 + ny * (si === 0 ? capUm : cutUm)}
                                      className={si === 0 ? 'fp-ruler-tick' : 'fp-ruler-cut-tick'}
                                      strokeWidth={px(si === 0 ? 1.8 : 1.5)}
                                    />
                                  )}
                                  {/* Segment end / chop boundary tick */}
                                  {!skipEndCap && (
                                    <line
                                      x1={seg.x2 - nx * (si === segs.length - 1 ? capUm : cutUm)}
                                      y1={-seg.y2 - ny * (si === segs.length - 1 ? capUm : cutUm)}
                                      x2={seg.x2 + nx * (si === segs.length - 1 ? capUm : cutUm)}
                                      y2={-seg.y2 + ny * (si === segs.length - 1 ? capUm : cutUm)}
                                      className={si === segs.length - 1 ? 'fp-ruler-tick' : 'fp-ruler-cut-tick'}
                                      strokeWidth={px(si === segs.length - 1 ? 1.8 : 1.5)}
                                    />
                                  )}
                                  {/* Ruler graduation ticks */}
                                  {tickCount > 0 && Array.from({ length: tickCount }, (_, ti) => {
                                    const d = (ti + 1) * tickStep
                                    if (d >= slen - tickStep * 0.25) return null
                                    const tx = seg.x1 + ux * d
                                    const ty = seg.y1 + uy * d
                                    const isMajor = (ti + 1) % 5 === 0
                                    const h = isMajor ? tickUm * 1.45 : tickUm
                                    return (
                                      <line
                                        key={ti}
                                        x1={tx}
                                        y1={-ty}
                                        x2={tx + nx * h}
                                        y2={-ty + ny * h}
                                        className="fp-ruler-tick"
                                        strokeWidth={px(isMajor ? 1.2 : 0.9)}
                                      />
                                    )
                                  })}
                                  {/* Dimension pill */}
                                  {((seg.kind === 'channel' && sPx >= 8) || sPx >= 26 || !legIsMulti) && (
                                    <g transform={screen(midX, -midY)} className={pillCls}>
                                      <rect
                                        x={labelOffX - pillW / 2}
                                        y={labelOffY - pillH / 2}
                                        width={pillW}
                                        height={pillH}
                                        rx={4}
                                      />
                                      <text x={labelOffX} y={labelOffY + 3.5} textAnchor="middle">
                                        {labelText}
                                      </text>
                                    </g>
                                  )}
                                </g>
                              )
                            })}
                          </g>
                        )
                      })}

                      {/* Right-angle CAD elbow marker for Manhattan L-shape ruler */}
                      {isManhattan && elbow && (() => {
                        const [ex, ey] = elbow
                        const ux0 = legs[0].x1 === ex ? 0 : Math.sign(legs[0].x1 - ex)
                        const uy0 = legs[0].y1 === ey ? 0 : -Math.sign(legs[0].y1 - ey)
                        const ux1 = legs[1].x2 === ex ? 0 : Math.sign(legs[1].x2 - ex)
                        const uy1 = legs[1].y2 === ey ? 0 : -Math.sign(legs[1].y2 - ey)
                        const leg0Px = Math.hypot(legs[0].x2 - legs[0].x1, legs[0].y2 - legs[0].y1) / k
                        const leg1Px = Math.hypot(legs[1].x2 - legs[1].x1, legs[1].y2 - legs[1].y1) / k
                        const c = 7
                        return (
                          <g transform={screen(ex, -ey)} pointerEvents="none">
                            {leg0Px >= 16 && leg1Px >= 16 && (
                              <path
                                d={`M ${ux0 * c},${uy0 * c} L ${(ux0 + ux1) * c},${(uy0 + uy1) * c} L ${ux1 * c},${uy1 * c}`}
                                className="fp-ruler-elbow"
                                strokeWidth={1.3}
                              />
                            )}
                            <circle cx={0} cy={0} r={2.5} className="fp-ruler-elbow-dot" />
                          </g>
                        )
                      })()}

                      {/* Overall total span / Manhattan distance pill */}
                      {showTotalPill && (
                        <g transform={screen(ruler.x2, -ruler.y2)} className="fp-ruler-pill is-total" pointerEvents="none">
                          {(() => {
                            const txt = isManhattan
                              ? `M ${formatRulerDim(totalUm)} (Δx ${formatUm(absDx)} + Δy ${formatUm(absDy)})`
                              : isDiagonal
                                ? t('총 {{totalUm}} (Δx {{absDx}} · Δy {{absDy}})', { totalUm: formatRulerDim(totalUm), absDx: formatUm(absDx), absDy: formatUm(absDy) })
                                : t('총 {{totalUm}}', { totalUm: formatRulerDim(totalUm) })
                            const tw = Math.max(54, txt.length * 6.8 + 12)
                            let bx = 10
                            let by = -22
                            if (isManhattan && elbow) {
                              const leg1 = legs[1]
                              const leg1Vert = Math.abs(leg1.y2 - leg1.y1) >= Math.abs(leg1.x2 - leg1.x1)
                              if (leg1Vert) {
                                bx = ruler.x2 < ruler.x1 ? -tw - 10 : 10
                                by = ruler.y2 >= elbow[1] ? -26 : 10
                              } else {
                                bx = ruler.x2 >= elbow[0] ? 12 : -tw - 12
                                by = ruler.y2 >= ruler.y1 ? -24 : 8
                              }
                            }
                            return (
                              <>
                                <rect x={bx} y={by} width={tw} height={18} rx={4} />
                                <text x={bx + tw / 2} y={by + 12.5} textAnchor="middle">{txt}</text>
                              </>
                            )
                          })()}
                        </g>
                      )}

                      {/* Inline delete button on placed rulers (excluded from Confluence PNG) */}
                      {!isDraft && onDelete && tool !== 'sandbox' && (
                        <g
                          transform={screen(ruler.x2, -ruler.y2)}
                          className="fp-ruler-del"
                          onMouseDown={e => { if (e.button === 0) e.stopPropagation() }}
                          onClick={e => { e.stopPropagation(); onDelete() }}
                        >
                          <circle cx={0} cy={0} r={7.5} />
                          <path d="M-2.6,-2.6 L2.6,2.6 M2.6,-2.6 L-2.6,2.6" />
                          <title>{t('이 자 삭제')}</title>
                        </g>
                      )}
                    </g>
                  )
                }

                return (
                  <>
                    {computedRulers.map(({ ruler, legs, totalUm }) => renderRuler(
                      ruler.id,
                      ruler,
                      legs,
                      totalUm,
                      false,
                      () => commitRulers(prev => prev.filter(r => r.id !== ruler.id)),
                    ))}
                    {draftComputed && renderRuler(
                      '__draft__',
                      draftComputed.ruler,
                      draftComputed.legs,
                      draftComputed.totalUm,
                      true,
                    )}
                  </>
                )
              })()}

              {/* Live snap target reticle */}
              {tool === 'ruler' && rulerSubMode === 'measure' && rulerSnapPreview?.snapped && (
                <g transform={screen(rulerSnapPreview.x, -rulerSnapPreview.y)} pointerEvents="none" className="fp-ruler-snap fp-ruler-interactive-only">
                  {rulerSnapPreview.kind === 'corner' || rulerSnapPreview.kind === 'ruler' ? (
                    <polygon points="0,-6 6,0 0,6 -6,0" />
                  ) : (
                    <>
                      <line x1={-6} y1={0} x2={6} y2={0} />
                      <line x1={0} y1={-6} x2={0} y2={6} />
                      <circle r={3} />
                    </>
                  )}
                  {rulerSnapPreview.label && (
                    <text x={9} y={-7}>{rulerSnapPreview.label}</text>
                  )}
                </g>
              )}

              {/* Live Chop hover cut indicator on placed ruler */}
              {tool === 'ruler' && rulerSubMode === 'chop' && chopHover && !chopBox && (
                <g transform={screen(chopHover.x, -chopHover.y)} pointerEvents="none" className="fp-ruler-chop-mark fp-ruler-interactive-only">
                  <circle r={6} />
                  <line x1={-9} y1={-9} x2={9} y2={9} />
                  <line x1={9} y1={-9} x2={-9} y2={9} />
                  <rect x={10} y={-20} width={44} height={17} rx={4} />
                  <text x={32} y={-8.5} textAnchor="middle">{t('✂ 분할')}</text>
                </g>
              )}

              {/* Live Chop drag box (cut out / trim intersected rulers) */}
              {chopBox && (
                <g pointerEvents="none" className="fp-ruler-chop-box fp-ruler-interactive-only">
                  <rect
                    x={Math.min(chopBox.x1, chopBox.x2)}
                    y={-Math.max(chopBox.y1, chopBox.y2)}
                    width={Math.abs(chopBox.x2 - chopBox.x1)}
                    height={Math.abs(chopBox.y2 - chopBox.y1)}
                    strokeWidth={px(1.6)}
                    strokeDasharray={`${px(5)} ${px(3)}`}
                  />
                  <g transform={screen(Math.min(chopBox.x1, chopBox.x2), -Math.max(chopBox.y1, chopBox.y2))}>
                    <rect x={0} y={-21} width={86} height={18} rx={4} className="fp-ruler-chop-badge" />
                    <text x={43} y={-8.5} textAnchor="middle">{t('✂ 구간 잘라내기')}</text>
                  </g>
                </g>
              )}
            </g>
          )}
    </>
  )
}
