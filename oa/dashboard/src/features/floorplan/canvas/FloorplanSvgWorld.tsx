import { memo, useEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react'
import { largestInteriorRect, macroWorldPolygon, offsetPolygonHalo, orientedSize, pin1Offset, pointInPolygon, type BlockageKind, type ColorBy, type DatapathFlow, type EditableBlockage, type EffectiveMacroBox, type FloorplanScene, type ReviewPin } from '../floorplanApi'
import { moduleLayerFocusKey, type ModuleLayer, type PreparedModuleRegion } from '../moduleContours'
import type { CellPackStore } from '../cellPack'
import { type CtsPackStore, type CtsViewState, depthColorHex, metalColorHex } from '../ctsPack'
import type { HoveredNetRouteInfo } from './useFloorplanNetRouteHover'
import { type RenderedRoutingHeatmap } from '../routingPack'
import { type ChopSegment, type RulerItem, type RulerSnapResult } from '../rulerGeometry'
import { type ResolvedPtTimingPath } from '../ptTiming'
import type { ResolvedCellNameEntry } from '../cellNamePack'
import { KIND_LABEL, PIN_MARKER_HALF, PIN_MARKER_SIZE, type CanvasLayerKey, type CanvasTool, type DragState, type Guide, type MacroKind, type VisiblePinEntry } from './types'
import type { GroupFlowOverlayResult } from './flowLabelLayout'
import {
  DASH_CLIP_THRESHOLD_PX,
  formatUm,
  hexWithAlpha,
  macroBox,
  makeSvgClipRect,
  polylinePerimeter,
  renderClippedDashedPolyline,
  renderClippedDashedSegment,
  renderClippedHatchPolygon,
  renderClippedHatchRect,
  svgRectCorners,
  truncate,
  type SvgClipRect,
} from './helpers'
import { FloorplanSvgGridAndHatchDefs } from './svgViewportPrimitives'
import { PtTimingOverlay } from './PtTimingOverlay'
import type { FloorplanStaController } from './useFloorplanPtTimingPaths'
import { RulerOverlay } from './RulerOverlay'
import { CellPairDistanceOverlay } from './CellPairDistanceOverlay'
import type { CellPairDistance } from './cellPairDistance'
import { FloorplanScanOverlaySvg } from './FloorplanScanOverlaySvg'
import type { OccClusterEntry, ScanElementEntry, ScanLongHopEntry, ScanPackStore, ScanViewState } from '../scanPack'
import { type BlockageTransformDraft } from './BlockageAndHaloOverlay'
import { blockageBbox, isBlockageRegion } from './blockageModel'
import { highlightedEntryToFallbackCell, type SelectedCellItem } from './cellPaintOverlay'
import { useTranslation } from 'react-i18next'

interface PrecomputedMacroSvg {
  m: EffectiveMacroBox
  kind: MacroKind
  ow: number
  oh: number
  rx: number
  ry: number
  isPoly: boolean
  worldPoly: [number, number][] | null
  svgPolyPts: [number, number][] | null
  polyPoints: string
  bodyPerimUm: number
  hl: number
  hb: number
  hr: number
  ht: number
  hasHalo: boolean
  haloSvgPolyPts: [number, number][] | null
  haloPoints: string
  haloPerimUm: number
  ncx: number
  ncy: number
  ix: number
  iy: number
  p1SnapPt: [number, number] | null
  labX0: number
  labY0: number
  labX1: number
  labY1: number
  shortName: string
  visMinX: number
  visMinY: number
  visMaxX: number
  visMaxY: number
}

interface HardMacrosSvgHandlers {
  onMacroMouseDown: (e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) => void
  onMacroHover: (e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) => void
  setHoveredName: import('react').Dispatch<import('react').SetStateAction<string>>
}

interface HardMacrosSvgLayerProps {
  macros: PrecomputedMacroSvg[]
  clipRect: SvgClipRect
  outOfBounds: Set<string>
  overlapping: Set<string>
  uid: string
  k: number
  lod: import('../moduleContours').ModuleLodTier
  isDarkTheme: boolean
  ctsActive: boolean
  ctsLongestSinksActive: boolean
  showHalo: boolean
  showNotches: boolean
  showLabels: boolean
  selectedInst: string
  selectedSet: Set<string>
  hoveredName: string
  colorBy: ColorBy
  activeFocusBist: string
  activeFocusModule: string
  hasModuleLayers: boolean
  bistControllerMacroMap: Map<string, { bistGroup: string; color: string; controller: string }>
  macroModuleMap: Map<string, ModuleLayer>
  linkedKeys: ReadonlySet<string>
  /** Tints macros lightly, as the ground of a data flow. */
  soft: boolean
  bistColorMap: Map<string, string>
  ahbHighlightInsts: Set<string> | undefined
  ctsMacroOutlineMap: Map<string, { color: string; isSelected: boolean; isSibling: boolean; dimmed: boolean; primarySinkIdx: number | null; outOfBound: boolean }>
  cellOpacity: 1
  handlersRef: RefObject<HardMacrosSvgHandlers>
}

/**
 * Memoized hard-macro SVG layer that does NOT depend on pan (`vbX`/`vbY`), so 60-120fps panning
 * skips reconciling hundreds/thousands of macro SVG nodes and never recomputes static polygon geometry.
 */
const HardMacrosSvgLayer = memo(function HardMacrosSvgLayer({
  macros,
  clipRect,
  outOfBounds,
  overlapping,
  uid,
  k,
  lod,
  isDarkTheme,
  ctsActive,
  ctsLongestSinksActive,
  showHalo,
  showNotches,
  showLabels,
  selectedInst,
  selectedSet,
  hoveredName,
  colorBy,
  activeFocusBist,
  activeFocusModule,
  hasModuleLayers,
  bistControllerMacroMap,
  macroModuleMap,
  linkedKeys,
  soft,
  bistColorMap,
  ahbHighlightInsts,
  ctsMacroOutlineMap,
  cellOpacity,
  handlersRef,
}: HardMacrosSvgLayerProps) {
  const { t } = useTranslation()
  const px = (n: number) => n * k
  const screen = (x: number, y: number) => `translate(${x} ${y}) scale(${k})`
  const clipW = clipRect.x1 - clipRect.x0
  const clipH = clipRect.y1 - clipRect.y0
  return (
    <>
      {macros.map(pm => {
        const {
          m, kind, ow, oh, rx, ry, isPoly, worldPoly, svgPolyPts, polyPoints, bodyPerimUm,
          hl, hb, hr, ht, hasHalo, haloSvgPolyPts, haloPoints, haloPerimUm, ncx, ncy, ix, iy, p1SnapPt,
          labX0, labY0, labX1, labY1, shortName,
        } = pm
        const wPx = ow / k
        const hPx = oh / k
        const isSelected = m.inst_name === selectedInst || selectedSet.has(m.inst_name)
        const isHovered = m.inst_name === hoveredName
        const ctrlBistInfo = colorBy === 'bist' ? bistControllerMacroMap.get(m.inst_name) : undefined
        const effBistGroup = m.bist_group || ctrlBistInfo?.bistGroup || ''
        const isBistFocused = Boolean(activeFocusBist && effBistGroup === activeFocusBist)
        const bistDimmed = Boolean(activeFocusBist && effBistGroup !== activeFocusBist)
        const modLayer = !activeFocusBist ? macroModuleMap.get(m.inst_name) : undefined
        const modFocusKey = modLayer ? moduleLayerFocusKey(modLayer) : ''
        const isModFocused = Boolean(activeFocusModule && modLayer && (modFocusKey === activeFocusModule || modLayer.path === activeFocusModule))
        const modDimmed = Boolean(activeFocusModule && hasModuleLayers && !isModFocused && !linkedKeys.has(modFocusKey))
        const dimmed = bistDimmed || modDimmed
        const hasCollision = outOfBounds.has(m.inst_name) || overlapping.has(m.inst_name)
        const bCol = colorBy === 'bist' && effBistGroup ? (ctrlBistInfo?.color || bistColorMap.get(effBistGroup)) : undefined
        const isAhbHighlighted = Boolean(
          ahbHighlightInsts && ahbHighlightInsts.size > 0 &&
          (ahbHighlightInsts.has(m.inst_name) || ahbHighlightInsts.has(shortName)),
        )
        const accentCol = modLayer ? modLayer.color : bCol
        const ctsMacroEntry = (ctsActive || ctsLongestSinksActive) ? ctsMacroOutlineMap.get(m.inst_name) : undefined
        const ctsMacroCol = ctsMacroEntry?.color
        const ctsMacroDimmed = Boolean(ctsMacroEntry?.dimmed)
        const isMacroFilled = Boolean(modLayer && modLayer.fillStyle === 'fill')
        const isFlowTint = Boolean(soft && isMacroFilled)
        const line = hasCollision
          ? 'var(--fp-danger)'
          : m.unplaced
            ? (isDarkTheme ? '#94a3b8' : '#64748b')
            : ctsActive
              ? (ctsMacroCol ? (ctsMacroDimmed ? hexWithAlpha(ctsMacroCol, 0.35) : ctsMacroCol) : 'var(--fp-cts-macro-line)')
              : isAhbHighlighted
                ? '#7c3aed'
                : m.locked
                  ? 'var(--fp-locked)'
                  : (isFlowTint && accentCol ? hexWithAlpha(accentCol, 0.55) : accentCol)
                    || (ctsLongestSinksActive && ctsMacroCol
                      ? (ctsMacroDimmed ? hexWithAlpha(ctsMacroCol, 0.38) : ctsMacroCol)
                      : (m.changed ? 'var(--fp-changed)' : `var(--fp-${kind}-line)`))
        const fill = ctsActive
          ? (ctsMacroCol
              ? hexWithAlpha(
                  ctsMacroCol,
                  ctsMacroEntry?.isSelected
                    ? (isDarkTheme ? 0.36 : 0.26)
                    : ctsMacroDimmed
                      ? (isDarkTheme ? 0.08 : 0.05)
                      : (isDarkTheme ? 0.26 : 0.16),
                )
              : 'var(--fp-cts-macro-fill)')
          : modLayer
            ? isFlowTint ? hexWithAlpha(modLayer.color, isDarkTheme ? 0.24 : 0.16) : (isMacroFilled
                ? hexWithAlpha(modLayer.color, isModFocused ? Math.min(0.56, Math.max(0.24, cellOpacity * 0.62)) : Math.min(0.40, Math.max(0.14, cellOpacity * 0.42)))
                : `var(--fp-${kind}-fill)`)
            : bCol
              ? hexWithAlpha(bCol, isBistFocused ? Math.min(0.56, Math.max(0.26, cellOpacity * 0.62)) : Math.min(0.40, Math.max(0.20, cellOpacity * 0.42)))
              : isAhbHighlighted
                ? '#7c3aed18'
                : (ctsLongestSinksActive && ctsMacroCol)
                  ? hexWithAlpha(
                      ctsMacroCol,
                      ctsMacroEntry?.isSelected
                        ? (isDarkTheme ? 0.28 : 0.18)
                        : ctsMacroDimmed
                          ? (isDarkTheme ? 0.05 : 0.03)
                          : (isDarkTheme ? 0.14 : 0.08),
                    )
                  : `var(--fp-${kind}-fill)`
        const notch = Math.min(px(10), Math.min(ow, oh) * 0.3)
        const labWPx = (labX1 - labX0) / k
        const labHPx = (labY1 - labY0) / k
        const showName = showLabels && labWPx > 44 && labHPx > 20
        const showMaster = showName && labHPx > 40
        const strokePx = ctsActive
          ? (ctsMacroEntry?.isSelected ? 2.6 : ctsMacroCol ? (ctsMacroDimmed ? 1.1 : 2.2) : isSelected || isHovered ? 1.5 : 0.85)
          : isAhbHighlighted
            ? 2.75
            : modLayer && !isMacroFilled
              ? (isModFocused || isSelected ? 3.0 : isHovered ? 2.6 : 2.25)
              : isSelected || isBistFocused || isModFocused
                ? 2
                : isHovered
                  ? 1.75
                  : m.changed
                    ? 1.5
                    : modLayer || bCol
                      ? 1.35
                      : (ctsLongestSinksActive && ctsMacroCol)
                        ? (ctsMacroEntry?.isSelected ? 2.2 : ctsMacroDimmed ? 1.0 : 1.6)
                        : 1
        const selPolyPoints = isSelected && worldPoly
          ? offsetPolygonHalo(worldPoly, [px(3), px(3), px(3), px(3)]).map(([sx, sy]) => `${sx},${-sy}`).join(' ')
          : ''

        const isBodyDashed = Boolean(m.unplaced || m.locked)
        const clipBodyDash = isBodyDashed && bodyPerimUm / k > DASH_CLIP_THRESHOLD_PX
        const clipHaloDash = hasHalo && haloPerimUm / k > DASH_CLIP_THRESHOLD_PX
        return (
          <g
            key={m.inst_name}
            data-macro-inst={m.inst_name}
            className={`fp-macro-node${m.locked ? ' is-locked' : ''}`}
            onMouseDown={e => { handlersRef.current.setHoveredName(''); handlersRef.current.onMacroMouseDown(e, m) }}
            onMouseEnter={e => handlersRef.current.onMacroHover(e, m)}
            onMouseMove={e => handlersRef.current.onMacroHover(e, m)}
            onMouseLeave={() => handlersRef.current.setHoveredName(prev => (prev === m.inst_name ? '' : prev))}
          >
            {isPoly ? (
              <polygon points={polyPoints} style={{ fill: 'var(--fp-die)', stroke: 'none' }} pointerEvents="none" />
            ) : (
              <rect x={rx} y={ry} width={ow} height={oh} style={{ fill: 'var(--fp-die)', stroke: 'none' }} pointerEvents="none" />
            )}
            <g opacity={dimmed ? 0.28 : m.unplaced ? 0.82 : 1}>
              {!ctsActive && showHalo && hasHalo && (lod !== 'coarse' || Math.max(hl, hb, hr, ht) / k >= 1.5) && (
                clipHaloDash ? (
                  renderClippedDashedPolyline({
                    keyPrefix: `mh-${m.inst_name}`,
                    svgPts: isPoly && haloSvgPolyPts
                      ? haloSvgPolyPts
                      : svgRectCorners(rx - hl, ry - ht, rx + ow + hr, ry + oh + hb),
                    closed: true,
                    clipRect,
                    className: 'fp-halo',
                    strokeWidth: px(1),
                    dashArray: `${px(2)} ${px(2)}`,
                    dashPeriod: px(4),
                  })
                ) : isPoly ? (
                  <polygon
                    points={haloPoints}
                    className="fp-halo"
                    strokeDasharray={`${px(2)} ${px(2)}`}
                    strokeWidth={px(1)}
                  />
                ) : (
                  <rect
                    x={rx - hl}
                    y={ry - ht}
                    width={ow + hl + hr}
                    height={oh + hb + ht}
                    className="fp-halo"
                    strokeDasharray={`${px(2)} ${px(2)}`}
                    strokeWidth={px(1)}
                  />
                )
              )}
              {isPoly ? (
                <polygon
                  points={polyPoints}
                  style={{ fill, stroke: clipBodyDash ? 'none' : line }}
                  strokeDasharray={!clipBodyDash ? (m.unplaced ? `${px(4)} ${px(3)}` : m.locked ? `${px(5)} ${px(2.5)}` : undefined) : undefined}
                  strokeWidth={clipBodyDash ? undefined : px(strokePx)}
                  strokeLinejoin="miter"
                />
              ) : (
                <rect
                  x={rx}
                  y={ry}
                  width={ow}
                  height={oh}
                  style={{ fill, stroke: clipBodyDash ? 'none' : line }}
                  strokeDasharray={!clipBodyDash ? (m.unplaced ? `${px(4)} ${px(3)}` : m.locked ? `${px(5)} ${px(2.5)}` : undefined) : undefined}
                  strokeWidth={clipBodyDash ? undefined : px(strokePx)}
                />
              )}
              {clipBodyDash && renderClippedDashedPolyline({
                keyPrefix: `mb-${m.inst_name}`,
                svgPts: isPoly && svgPolyPts ? svgPolyPts : svgRectCorners(rx, ry, rx + ow, ry + oh),
                closed: true,
                clipRect,
                stroke: line,
                strokeWidth: px(strokePx),
                dashArray: m.unplaced ? `${px(4)} ${px(3)}` : `${px(5)} ${px(2.5)}`,
                dashPeriod: m.unplaced ? px(7) : px(7.5),
                strokeLinejoin: 'miter',
              })}
              {hasCollision && (
                isPoly && svgPolyPts ? (
                  renderClippedHatchPolygon({
                    svgPts: svgPolyPts,
                    svgPointsStr: polyPoints,
                    svgBbox: { x0: rx, y0: ry, x1: rx + ow, y1: ry + oh },
                    fillUrl: `url(#${uid}-hatch-danger)`,
                    vbW: clipW,
                    vbH: clipH,
                    clipRect,
                  })
                ) : (
                  renderClippedHatchRect({
                    x: rx,
                    y: ry,
                    width: ow,
                    height: oh,
                    fillUrl: `url(#${uid}-hatch-danger)`,
                    vbW: clipW,
                    vbH: clipH,
                    clipRect,
                  })
                )
              )}
              {!ctsActive && showNotches && notch > 0 && (lod !== 'coarse' || Math.min(wPx, hPx) >= 12) && (
                p1SnapPt ? (
                  <circle
                    cx={p1SnapPt[0]}
                    cy={-p1SnapPt[1]}
                    r={Math.min(px(4), Math.min(ow, oh) * 0.12)}
                    style={{ fill: line }}
                    pointerEvents="none"
                  />
                ) : (
                  <polygon
                    points={`${ncx},${ncy} ${ncx + ix * notch},${ncy} ${ncx},${ncy + iy * notch}`}
                    style={{ fill: line }}
                    pointerEvents="none"
                  />
                )
              )}
              {showName && (
                <g transform={screen(labX0, -labY1)} pointerEvents="none" opacity={ctsActive ? (ctsMacroCol ? 0.84 : 0.48) : 1}>
                  <text x={7} y={17} className="fp-macro-name">
                    {truncate(`${shortName}${m.unplaced ? ' [UNP]' : m.changed ? ' Δ' : ''}`, Math.floor((labWPx - 14 - (m.locked ? 18 : 0)) / 7.3))}
                  </text>
                  {showMaster && !ctsActive && (
                    <text x={7} y={32} className="fp-macro-master">{truncate(m.master, Math.floor((labWPx - 14) / 6.7))}</text>
                  )}
                </g>
              )}
              {m.locked && labWPx > 28 && labHPx > 24 && (
                <g transform={screen(labX1, -labY1)} pointerEvents="none" className="fp-lock-badge">
                  <rect x={-19} y={4} width={15} height={15} rx={3} />
                  <path d="M-14.5 10.5V8.8a2 2 0 0 1 4 0v1.7" />
                  <rect x={-15.75} y={10.5} width={6.5} height={5} rx={1} className="fp-lock-body" />
                </g>
              )}
              {isSelected && (
                <g pointerEvents="none" className="fp-selection">
                  {isPoly ? (
                    <polygon points={selPolyPoints} strokeWidth={px(1.4)} strokeLinejoin="miter" />
                  ) : (
                    <rect x={rx - px(3)} y={ry - px(3)} width={ow + px(6)} height={oh + px(6)} strokeWidth={px(1.25)} />
                  )}
                  {[[rx - px(3), ry - px(3)], [rx + ow + px(3), ry - px(3)], [rx - px(3), ry + oh + px(3)], [rx + ow + px(3), ry + oh + px(3)]].map(([hx, hy], hi) => (
                    <g key={hi} transform={screen(hx, hy)}>
                      <rect x={-3.5} y={-3.5} width={7} height={7} className="fp-handle" />
                    </g>
                  ))}
                </g>
              )}
            </g>
          </g>
        )
      })}
    </>
  )
})

export interface FloorplanSvgWorldProps {
  svgRef: import("react").RefObject<SVGSVGElement | null>
  vbX: number
  vbY: number
  vbW: number
  vbH: number
  tool: CanvasTool
  rulerSubMode: "measure" | "chop"
  boundDrawMode: boolean
  blockageDrawKind: BlockageKind | null
  cellSelectMode: boolean
  onCanvasMouseDown: (e: MouseEvent<SVGSVGElement>) => void
  onCanvasDoubleClick: (e: MouseEvent<SVGSVGElement>) => void
  onMouseMove: (e: MouseEvent<SVGSVGElement>) => void
  stopDrag: (clientX?: number, clientY?: number, altKey?: boolean, shiftKey?: boolean, button?: number) => void
  dragRef: import("react").RefObject<DragState | null>
  setHoveredName: import("react").Dispatch<import("react").SetStateAction<string>>
  setHoveredPinId: import("react").Dispatch<import("react").SetStateAction<number | null>>
  setHoveredPtPathId: import("react").Dispatch<import("react").SetStateAction<string>>
  setHoveredPtOnCanvas: import("react").Dispatch<import("react").SetStateAction<boolean>>
  clearHoveredCell: () => void
  clearHoveredNetRoute: () => void
  hoveredNetRoute?: HoveredNetRouteInfo | null
  setRulerSnapPreview: import("react").Dispatch<import("react").SetStateAction<RulerSnapResult | null>>
  setChopHover: import("react").Dispatch<import("react").SetStateAction<{ rulerId: string; x: number; y: number; t: number; } | null>>
  setSinkTipPos: import("react").Dispatch<import("react").SetStateAction<{ x: number; y: number; } | null>>
  onCtsHoverSink: ((sinkIdx: number | null) => void) | undefined
  readoutRef: import("react").RefObject<HTMLSpanElement | null>
  uid: string
  gridMinor: number
  px: (n: number) => number
  gridMajor: number
  diePoints: string
  allLegacyShapes: { layer: ModuleLayer; mr: import("../floorplanApi").ModuleRegionSummary; prepared: PreparedModuleRegion; contour: import("../moduleContours").ModuleContour; }[]
  sandbox: { effectiveMacros: EffectiveMacroBox[]; outOfBounds: Set<string>; overlapping: Set<string>; unplaced?: Set<string>; liveBist: import("../floorplanApi").BistGroupSummary[]; changedCount: number; lockedCount: number; unplacedCount?: number; }
  densityMapResult: import("../densityMap").ComputedDensityMap | null
  hideDensityRasterImage?: boolean
  driveShowHotspots?: boolean
  onFocusDriveHotspot?: (hs: import("../densityMap").DriveHotspotCluster) => void
  x0: number
  y0: number
  dh: number
  dw: number
  routingHeatmapResult: RenderedRoutingHeatmap | null
  hideRoutingRasterImage?: boolean
  view: { zoom: number; panX: number; panY: number; }
  densityDeltaResult: import("../densityMap").ComputedDensityDeltaMap | null
  screen: (x: number, y: number) => string
  y1: number
  scene: FloorplanScene
  matchedAhbCount: number
  x1: number
  ctsActive: boolean
  ctsLongestSinksActive?: boolean
  layers: Record<CanvasLayerKey, boolean>
  effectiveBlockagesRes: { active: EditableBlockage[]; deletedDef: EditableBlockage[]; modifiedCount: number; }
  blockageTransformDraft: BlockageTransformDraft | null
  selectedModule: string
  activeFocusBist: string
  lod: import("../moduleContours").ModuleLodTier
  preparedRegions: { reg: import("../floorplanApi").RegionBox; idx: number; pointsStr: string; minX: number; maxX: number; minY: number; maxY: number; }[]
  ctsView: CtsViewState | undefined
  ctsBoundByName: Map<string, import("../ctsPack").CtsBoundSummary> | null
  activeFocusModule: string
  moduleLayers: ModuleLayer[]
  isDarkTheme: boolean
  k: number
  isCameraMoving?: boolean
  compareScene: FloorplanScene | null
  selectedInst: string
  selectedSet: Set<string>
  hoveredName: string
  colorBy: ColorBy
  bistControllerMacroMap: Map<string, { bistGroup: string; color: string; controller: string; }>
  macroModuleMap: Map<string, ModuleLayer>
  linkedKeys: ReadonlySet<string>
  bistColorMap: Map<string, string>
  ahbHighlightInsts: Set<string> | undefined
  ctsMacroOutlineMap: Map<string, { color: string; isSelected: boolean; isSibling: boolean; dimmed: boolean; primarySinkIdx: number | null; outOfBound: boolean; }>
  cellOpacity: 1
  onMacroMouseDown: (e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) => void
  onMacroHover: (e: MouseEvent<SVGGElement>, macro: EffectiveMacroBox) => void
  moduleShapes: { layer: ModuleLayer; mr: import("../floorplanApi").ModuleRegionSummary; prepared: PreparedModuleRegion; contour: import("../moduleContours").ModuleContour; }[]
  guides: Guide[]
  liveGuidesRef?: import("react").RefObject<SVGGElement | null>
  visiblePins: VisiblePinEntry[]
  pinMarkerScale: number
  isOffscreenCapture: boolean
  hoveredPin: VisiblePinEntry | undefined
  onPinHover: (e: MouseEvent<SVGGElement>, pinEntry: VisiblePinEntry) => void
  allowReviewTools: boolean
  datapaths: DatapathFlow[]
  groupFlowOverlay: GroupFlowOverlayResult
  pinHighlightMarkers?: { x: number; y: number; color: string; dimmed: boolean }[]
  reviewPins: ReviewPin[]
  visiblePtPaths: ResolvedPtTimingPath[]
  hoveredPtPathId: string
  selectedPtPathId: string
  ptShowWaypoints: boolean
  ptPanelOpen: boolean
  staCtrl?: FloorplanStaController
  onPtPathHover: (e: MouseEvent<SVGElement>, pathId: string) => void
  setSelectedPtPathId: import("react").Dispatch<import("react").SetStateAction<string>>
  setPtPanelOpen: import("react").Dispatch<import("react").SetStateAction<boolean>>
  setFrontLegend: import("react").Dispatch<import("react").SetStateAction<"mod" | "cts" | "pt">>
  highlightedCell: ResolvedCellNameEntry | null
  highlightedCellResolution: { item: SelectedCellItem; isExact: boolean; missingChunks: import("../cellPack").ChunkBlockMeta[]; } | null
  cellPackStore: CellPackStore | null
  selectedSinkPath: import("../ctsPack").CtsPathStage[]
  ctsPackStore: CtsPackStore | null
  hoveredSinkRec: import("../ctsPack").CtsSinkRecord | null
  computedRulers: { ruler: RulerItem; legs: { x1: number; y1: number; x2: number; y2: number; allSegs: ChopSegment[]; visibleSegs: ChopSegment[]; }[]; totalUm: number; }[]
  draftComputed: { legs: { x1: number; y1: number; x2: number; y2: number; allSegs: ChopSegment[]; visibleSegs: ChopSegment[]; }[]; totalUm: number; ruler: RulerItem; } | null
  rulerSnapPreview: RulerSnapResult | null
  /** Shortest distance between exactly two selected cells (temporary overlay). */
  cellPairDistance: CellPairDistance | null
  chopHover: { rulerId: string; x: number; y: number; t: number; } | null
  chopBox: { x1: number; y1: number; x2: number; y2: number; } | null
  commitRulers: (updater: (prev: RulerItem[]) => RulerItem[]) => void
  scanPackStore?: ScanPackStore | null
  scanView?: ScanViewState | null
  onSelectScanCluster?: (cl: OccClusterEntry) => void
  onSelectScanElement?: (el: ScanElementEntry) => void
  onSelectScanHop?: (hop: ScanLongHopEntry) => void
  miniDrcViolations?: readonly import('../drc/miniDrcEngine').MiniDrcViolation[] | null
  showMiniDrcOverlay?: boolean
}

export function FloorplanSvgWorld({
  svgRef,
  vbX,
  vbY,
  vbW,
  vbH,
  tool,
  rulerSubMode,
  boundDrawMode,
  blockageDrawKind,
  cellSelectMode,
  onCanvasMouseDown,
  onCanvasDoubleClick,
  onMouseMove,
  stopDrag,
  dragRef,
  setHoveredName,
  setHoveredPinId,
  setHoveredPtPathId,
  setHoveredPtOnCanvas,
  clearHoveredCell,
  clearHoveredNetRoute,
  hoveredNetRoute = null,
  setRulerSnapPreview,
  setChopHover,
  setSinkTipPos,
  onCtsHoverSink,
  readoutRef,
  uid,
  gridMinor,
  px,
  gridMajor,
  diePoints,
  allLegacyShapes,
  sandbox,
  densityMapResult,
  hideDensityRasterImage = false,
  driveShowHotspots = true,
  onFocusDriveHotspot,
  x0,
  y0,
  dh,
  dw,
  routingHeatmapResult,
  hideRoutingRasterImage = false,
  view,
  densityDeltaResult,
  screen,
  y1,
  scene,
  matchedAhbCount,
  x1,
  ctsActive,
  ctsLongestSinksActive = false,
  layers,
  effectiveBlockagesRes,
  blockageTransformDraft,
  selectedModule,
  activeFocusBist,
  lod,
  preparedRegions,
  ctsView,
  ctsBoundByName,
  activeFocusModule,
  moduleLayers,
  isDarkTheme,
  k,
  isCameraMoving = false,
  compareScene,
  selectedInst,
  selectedSet,
  hoveredName,
  colorBy,
  bistControllerMacroMap,
  macroModuleMap,
  linkedKeys,
  bistColorMap,
  ahbHighlightInsts,
  ctsMacroOutlineMap,
  cellOpacity,
  onMacroMouseDown,
  onMacroHover,
  moduleShapes,
  guides,
  liveGuidesRef,
  visiblePins,
  pinMarkerScale,
  isOffscreenCapture,
  hoveredPin,
  onPinHover,
  allowReviewTools,
  datapaths,
  groupFlowOverlay,
  pinHighlightMarkers,
  reviewPins,
  visiblePtPaths,
  hoveredPtPathId,
  selectedPtPathId,
  ptShowWaypoints,
  ptPanelOpen,
  staCtrl,
  onPtPathHover,
  setSelectedPtPathId,
  setPtPanelOpen,
  setFrontLegend,
  highlightedCell,
  highlightedCellResolution,
  cellPackStore,
  selectedSinkPath,
  ctsPackStore,
  hoveredSinkRec,
  computedRulers,
  draftComputed,
  rulerSnapPreview,
  cellPairDistance,
  chopHover,
  chopBox,
  commitRulers,
  scanPackStore = null,
  scanView = null,
  onSelectScanCluster,
  onSelectScanElement,
  onSelectScanHop,
  miniDrcViolations,
  showMiniDrcOverlay = false,
}: FloorplanSvgWorldProps) {
  const { t } = useTranslation()
  const macroHandlersRef = useRef<HardMacrosSvgHandlers>({
    onMacroMouseDown,
    onMacroHover,
    setHoveredName,
  })
  macroHandlersRef.current = { onMacroMouseDown, onMacroHover, setHoveredName }
  // Blocks named by a pill need no second marker under it.
  const pillKeys = new Set(groupFlowOverlay.nodes.filter(n => n.hasPill).map(n => n.key))
  const inFlow = (layer: ModuleLayer) => Boolean(groupFlowOverlay.isDag && layer.groupId)

  const precomputedMacros = useMemo<PrecomputedMacroSvg[]>(() => {
    return sandbox.effectiveMacros.map(m => {
      const kind: MacroKind = KIND_LABEL[m.kind] ? m.kind : 'macro'
      const [ow, oh] = orientedSize(m.width, m.height, m.orient)
      const rx = m.llx
      const ry = -(m.lly + oh)
      const isPoly = Boolean(m.polygon && m.polygon.length >= 3)
      const worldPoly = isPoly ? macroWorldPolygon(m) : null
      const svgPolyPts = worldPoly ? worldPoly.map(([pxu, pyu]) => [pxu, -pyu] as [number, number]) : null
      const polyPoints = svgPolyPts ? svgPolyPts.map(([pxu, pyu]) => `${pxu},${pyu}`).join(' ') : ''
      const bodyPerimUm = svgPolyPts ? polylinePerimeter(svgPolyPts, true) : 2 * (ow + oh)
      const [hl, hb, hr, ht] = m.halo_um
      const hasHalo = hl > 0 || hb > 0 || hr > 0 || ht > 0
      const haloSvgPolyPts = isPoly && worldPoly && hasHalo
        ? offsetPolygonHalo(worldPoly, m.halo_um).map(([hx, hy]) => [hx, -hy] as [number, number])
        : null
      const haloPoints = haloSvgPolyPts ? haloSvgPolyPts.map(([hx, hy]) => `${hx},${hy}`).join(' ') : ''
      const haloPerimUm = hasHalo
        ? (haloSvgPolyPts ? polylinePerimeter(haloSvgPolyPts, true) : 2 * (ow + hl + hr + oh + hb + ht))
        : 0
      const [nx, ny] = pin1Offset(m.width, m.height, m.orient)
      const p1UmX = m.llx + nx
      const p1UmY = m.lly + ny
      const ix = nx === 0 ? 1 : -1
      const cadIy = ny === 0 ? 1 : -1
      const iy = -cadIy
      const p1InsidePoly = !worldPoly || (
        pointInPolygon(p1UmX, p1UmY, worldPoly, true, 0.05) &&
        pointInPolygon(p1UmX + ix * Math.min(0.5, ow * 0.05), p1UmY + cadIy * Math.min(0.5, oh * 0.05), worldPoly, true, 0.02)
      )
      let p1SnapPt: [number, number] | null = null
      if (worldPoly && !p1InsidePoly) {
        let bestD = Infinity
        for (const pt of worldPoly) {
          const d = (pt[0] - p1UmX) ** 2 + (pt[1] - p1UmY) ** 2
          if (d < bestD) { bestD = d; p1SnapPt = pt }
        }
      }
      const [labX0, labY0, labX1, labY1] = worldPoly ? largestInteriorRect(worldPoly) : [m.llx, m.lly, m.llx + ow, m.lly + oh]
      const shortName = m.inst_name.split('/').pop() || m.inst_name
      return {
        m,
        kind,
        ow,
        oh,
        rx,
        ry,
        isPoly,
        worldPoly,
        svgPolyPts,
        polyPoints,
        bodyPerimUm,
        hl,
        hb,
        hr,
        ht,
        hasHalo,
        haloSvgPolyPts,
        haloPoints,
        haloPerimUm,
        ncx: p1UmX,
        ncy: -p1UmY,
        ix,
        iy,
        p1SnapPt,
        labX0,
        labY0,
        labX1,
        labY1,
        shortName,
        visMinX: m.llx - hl,
        visMinY: m.lly - hb,
        visMaxX: m.llx + ow + hr,
        visMaxY: m.lly + oh + ht,
      }
    })
  }, [sandbox.effectiveMacros])

  // Overscanned viewport macro culling + clipRect for deep-zoom dash/hatch safety:
  // - Panning inside the 2.1x overscan box preserves the exact array & clipRect references (0 HardMacrosSvgLayer re-renders).
  // - Zooming in on a 7500x10000um die reconciles only visible macros and keeps dashed halos/hatches strictly bounded to the overscan rect.
  const macroCullCacheRef = useRef<{
    src: PrecomputedMacroSvg[]
    box: [number, number, number, number]
    list: PrecomputedMacroSvg[]
    clipRect: SvgClipRect
  } | null>(null)
  const { visiblePrecomputedMacros, macroClipRect } = useMemo<{
    visiblePrecomputedMacros: PrecomputedMacroSvg[]
    macroClipRect: SvgClipRect
  }>(() => {
    const cadX0 = vbX
    const cadX1 = vbX + vbW
    const cadY0 = -(vbY + vbH)
    const cadY1 = -vbY
    if (isOffscreenCapture) {
      macroCullCacheRef.current = null
      const padUm = Math.max(px(16), 2)
      return {
        visiblePrecomputedMacros: precomputedMacros,
        macroClipRect: makeSvgClipRect(vbX, vbY, vbW, vbH, padUm),
      }
    }
    const prev = macroCullCacheRef.current
    if (prev && prev.src === precomputedMacros) {
      const [bx0, by0, bx1, by1] = prev.box
      const bw = bx1 - bx0
      const bh = by1 - by0
      if (
        cadX0 >= bx0 && cadX1 <= bx1 && cadY0 >= by0 && cadY1 <= by1
        && bw <= vbW * 3.0 && bh <= vbH * 3.0
      ) {
        return { visiblePrecomputedMacros: prev.list, macroClipRect: prev.clipRect }
      }
    }
    const padX = vbW * 0.55
    const padY = vbH * 0.55
    const nx0 = cadX0 - padX
    const ny0 = cadY0 - padY
    const nx1 = cadX1 + padX
    const ny1 = cadY1 + padY
    const filtered: PrecomputedMacroSvg[] = []
    for (let i = 0; i < precomputedMacros.length; i++) {
      const pm = precomputedMacros[i]
      if (pm.visMaxX < nx0 || pm.visMinX > nx1 || pm.visMaxY < ny0 || pm.visMinY > ny1) continue
      filtered.push(pm)
    }
    const clipRect: SvgClipRect = { x0: nx0, y0: -ny1, x1: nx1, y1: -ny0 }
    macroCullCacheRef.current = { src: precomputedMacros, box: [nx0, ny0, nx1, ny1], list: filtered, clipRect }
    return { visiblePrecomputedMacros: filtered, macroClipRect: clipRect }
  }, [precomputedMacros, isOffscreenCapture, vbX, vbY, vbW, vbH, k])
  const svgClipRect = useMemo(
    () => makeSvgClipRect(vbX, vbY, vbW, vbH, Math.max(k * 16, 2)),
    [vbX, vbY, vbW, vbH, k],
  )

  const unplacedTrayBounds = useMemo(() => {
    const unplacedList = sandbox.effectiveMacros.filter(m => m.unplaced)
    if (!unplacedList.length) return null
    let ux0 = Infinity, uy0 = Infinity, ux1 = -Infinity, uy1 = -Infinity
    for (const um of unplacedList) {
      const [uow, uoh] = orientedSize(um.width, um.height, um.orient)
      const [hl, hb, hr, ht] = um.halo_um
      if (um.llx - hl < ux0) ux0 = um.llx - hl
      if (um.lly - hb < uy0) uy0 = um.lly - hb
      if (um.llx + uow + hr > ux1) ux1 = um.llx + uow + hr
      if (um.lly + uoh + ht > uy1) uy1 = um.lly + uoh + ht
    }
    return { count: unplacedList.length, ux0, uy0, ux1, uy1 }
  }, [sandbox.effectiveMacros])

  const dieImageClipPath = scene.die_polygon && scene.die_polygon.length > 4 ? `url(#${uid}-die)` : undefined
  // Freeze HardMacrosSvgLayer's `k` during active wheel-zoom bursts (updating on settle or >1.9x delta)
  // so React skips reconciling hundreds/thousands of SVG macro nodes while <svg viewBox> scales natively at 60-120fps.
  const settledMacroKRef = useRef(k)
  const [, setMacroKSnapTick] = useState(0)
  if (!isCameraMoving || Math.abs(Math.log(Math.max(1e-6, k) / Math.max(1e-6, settledMacroKRef.current))) >= 0.65) {
    settledMacroKRef.current = k
  }
  const macroK = settledMacroKRef.current
  useEffect(() => {
    if (macroK === k) return
    const t = window.setTimeout(() => setMacroKSnapTick(v => v + 1), 150)
    return () => window.clearTimeout(t)
  }, [macroK, k])
  const crispDensityRendering = view.zoom >= 2.5 ? 'pixelated' : 'auto'
  const crispRoutingRendering = routingHeatmapResult && (dw / Math.max(1, routingHeatmapResult.cols)) / Math.max(1e-6, k) >= 2.5
    ? 'pixelated'
    : 'auto'

  return (
    <svg
          ref={svgRef}
          viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
          preserveAspectRatio="none"
          className={`fp-svg mode-${tool}${tool === 'ruler' && rulerSubMode === 'chop' ? ' is-chop' : ''}${boundDrawMode || blockageDrawKind ? ' is-bound-draw' : ''}${tool === 'inspect' && cellSelectMode ? ' is-cell-select' : ''}`}
          onMouseDown={onCanvasMouseDown}
          onContextMenu={e => e.preventDefault()}
          onDoubleClick={onCanvasDoubleClick}
          onMouseMove={onMouseMove}
          onMouseUp={e => stopDrag(e.clientX, e.clientY, e.altKey, e.shiftKey, e.button)}
          onMouseLeave={e => {
            const dk = dragRef.current?.kind
            if (
              dk !== 'macro'
              && dk !== 'ruler-draw'
              && dk !== 'zoom-box'
              && dk !== 'capture-box'
              && dk !== 'bound-draw'
              && dk !== 'bound-move'
              && dk !== 'bound-resize'
              && dk !== 'util-rect-draw'
              && dk !== 'util-move'
              && dk !== 'util-resize'
              && dk !== 'util-poly-edge'
              && dk !== 'util-poly-vertex'
              && dk !== 'blockage-draw'
              && dk !== 'blockage-move'
              && dk !== 'blockage-resize'
              && dk !== 'halo-resize'
            ) {
              stopDrag(e.clientX, e.clientY, e.altKey, e.shiftKey)
            }
            setHoveredName('')
            setHoveredPinId(null)
            setHoveredPtPathId('')
            setHoveredPtOnCanvas(false)
            clearHoveredCell()
            clearHoveredNetRoute()
            setRulerSnapPreview(null)
            setChopHover(null)
            setSinkTipPos(null)
            onCtsHoverSink?.(null)
            if (readoutRef.current) readoutRef.current.textContent = '—'
          }}
        >
          <FloorplanSvgGridAndHatchDefs
            uid={uid}
            gridMinor={gridMinor}
            gridMajor={gridMajor}
            k={k}
            strokeWidthUm={px(2)}
            diePoints={diePoints}
          >
            {allLegacyShapes.length > 0 && (
              <mask id={`${uid}-cells`} maskUnits="userSpaceOnUse" x={vbX} y={vbY} width={vbW} height={vbH}>
                <rect x={vbX} y={vbY} width={vbW} height={vbH} fill="white" />
                {sandbox.effectiveMacros.map(m => {
                  if (m.polygon && m.polygon.length >= 3) {
                    const pts = macroWorldPolygon(m).map(([pxu, pyu]) => `${pxu},${-pyu}`).join(' ')
                    return <polygon key={m.inst_name} points={pts} fill="black" />
                  }
                  const b = macroBox(m)
                  return <rect key={m.inst_name} x={b.x0} y={-b.y1} width={b.x1 - b.x0} height={b.y1 - b.y0} fill="black" />
                })}
              </mask>
            )}
          </FloorplanSvgGridAndHatchDefs>

          {/* Die, Cell Density Map and µm grid */}
          <polygon points={diePoints} className="fp-die-fill" />
          {densityMapResult && !hideDensityRasterImage && (
            <image
              href={densityMapResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={dieImageClipPath}
              pointerEvents="none"
              style={{ imageRendering: crispDensityRendering }}
            />
          )}
          {routingHeatmapResult && !hideRoutingRasterImage && (
            <image
              href={routingHeatmapResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={dieImageClipPath}
              pointerEvents="none"
              style={{ imageRendering: crispRoutingRendering }}
            />
          )}
          {densityDeltaResult && (
            <image
              href={densityDeltaResult.dataUrl}
              x={x0}
              y={-(y0 + dh)}
              width={dw}
              height={dh}
              preserveAspectRatio="none"
              clipPath={dieImageClipPath}
              pointerEvents="none"
              style={{ imageRendering: crispDensityRendering }}
            />
          )}
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={`url(#${uid}-grid-minor)`} pointerEvents="none" />
          <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={`url(#${uid}-grid-major)`} pointerEvents="none" />
          <polygon points={diePoints} className="fp-die-line" strokeWidth={px(1.25)} />

          <g pointerEvents="none" className="fp-die-annot">
            <g transform={screen(x0, -y1)}>
              <text x={0} y={-10} className="fp-die-title">
                {scene.design_name}<tspan dx={8} className="fp-die-sub">{scene.fp_ver.length > 48 ? `${scene.fp_ver.slice(0, 47)}…` : scene.fp_ver}</tspan>
              </text>
            </g>
            {matchedAhbCount > 0 && (
              <g transform={screen((x0 + x1) * 0.5, -y1)} className="fp-ahb-unified-label">
                <rect x={-96} y={-25} width={192} height={20} rx={5} />
                <rect x={-86} y={-20} width={10} height={10} rx={2} className="fp-ahb-swatch" />
                <text x={-70} y={-11}>AHB Access Memory ({matchedAhbCount})</text>
              </g>
            )}
            <g transform={screen(x1, -y1)}>
              <text x={0} y={-10} textAnchor="end" className="fp-coord">{formatUm(x1)}, {formatUm(y1)}</text>
            </g>
            <g transform={screen(x0, -y0)}>
              <text x={0} y={18} className="fp-coord">{formatUm(x0)}, {formatUm(y0)}</text>
            </g>
          </g>

          {/* Placement Blockages (Soft / Hard / Partial) — rendered at the VERY BOTTOM under std-cells, bounds, and macros, with zero labels */}
          {!ctsActive && layers.halo && effectiveBlockagesRes.active.length > 0 && (
            <g className="fp-base-blockages" pointerEvents="none">
              {effectiveBlockagesRes.active.map(blk => {
                const pts = blockageTransformDraft && blockageTransformDraft.blockageId === blk.id
                  ? blockageTransformDraft.points
                  : blk.points
                if (pts.length < 3) return null
                const [bx0, by0, bx1, by1] = blockageBbox(pts)
                if (bx1 < vbX || bx0 > vbX + vbW || -by0 < vbY || -by1 > vbY + vbH) return null
                const svgPts = pts.map(([x, y]) => [x, -y] as [number, number])
                const ptsStr = svgPts.map(([x, y]) => `${x},${y}`).join(' ')
                const fillUrl = blk.kind === 'blockage'
                  ? `url(#${uid}-hatch-danger)`
                  : blk.kind === 'partial_blockage'
                    ? `url(#${uid}-hatch-partial)`
                    : `url(#${uid}-hatch-warn)`
                const cls = blk.kind === 'blockage'
                  ? 'fp-blockage'
                  : blk.kind === 'partial_blockage'
                    ? 'fp-partial-blockage'
                    : 'fp-soft-blockage'
                const dash = blk.kind === 'soft_blockage'
                  ? `${px(4)} ${px(3)}`
                  : blk.kind === 'partial_blockage'
                    ? `${px(5)} ${px(2.5)} ${px(1.5)} ${px(2.5)}`
                    : undefined
                const dashPeriod = blk.kind === 'soft_blockage' ? px(7) : blk.kind === 'partial_blockage' ? px(11.5) : 0
                const perimUm = polylinePerimeter(svgPts, true)
                const clipDash = Boolean(dash && perimUm / k > DASH_CLIP_THRESHOLD_PX)
                const clipHatch = (bx1 - bx0) > vbW * 2 || (by1 - by0) > vbH * 2
                if (!clipDash && !clipHatch) {
                  return (
                    <polygon
                      key={blk.id}
                      points={ptsStr}
                      className={cls}
                      fill={fillUrl}
                      strokeWidth={px(1.1)}
                      strokeDasharray={dash}
                    />
                  )
                }
                return (
                  <g key={blk.id}>
                    {renderClippedHatchPolygon({
                      svgPts,
                      svgPointsStr: ptsStr,
                      svgBbox: { x0: bx0, y0: -by1, x1: bx1, y1: -by0 },
                      fillUrl,
                      vbW,
                      vbH,
                      clipRect: svgClipRect,
                      className: cls,
                    })}
                    {clipDash ? (
                      renderClippedDashedPolyline({
                        keyPrefix: `blk-${blk.id}`,
                        svgPts,
                        closed: true,
                        clipRect: svgClipRect,
                        className: cls,
                        strokeWidth: px(1.1),
                        dashArray: dash!,
                        dashPeriod,
                      })
                    ) : (
                      <polygon
                        points={ptsStr}
                        className={cls}
                        fill="none"
                        strokeWidth={px(1.1)}
                        strokeDasharray={dash}
                      />
                    )}
                  </g>
                )
              })}
            </g>
          )}

          {/* Std-cell hierarchy placement contours — EDA zoom-dependent LOD (coarse → regional → detail) */}
          {allLegacyShapes.length > 0 && (
            <g clipPath={`url(#${uid}-die)`} mask={`url(#${uid}-cells)`} pointerEvents="none">
              {allLegacyShapes.map(({ layer, mr, prepared, contour }) => {
                const focused = layer.path === selectedModule || (Boolean(layer.groupName) && layer.groupName === activeFocusBist)
                const flat = inFlow(layer)
                const faded = flat && linkedKeys.size > 0 && !linkedKeys.has(moduleLayerFocusKey(layer)) && moduleLayerFocusKey(layer) !== activeFocusModule
                const outerFillOp = lod === 'detail'
                  ? (focused ? 0.05 : 0.025) * contour.fillScale
                  : lod === 'regional'
                    ? (focused ? 0.13 : 0.075) * contour.fillScale
                    : (focused ? 0.21 : 0.125) * contour.fillScale
                const coreFillOp = lod === 'detail'
                  ? 0
                  : lod === 'regional'
                    ? (focused ? 0.15 : 0.09) * contour.fillScale
                    : (focused ? 0.29 : 0.18) * contour.fillScale
                const hasPoints = Boolean(prepared.pointsUm && prepared.pointsUm.length > 0)
                return (
                  <g key={layer.path} opacity={faded ? 0.25 : undefined}>
                    {contour.outer ? (
                      <path
                        d={contour.outer}
                        fillRule="evenodd"
                        style={{ fill: layer.color, stroke: layer.color }}
                        fillOpacity={outerFillOp}
                        strokeOpacity={lod === 'detail' ? (focused ? 0.72 : 0.45) : flat ? 0.55 : 0.9}
                        strokeDasharray={lod === 'detail' ? `${px(4)} ${px(3)}` : undefined}
                        strokeWidth={px(focused ? 1.9 : 1.2)}
                        strokeLinejoin="round"
                      />
                    ) : (
                      (!hasPoints || focused) && (
                        <circle
                          cx={mr.cx}
                          cy={-mr.cy}
                          r={Math.max(prepared.equivRadiusUm, px(7))}
                          style={{ fill: layer.color, stroke: layer.color }}
                          fillOpacity={hasPoints ? 0.04 : 0.12}
                          strokeOpacity={0.75}
                          strokeDasharray={`${px(4)} ${px(3)}`}
                          strokeWidth={px(focused ? 1.6 : 1.1)}
                        />
                      )
                    )}
                    {contour.core && coreFillOp > 0 && !flat && (
                      <path d={contour.core} fillRule="evenodd" style={{ fill: layer.color }} fillOpacity={coreFillOp} />
                    )}
                  </g>
                )
              })}
            </g>
          )}

          {/* Floorplan Bounds (FENCE / GUIDE / EXCLUSIVE / SOFT / MOVEBOUND); Blockages are rendered interactively by BlockageAndHaloOverlay */}
          {preparedRegions.map(({ reg, idx, pointsStr, minX, maxX, minY, maxY }) => {
            if (isBlockageRegion(reg)) return null
            if (!layers.bounds && !(ctsView?.enabled && ctsView.showBounds)) return null
            if (maxX < vbX || minX > vbX + vbW || -minY < vbY || -maxY > vbY + vbH) return null
            const bType = reg.bound_type || 'region'
            const ctsBound = ctsBoundByName ? ctsBoundByName.get(reg.name) : undefined
            const isBoundSelected = Boolean(ctsBound && ctsView?.selectedBoundId === ctsBound.id)
            const isBoundDimmed = Boolean(ctsView?.enabled && ctsView.selectedBoundId !== null && (!ctsBound || ctsBound.id !== ctsView.selectedBoundId))
            const isFocusDimmed = Boolean((activeFocusModule && moduleLayers.length > 0) || activeFocusBist)
            const isRegionDimmed = isBoundDimmed || isFocusDimmed
            const boundColor = bType === 'fence' ? (isDarkTheme ? '#a78bfa' : '#7c3aed')
              : bType === 'exclusive' ? (isDarkTheme ? '#f472b6' : '#db2777')
              : bType === 'guide' ? (isDarkTheme ? '#38bdf8' : '#0284c7')
              : bType === 'soft' || bType === 'movebound' ? (isDarkTheme ? '#2dd4bf' : '#0d9488')
              : (isDarkTheme ? '#818cf8' : '#4f46e5')
            const dash = bType === 'fence' || bType === 'exclusive' ? undefined
              : bType === 'soft' ? `${px(2.5)} ${px(2.5)}`
              : `${px(6)} ${px(3.5)}`
            const dashPeriod = bType === 'soft' ? px(5) : px(9.5)
            const regStrokeW = px(isBoundSelected ? 2.0 : (ctsActive ? 1.15 : (bType === 'fence' || bType === 'exclusive' ? 1.8 : 1.2)))
            const regSvgPts = dash ? reg.points.map(([pxu, pyu]) => [pxu, -pyu] as [number, number]) : null
            const clipRegDash = Boolean(dash && regSvgPts && polylinePerimeter(regSvgPts, true) / k > DASH_CLIP_THRESHOLD_PX)
            const badgeText = `${reg.name} [${bType.toUpperCase()}]${ctsBound ? ` · ${ctsBound.sink_count.toLocaleString()} sinks${ctsBound.violation_sink_count > 0 ? ` ${t('· 이탈 {{violationSinkCount}}', { violationSinkCount: ctsBound.violation_sink_count })}` : ''}` : ''}`
            return (
              <g key={`${reg.name}-${idx}`} pointerEvents="none" opacity={isRegionDimmed ? 0.22 : 1}>
                <polygon
                  points={pointsStr}
                  className="fp-region fp-bound-poly"
                  fill={boundColor}
                  fillOpacity={isBoundSelected ? (isDarkTheme ? 0.14 : 0.08) : (ctsActive ? (isDarkTheme ? 0.05 : 0.02) : (isDarkTheme ? 0.08 : 0.05))}
                  stroke={clipRegDash ? 'none' : boundColor}
                  strokeDasharray={clipRegDash ? undefined : dash}
                  strokeWidth={clipRegDash ? undefined : regStrokeW}
                />
                {clipRegDash && regSvgPts && renderClippedDashedPolyline({
                  keyPrefix: `reg-${idx}`,
                  svgPts: regSvgPts,
                  closed: true,
                  clipRect: svgClipRect,
                  className: 'fp-region fp-bound-poly',
                  stroke: boundColor,
                  strokeWidth: regStrokeW,
                  dashArray: dash!,
                  dashPeriod,
                })}
                {(maxX - minX) / k > 70 && (
                  <g transform={screen(minX, -maxY)}>
                    <text
                      x={5}
                      y={14}
                      className="fp-region-label"
                      style={{ fill: boundColor }}
                    >
                      {badgeText}
                    </text>
                  </g>
                )}
              </g>
            )
          })}

          {/* Previous FP_VER outlines */}
          {compareScene && layers.diffOverlay && compareScene.macros.map(pm => {
            const [ow, oh] = orientedSize(pm.width, pm.height, pm.orient)
            if (pm.llx + ow < vbX || pm.llx > vbX + vbW || -(pm.lly) < vbY || -(pm.lly + oh) > vbY + vbH) return null
            if (pm.polygon && pm.polygon.length >= 3) {
              const svgPts = macroWorldPolygon(pm).map(([pxu, pyu]) => [pxu, -pyu] as [number, number])
              if (polylinePerimeter(svgPts, true) / k > DASH_CLIP_THRESHOLD_PX) {
                return (
                  <g key={`prev-${pm.inst_name}`} pointerEvents="none">
                    {renderClippedDashedPolyline({
                      keyPrefix: `prev-${pm.inst_name}`,
                      svgPts,
                      closed: true,
                      clipRect: svgClipRect,
                      className: 'fp-ghost',
                      strokeWidth: px(1),
                      dashArray: `${px(3)} ${px(3)}`,
                      dashPeriod: px(6),
                    })}
                  </g>
                )
              }
              const pts = svgPts.map(([pxu, pyu]) => `${pxu},${pyu}`).join(' ')
              return (
                <polygon
                  key={`prev-${pm.inst_name}`}
                  points={pts}
                  className="fp-ghost"
                  strokeDasharray={`${px(3)} ${px(3)}`}
                  strokeWidth={px(1)}
                  pointerEvents="none"
                />
              )
            }
            if ((2 * (ow + oh)) / k > DASH_CLIP_THRESHOLD_PX) {
              return (
                <g key={`prev-${pm.inst_name}`} pointerEvents="none">
                  {renderClippedDashedPolyline({
                    keyPrefix: `prev-${pm.inst_name}`,
                    svgPts: svgRectCorners(pm.llx, -(pm.lly + oh), pm.llx + ow, -pm.lly),
                    closed: true,
                    clipRect: svgClipRect,
                    className: 'fp-ghost',
                    strokeWidth: px(1),
                    dashArray: `${px(3)} ${px(3)}`,
                    dashPeriod: px(6),
                  })}
                </g>
              )
            }
            return (
              <rect
                key={`prev-${pm.inst_name}`}
                x={pm.llx}
                y={-(pm.lly + oh)}
                width={ow}
                height={oh}
                className="fp-ghost"
                strokeDasharray={`${px(3)} ${px(3)}`}
                strokeWidth={px(1)}
                pointerEvents="none"
              />
            )
          })}

          {/* Unplaced staging tray backdrop (outside die outline) */}
          {unplacedTrayBounds && (() => {
            const { count, ux0, uy0, ux1, uy1 } = unplacedTrayBounds
            const padUm = Math.max(8, px(12))
            const tx = ux0 - padUm
            const ty = -(uy1 + padUm)
            const tw = (ux1 - ux0) + padUm * 2
            const th = (uy1 - uy0) + padUm * 2
            if (tx + tw < vbX || tx > vbX + vbW || ty + th < vbY || ty > vbY + vbH) return null
            const clipTrayDash = (2 * (tw + th)) / k > DASH_CLIP_THRESHOLD_PX
            const trayStroke = isDarkTheme ? 'rgba(148,163,184,0.55)' : 'rgba(100,116,139,0.5)'
            return (
              <g pointerEvents="none" className="fp-unplaced-tray">
                <rect
                  x={tx}
                  y={ty}
                  width={tw}
                  height={th}
                  rx={px(6)}
                  fill={isDarkTheme ? 'rgba(100,116,139,0.10)' : 'rgba(100,116,139,0.08)'}
                  stroke={clipTrayDash ? 'none' : trayStroke}
                  strokeDasharray={clipTrayDash ? undefined : `${px(6)} ${px(4)}`}
                  strokeWidth={clipTrayDash ? undefined : px(1.25)}
                />
                {clipTrayDash && renderClippedDashedPolyline({
                  keyPrefix: 'unplaced-tray',
                  svgPts: svgRectCorners(tx, ty, tx + tw, ty + th),
                  closed: true,
                  clipRect: svgClipRect,
                  stroke: trayStroke,
                  strokeWidth: px(1.25),
                  dashArray: `${px(6)} ${px(4)}`,
                  dashPeriod: px(10),
                })}
                <g transform={screen(tx, ty)}>
                  <text
                    x={8}
                    y={-6}
                    fill={isDarkTheme ? '#cbd5e1' : '#475569'}
                    fontSize={11}
                    fontWeight={600}
                  >
                    UNPLACED TRAY ({count})
                  </text>
                </g>
              </g>
            )
          })()}

          {/* Hard macros: SRAM / Macro / sub-block (memoized against pan & active zoom bursts + overscan-culled for 60-120fps WebGL camera motion) */}
          <HardMacrosSvgLayer
            macros={visiblePrecomputedMacros}
            clipRect={macroClipRect}
            outOfBounds={sandbox.outOfBounds}
            overlapping={sandbox.overlapping}
            uid={uid}
            k={macroK}
            lod={lod}
            isDarkTheme={isDarkTheme}
            ctsActive={ctsActive}
            ctsLongestSinksActive={ctsLongestSinksActive}
            showHalo={layers.halo}
            showNotches={layers.notches}
            showLabels={layers.labels}
            selectedInst={selectedInst}
            selectedSet={selectedSet}
            hoveredName={hoveredName}
            colorBy={colorBy}
            activeFocusBist={activeFocusBist}
            activeFocusModule={activeFocusModule}
            hasModuleLayers={moduleLayers.length > 0}
            bistControllerMacroMap={bistControllerMacroMap}
            macroModuleMap={macroModuleMap}
            linkedKeys={linkedKeys}
            soft={groupFlowOverlay.isDag}
            bistColorMap={bistColorMap}
            ahbHighlightInsts={ahbHighlightInsts}
            ctsMacroOutlineMap={ctsMacroOutlineMap}
            cellOpacity={cellOpacity}
            handlersRef={macroHandlersRef}
          />

          {moduleShapes.filter(({ layer }) => !inFlow(layer) && !pillKeys.has(moduleLayerFocusKey(layer))).map(({ layer, mr }) => (
            <g key={`mod-${layer.path}`} transform={screen(mr.cx, -mr.cy)} pointerEvents="none" className={`fp-mod-marker${layer.path === selectedModule ? ' is-focused' : ''}`} style={{ color: layer.color }}>
              <circle r={4} />
              <text x={9} y={4}>{layer.path}</text>
            </g>
          ))}

          {guides.map((g, gi) => (g.axis === 'x' ? (
            renderClippedDashedSegment({
              key: gi,
              x1: g.line,
              y1: -g.span[1] - px(16),
              x2: g.line,
              y2: -g.span[0] + px(16),
              clipRect: svgClipRect,
              k,
              className: `fp-guide is-${g.kind}`,
              strokeWidth: px(1),
              dashArray: g.kind === 'abut' ? `${px(4)} ${px(3)}` : undefined,
              dashPeriod: px(7),
            })
          ) : (
            renderClippedDashedSegment({
              key: gi,
              x1: g.span[0] - px(16),
              y1: -g.line,
              x2: g.span[1] + px(16),
              y2: -g.line,
              clipRect: svgClipRect,
              k,
              className: `fp-guide is-${g.kind}`,
              strokeWidth: px(1),
              dashArray: g.kind === 'abut' ? `${px(4)} ${px(3)}` : undefined,
              dashPeriod: px(7),
            })
          )))}
          <g ref={liveGuidesRef} className="fp-live-guides" pointerEvents="none" />

          {/* IO pins (Fusion Compiler square [I]/[O]/[IO] markers, dyadic spatial LOD + zoom-scaled markers + opt-in label layer + hover popover) */}
          {layers.pins && visiblePins.map(item => {
            const p = item.pin
            const marker = item.marker
            const markerHalfPx = PIN_MARKER_HALF * pinMarkerScale
            const hitHalf = Math.max(markerHalfPx + 2.5, 6.5)
            const isPinHovered = !isOffscreenCapture && hoveredPin?.id === item.id
            const label = p.side === 'R'
              ? { x: -(markerHalfPx + 4.5), y: 3.5, a: 'end' as const }
              : p.side === 'B'
                ? { x: 0, y: -(markerHalfPx + 4.5), a: 'middle' as const }
                : p.side === 'T'
                  ? { x: 0, y: markerHalfPx + 11.5, a: 'middle' as const }
                  : { x: markerHalfPx + 4.5, y: 3.5, a: 'start' as const }
            const markerTransform = pinMarkerScale < 0.999 ? `scale(${pinMarkerScale.toFixed(4)})` : undefined
            return (
              <g
                key={item.id}
                transform={screen(p.x, -p.y)}
                className={`fp-io-pin ${marker.dirClass}${isPinHovered ? ' is-hovered' : ''}`}
                data-pin-glyph={marker.label}
                data-pin-name={p.name}
                data-pin-scale={pinMarkerScale.toFixed(3)}
                onMouseEnter={isOffscreenCapture ? undefined : e => onPinHover(e, item)}
                onMouseMove={isOffscreenCapture ? undefined : e => onPinHover(e, item)}
                onMouseLeave={isOffscreenCapture ? undefined : () => setHoveredPinId(prev => (prev === item.id ? null : prev))}
              >
                <rect
                  x={-hitHalf}
                  y={-hitHalf}
                  width={hitHalf * 2}
                  height={hitHalf * 2}
                  fill="transparent"
                  stroke="none"
                  className="fp-pin-hit"
                />
                <g transform={markerTransform} pointerEvents="none">
                  <rect x={-PIN_MARKER_HALF} y={-PIN_MARKER_HALF} width={PIN_MARKER_SIZE} height={PIN_MARKER_SIZE} rx={1.25} className="fp-pin-box" />
                  <path d={marker.path} className="fp-pin-glyph" />
                </g>
                {item.showLabel && (
                  <text x={label.x} y={label.y} textAnchor={label.a} className="fp-pin-label" pointerEvents="none">{p.name}</text>
                )}
              </g>
            )
          })}

          {/* Highlighted Data-path IO pin group markers */}
          {!ctsActive && pinHighlightMarkers && pinHighlightMarkers.length > 0 && (
            <g className="fp-dc-pin-marker">
              {pinHighlightMarkers.map((pm, idx) => (
                <g key={idx} transform={screen(pm.x, -pm.y)} opacity={pm.dimmed ? 0.2 : 0.95}>
                  <polygon points="0,-5.5 5.5,0 0,5.5 -5.5,0" fill={pm.color} />
                </g>
              ))}
            </g>
          )}

          {/* Data-path flows (dimmed subtly when live Group Data Chain arrows are active) */}
          {!ctsActive && allowReviewTools && layers.datapaths && datapaths.map(dp => {
            const color = dp.color || 'var(--fp-changed)'
            const pts = dp.waypoints
            const last = pts[pts.length - 1]
            const prev = pts[pts.length - 2]
            const angle = last && prev ? (Math.atan2(-(last.y - prev.y), last.x - prev.x) * 180) / Math.PI : 0
            return (
              <g key={dp.id} pointerEvents="none" opacity={groupFlowOverlay.segments.length > 0 ? 0.2 : 1}>
                <polyline
                  points={pts.map(wp => `${wp.x},${-wp.y}`).join(' ')}
                  fill="none"
                  stroke={color}
                  strokeWidth={px(2.25)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {pts.map((wp, wi) => (
                  <g key={wi} transform={screen(wp.x, -wp.y)}>
                    {wi < pts.length - 1 || pts.length < 2 ? <circle r={3.5} className="fp-waypoint" style={{ stroke: color }} /> : null}
                    {layers.labels && wp.label && <text x={7} y={-7} className="fp-waypoint-label">{wp.label}</text>}
                  </g>
                ))}
                {last && prev && (
                  <g transform={`${screen(last.x, -last.y)} rotate(${angle})`}>
                    <path d="M-10 -5 L0 0 L-10 5 Z" style={{ fill: color }} />
                  </g>
                )}
              </g>
            )
          })}

          {/* Review pins (hidden in clean CTS mode and pure-viewing Window tabs) */}
          {!ctsActive && allowReviewTools && layers.reviewPins && reviewPins.map(pin => (
            <g key={pin.id} pointerEvents="none" transform={screen(pin.x, -pin.y)} className={`fp-review-pin sev-${pin.resolved ? 'resolved' : (pin.severity === 'PASS' ? 'ok' : pin.severity.toLowerCase())}`}>
              <path d="M0 0C-1.6-4.2-9-8.6-9-16.5A9 9 0 1 1 9-16.5C9-8.6 1.6-4.2 0 0Z" />
              <text x={0} y={-12.8} textAnchor="middle">{pin.number}</text>
            </g>
          ))}

          <PtTimingOverlay
            visiblePtPaths={visiblePtPaths}
            hoveredPtPathId={hoveredPtPathId}
            selectedPtPathId={selectedPtPathId}
            tool={tool}
            ptShowWaypoints={ptShowWaypoints}
            ptPanelOpen={ptPanelOpen}
            staCtrl={staCtrl}
            k={k}
            px={px}
            screen={screen}
            clipRect={svgClipRect}
            onPtPathHover={onPtPathHover}
            setHoveredPtOnCanvas={setHoveredPtOnCanvas}
            setHoveredPtPathId={setHoveredPtPathId}
            setSelectedPtPathId={setSelectedPtPathId}
            setPtPanelOpen={setPtPanelOpen}
            setFrontLegend={setFrontLegend}
          />

          {/* Selected / Searched Std-Cell solid fill fallback for offscreen capture (no origin dot/crosshair) */}
          {isOffscreenCapture && highlightedCell && (() => {
            const item = highlightedCellResolution?.item ?? highlightedEntryToFallbackCell(highlightedCell, cellPackStore?.avgCellHeightUm ?? 1.8)
            const fillColor = isDarkTheme ? '#38bdf8' : '#2563eb'
            const edgeColor = isDarkTheme ? '#e0f2fe' : '#1e40af'
            return (
              <rect
                x={item.llx}
                y={-(item.lly + item.height)}
                width={Math.max(item.width, px(3))}
                height={Math.max(item.height, px(3))}
                fill={fillColor}
                fillOpacity={0.82}
                stroke={edgeColor}
                strokeWidth={px(1.4)}
                pointerEvents="none"
              />
            )
          })()}

          {/* Live interactive screen-space Target Locator Reticle + Callout for searched/highlighted std-cell (visible at 1x..500x on large dies) */}
          {!isOffscreenCapture && highlightedCell && (() => {
            const item = highlightedCellResolution?.item ?? highlightedEntryToFallbackCell(highlightedCell, cellPackStore?.avgCellHeightUm ?? 1.8)
            const cx = item.llx + item.width * 0.5
            const cy = item.lly + item.height * 0.5
            const kindPrefix = highlightedCell.kind === 'ff' ? 'FF' : highlightedCell.kind === 'lat' ? 'LAT' : 'CELL'
            const rawLeaf = highlightedCell.leafName || highlightedCell.fullPath
            const shortLeaf = rawLeaf.length > 36 ? `${rawLeaf.slice(0, 33)}…` : rawLeaf
            const labelText = `${kindPrefix} · ${shortLeaf}`
            const pillW = Math.min(280, Math.max(82, labelText.length * 6.6 + 16))
            return (
              <g
                transform={screen(cx, -cy)}
                pointerEvents="none"
                className={`fp-cell-target-reticle is-${highlightedCell.kind}`}
              >
                <circle r={18} className="fp-cell-target-pulse" />
                <circle r={12} className="fp-cell-target-halo" />
                <circle r={12} className="fp-cell-target-ring" />
                <line x1={-20} y1={0} x2={-7} y2={0} className="fp-cell-target-halo" />
                <line x1={7} y1={0} x2={20} y2={0} className="fp-cell-target-halo" />
                <line x1={0} y1={-20} x2={0} y2={-7} className="fp-cell-target-halo" />
                <line x1={0} y1={7} x2={0} y2={20} className="fp-cell-target-halo" />
                <line x1={-20} y1={0} x2={-7} y2={0} className="fp-cell-target-tick" />
                <line x1={7} y1={0} x2={20} y2={0} className="fp-cell-target-tick" />
                <line x1={0} y1={-20} x2={0} y2={-7} className="fp-cell-target-tick" />
                <line x1={0} y1={7} x2={0} y2={20} className="fp-cell-target-tick" />
                <g transform="translate(16, -24)">
                  <rect x={0} y={-11} width={pillW} height={20} rx={5} className="fp-cell-target-pill-bg" />
                  <text x={8} y={3} className="fp-cell-target-pill-text">{labelText}</text>
                </g>
              </g>
            )
          })()}

          {/* Selected Sink Pin Root → Sink Clock Path Trace & Hovered Sink Cross-Probe Frame */}
          {(ctsActive || ctsLongestSinksActive) && selectedSinkPath.length > 0 && (
            <g pointerEvents="none" className="fp-cts-trace-layer">
              {selectedSinkPath.length >= 2 && (() => {
                const tracePts = selectedSinkPath.map(st => [st.xUm, -st.yUm] as [number, number])
                if (polylinePerimeter(tracePts, false) / k > DASH_CLIP_THRESHOLD_PX) {
                  return renderClippedDashedPolyline({
                    keyPrefix: 'cts-trace',
                    svgPts: tracePts,
                    closed: false,
                    clipRect: svgClipRect,
                    stroke: 'var(--fp-cts-trace-ink)',
                    strokeOpacity: 0.92,
                    strokeWidth: px(2.4),
                    dashArray: `${px(6)} ${px(3)}`,
                    dashPeriod: px(9),
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                  })
                }
                return (
                  <polyline
                    points={tracePts.map(([x, y]) => `${x},${y}`).join(' ')}
                    fill="none"
                    stroke="var(--fp-cts-trace-ink)"
                    strokeWidth={px(2.4)}
                    strokeDasharray={`${px(6)} ${px(3)}`}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    opacity={0.92}
                  />
                )
              })()}
              {selectedSinkPath.map((st, idx) => (
                <g key={`stp-${idx}`} transform={screen(st.xUm, -st.yUm)}>
                  {st.kind === 'sink' ? (
                    <>
                      <rect x={-9} y={-7} width={18} height={14} rx={2} fill="none" stroke="var(--fp-cts-trace-ink)" strokeWidth={2.2} />
                      <line x1={-13} y1={0} x2={-9} y2={0} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={9} y1={0} x2={13} y2={0} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={0} y1={-11} x2={0} y2={-7} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <line x1={0} y1={7} x2={0} y2={11} stroke="var(--fp-cts-trace-ink)" strokeWidth={1.6} />
                      <text x={13} y={-6} className="fp-cts-trace-lbl">
                        {st.idLabel}{st.arrivalPs !== null ? ` · ${st.arrivalPs}ps` : ''}
                      </text>
                    </>
                  ) : (
                    <>
                      <rect
                        x={-5}
                        y={-4}
                        width={10}
                        height={8}
                        rx={1.5}
                        fill="var(--fp-cts-stage-fill)"
                        stroke={depthColorHex(
                          st.depth,
                          isDarkTheme,
                          ctsPackStore && ctsView
                            ? { min: 0, max: Math.max(1, ctsPackStore.resolveDepthScale(ctsView).maxNodeDepth) }
                            : null,
                        )}
                        strokeWidth={2}
                      />
                      <text x={8} y={3.5} className="fp-cts-stage-lbl">
                        L{st.depth} {st.roleLabel}
                      </text>
                    </>
                  )}
                </g>
              ))}
            </g>
          )}
          {(ctsActive || ctsLongestSinksActive) && hoveredSinkRec && hoveredSinkRec.sinkIdx !== ctsView?.selectedSinkIdx && (
            <g pointerEvents="none" transform={screen(hoveredSinkRec.xUm, -hoveredSinkRec.yUm)}>
              <rect x={-7} y={-5.5} width={14} height={11} rx={1.5} fill="none" stroke="var(--fp-cts-trace-ink)" strokeWidth={1.8} />
            </g>
          )}

          {/* Drive Strength Top-5 Spatial Hotspot Markers (#1~#5) */}
          {!ctsActive && driveShowHotspots && densityMapResult?.driveBreakdown && densityMapResult.driveBreakdown.hotspots.length > 0 && (
            <g className="fp-drive-hotspots-layer" aria-label={t('Drive Strength 핫스팟 마커')}>
              {densityMapResult.driveBreakdown.hotspots.map(hs => {
                const [bx0, by0, bx1, by1] = hs.bboxUm
                const bw = Math.max(4, bx1 - bx0)
                const bh = Math.max(4, by1 - by0)
                const shortMod = hs.modulePath ? hs.modulePath.split('/').pop() || hs.modulePath : ''
                const badgeText = shortMod ? `${shortMod} · ${hs.scoreLabel}` : hs.scoreLabel
                return (
                  <g
                    key={`drv-hs-${hs.rank}`}
                    className={`fp-drive-hs-marker is-${hs.severity}`}
                  >
                    {(2 * (bw + bh)) / k > DASH_CLIP_THRESHOLD_PX ? (
                      renderClippedDashedPolyline({
                        keyPrefix: `drv-hs-${hs.rank}`,
                        svgPts: svgRectCorners(bx0, -by1, bx0 + bw, -by1 + bh),
                        closed: true,
                        clipRect: svgClipRect,
                        className: 'fp-drive-hs-box',
                        strokeWidth: px(1.6),
                        dashArray: `${px(5)} ${px(3)}`,
                        dashPeriod: px(8),
                      })
                    ) : (
                      <rect
                        x={bx0}
                        y={-by1}
                        width={bw}
                        height={bh}
                        rx={px(4)}
                        className="fp-drive-hs-box"
                        pointerEvents="none"
                        strokeWidth={px(1.6)}
                        strokeDasharray={`${px(5)} ${px(3)}`}
                      />
                    )}
                    <g
                      transform={screen(hs.xUm, -hs.yUm)}
                      className="fp-drive-hs-pin"
                      onClick={ev => {
                        ev.stopPropagation()
                        onFocusDriveHotspot?.(hs)
                      }}
                    >
                      <title>{t('#{{rank}} {{modulePath}} · {{scoreLabel}} (셀 {{cellUtilPct}}% × D4+ {{d4PlusPct}}%{{modulePowerMw}}) · {{reasonTag}} — {{actionHint}} (클릭하여 확대)', { rank: hs.rank, modulePath: hs.modulePath || t('구역'), scoreLabel: hs.scoreLabel, cellUtilPct: hs.cellUtilPct, d4PlusPct: hs.d4PlusPct, modulePowerMw: hs.modulePowerMw !== null ? ` · ${hs.modulePowerMw}mW` : '', reasonTag: hs.reasonTag, actionHint: hs.actionHint })}</title>
                      <circle r={10} className="fp-drive-hs-circle" />
                      <text y={3.5} textAnchor="middle" className="fp-drive-hs-num">{hs.rank}</text>
                      <g transform="translate(13, -9)">
                        <rect
                          x={0}
                          y={0}
                          width={Math.min(180, Math.max(66, badgeText.length * 6.4 + 14))}
                          height={18}
                          rx={4}
                          className="fp-drive-hs-pill-bg"
                        />
                        <text x={7} y={12.5} className="fp-drive-hs-pill-txt">{badgeText}</text>
                      </g>
                    </g>
                  </g>
                )
              })}
            </g>
          )}

          {hoveredNetRoute && (() => {
            const { hit } = hoveredNetRoute
            const col = metalColorHex(hit.layer, hit.layerIdx)
            const haloCol = isDarkTheme ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.94)'
            const coreW = Math.max(hit.widthUm, px(2.6))
            const haloW = coreW + px(3.2)
            return (
              <g pointerEvents="none" className="fp-net-route-hover-layer">
                <line
                  x1={hit.x0}
                  y1={-hit.y0}
                  x2={hit.x1}
                  y2={-hit.y1}
                  stroke={haloCol}
                  strokeWidth={haloW}
                  strokeLinecap="round"
                />
                <line
                  x1={hit.x0}
                  y1={-hit.y0}
                  x2={hit.x1}
                  y2={-hit.y1}
                  stroke={col}
                  strokeWidth={coreW}
                  strokeLinecap="round"
                />
                <circle cx={hit.px} cy={-hit.py} r={px(3.5)} fill={col} stroke={haloCol} strokeWidth={px(1.5)} />
              </g>
            )
          })()}

          {scanPackStore && scanView?.enabled && (
            <FloorplanScanOverlaySvg
              scanPackStore={scanPackStore}
              scanView={scanView}
              isDarkTheme={isDarkTheme}
              k={k}
              px={px}
              screen={screen}
              clipRect={svgClipRect}
              onSelectCluster={onSelectScanCluster}
              onSelectElement={onSelectScanElement}
              onSelectHop={onSelectScanHop}
            />
          )}

          {showMiniDrcOverlay && miniDrcViolations && miniDrcViolations.length > 0 && (
            <g className="fp-mini-drc-overlay" pointerEvents="none">
              {miniDrcViolations.slice(0, 120).map(v => {
                const [bx0, by0, bx1, by1] = v.bbox
                const w = Math.max(0.5, bx1 - bx0)
                const h = Math.max(0.5, by1 - by0)
                const col = v.severity === 'error' ? '#ef4444' : '#f59e0b'
                return (
                  <g key={v.id}>
                    <rect
                      x={bx0}
                      y={-by1}
                      width={w}
                      height={h}
                      fill={col}
                      fillOpacity={v.severity === 'error' ? 0.22 : 0.14}
                      stroke={col}
                      strokeWidth={px(1.6)}
                      strokeDasharray={`${px(4)} ${px(2.5)}`}
                    />
                  </g>
                )
              })}
            </g>
          )}

          <RulerOverlay
            computedRulers={computedRulers}
            draftComputed={draftComputed}
            rulerSnapPreview={rulerSnapPreview}
            chopHover={chopHover}
            chopBox={chopBox}
            tool={tool}
            rulerSubMode={rulerSubMode}
            k={k}
            px={px}
            screen={screen}
            clipRect={svgClipRect}
            commitRulers={commitRulers}
          />
          {cellPairDistance && (
            <CellPairDistanceOverlay pair={cellPairDistance} px={px} screen={screen} />
          )}
        </svg>
  )
}
