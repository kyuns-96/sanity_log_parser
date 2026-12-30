import { useMemo, type PointerEvent as ReactPointerEvent } from 'react'
import {
  bboxIntersectsRect,
  DASH_CLIP_THRESHOLD_PX,
  pointInRect,
  polylinePerimeter,
  renderClippedDashedPolyline,
  renderClippedHatchPolygon,
  svgPointsAttr,
  svgRectCorners,
  type SvgClipRect,
} from '../canvas/svgViewportPrimitives'
import { offsetPolygonHalo, orientedSize, type PinMarker } from '../floorplanApi'
import { measureLabelTextPx } from '../topBusLabelLayout'
import { decomposeRectilinearPolygonToRects } from '../topBusRouter'
import { leafInstName, type TopCanvasLayers, type TopCanvasTool } from '../topCanvasHelpers'
import {
  subblockWorldBbox,
  subblockWorldPolygon,
  transformLocalToWorld,
  utilSeverityColor,
  type SubblockMacroLayoutResult,
  type SubblockUtilMetrics,
  type TopPlanCollisionReport,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from '../topFloorplan'
import { useTranslation } from 'react-i18next'

export interface TopShapeGeom {
  isPolygon: boolean
  rect?: { x: number; y: number; w: number; h: number }
  svgPoly: [number, number][]
  svgPoints: string
  svgBbox: SvgClipRect
  perimeter: number
}

export interface TopInternalMacroGeom {
  key: string
  pm: SubblockMacroLayoutResult['macros'][number]
  svgPoly: [number, number][]
  svgPoints: string
  svgBbox: SvgClipRect
  perimeter: number
}

export interface TopPinGeom {
  svgX: number
  svgY: number
  color: string
}

export interface TopSubblockGeom {
  worldBbox: [number, number, number, number]
  bw: number
  bh: number
  svgPoly: [number, number][]
  svgPoints: string
  svgBbox: SvgClipRect
  bodyRectsSvg: SvgClipRect[]
  perimeter: number
  halo: TopShapeGeom | null
  origOutline: TopShapeGeom | null
  outerSvgBbox: SvgClipRect
  macros: TopInternalMacroGeom[]
  pins: TopPinGeom[]
}

function bboxOfSvgPts(pts: readonly [number, number][]): SvgClipRect {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const [x, y] of pts) {
    if (x < x0) x0 = x
    if (y < y0) y0 = y
    if (x > x1) x1 = x
    if (y > y1) y1 = y
  }
  return { x0, y0, x1, y1 }
}

export function useTopSubblockGeometries(params: {
  subblocks: readonly TopSubblockEntry[]
  bundlesByFpId: Record<string, TopSubblockBundle>
  macroLayoutsByInst: Record<string, SubblockMacroLayoutResult>
  dieH: number
}): Map<string, TopSubblockGeom> {
  const { subblocks, bundlesByFpId, macroLayoutsByInst, dieH } = params
  return useMemo(() => {
    const map = new Map<string, TopSubblockGeom>()
    for (const sb of subblocks) {
      const worldPoly = subblockWorldPolygon(sb)
      const worldBbox = subblockWorldBbox(sb)
      const [wx0, wy0, wx1, wy1] = worldBbox
      const bw = wx1 - wx0
      const bh = wy1 - wy0
      const svgPoly: [number, number][] = worldPoly.map(([x, y]) => [x, dieH - y])
      const svgPoints = svgPointsAttr(svgPoly)
      const svgBbox: SvgClipRect = { x0: wx0, y0: dieH - wy1, x1: wx1, y1: dieH - wy0 }
      const decompWorld = sb.polygon && sb.polygon.length >= 3 ? decomposeRectilinearPolygonToRects(worldPoly) : []
      const bodyRectsSvg: SvgClipRect[] = decompWorld.length > 0
        ? decompWorld.map(([rx0, ry0, rx1, ry1]) => ({ x0: rx0, y0: dieH - ry1, x1: rx1, y1: dieH - ry0 }))
        : [svgBbox]
      const perimeter = polylinePerimeter(svgPoly, true)
      const outerSvgBbox: SvgClipRect = { ...svgBbox }
      const expandOuter = (b: SvgClipRect) => {
        if (b.x0 < outerSvgBbox.x0) outerSvgBbox.x0 = b.x0
        if (b.y0 < outerSvgBbox.y0) outerSvgBbox.y0 = b.y0
        if (b.x1 > outerSvgBbox.x1) outerSvgBbox.x1 = b.x1
        if (b.y1 > outerSvgBbox.y1) outerSvgBbox.y1 = b.y1
      }

      const [hl, hb, hr, ht] = sb.halo_um || [0, 0, 0, 0]
      let halo: TopShapeGeom | null = null
      if (hl > 0 || hb > 0 || hr > 0 || ht > 0) {
        if (sb.polygon && sb.polygon.length >= 3) {
          const haloWorld = offsetPolygonHalo(worldPoly, sb.halo_um)
          const hSvgPoly: [number, number][] = haloWorld.map(([x, y]) => [x, dieH - y])
          const hBbox = bboxOfSvgPts(hSvgPoly)
          halo = {
            isPolygon: true,
            svgPoly: hSvgPoly,
            svgPoints: svgPointsAttr(hSvgPoly),
            svgBbox: hBbox,
            perimeter: polylinePerimeter(hSvgPoly, true),
          }
        } else {
          const rx = wx0 - hl
          const ry = dieH - (wy1 + ht)
          const rw = bw + hl + hr
          const rh = bh + hb + ht
          const hSvgPoly = svgRectCorners(rx, ry, rx + rw, ry + rh)
          const hBbox: SvgClipRect = { x0: rx, y0: ry, x1: rx + rw, y1: ry + rh }
          halo = {
            isPolygon: false,
            rect: { x: rx, y: ry, w: rw, h: rh },
            svgPoly: hSvgPoly,
            svgPoints: svgPointsAttr(hSvgPoly),
            svgBbox: hBbox,
            perimeter: 2 * (rw + rh),
          }
        }
        expandOuter(halo.svgBbox)
      }

      const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
      const isResizedFromDb = Boolean(
        sb.mode === 'real_db' && sb.orig_db_width && sb.orig_db_height &&
        (Math.abs(sb.width - sb.orig_db_width) > 0.5 || Math.abs(sb.height - sb.orig_db_height) > 0.5),
      )
      let origOutline: TopShapeGeom | null = null
      if (isResizedFromDb && sb.orig_db_width && sb.orig_db_height) {
        if (bundle && bundle.die_polygon && bundle.die_polygon.length >= 3) {
          const ox0 = bundle.die_bbox[0]
          const oy0 = bundle.die_bbox[1]
          const oSvgPoly: [number, number][] = bundle.die_polygon.map(([px, py]) => {
            const [wx, wy] = transformLocalToWorld(
              px - ox0,
              py - oy0,
              sb.orig_db_width!,
              sb.orig_db_height!,
              sb.orient,
              sb.llx,
              sb.lly,
            )
            return [wx, dieH - wy]
          })
          const oBbox = bboxOfSvgPts(oSvgPoly)
          origOutline = {
            isPolygon: true,
            svgPoly: oSvgPoly,
            svgPoints: svgPointsAttr(oSvgPoly),
            svgBbox: oBbox,
            perimeter: polylinePerimeter(oSvgPoly, true),
          }
        } else {
          const [oow, ooh] = orientedSize(sb.orig_db_width, sb.orig_db_height, sb.orient)
          const rx = sb.llx
          const ry = dieH - (sb.lly + ooh)
          const oSvgPoly = svgRectCorners(rx, ry, rx + oow, ry + ooh)
          const oBbox: SvgClipRect = { x0: rx, y0: ry, x1: rx + oow, y1: ry + ooh }
          origOutline = {
            isPolygon: false,
            rect: { x: rx, y: ry, w: oow, h: ooh },
            svgPoly: oSvgPoly,
            svgPoints: svgPointsAttr(oSvgPoly),
            svgBbox: oBbox,
            perimeter: 2 * (oow + ooh),
          }
        }
        expandOuter(origOutline.svgBbox)
      }

      const macroLayout = macroLayoutsByInst[sb.inst_name]
      const macros: TopInternalMacroGeom[] = []
      if (sb.mode === 'real_db' && macroLayout && macroLayout.macros.length > 0) {
        const ordered = [
          ...macroLayout.macros.filter(pm => !pm.overflow),
          ...macroLayout.macros.filter(pm => pm.overflow),
        ]
        for (let mi = 0; mi < ordered.length; mi++) {
          const pm = ordered[mi]
          const mSvgPoly: [number, number][] = pm.localPolygon.map(([u, v]) => {
            const [wx, wy] = transformLocalToWorld(u, v, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
            return [wx, dieH - wy]
          })
          const mBbox = bboxOfSvgPts(mSvgPoly)
          expandOuter(mBbox)
          macros.push({
            key: `${sb.id}-im-${pm.macro.inst_name}-${mi}`,
            pm,
            svgPoly: mSvgPoly,
            svgPoints: svgPointsAttr(mSvgPoly),
            svgBbox: mBbox,
            perimeter: polylinePerimeter(mSvgPoly, true),
          })
        }
      }

      const origDbW = bundle ? Math.max(1e-6, bundle.die_bbox[2] - bundle.die_bbox[0]) : (sb.orig_db_width || sb.width)
      const origDbH = bundle ? Math.max(1e-6, bundle.die_bbox[3] - bundle.die_bbox[1]) : (sb.orig_db_height || sb.height)
      const dbSx = sb.width / origDbW
      const dbSy = sb.height / origDbH
      const rawPins = sb.mode === 'real_db' && bundle ? bundle.pins : (sb.custom_pins || [])
      const pinLimit = Math.min(260, rawPins.length)
      const pins: TopPinGeom[] = []
      for (let pi = 0; pi < pinLimit; pi++) {
        const p = rawPins[pi]
        const lx = sb.mode === 'real_db' && bundle ? (p.x - bundle.die_bbox[0]) * dbSx : p.x
        const ly = sb.mode === 'real_db' && bundle ? (p.y - bundle.die_bbox[1]) * dbSy : p.y
        const [pwX, pwY] = transformLocalToWorld(lx, ly, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
        pins.push({
          svgX: pwX,
          svgY: dieH - pwY,
          color: p.direction === 'OUTPUT' ? '#16a34a' : p.direction === 'INPUT' ? '#2563eb' : '#d97706',
        })
      }

      map.set(sb.id, {
        worldBbox,
        bw,
        bh,
        svgPoly,
        svgPoints,
        svgBbox,
        bodyRectsSvg,
        perimeter,
        halo,
        origOutline,
        outerSvgBbox,
        macros,
        pins,
      })
    }
    return map
  }, [subblocks, bundlesByFpId, macroLayoutsByInst, dieH])
}

export interface TopSubblocksSvgProps {
  subblocks: readonly TopSubblockEntry[]
  topPins: readonly PinMarker[]
  subblockGeomById: ReadonlyMap<string, TopSubblockGeom>
  activeSelectionSet: ReadonlySet<string>
  busPeerInsts: ReadonlySet<string>
  collisions: TopPlanCollisionReport
  utilByInst: ReadonlyMap<string, SubblockUtilMetrics>
  macroLayoutsByInst: Record<string, SubblockMacroLayoutResult>
  layers: TopCanvasLayers
  tool: TopCanvasTool
  dieH: number
  zoom: number
  effScale: number
  invS: number
  stageW: number
  stageH: number
  clipRect: SvgClipRect
  isDark: boolean
  onBlockPointerHover: (e: ReactPointerEvent<SVGGElement>, sb: TopSubblockEntry) => void
  onClearBlockHover: (instName: string) => void
  onStartMoveSubblock: (e: ReactPointerEvent, sb: TopSubblockEntry) => void
}

export function TopSubblocksSvg({
  subblocks,
  topPins,
  subblockGeomById,
  activeSelectionSet,
  busPeerInsts,
  collisions,
  utilByInst,
  macroLayoutsByInst,
  layers,
  tool,
  dieH,
  zoom,
  effScale,
  invS,
  stageW,
  stageH,
  clipRect,
  isDark,
  onBlockPointerHover,
  onClearBlockHover,
  onStartMoveSubblock,
}: TopSubblocksSvgProps) {
  const { t } = useTranslation()
  const vbW = stageW / effScale
  const vbH = stageH / effScale

  return (
    <>
      {/* TOP-level IO pins on die perimeter */}
      {layers.ports &&
        topPins.map((pin, idx) => {
          const pySvg = dieH - pin.y
          if (!pointInRect(pin.x, pySvg, clipRect)) return null
          const tx = pin.x + (pin.side === 'L' ? -7 * invS : pin.side === 'R' ? 7 * invS : 0)
          const ty = pySvg + (pin.side === 'T' ? -7 * invS : pin.side === 'B' ? 12 * invS : 3 * invS)
          return (
            <g key={`top-pin-${pin.name}-${idx}`} pointerEvents="none">
              <circle
                cx={pin.x}
                cy={pySvg}
                r={3.8 * invS}
                fill={pin.direction === 'OUTPUT' ? '#16a34a' : pin.direction === 'INPUT' ? '#2563eb' : '#d97706'}
                stroke="#ffffff"
                strokeWidth={1 * invS}
              />
              {layers.labels && zoom >= 0.8 && (
                <text
                  transform={`translate(${tx} ${ty}) scale(${invS})`}
                  textAnchor={pin.side === 'L' ? 'end' : pin.side === 'R' ? 'start' : 'middle'}
                  fontSize={9}
                  fill={isDark ? '#cbd5e1' : '#334155'}
                >
                  {pin.name}
                </text>
              )}
            </g>
          )
        })}

      {/* Sub-blocks & Macros */}
      {subblocks.map(sb => {
        const geom = subblockGeomById.get(sb.id)
        if (!geom) return null
        const isSelected = activeSelectionSet.has(sb.inst_name)
        if (
          !isSelected &&
          !bboxIntersectsRect(
            geom.outerSvgBbox.x0,
            geom.outerSvgBbox.y0,
            geom.outerSvgBbox.x1,
            geom.outerSvgBbox.y1,
            clipRect,
          )
        ) {
          return null
        }
        const isOob = collisions.oobSet.has(sb.inst_name)
        const isOverlap = collisions.overlapSet.has(sb.inst_name)
        const util = utilByInst.get(sb.inst_name)
        const utilColor = util ? utilSeverityColor(util.severity) : '#64748b'
        const [wx0, wy0, wx1, wy1] = geom.worldBbox
        const bw = geom.bw
        const bh = geom.bh
        const macroLayout = macroLayoutsByInst[sb.inst_name]
        const hasMacroOverflow = Boolean(macroLayout && macroLayout.overflowCount > 0)

        const baseFill =
          sb.kind === 'macro'
            ? isDark
              ? 'rgba(139, 92, 246, 0.22)'
              : 'rgba(139, 92, 246, 0.13)'
            : layers.utilTint && util && util.severity !== 'empty'
              ? `${utilColor}${isDark ? '2e' : '1d'}`
              : `${sb.color}${isDark ? '29' : '18'}`

        const strokeCol =
          isOob || isOverlap || hasMacroOverflow
            ? '#dc2626'
            : isSelected
              ? '#2563eb'
              : sb.mode === 'real_db'
                ? isDark
                  ? '#60a5fa'
                  : '#1d4ed8'
                : isDark
                  ? '#94a3b8'
                  : '#475569'

        const isBusPeer = layers.buses && busPeerInsts.has(sb.inst_name)
        const bodyStrokeCol = isBusPeer ? '#f59e0b' : strokeCol
        const bodyStrokeWidth = (isSelected || isBusPeer ? 2.6 : sb.mode === 'real_db' ? 1.9 : 1.5) * invS
        const isBodyDashed = sb.kind === 'subblock' && sb.mode === 'blackbox' && !isSelected
        const clipBodyDash = isBodyDashed && geom.perimeter * effScale > DASH_CLIP_THRESHOLD_PX

        return (
          <g
            key={sb.id}
            data-top-inst={sb.inst_name}
            style={{
              cursor:
                tool === 'ruler'
                  ? 'crosshair'
                  : (tool === 'place' || tool === 'polygon') && !sb.locked
                    ? 'move'
                    : 'pointer',
            }}
            onPointerEnter={e => onBlockPointerHover(e, sb)}
            onPointerMove={e => onBlockPointerHover(e, sb)}
            onPointerLeave={() => onClearBlockHover(sb.inst_name)}
            onPointerDown={e => onStartMoveSubblock(e, sb)}
          >
            {/* Halo outer keepout */}
            {layers.halo &&
              geom.halo &&
              bboxIntersectsRect(
                geom.halo.svgBbox.x0,
                geom.halo.svgBbox.y0,
                geom.halo.svgBbox.x1,
                geom.halo.svgBbox.y1,
                clipRect,
              ) &&
              (() => {
                const h = geom.halo
                const hStroke = isOverlap ? '#dc2626' : isDark ? 'rgba(148,163,184,0.35)' : 'rgba(100,116,139,0.35)'
                if (h.perimeter * effScale > DASH_CLIP_THRESHOLD_PX) {
                  return renderClippedDashedPolyline({
                    keyPrefix: `${sb.id}-halo`,
                    svgPts: h.svgPoly,
                    closed: true,
                    clipRect,
                    stroke: hStroke,
                    strokeWidth: 1 * invS,
                    dashArray: `${4 * invS} ${3 * invS}`,
                    dashPeriod: 7 * invS,
                  })
                }
                if (h.isPolygon || !h.rect) {
                  return (
                    <polygon
                      points={h.svgPoints}
                      fill="none"
                      stroke={hStroke}
                      strokeWidth={1 * invS}
                      strokeDasharray={`${4 * invS} ${3 * invS}`}
                      pointerEvents="none"
                    />
                  )
                }
                return (
                  <rect
                    x={h.rect.x}
                    y={h.rect.y}
                    width={h.rect.w}
                    height={h.rect.h}
                    fill="none"
                    stroke={hStroke}
                    strokeWidth={1 * invS}
                    strokeDasharray={`${4 * invS} ${3 * invS}`}
                    pointerEvents="none"
                  />
                )
              })()}

            {/* Original DB outline ghost when resized */}
            {layers.origOutline &&
              geom.origOutline &&
              bboxIntersectsRect(
                geom.origOutline.svgBbox.x0,
                geom.origOutline.svgBbox.y0,
                geom.origOutline.svgBbox.x1,
                geom.origOutline.svgBbox.y1,
                clipRect,
              ) &&
              (() => {
                const o = geom.origOutline
                const origStroke = isDark ? 'rgba(148,163,184,0.65)' : 'rgba(71,85,105,0.55)'
                if (o.perimeter * effScale > DASH_CLIP_THRESHOLD_PX) {
                  return renderClippedDashedPolyline({
                    keyPrefix: `${sb.id}-orig`,
                    svgPts: o.svgPoly,
                    closed: true,
                    clipRect,
                    stroke: origStroke,
                    strokeWidth: 1.4 * invS,
                    dashArray: `${6 * invS} ${4 * invS}`,
                    dashPeriod: 10 * invS,
                  })
                }
                if (o.isPolygon || !o.rect) {
                  return (
                    <polygon
                      points={o.svgPoints}
                      fill="none"
                      stroke={origStroke}
                      strokeWidth={1.4 * invS}
                      strokeDasharray={`${6 * invS} ${4 * invS}`}
                      pointerEvents="none"
                    />
                  )
                }
                return (
                  <rect
                    x={o.rect.x}
                    y={o.rect.y}
                    width={o.rect.w}
                    height={o.rect.h}
                    fill="none"
                    stroke={origStroke}
                    strokeWidth={1.4 * invS}
                    strokeDasharray={`${6 * invS} ${4 * invS}`}
                    pointerEvents="none"
                  />
                )
              })()}

            {/* Main Sub-block body */}
            <polygon
              points={geom.svgPoints}
              fill={baseFill}
              stroke={clipBodyDash ? 'none' : bodyStrokeCol}
              strokeWidth={clipBodyDash ? undefined : bodyStrokeWidth}
              strokeDasharray={isBodyDashed && !clipBodyDash ? `${7 * invS} ${4 * invS}` : undefined}
            />
            {clipBodyDash &&
              renderClippedDashedPolyline({
                keyPrefix: `${sb.id}-body`,
                svgPts: geom.svgPoly,
                closed: true,
                clipRect,
                stroke: bodyStrokeCol,
                strokeWidth: bodyStrokeWidth,
                dashArray: `${7 * invS} ${4 * invS}`,
                dashPeriod: 11 * invS,
              })}

            {/* Black-box diagonal hatch texture */}
            {sb.kind === 'subblock' &&
              sb.mode === 'blackbox' &&
              renderClippedHatchPolygon({
                svgPts: geom.svgPoly,
                svgPointsStr: geom.svgPoints,
                svgBbox: geom.svgBbox,
                fillUrl: 'url(#fp-top-bb-hatch)',
                vbW,
                vbH,
                clipRect,
              })}

            {/* Collision / OOB hazard overlay */}
            {(isOob || isOverlap) &&
              renderClippedHatchPolygon({
                svgPts: geom.svgPoly,
                svgPointsStr: geom.svgPoints,
                svgBbox: geom.svgBbox,
                fillUrl: 'url(#fp-top-err-hatch)',
                vbW,
                vbH,
                clipRect,
              })}

            {/* Real DB Internal Hard Macros */}
            {layers.internalMacros && geom.macros.length > 0 && (
              <g pointerEvents="none">
                {geom.macros.map(mg => {
                  if (!bboxIntersectsRect(mg.svgBbox.x0, mg.svgBbox.y0, mg.svgBbox.x1, mg.svgBbox.y1, clipRect)) {
                    return null
                  }
                  const pm = mg.pm
                  if (pm.overflow) {
                    const ovStroke = isDark ? '#f87171' : '#dc2626'
                    const clipOvDash = mg.perimeter * effScale > DASH_CLIP_THRESHOLD_PX
                    return (
                      <g
                        key={mg.key}
                        data-internal-macro={pm.macro.inst_name}
                        data-macro-overflow="1"
                        data-macro-size={`${pm.width}x${pm.height}`}
                        data-macro-vertices={String(pm.localPolygon.length)}
                      >
                        <polygon
                          points={mg.svgPoints}
                          fill={isDark ? 'rgba(239,68,68,0.42)' : 'rgba(220,38,38,0.28)'}
                          stroke={clipOvDash ? 'none' : ovStroke}
                          strokeWidth={clipOvDash ? undefined : 1.6 * invS}
                          strokeDasharray={clipOvDash ? undefined : `${4 * invS} ${2.5 * invS}`}
                        />
                        {clipOvDash &&
                          renderClippedDashedPolyline({
                            keyPrefix: mg.key,
                            svgPts: mg.svgPoly,
                            closed: true,
                            clipRect,
                            stroke: ovStroke,
                            strokeWidth: 1.6 * invS,
                            dashArray: `${4 * invS} ${2.5 * invS}`,
                            dashPeriod: 6.5 * invS,
                          })}
                        {renderClippedHatchPolygon({
                          svgPts: mg.svgPoly,
                          svgPointsStr: mg.svgPoints,
                          svgBbox: mg.svgBbox,
                          fillUrl: 'url(#fp-top-err-hatch)',
                          vbW,
                          vbH,
                          clipRect,
                        })}
                      </g>
                    )
                  }
                  const m = pm.macro
                  const mFill =
                    m.kind === 'sram'
                      ? isDark
                        ? 'rgba(59,130,246,0.45)'
                        : 'rgba(37,99,235,0.28)'
                      : isDark
                        ? 'rgba(20,184,166,0.42)'
                        : 'rgba(13,148,136,0.26)'
                  const mStroke =
                    m.kind === 'sram'
                      ? isDark
                        ? '#60a5fa'
                        : '#2563eb'
                      : isDark
                        ? '#2dd4bf'
                        : '#0f766e'
                  return (
                    <polygon
                      key={mg.key}
                      data-internal-macro={pm.macro.inst_name}
                      data-macro-overflow="0"
                      data-macro-relocated={pm.relocated ? '1' : '0'}
                      data-macro-size={`${pm.width}x${pm.height}`}
                      data-macro-vertices={String(pm.localPolygon.length)}
                      points={mg.svgPoints}
                      fill={mFill}
                      stroke={mStroke}
                      strokeWidth={0.85 * invS}
                      opacity={isDark ? 0.84 : 0.78}
                    />
                  )
                })}
              </g>
            )}

            {/* Boundary Ports */}
            {layers.ports && geom.pins.length > 0 && (
              <g pointerEvents="none">
                {geom.pins.map((pin, pi) => {
                  if (!pointInRect(pin.svgX, pin.svgY, clipRect)) return null
                  return (
                    <circle
                      key={`${sb.id}-p-${pi}`}
                      cx={pin.svgX}
                      cy={pin.svgY}
                      r={2.8 * invS}
                      fill={pin.color}
                      stroke={isDark ? '#0f172a' : '#ffffff'}
                      strokeWidth={0.7 * invS}
                    />
                  )
                })}
              </g>
            )}

            {/* Macro card label */}
            {sb.kind === 'macro' &&
              layers.labels &&
              layers.macroLabels &&
              (() => {
                const cx = (wx0 + wx1) * 0.5
                const cySvg = dieH - (wy0 + wy1) * 0.5
                const screenW = bw * effScale
                const screenH = bh * effScale
                if (screenW < 42 || screenH < 28) return null
                const modeX = wx0 + 8 * invS
                const modeY = dieH - wy1 + 14 * invS
                const showModeBadge =
                  screenH >= 68 &&
                  bboxIntersectsRect(modeX, modeY - 12 * invS, modeX + 200 * invS, modeY + 6 * invS, clipRect)
                const showCenterCard = bboxIntersectsRect(
                  cx - 140 * invS,
                  cySvg - 32 * invS,
                  cx + 140 * invS,
                  cySvg + 36 * invS,
                  clipRect,
                )
                if (!showModeBadge && !showCenterCard) return null
                return (
                  <g pointerEvents="none">
                    {showModeBadge && (
                      <text
                        transform={`translate(${modeX} ${modeY}) scale(${invS})`}
                        fontSize={9}
                        fontWeight={700}
                        fill={isDark ? '#cbd5e1' : '#475569'}
                      >
                        {t('MACRO · 고정{{locked}}', { locked: sb.locked ? ' 🔒' : '' })}
                      </text>
                    )}
                    {showCenterCard && (
                      <g transform={`translate(${cx} ${cySvg}) scale(${invS})`}>
                        <text
                          x={0}
                          y={screenH >= 64 ? -10 : 0}
                          textAnchor="middle"
                          fontSize={12.5}
                          fontWeight={700}
                          fill={isDark ? '#f8fafc' : '#0f172a'}
                        >
                          {layers.leafNames ? leafInstName(sb.inst_name) : sb.inst_name}
                        </text>
                        {screenH >= 52 && (
                          <text
                            x={0}
                            y={4}
                            textAnchor="middle"
                            fontSize={9.5}
                            fill={isDark ? '#cbd5e1' : '#475569'}
                          >
                            {sb.width.toFixed(0)} × {sb.height.toFixed(0)} µm · {sb.orient}
                          </text>
                        )}
                      </g>
                    )}
                  </g>
                )
              })()}
          </g>
        )
      })}
    </>
  )
}

export interface TopSubblockLabelsSvgProps {
  subblocks: readonly TopSubblockEntry[]
  subblockGeomById: ReadonlyMap<string, TopSubblockGeom>
  utilByInst: ReadonlyMap<string, SubblockUtilMetrics>
  macroLayoutsByInst: Record<string, SubblockMacroLayoutResult>
  layers: TopCanvasLayers
  dieH: number
  dieFill: string
  effScale: number
  invS: number
  viewRect: SvgClipRect
  isDark: boolean
}

export function TopSubblockLabelsSvg({
  subblocks,
  subblockGeomById,
  utilByInst,
  macroLayoutsByInst,
  layers,
  dieH,
  dieFill,
  effScale,
  invS,
  viewRect,
  isDark,
}: TopSubblockLabelsSvgProps) {
  const { t } = useTranslation()
  if (!layers.labels) return null

  return (
    <g pointerEvents="none" data-layer="top-subblock-labels">
      {subblocks.map(sb => {
        if (sb.kind !== 'subblock') return null
        const geom = subblockGeomById.get(sb.id)
        if (!geom) return null
        let bestVis: SvgClipRect | null = null
        let bestArea = 0
        for (const r of geom.bodyRectsSvg) {
          const ix0 = Math.max(r.x0, viewRect.x0)
          const iy0 = Math.max(r.y0, viewRect.y0)
          const ix1 = Math.min(r.x1, viewRect.x1)
          const iy1 = Math.min(r.y1, viewRect.y1)
          if (ix1 <= ix0 || iy1 <= iy0) continue
          const area = (ix1 - ix0) * (iy1 - iy0)
          if (area > bestArea) {
            bestArea = area
            bestVis = { x0: ix0, y0: iy0, x1: ix1, y1: iy1 }
          }
        }
        if (!bestVis) return null

        const [wx0, wy0, wx1, wy1] = geom.worldBbox
        const bw = geom.bw
        const bh = geom.bh
        const screenW = bw * effScale
        const screenH = bh * effScale
        const visWPx = (bestVis.x1 - bestVis.x0) * effScale
        const visHPx = (bestVis.y1 - bestVis.y0) * effScale
        if (visWPx < 14 || visHPx < 12) return null

        const cx = (wx0 + wx1) * 0.5
        const cySvg = dieH - (wy0 + wy1) * 0.5
        const nameText = layers.leafNames ? leafInstName(sb.inst_name) : sb.inst_name
        const fontSize = screenW < 42 || screenH < 28 ? 10.5 : 12.5
        const nameTextWPx = measureLabelTextPx(nameText, fontSize)

        const util = utilByInst.get(sb.inst_name)
        const utilColor = util ? utilSeverityColor(util.severity) : '#64748b'
        const macroLayout = macroLayoutsByInst[sb.inst_name]
        const hasMacroOverflow = Boolean(macroLayout && macroLayout.overflowCount > 0)
        const baseUtilText = util
          ? util.severity === 'empty'
            ? t('면적 미입력')
            : util.stdUtilPct !== null && util.stdUtilPct < 999
              ? `Std ${util.stdUtilPct.toFixed(1)}%${util.totalUtilPct !== null ? ` · Tot ${util.totalUtilPct.toFixed(0)}%` : ''}`
              : t('Macro 초과!')
          : ''
        const utilText =
          hasMacroOverflow && macroLayout
            ? t('매크로 초과 {{overflowCount}}/{{totalCount}}', { overflowCount: macroLayout.overflowCount, totalCount: macroLayout.totalCount })
            : baseUtilText
        const badgeFill = hasMacroOverflow ? '#dc2626' : utilColor
        const desiredBadgeWPx = Math.max(92, utilText.length * 6.8 + 18)
        const badgeWPx = hasMacroOverflow
          ? desiredBadgeWPx
          : Math.min(Math.max(screenW, visWPx) * 0.92, desiredBadgeWPx)
        const badgeHPx = 19

        const showSizeLine = screenH >= 52 && visWPx >= 115 && visHPx >= 56
        const showUtilBadge =
          screenH >= 72 && Boolean(utilText) && visWPx >= Math.max(130, badgeWPx + 12) && visHPx >= 80
        const cardHalfWPx = Math.max(
          nameTextWPx * 0.5 + 4,
          showUtilBadge ? badgeWPx * 0.5 + 4 : 0,
        )
        const cardTopPx = showSizeLine ? 22 : 9
        const cardBottomPx = showUtilBadge ? 31 : showSizeLine ? 8 : 7
        const halfWUm = cardHalfWPx * invS
        const topUm = cardTopPx * invS
        const bottomUm = cardBottomPx * invS

        const modeX = wx0 + 8 * invS
        const modeY = dieH - wy1 + 14 * invS
        const showModeBadge =
          screenH >= 68 &&
          modeX >= viewRect.x0 &&
          modeX <= viewRect.x1 - 36 * invS &&
          modeY - 10 * invS >= viewRect.y0 &&
          modeY + 4 * invS <= viewRect.y1

        const centerInsideBody = geom.bodyRectsSvg.some(
          r => cx >= r.x0 && cx <= r.x1 && cySvg >= r.y0 && cySvg <= r.y1,
        )
        const centerInsideView =
          cx - halfWUm >= viewRect.x0 + 6 * invS &&
          cx + halfWUm <= viewRect.x1 - 6 * invS &&
          cySvg - topUm >= viewRect.y0 + 6 * invS &&
          cySvg + bottomUm <= viewRect.y1 - 6 * invS

        let labelX = cx
        let labelY = cySvg
        if (!(centerInsideBody && centerInsideView)) {
          const padBlockX = Math.min((bestVis.x1 - bestVis.x0) * 0.5, halfWUm + 6 * invS)
          const padBlockTop = Math.min((bestVis.y1 - bestVis.y0) * 0.5, topUm + 6 * invS)
          const padBlockBottom = Math.min((bestVis.y1 - bestVis.y0) * 0.5, bottomUm + 6 * invS)
          labelX = Math.max(bestVis.x0 + padBlockX, Math.min(bestVis.x1 - padBlockX, cx))
          labelY = Math.max(bestVis.y0 + padBlockTop, Math.min(bestVis.y1 - padBlockBottom, cySvg))
          const vpPadX = halfWUm + 8 * invS
          const vpPadTop = topUm + 8 * invS
          const vpPadBottom = bottomUm + 8 * invS
          if (viewRect.x1 - viewRect.x0 > vpPadX * 2) {
            labelX = Math.max(viewRect.x0 + vpPadX, Math.min(viewRect.x1 - vpPadX, labelX))
          }
          if (viewRect.y1 - viewRect.y0 > vpPadTop + vpPadBottom) {
            labelY = Math.max(viewRect.y0 + vpPadTop, Math.min(viewRect.y1 - vpPadBottom, labelY))
          }
          if (showModeBadge && labelY - topUm < modeY + 6 * invS && labelX - halfWUm < modeX + 160 * invS) {
            const nudged = modeY + topUm + 8 * invS
            if (nudged + bottomUm <= viewRect.y1 - 6 * invS) labelY = nudged
          }
        }

        return (
          <g key={`sb-lbl-${sb.id}`} data-top-subblock-label={sb.inst_name}>
            {showModeBadge && (
              <text
                transform={`translate(${modeX} ${modeY}) scale(${invS})`}
                fontSize={9}
                fontWeight={700}
                fill={sb.mode === 'real_db' ? (isDark ? '#93c5fd' : '#1d4ed8') : isDark ? '#cbd5e1' : '#475569'}
              >
                {sb.mode === 'real_db' ? `DB · ${sb.bound_block_name || sb.master}` : 'BLACK-BOX'}
                {sb.locked ? ' 🔒' : ''}
              </text>
            )}
            <g transform={`translate(${labelX} ${labelY}) scale(${invS})`}>
              <text
                x={0}
                y={showSizeLine ? -10 : 4}
                textAnchor="middle"
                fontSize={fontSize}
                fontWeight={700}
                fill={isDark ? '#f8fafc' : '#0f172a'}
                stroke={dieFill}
                strokeWidth={3.2}
                strokeLinejoin="round"
                paintOrder="stroke"
              >
                {nameText}
              </text>
              {showSizeLine && (
                <text
                  x={0}
                  y={4}
                  textAnchor="middle"
                  fontSize={9.5}
                  fill={isDark ? '#cbd5e1' : '#475569'}
                  stroke={dieFill}
                  strokeWidth={2.5}
                  strokeLinejoin="round"
                  paintOrder="stroke"
                >
                  {sb.width.toFixed(0)} × {sb.height.toFixed(0)} µm · {sb.orient}
                </text>
              )}
              {showUtilBadge && (
                <g>
                  <rect
                    x={-badgeWPx * 0.5}
                    y={10}
                    width={badgeWPx}
                    height={badgeHPx}
                    rx={4}
                    fill={badgeFill}
                    opacity={0.92}
                  />
                  <text
                    x={0}
                    y={23}
                    textAnchor="middle"
                    fontSize={9.5}
                    fontWeight={700}
                    fill="#ffffff"
                  >
                    {utilText}
                  </text>
                </g>
              )}
            </g>
          </g>
        )
      })}
    </g>
  )
}
