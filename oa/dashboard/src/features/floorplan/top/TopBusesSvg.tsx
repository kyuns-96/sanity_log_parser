import { useMemo } from 'react'
import {
  bboxIntersectsRect,
  clipSegmentToRect,
  DASH_CLIP_THRESHOLD_PX,
  polylinePerimeter,
  renderClippedDashedPolyline,
  type SvgClipRect,
} from '../canvas/svgViewportPrimitives'
import {
  computeBusTrackPitchUm,
  formatBusBits,
  layoutTopBusLabels,
  measureLabelTextPx,
  readableTextOn,
  type BusLabelRequest,
  type SvgPt,
  type SvgRect,
} from '../topBusLabelLayout'
import { routeTopBusesInFreeSpace, type RoutedTopBusPath } from '../topBusRouter'
import { leafInstName, type TopCanvasLayers, type TopCanvasTool } from '../topCanvasHelpers'
import {
  subblockWorldBbox,
  TOP_IO_INST,
  topBusDisplayColor,
  transformLocalToWorld,
  type ResolvedTopBusGeometry,
  type TopBusProtocol,
  type TopFloorplanPlan,
} from '../topFloorplan'
import { getSubblockLocalPolygon } from '../topFloorplanPolygon'

export interface TopBusGeom {
  pts: SvgPt[]
  d: string
  svgBbox: SvgClipRect
  perimeter: number
}

export interface TopBusPlacedLabel {
  main: string
  bits: string
  compact: boolean
  cx: number
  cy: number
  w: number
  h: number
  mainW: number
  leader: [SvgPt, SvgPt] | null
}

export function useTopBusOverlayLayout(params: {
  plan: TopFloorplanPlan
  resolvedBuses: readonly ResolvedTopBusGeometry[]
  protocolFilter: TopBusProtocol | 'ALL'
  layers: TopCanvasLayers
  selectedInst: string
  selectedBusId: string
  dieW: number
  dieH: number
  effScale: number
}) {
  const { plan, resolvedBuses, protocolFilter, layers, selectedInst, selectedBusId, dieW, dieH, effScale } = params

  const visibleBuses = useMemo(
    () => resolvedBuses.filter(b => protocolFilter === 'ALL' || b.link.protocol === protocolFilter),
    [resolvedBuses, protocolFilter],
  )

  const routedBusPaths = useMemo(
    (): Map<string, RoutedTopBusPath> =>
      layers.buses
        ? routeTopBusesInFreeSpace({
            dieW,
            dieH,
            diePolygon: plan.die_polygon,
            subblocks: plan.subblocks,
            buses: visibleBuses,
          })
        : new Map(),
    [layers.buses, dieW, dieH, plan.die_polygon, plan.subblocks, visibleBuses],
  )

  const busPeerInsts = useMemo(() => {
    const peers = new Set<string>()
    for (const b of visibleBuses) {
      if (selectedBusId && b.link.id === selectedBusId) {
        peers.add(b.link.src_inst)
        peers.add(b.link.dst_inst)
      } else if (!selectedBusId && selectedInst) {
        if (b.link.src_inst === selectedInst) peers.add(b.link.dst_inst)
        if (b.link.dst_inst === selectedInst) peers.add(b.link.src_inst)
      }
    }
    return peers
  }, [visibleBuses, selectedBusId, selectedInst])

  const busSvgPoints = useMemo(() => {
    const map = new Map<string, SvgPt[]>()
    for (const b of visibleBuses) {
      const routed = routedBusPaths.get(b.link.id)
      const pts: [number, number][] = routed ? routed.pointsWorld : [b.srcWorld, b.dstWorld]
      map.set(b.link.id, pts.map(([x, y]) => [x, dieH - y] as SvgPt))
    }
    return map
  }, [visibleBuses, routedBusPaths, dieH])

  const busTrackPitchUm = useMemo(
    () =>
      computeBusTrackPitchUm(
        [...busSvgPoints].map(([busId, points]) => ({ busId, points })),
        Math.max(4, Math.min(dieW, dieH) * 0.01),
        Math.max(1, Math.min(dieW, dieH) * 0.0025),
      ),
    [busSvgPoints, dieW, dieH],
  )

  const labelScale = Math.pow(1.1, Math.round(Math.log(Math.max(effScale, 1e-4)) / Math.log(1.1)))

  const busLabelLayout = useMemo(() => {
    const out = new Map<string, TopBusPlacedLabel>()
    if (!layers.buses || !layers.labels) return out
    const px = 1 / labelScale
    const fontPx = 10
    const padPx = 6
    const hPx = 17
    const instName = (inst: string) =>
      inst === TOP_IO_INST ? 'TOP IO' : layers.leafNames ? leafInstName(inst) : inst
    const texts = new Map<string, { main: string; compactMain: string; bits: string }>()
    const requests: BusLabelRequest[] = []
    for (const b of visibleBuses) {
      const l = b.link
      const ofSelectedBlock =
        !selectedBusId && Boolean(selectedInst) && (l.src_inst === selectedInst || l.dst_inst === selectedInst)
      if (selectedBusId && l.id !== selectedBusId) continue
      if (!selectedBusId && selectedInst && !ofSelectedBlock) continue
      const warn = b.facing === 'detour' ? '⚠ ' : ''
      let main: string
      let compactMain = ''
      if (selectedBusId) {
        main = `${warn}${l.bus_name} · ${instName(l.src_inst)} – ${instName(l.dst_inst)} · ${Math.round(b.manhattanUm)}µm`
        compactMain = `${warn}${l.bus_name}`
      } else if (ofSelectedBlock) {
        const peer = l.src_inst === selectedInst ? l.dst_inst : l.src_inst
        main = `${warn}${instName(peer)} · ${l.bus_name}`
        compactMain = `${warn}${instName(peer)}`
      } else {
        main = `${warn}${l.bus_name}`
      }
      const bits = formatBusBits(l.bit_width)
      texts.set(l.id, { main, compactMain, bits })
      const bitsW = measureLabelTextPx(bits, fontPx) + padPx * 2
      const pillW = (m: string) => (m ? measureLabelTextPx(m, fontPx) + padPx * 2 : 0) + bitsW
      const points = busSvgPoints.get(l.id)
      if (!points) continue
      requests.push({
        busId: l.id,
        points,
        fullW: pillW(main) * px,
        compactW: pillW(compactMain) * px,
        h: hPx * px,
        priority: (l.id === selectedBusId ? 1e6 : 0) + l.bit_width,
        preferT: ofSelectedBlock ? (l.src_inst === selectedInst ? 0.72 : 0.28) : 0.5,
      })
    }
    const avoidZones: SvgRect[] = plan.subblocks.map(sb => {
      const [x0, y0, x1, y1] = subblockWorldBbox(sb)
      const cx = 0.5 * (x0 + x1)
      const cy = dieH - 0.5 * (y0 + y1)
      return { x0: cx - 85 * px, y0: cy - 26 * px, x1: cx + 85 * px, y1: cy + 30 * px }
    })
    const obstacles: SvgRect[] = []
    const selSb = selectedInst ? plan.subblocks.find(sb => sb.inst_name === selectedInst) : undefined
    if (selSb) {
      const [x0, y0, x1, y1] = subblockWorldBbox(selSb)
      const hs = 9 * px
      for (const hx of [x0, 0.5 * (x0 + x1), x1]) {
        for (const hy of [y0, 0.5 * (y0 + y1), y1]) {
          obstacles.push({ x0: hx - hs, y0: dieH - hy - hs, x1: hx + hs, y1: dieH - hy + hs })
        }
      }
      for (const [u, v] of getSubblockLocalPolygon(selSb)) {
        const [wx, wy] = transformLocalToWorld(u, v, selSb.width, selSb.height, selSb.orient, selSb.llx, selSb.lly)
        obstacles.push({ x0: wx - hs, y0: dieH - wy - hs, x1: wx + hs, y1: dieH - wy + hs })
      }
    }
    const placed = layoutTopBusLabels({
      requests,
      avoidZones,
      obstacles,
      bounds: { x0: 0, y0: 0, x1: dieW, y1: dieH },
      pxUm: px,
    })
    for (const [busId, p] of placed) {
      const t = texts.get(busId)
      if (!t) continue
      const main = p.compact ? t.compactMain : t.main
      out.set(busId, {
        main,
        bits: t.bits,
        compact: p.compact,
        cx: p.cx,
        cy: p.cy,
        w: p.w,
        h: p.h,
        mainW: main ? (measureLabelTextPx(main, fontPx) + padPx * 2) * px : 0,
        leader: p.leader,
      })
    }
    return out
  }, [
    layers.buses,
    layers.labels,
    layers.leafNames,
    labelScale,
    visibleBuses,
    selectedBusId,
    selectedInst,
    busSvgPoints,
    plan.subblocks,
    dieW,
    dieH,
  ])

  const busGeomById = useMemo(() => {
    const map = new Map<string, TopBusGeom>()
    for (const bus of visibleBuses) {
      const pts = busSvgPoints.get(bus.link.id) ?? []
      const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' ')
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      const includePt = (x: number, y: number) => {
        if (x < x0) x0 = x
        if (y < y0) y0 = y
        if (x > x1) x1 = x
        if (y > y1) y1 = y
      }
      for (const [px, py] of pts) includePt(px, py)
      includePt(bus.srcWorld[0], dieH - bus.srcWorld[1])
      includePt(bus.dstWorld[0], dieH - bus.dstWorld[1])
      for (const span of [bus.srcSpanWorld, bus.dstSpanWorld]) {
        if (!span) continue
        includePt(span[0][0], dieH - span[0][1])
        includePt(span[1][0], dieH - span[1][1])
      }
      map.set(bus.link.id, {
        pts,
        d,
        svgBbox: { x0, y0, x1, y1 },
        perimeter: polylinePerimeter(pts, false),
      })
    }
    return map
  }, [visibleBuses, busSvgPoints, dieH])

  return {
    visibleBuses,
    busPeerInsts,
    busSvgPoints,
    busTrackPitchUm,
    labelScale,
    busLabelLayout,
    busGeomById,
  }
}

function computeBusStrokeStyle(params: {
  bus: ResolvedTopBusGeometry
  selectedBusId: string
  hoveredBusId: string
  selectedInst: string
  hasBusSpotlight: boolean
  busTrackPitchUm: ReadonlyMap<string, number>
  effScale: number
}) {
  const { bus, selectedBusId, hoveredBusId, selectedInst, hasBusSpotlight, busTrackPitchUm, effScale } = params
  const isBusFocused =
    bus.link.id === selectedBusId ||
    bus.link.id === hoveredBusId ||
    (Boolean(selectedInst) && (bus.link.src_inst === selectedInst || bus.link.dst_inst === selectedInst))
  const dimmed = hasBusSpotlight && !isBusFocused
  const opacity = dimmed ? (selectedInst ? 0.06 : 0.14) : isBusFocused ? 1 : 0.85
  const basePx = Math.min(5, Math.max(1.5, 1.2 + 0.42 * Math.log2(Math.max(1, bus.link.bit_width))))
  const pitchPx = (busTrackPitchUm.get(bus.link.id) ?? Infinity) * effScale
  const widthPx = Math.max(1.3, Math.min(basePx, pitchPx * 0.7)) + (isBusFocused ? 0.8 : 0)
  return { isBusFocused, opacity, widthPx }
}

export interface TopBusesSvgProps {
  visibleBuses: readonly ResolvedTopBusGeometry[]
  busGeomById: ReadonlyMap<string, TopBusGeom>
  busTrackPitchUm: ReadonlyMap<string, number>
  layers: TopCanvasLayers
  tool: TopCanvasTool
  focusConnectedOnly: boolean
  selectedInst: string
  selectedBusId: string
  hoveredBusId: string
  onSelectBusId: (busId: string) => void
  onHoverBusId: (busId: string) => void
  dieH: number
  dieFill: string
  effScale: number
  invS: number
  clipRect: SvgClipRect
  isDark: boolean
}

export function TopBusesSvg({
  visibleBuses,
  busGeomById,
  busTrackPitchUm,
  layers,
  tool,
  focusConnectedOnly,
  selectedInst,
  selectedBusId,
  hoveredBusId,
  onSelectBusId,
  onHoverBusId,
  dieH,
  dieFill,
  effScale,
  invS,
  clipRect,
  isDark,
}: TopBusesSvgProps) {
  if (!layers.buses) return null
  const hasBusSpotlight = Boolean(
    selectedBusId || hoveredBusId || (selectedInst && (focusConnectedOnly || tool === 'bus')),
  )

  return (
    <>
      {/* Casing: lift bus lines cleanly off block outlines, halos, and grid */}
      <g pointerEvents="none">
        {visibleBuses.map(bus => {
          const bGeom = busGeomById.get(bus.link.id)
          if (
            !bGeom ||
            !bboxIntersectsRect(bGeom.svgBbox.x0, bGeom.svgBbox.y0, bGeom.svgBbox.x1, bGeom.svgBbox.y1, clipRect)
          ) {
            return null
          }
          const { opacity, widthPx } = computeBusStrokeStyle({
            bus,
            selectedBusId,
            hoveredBusId,
            selectedInst,
            hasBusSpotlight,
            busTrackPitchUm,
            effScale,
          })
          return (
            <path
              key={bus.link.id}
              d={bGeom.d}
              fill="none"
              stroke={dieFill}
              strokeWidth={(widthPx + 2.4) * invS}
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={opacity}
            />
          )
        })}
      </g>

      {/* Port / Bus Connectivity Overlay */}
      {visibleBuses.map(bus => {
        const bGeom = busGeomById.get(bus.link.id)
        if (
          !bGeom ||
          !bboxIntersectsRect(bGeom.svgBbox.x0, bGeom.svgBbox.y0, bGeom.svgBbox.x1, bGeom.svgBbox.y1, clipRect)
        ) {
          return null
        }
        const { isBusFocused, opacity, widthPx } = computeBusStrokeStyle({
          bus,
          selectedBusId,
          hoveredBusId,
          selectedInst,
          hasBusSpotlight,
          busTrackPitchUm,
          effScale,
        })
        const thickness = widthPx * invS
        const { pts, d } = bGeom
        const strokeCol = topBusDisplayColor(bus.color, isDark)
        const isDetour = bus.facing === 'detour'
        const clipBusDash = isDetour && bGeom.perimeter * effScale > DASH_CLIP_THRESHOLD_PX

        return (
          <g
            key={bus.link.id}
            data-top-bus={bus.link.id}
            opacity={opacity}
            style={{ cursor: 'pointer' }}
            onPointerEnter={() => onHoverBusId(bus.link.id)}
            onPointerLeave={() => onHoverBusId('')}
            onPointerDown={e => {
              e.stopPropagation()
              onSelectBusId(bus.link.id === selectedBusId ? '' : bus.link.id)
            }}
          >
            {[bus.srcSpanWorld, bus.dstSpanWorld].map(
              (span, i) =>
                span && (
                  <line
                    key={i}
                    x1={span[0][0]}
                    y1={dieH - span[0][1]}
                    x2={span[1][0]}
                    y2={dieH - span[1][1]}
                    stroke={strokeCol}
                    strokeWidth={(isBusFocused ? 5 : 3) * invS}
                    strokeLinecap="round"
                    opacity={0.75}
                  />
                ),
            )}

            <path d={d} fill="none" stroke="transparent" strokeWidth={12 * invS} />

            {isBusFocused && (
              <path
                d={d}
                fill="none"
                stroke={isDark ? '#0f172a' : '#ffffff'}
                strokeWidth={thickness + 2.5 * invS}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={0.9}
              />
            )}

            {clipBusDash ? (
              renderClippedDashedPolyline({
                keyPrefix: `bus-${bus.link.id}`,
                svgPts: pts,
                closed: false,
                clipRect,
                stroke: strokeCol,
                strokeWidth: thickness,
                dashArray: `${7 * invS} ${4 * invS}`,
                dashPeriod: 11 * invS,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              })
            ) : (
              <path
                d={d}
                fill="none"
                stroke={strokeCol}
                strokeWidth={thickness}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={isDetour ? `${7 * invS} ${4 * invS}` : undefined}
              />
            )}

            {([
              [bus.srcWorld, bus.srcPortWorld],
              [bus.dstWorld, bus.dstPortWorld],
            ] as const).map(([p, port], i) => {
              const q = port ?? p
              return (
                <g key={i}>
                  {port && (
                    <line
                      x1={p[0]}
                      y1={dieH - p[1]}
                      x2={q[0]}
                      y2={dieH - q[1]}
                      stroke={strokeCol}
                      strokeWidth={Math.max(1.2, widthPx * 0.6) * invS}
                      strokeLinecap="round"
                    />
                  )}
                  <circle
                    cx={q[0]}
                    cy={dieH - q[1]}
                    r={Math.max(2.4, widthPx * 0.8) * invS}
                    fill={strokeCol}
                    stroke={isDark ? '#0f172a' : '#ffffff'}
                    strokeWidth={1 * invS}
                  />
                </g>
              )
            })}
          </g>
        )
      })}
    </>
  )
}

export interface TopBusLabelsSvgProps {
  visibleBuses: readonly ResolvedTopBusGeometry[]
  busLabelLayout: ReadonlyMap<string, TopBusPlacedLabel>
  busTrackPitchUm: ReadonlyMap<string, number>
  layers: TopCanvasLayers
  tool: TopCanvasTool
  focusConnectedOnly: boolean
  selectedInst: string
  selectedBusId: string
  hoveredBusId: string
  labelScale: number
  effScale: number
  clipRect: SvgClipRect
  isDark: boolean
}

export function TopBusLabelsSvg({
  visibleBuses,
  busLabelLayout,
  busTrackPitchUm,
  layers,
  tool,
  focusConnectedOnly,
  selectedInst,
  selectedBusId,
  hoveredBusId,
  labelScale,
  effScale,
  clipRect,
  isDark,
}: TopBusLabelsSvgProps) {
  if (!layers.buses) return null
  const hasBusSpotlight = Boolean(
    selectedBusId || hoveredBusId || (selectedInst && (focusConnectedOnly || tool === 'bus')),
  )
  const lpx = 1 / labelScale

  return (
    <>
      {visibleBuses.map(bus => {
        const label = busLabelLayout.get(bus.link.id)
        if (!label) return null
        const x0 = label.cx - label.w * 0.5
        const y0 = label.cy - label.h * 0.5
        if (!bboxIntersectsRect(x0, y0, x0 + label.w, y0 + label.h, clipRect)) {
          if (
            !label.leader ||
            !clipSegmentToRect(
              label.leader[0][0],
              label.leader[0][1],
              label.leader[1][0],
              label.leader[1][1],
              clipRect,
            )
          ) {
            return null
          }
        }
        const { isBusFocused } = computeBusStrokeStyle({
          bus,
          selectedBusId,
          hoveredBusId,
          selectedInst,
          hasBusSpotlight,
          busTrackPitchUm,
          effScale,
        })
        const dimmed = hasBusSpotlight && !isBusFocused
        const strokeCol = topBusDisplayColor(bus.color, isDark)
        const fg = readableTextOn(strokeCol)
        const ink = isDark ? '#e2e8f0' : '#0f172a'
        const wPx = label.w * labelScale
        const hPx = label.h * labelScale
        const mainWPx = label.mainW * labelScale
        const bitsWPx = wPx - mainWPx

        return (
          <g key={`lbl-${bus.link.id}`} opacity={dimmed ? 0.14 : 1}>
            <g pointerEvents="none" data-top-bus-label={bus.link.id}>
              {label.leader && (
                <line
                  x1={label.leader[0][0]}
                  y1={label.leader[0][1]}
                  x2={label.leader[1][0]}
                  y2={label.leader[1][1]}
                  stroke={strokeCol}
                  strokeWidth={1.2 * lpx}
                />
              )}
              <g transform={`translate(${x0} ${y0}) scale(${lpx})`}>
                <rect
                  x={0}
                  y={0}
                  width={wPx}
                  height={hPx}
                  rx={4}
                  fill={label.main ? (isDark ? '#1e293b' : '#ffffff') : strokeCol}
                  stroke={strokeCol}
                  strokeWidth={1.2}
                />
                {label.main && <rect x={mainWPx} y={0} width={bitsWPx} height={hPx} rx={4} fill={strokeCol} />}
                {label.main && (
                  <text
                    x={mainWPx * 0.5}
                    y={hPx * 0.5 + 3.5}
                    textAnchor="middle"
                    fontSize={10}
                    fontWeight={600}
                    fill={ink}
                  >
                    {label.main}
                  </text>
                )}
                <text
                  x={mainWPx + bitsWPx * 0.5}
                  y={hPx * 0.5 + 3.5}
                  textAnchor="middle"
                  fontSize={10}
                  fontWeight={700}
                  fill={fg}
                >
                  {label.bits}
                </text>
              </g>
            </g>
          </g>
        )
      })}
    </>
  )
}
