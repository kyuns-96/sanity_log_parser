import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
} from 'react'
import {
  FlipHorizontal2,
  FlipVertical2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scissors,
  Square,
  Trash2,
  Unlock,
} from 'lucide-react'
import { getColorMode, subscribeColorMode } from '@/lib/colorMode'
import {
  ALL_ORIENTS,
  DEF_TO_ICC2,
  applyMacroOrientOp,
  flipOrientX,
  flipOrientY,
  offsetPolygonHalo,
  orientedSize,
  pointInPolygon,
  rotateOrient90,
  rotateOrientCw90,
  type MacroOrientOp,
  type Orient,
} from './floorplanApi'
import {
  TOP_IO_INST,
  computeSubblockUtil,
  computeTopPlanSummary,
  evaluateTopPlanCollisions,
  resizeBusLinksForSubblock,
  subblockWorldBbox,
  topBusDisplayColor,
  subblockWorldPolygon,
  transformLocalToWorld,
  transformWorldToLocal,
  utilSeverityColor,
  type ResolvedTopBusGeometry,
  type SubblockMacroLayoutResult,
  type TopBusProtocol,
  type TopFloorplanPlan,
  type TopSubblockBundle,
  type TopSubblockEntry,
} from './topFloorplan'
import {
  carveCornerNotchWithMacroClamp,
  countCornerVertices,
  getSubblockLocalPolygon,
  insertPolygonEdgeVertex,
  isCollinearVertex,
  isReflexVertex,
  localCornerToWorldCorner,
  movePolygonEdgeWithMacroClamp,
  movePolygonVertexWithMacroClamp,
  removePolygonVertex,
  resetSubblockToRectangle,
  resizeSubblockWithMacroGuard,
  type CornerKey,
  type ResizeHandleKey,
} from './topFloorplanPolygon'
import {
  decomposeRectilinearPolygonToRects,
  routeTopBusesInFreeSpace,
  type RoutedTopBusPath,
} from './topBusRouter'
import {
  computeBusTrackPitchUm,
  formatBusBits,
  layoutTopBusLabels,
  measureLabelTextPx,
  readableTextOn,
  type BusLabelRequest,
  type SvgPt,
  type SvgRect,
} from './topBusLabelLayout'
import {
  expandChannelRuler,
  resolveRulerEnd,
  snapRulerPoint,
  type RulerDragGuide,
  type RulerItem,
  type RulerSnapResult,
} from './rulerGeometry'
import { RulerOverlay } from './canvas/RulerOverlay'
import {
  alignTopSubblocks,
  bboxIntersectsRect,
  buildTopRulerObstacles,
  clipPolygonToRect,
  clipPolylineToRect,
  clipSegmentToRect,
  computeTopRulerEntry,
  DASH_CLIP_THRESHOLD_PX,
  downloadTopPlanExport,
  nudgeTopSubblocks,
  orientTopSubblocks,
  pointInRect,
  polylinePerimeter,
  selectTopSubblocksByFilter,
  stackTopSubblocks,
  svgPointsAttr,
  svgRectCorners,
  toggleLockTopSubblocks,
  leafInstName,
  type SvgClipRect,
  type TopCanvasLayers,
  type TopCanvasTool,
  type TopQuickSelectFilter,
} from './topCanvasHelpers'
import {
  TopFloorplanCanvasFooter,
  TopFloorplanCanvasHeader,
  TopFloorplanPlacementSubbar,
} from './TopFloorplanCanvasBars'
import {
  TopFloorplanHoverPopover,
  type TopHoverBusStats,
  type TopHoverPopoverData,
} from './TopFloorplanHoverPopover'
import type { TopAlignEdge } from './topCommandSchema'

export type { TopCanvasLayers, TopCanvasTool }

interface DragState {
  kind: 'pan' | 'move' | 'resize' | 'poly-edge' | 'poly-vertex' | 'marquee' | 'ruler'
  pointerId: number
  startClientX: number
  startClientY: number
  startPanX: number
  startPanY: number
  instName?: string
  handle?: ResizeHandleKey
  edgeIndex?: number
  vertexIndex?: number
  origSb?: TopSubblockEntry
  origWorldBbox?: [number, number, number, number]
  multiOrigins?: Map<string, { llx: number; lly: number }>
  additive?: boolean
  clearOnClick?: boolean
  contextBlockInst?: string
  rulerX1?: number
  rulerY1?: number
  moved: boolean
}

interface PolygonContextMenuState {
  x: number
  y: number
  instName: string
  kind: 'edge' | 'vertex' | 'block'
  edgeIndex?: number
  vertexIndex?: number
  clickLocalU?: number
  clickLocalV?: number
  isCollinear?: boolean
  canRemoveVertex?: boolean
  suggestedCorner?: CornerKey | null
  isPolygon: boolean
}

interface TopFloorplanCanvasProps {
  plan: TopFloorplanPlan
  bundlesByFpId: Record<string, TopSubblockBundle>
  macroLayoutsByInst: Record<string, SubblockMacroLayoutResult>
  resolvedBuses: ResolvedTopBusGeometry[]
  selectedInst: string
  onSelectInst: (inst: string) => void
  selectedSet: Set<string>
  onSelectedSetChange: (next: Set<string>, primary?: string) => void
  selectedBusId: string
  onSelectBusId: (busId: string) => void
  hoveredBusId: string
  onHoverBusId: (busId: string) => void
  focusConnectedOnly: boolean
  onToggleFocusConnectedOnly: () => void
  protocolFilter: TopBusProtocol | 'ALL'
  tool: TopCanvasTool
  onToolChange: (next: TopCanvasTool) => void
  layers: TopCanvasLayers
  onLayersChange: Dispatch<SetStateAction<TopCanvasLayers>>
  snapEnabled: boolean
  onSnapEnabledChange: Dispatch<SetStateAction<boolean>>
  snapGrid: number
  onSnapGridChange: (next: number) => void
  rulers: RulerItem[]
  onRulersChange: Dispatch<SetStateAction<RulerItem[]>>
  isFullscreen: boolean
  onToggleFullscreen: () => void
  canWrite: boolean
  isDirty: boolean
  savingPlan: boolean
  onSavePlan: () => Promise<void>
  onPreviewPlanChange: (next: TopFloorplanPlan) => void
  onCommitPlanChange: (next: TopFloorplanPlan) => void
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  focusTarget?: { x: number; y: number; seq: number } | null
  fitSeq?: number
  onNotify?: (msg: string) => void
  embeddedReadOnly?: boolean
  autoZoomSelectedBuses?: boolean
}

function pointsAttr(pts: [number, number][], dieH: number): string {
  return pts.map(([x, y]) => `${x.toFixed(2)},${(dieH - y).toFixed(2)}`).join(' ')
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

function renderClippedDashLines(
  keyPrefix: string,
  svgPts: readonly [number, number][],
  closed: boolean,
  clipRect: SvgClipRect,
  stroke: string,
  strokeWidth: number,
  dashOn: number,
  dashOff: number,
  extra?: { strokeLinecap?: 'round' | 'butt' | 'square'; strokeLinejoin?: 'round' | 'miter' | 'bevel' },
) {
  const segs = clipPolylineToRect(svgPts, closed, clipRect)
  if (segs.length === 0) return null
  const dashPeriod = dashOn + dashOff
  const dashArray = `${dashOn} ${dashOff}`
  return segs.map((seg, i) => (
    <line
      key={`${keyPrefix}-${i}`}
      x1={seg.x1}
      y1={seg.y1}
      x2={seg.x2}
      y2={seg.y2}
      stroke={stroke}
      strokeWidth={strokeWidth}
      strokeDasharray={dashArray}
      strokeDashoffset={dashPeriod > 0 ? -(seg.offsetDist % dashPeriod) : undefined}
      strokeLinecap={extra?.strokeLinecap}
      strokeLinejoin={extra?.strokeLinejoin}
      pointerEvents="none"
    />
  ))
}

function renderHatchPolygon(
  svgPts: readonly [number, number][],
  svgPointsStr: string,
  svgBbox: SvgClipRect,
  fillUrl: string,
  effScale: number,
  stageW: number,
  stageH: number,
  clipRect: SvgClipRect,
) {
  if (!bboxIntersectsRect(svgBbox.x0, svgBbox.y0, svgBbox.x1, svgBbox.y1, clipRect)) return null
  const screenW = (svgBbox.x1 - svgBbox.x0) * effScale
  const screenH = (svgBbox.y1 - svgBbox.y0) * effScale
  if (screenW <= stageW * 2 && screenH <= stageH * 2) {
    return <polygon points={svgPointsStr} fill={fillUrl} pointerEvents="none" />
  }
  const clipped = clipPolygonToRect(svgPts, clipRect)
  if (clipped.length < 3) return null
  return <polygon points={svgPointsAttr(clipped)} fill={fillUrl} pointerEvents="none" />
}

function snapValue(v: number, grid: number): number {
  if (grid <= 0) return Math.round(v * 10) / 10
  return Math.round(v / grid) * grid
}

export function TopFloorplanCanvas({
  plan,
  bundlesByFpId,
  macroLayoutsByInst,
  resolvedBuses,
  selectedInst,
  onSelectInst,
  selectedSet,
  onSelectedSetChange,
  selectedBusId,
  onSelectBusId,
  hoveredBusId,
  onHoverBusId,
  focusConnectedOnly,
  onToggleFocusConnectedOnly,
  protocolFilter,
  tool,
  onToolChange,
  layers,
  onLayersChange,
  snapEnabled,
  onSnapEnabledChange,
  snapGrid,
  onSnapGridChange,
  rulers,
  onRulersChange,
  isFullscreen,
  onToggleFullscreen,
  canWrite,
  isDirty,
  savingPlan,
  onSavePlan,
  onPreviewPlanChange,
  onCommitPlanChange,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  focusTarget,
  fitSeq = 0,
  onNotify,
  embeddedReadOnly = false,
  autoZoomSelectedBuses = false,
}: TopFloorplanCanvasProps) {
  const { resolved: colorTheme } = useSyncExternalStore(subscribeColorMode, getColorMode)
  const isDark = colorTheme === 'dark'

  const stageRef = useRef<HTMLDivElement | null>(null)
  const marqueeRef = useRef<HTMLDivElement | null>(null)
  const readoutRef = useRef<HTMLSpanElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const pointerRef = useRef({ x: 0, y: 0 })
  const spaceRef = useRef(false)
  const [stageSize, setStageSize] = useState({ w: 960, h: 680 })
  const [stageMeasured, setStageMeasured] = useState(false)
  const stageSizeRef = useRef(stageSize)
  stageSizeRef.current = stageSize
  const [view, setView] = useState({ zoom: 1, panX: 0, panY: 0 })
  const { zoom, panX, panY } = view
  const [autoCarveL, setAutoCarveL] = useState(true)
  const [channelGapUm, setChannelGapUm] = useState('20')
  const [rulerAutoChop, setRulerAutoChop] = useState(true)
  const [rulerChannelsOnly, setRulerChannelsOnly] = useState(false)
  const [rulerDraft, setRulerDraft] = useState<{
    x1: number
    y1: number
    x2: number
    y2: number
    manhattan?: 'hv' | 'vh'
    clickMode: boolean
  } | null>(null)
  const [rulerSnapPreview, setRulerSnapPreview] = useState<RulerSnapResult | null>(null)
  const rulerGuideRef = useRef<RulerDragGuide>({ primaryAxis: null, unfolded: false })
  const [contextMenu, setContextMenu] = useState<PolygonContextMenuState | null>(null)
  const [hoveredEdgeIdx, setHoveredEdgeIdx] = useState<number | null>(null)
  const [hoveredTarget, setHoveredTarget] = useState<
    | { kind: 'block'; instName: string }
    | { kind: 'internal_macro'; parentInst: string; macroKey: string }
    | null
  >(null)
  const [liveHud, setLiveHud] = useState<{
    inst: string
    x: number
    y: number
    note?: string
    isClamped?: boolean
    isAutoL?: boolean
  } | null>(null)
  const [alignGuides, setAlignGuides] = useState<{ xs: number[]; ys: number[] }>({ xs: [], ys: [] })

  const dragRef = useRef<DragState | null>(null)
  const planRef = useRef(plan)
  planRef.current = plan
  const basePlanBeforeDragRef = useRef<TopFloorplanPlan | null>(null)
  const lastAppliedFitSeqRef = useRef(0)

  const dieW = Math.max(100, plan.die_width_um)
  const dieH = Math.max(100, plan.die_height_um)

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const w = Math.max(320, Math.round(entry.contentRect.width))
        const h = Math.max(360, Math.round(entry.contentRect.height))
        setStageSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }))
        setStageMeasured(true)
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const baseScale = useMemo(() => {
    const pad = 54
    return Math.min(
      Math.max(0.05, (stageSize.w - pad * 2) / dieW),
      Math.max(0.05, (stageSize.h - pad * 2) / dieH),
    )
  }, [stageSize.w, stageSize.h, dieW, dieH])

  const fitView = useCallback(() => {
    setView({ zoom: 1, panX: 0, panY: 0 })
  }, [])

  useEffect(() => {
    if (fitSeq > 0 && fitSeq !== lastAppliedFitSeqRef.current) {
      lastAppliedFitSeqRef.current = fitSeq
      fitView()
    }
  }, [fitSeq, fitView])

  useEffect(() => {
    if (tool !== 'ruler') {
      setRulerDraft(null)
      setRulerSnapPreview(null)
    }
  }, [tool])

  const baseScaleRef = useRef(baseScale)
  baseScaleRef.current = baseScale
  const dieSizeRef = useRef({ dieW, dieH })
  dieSizeRef.current = { dieW, dieH }
  const lastAppliedFocusSeqRef = useRef<number | null>(null)

  useEffect(() => {
    if (!focusTarget) {
      lastAppliedFocusSeqRef.current = null
      return
    }
    if (lastAppliedFocusSeqRef.current === focusTarget.seq) return
    lastAppliedFocusSeqRef.current = focusTarget.seq
    const { dieW: curDieW, dieH: curDieH } = dieSizeRef.current
    const svgX = focusTarget.x
    const svgY = curDieH - focusTarget.y
    const dieCenterX = curDieW * 0.5
    const dieCenterY = curDieH * 0.5
    const curBaseScale = baseScaleRef.current
    setView(prev => {
      const targetZoom = Math.max(prev.zoom, 1.35)
      const nextEffScale = curBaseScale * targetZoom
      return {
        zoom: targetZoom,
        panX: (dieCenterX - svgX) * nextEffScale,
        panY: (dieCenterY - svgY) * nextEffScale,
      }
    })
  }, [focusTarget])

  const effScale = baseScale * zoom
  const originScreenX = stageSize.w * 0.5 - (dieW * 0.5) * effScale + panX
  const originScreenY = stageSize.h * 0.5 - (dieH * 0.5) * effScale + panY

  const collisions = useMemo(() => evaluateTopPlanCollisions(plan), [plan])
  const summary = useMemo(() => computeTopPlanSummary(plan, resolvedBuses), [plan, resolvedBuses])

  const utilByInst = useMemo(() => {
    const map = new Map<string, ReturnType<typeof computeSubblockUtil>>()
    for (const sb of plan.subblocks) {
      map.set(sb.inst_name, computeSubblockUtil(sb, plan.target_util_pct))
    }
    return map
  }, [plan.subblocks, plan.target_util_pct])

  const busStatsByInst = useMemo(() => {
    const map = new Map<string, TopHoverBusStats>()
    const add = (inst: string, bits: number, isDetour: boolean) => {
      if (!inst || inst === TOP_IO_INST) return
      const cur = map.get(inst)
      if (cur) {
        cur.count += 1
        cur.totalBits += bits
        if (isDetour) cur.detourCount += 1
      } else {
        map.set(inst, { count: 1, totalBits: bits, detourCount: isDetour ? 1 : 0 })
      }
    }
    for (const b of resolvedBuses) {
      const bits = b.link.bit_width || 0
      const isDetour = b.facing === 'detour'
      add(b.link.src_inst, bits, isDetour)
      if (b.link.dst_inst !== b.link.src_inst) {
        add(b.link.dst_inst, bits, isDetour)
      }
    }
    return map
  }, [resolvedBuses])

  const visibleBuses = useMemo(() => {
    return resolvedBuses.filter(b => protocolFilter === 'ALL' || b.link.protocol === protocolFilter)
  }, [resolvedBuses, protocolFilter])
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
  // Blocks on the other end of the selected block's buses (or of the selected bus) get a peer outline.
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

  // Bus polylines in SVG coordinates (routed when available, otherwise the straight fallback).
  const busSvgPoints = useMemo(() => {
    const map = new Map<string, SvgPt[]>()
    for (const b of visibleBuses) {
      const routed = routedBusPaths.get(b.link.id)
      const pts: [number, number][] = routed ? routed.pointsWorld : [b.srcWorld, b.dstWorld]
      map.set(b.link.id, pts.map(([x, y]) => [x, dieH - y] as SvgPt))
    }
    return map
  }, [visibleBuses, routedBusPaths, dieH])

  // Auto-zoom tightly to the selected block's connected bus bounding box when enabled (e.g. checklist #4 TOP Bus pane)
  const lastAutoZoomBusKeyRef = useRef('')
  useEffect(() => {
    if (!autoZoomSelectedBuses || !stageMeasured) return
    if (!selectedInst) {
      lastAutoZoomBusKeyRef.current = ''
      return
    }
    const connected = visibleBuses.filter(
      b => b.link.src_inst === selectedInst || b.link.dst_inst === selectedInst,
    )
    const busKey = `${plan.id || plan.title}::${selectedInst}::${connected.map(b => b.link.id).join(',')}`
    if (lastAutoZoomBusKeyRef.current === busKey) return

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const pushSvgPt = (sx: number, sy: number) => {
      if (sx < minX) minX = sx
      if (sx > maxX) maxX = sx
      if (sy < minY) minY = sy
      if (sy > maxY) maxY = sy
    }
    const pushWorldPt = ([wx, wy]: [number, number]) => pushSvgPt(wx, dieH - wy)

    for (const b of connected) {
      const poly = busSvgPoints.get(b.link.id)
      if (poly && poly.length > 0) {
        for (const [sx, sy] of poly) pushSvgPt(sx, sy)
      } else {
        pushWorldPt(b.srcWorld)
        pushWorldPt(b.dstWorld)
      }
      if (b.srcPortWorld) pushWorldPt(b.srcPortWorld)
      if (b.dstPortWorld) pushWorldPt(b.dstPortWorld)
      if (b.srcSpanWorld) {
        pushWorldPt(b.srcSpanWorld[0])
        pushWorldPt(b.srcSpanWorld[1])
      }
      if (b.dstSpanWorld) {
        pushWorldPt(b.dstSpanWorld[0])
        pushWorldPt(b.dstSpanWorld[1])
      }
    }

    // Fallback to the selected block's own bbox if it has no buses
    if (!Number.isFinite(minX)) {
      const sb = plan.subblocks.find(s => s.inst_name === selectedInst)
      if (!sb) return
      const [bx0, by0, bx1, by1] = subblockWorldBbox(sb)
      pushWorldPt([bx0, by0])
      pushWorldPt([bx1, by1])
    }

    lastAutoZoomBusKeyRef.current = busKey
    const bw = Math.max(80, maxX - minX)
    const bh = Math.max(80, maxY - minY)
    const padX = Math.min(136, Math.max(92, stageSize.w * 0.16))
    const padY = Math.min(88, Math.max(56, stageSize.h * 0.11))
    const targetEffScale = Math.min(
      Math.max(0.05, (stageSize.w - padX * 2) / bw),
      Math.max(0.05, (stageSize.h - padY * 2) / bh),
    )
    const targetZoom = Math.max(1, Math.min(20, targetEffScale / Math.max(1e-6, baseScale)))
    const eff = baseScale * targetZoom
    const cx = (minX + maxX) * 0.5
    const cy = (minY + maxY) * 0.5
    setView({
      zoom: targetZoom,
      panX: (dieW * 0.5 - cx) * eff,
      panY: (dieH * 0.5 - cy) * eff,
    })
  }, [autoZoomSelectedBuses, stageMeasured, selectedInst, visibleBuses, busSvgPoints, plan.id, plan.title, plan.subblocks, dieW, dieH, stageSize.w, stageSize.h, baseScale])
  // Closest parallel neighbour per bus (µm): caps stroke widths so dense channels stay separable.
  const busTrackPitchUm = useMemo(
    () =>
      computeBusTrackPitchUm(
        [...busSvgPoints].map(([busId, points]) => ({ busId, points })),
        Math.max(4, Math.min(dieW, dieH) * 0.01),
        Math.max(1, Math.min(dieW, dieH) * 0.0025),
      ),
    [busSvgPoints, dieW, dieH],
  )
  // Label scale quantised to ~10% steps so wheel zoom does not relayout on every frame.
  const labelScale = Math.pow(1.1, Math.round(Math.log(Math.max(effScale, 1e-4)) / Math.log(1.1)))
  const busLabelLayout = useMemo(() => {
    const out = new Map<string, { main: string; bits: string; compact: boolean; cx: number; cy: number; w: number; h: number; mainW: number; leader: [SvgPt, SvgPt] | null }>()
    if (!layers.buses || !layers.labels) return out
    const px = 1 / labelScale
    const fontPx = 10
    const padPx = 6
    const hPx = 17
    const instName = (inst: string) => (inst === TOP_IO_INST ? 'TOP IO' : layers.leafNames ? leafInstName(inst) : inst)
    const texts = new Map<string, { main: string; compactMain: string; bits: string }>()
    const requests: BusLabelRequest[] = []
    for (const b of visibleBuses) {
      const l = b.link
      const ofSelectedBlock = !selectedBusId && Boolean(selectedInst) && (l.src_inst === selectedInst || l.dst_inst === selectedInst)
      // A selection narrows the labels to what it focuses; otherwise every bus is labelled.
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
        // With a block selected, pin labels towards the peer end so they fan out from the block.
        preferT: ofSelectedBlock ? (l.src_inst === selectedInst ? 0.72 : 0.28) : 0.5,
      })
    }
    // Keep labels off the block name / util badge printed at each block centre.
    const avoidZones: SvgRect[] = plan.subblocks.map(sb => {
      const [x0, y0, x1, y1] = subblockWorldBbox(sb)
      const cx = 0.5 * (x0 + x1)
      const cy = dieH - 0.5 * (y0 + y1)
      return { x0: cx - 85 * px, y0: cy - 26 * px, x1: cx + 85 * px, y1: cy + 30 * px }
    })
    // Selection handles render above the overlay: keep pills clear of them.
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
  }, [layers.buses, layers.labels, layers.leafNames, labelScale, visibleBuses, selectedBusId, selectedInst, busSvgPoints, plan.subblocks, dieW, dieH])

  const selectedSb = useMemo(
    () => plan.subblocks.find(s => s.inst_name === selectedInst) || null,
    [plan.subblocks, selectedInst],
  )

  const activeSelectionSet = useMemo(() => {
    const valid = new Set<string>()
    for (const sb of plan.subblocks) {
      if (selectedSet.has(sb.inst_name)) valid.add(sb.inst_name)
    }
    if (valid.size === 0 && selectedSb) valid.add(selectedSb.inst_name)
    return valid
  }, [plan.subblocks, selectedSet, selectedSb])

  const selectedBlocks = useMemo(
    () => plan.subblocks.filter(s => activeSelectionSet.has(s.inst_name)),
    [plan.subblocks, activeSelectionSet],
  )
  const anySelectedUnlocked = useMemo(() => selectedBlocks.some(s => !s.locked), [selectedBlocks])
  const allSelectedLocked = useMemo(
    () => selectedBlocks.length > 0 && selectedBlocks.every(s => s.locked),
    [selectedBlocks],
  )
  const lockedCount = useMemo(() => plan.subblocks.filter(s => s.locked).length, [plan.subblocks])
  const hasSubblockKind = useMemo(() => plan.subblocks.some(s => s.kind === 'subblock'), [plan.subblocks])
  const hasMacroKind = useMemo(() => plan.subblocks.some(s => s.kind === 'macro'), [plan.subblocks])
  const hasRealDb = useMemo(() => plan.subblocks.some(s => s.mode === 'real_db'), [plan.subblocks])
  const hasBlackbox = useMemo(() => plan.subblocks.some(s => s.mode === 'blackbox'), [plan.subblocks])

  const rulerObstacles = useMemo(
    () => (tool === 'ruler' || rulers.length > 0 ? buildTopRulerObstacles(plan, layers.halo) : []),
    [tool, rulers.length, plan, layers.halo],
  )
  const computedRulers = useMemo(
    () => rulers.map(r => computeTopRulerEntry(r, rulerObstacles)),
    [rulers, rulerObstacles],
  )
  const draftComputed = useMemo(() => {
    if (!rulerDraft) return null
    const draftItem: RulerItem = {
      id: '__draft__',
      x1: rulerDraft.x1,
      y1: rulerDraft.y1,
      x2: rulerDraft.x2,
      y2: rulerDraft.y2,
      autoChop: rulerAutoChop,
      channelsOnly: rulerChannelsOnly,
      manhattan: rulerDraft.manhattan,
    }
    return computeTopRulerEntry(draftItem, rulerObstacles)
  }, [rulerDraft, rulerAutoChop, rulerChannelsOnly, rulerObstacles])

  const hideMarquee = useCallback(() => {
    if (marqueeRef.current) marqueeRef.current.style.display = 'none'
  }, [])

  const makeRulerId = useCallback(
    () => `top_r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    [],
  )

  // Native non-passive wheel listener: prevents outer page scroll and coalesces high-frequency wheel events per animation frame.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    let rafId: number | null = null
    let pendingFactor = 1
    let pendingMx = 0
    let pendingMy = 0
    const flushWheel = () => {
      rafId = null
      const factor = pendingFactor
      const mx = pendingMx
      const my = pendingMy
      pendingFactor = 1
      if (factor === 1) return
      const cx = stageSizeRef.current.w * 0.5
      const cy = stageSizeRef.current.h * 0.5
      setView(prev => {
        const nextZoom = Math.max(0.25, Math.min(2000, prev.zoom * factor))
        if (nextZoom === prev.zoom) return prev
        const ratio = nextZoom / prev.zoom
        return {
          zoom: nextZoom,
          panX: mx - cx - (mx - cx - prev.panX) * ratio,
          panY: my - cy - (my - cy - prev.panY) * ratio,
        }
      })
    }
    const onWheel = (e: WheelEvent) => {
      if ((e.target as Element | null)?.closest('.fp-top-context-menu')) return
      e.preventDefault()
      if (e.deltaY === 0) return
      const rect = stage.getBoundingClientRect()
      pendingMx = e.clientX - rect.left
      pendingMy = e.clientY - rect.top
      const deltaPx = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY
      const sensitivity = e.shiftKey ? 0.0028 : 0.0015
      const stepFactor = Math.max(0.65, Math.min(1.54, Math.exp(-deltaPx * sensitivity)))
      pendingFactor *= stepFactor
      if (rafId === null) {
        rafId = requestAnimationFrame(flushWheel)
      }
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      stage.removeEventListener('wheel', onWheel)
      if (rafId !== null) cancelAnimationFrame(rafId)
    }
  }, [])

  const startPan = (e: ReactPointerEvent, clearOnClick = false) => {
    setHoveredTarget(null)
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    dragRef.current = {
      kind: 'pan',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      clearOnClick,
      moved: false,
    }
  }

  const clientToWorld = (clientX: number, clientY: number): [number, number] => {
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return [0, 0]
    const mx = clientX - rect.left
    const my = clientY - rect.top
    const wx = (mx - originScreenX) / effScale
    const wy = dieH - (my - originScreenY) / effScale
    return [wx, wy]
  }

  const startMoveSubblock = (e: ReactPointerEvent, sb: TopSubblockEntry) => {
    setHoveredTarget(null)
    if (tool === 'ruler') return
    if (e.button === 2) {
      e.stopPropagation()
      ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
      dragRef.current = {
        kind: 'pan',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: panX,
        startPanY: panY,
        clearOnClick: false,
        contextBlockInst: sb.inst_name,
        moved: false,
      }
      return
    }
    if (e.button === 1 || spaceRef.current) {
      e.stopPropagation()
      startPan(e)
      return
    }
    e.stopPropagation()
    setContextMenu(null)
    const additive = e.shiftKey || e.ctrlKey || e.metaKey
    let nextSel = new Set(activeSelectionSet)
    if (additive) {
      if (nextSel.has(sb.inst_name)) {
        nextSel.delete(sb.inst_name)
      } else {
        nextSel.add(sb.inst_name)
      }
      const nextPrimary = nextSel.has(sb.inst_name)
        ? sb.inst_name
        : Array.from(nextSel)[0] || ''
      onSelectedSetChange(nextSel, nextPrimary)
      return
    }
    if (!nextSel.has(sb.inst_name)) {
      nextSel = new Set([sb.inst_name])
      onSelectedSetChange(nextSel, sb.inst_name)
    } else if (selectedInst !== sb.inst_name) {
      onSelectInst(sb.inst_name)
    }
    if (tool === 'inspect' || tool === 'bus' || sb.locked) return
    const movableOrigins = new Map<string, { llx: number; lly: number }>()
    for (const s of planRef.current.subblocks) {
      if (nextSel.has(s.inst_name) && !s.locked) {
        movableOrigins.set(s.inst_name, { llx: s.llx, lly: s.lly })
      }
    }
    if (movableOrigins.size === 0) return
    ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
    basePlanBeforeDragRef.current = planRef.current
    dragRef.current = {
      kind: 'move',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      instName: sb.inst_name,
      origSb: sb,
      origWorldBbox: subblockWorldBbox(sb),
      multiOrigins: movableOrigins,
      moved: false,
    }
  }

  const startResizeSubblock = (e: ReactPointerEvent, sb: TopSubblockEntry, handle: ResizeHandleKey) => {
    setHoveredTarget(null)
    if (tool !== 'place' && tool !== 'polygon') return
    if (e.button !== 0) return
    e.stopPropagation()
    setContextMenu(null)
    if (sb.locked || sb.kind !== 'subblock') return
    ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
    basePlanBeforeDragRef.current = planRef.current
    dragRef.current = {
      kind: 'resize',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      instName: sb.inst_name,
      handle,
      origSb: sb,
      origWorldBbox: subblockWorldBbox(sb),
      moved: false,
    }
  }

  const startDragPolyEdge = (e: ReactPointerEvent, sb: TopSubblockEntry, edgeIndex: number) => {
    setHoveredTarget(null)
    if (tool !== 'place' && tool !== 'polygon') return
    if (e.button !== 0) return
    e.stopPropagation()
    setContextMenu(null)
    if (sb.locked || sb.kind !== 'subblock') return
    ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
    basePlanBeforeDragRef.current = planRef.current
    dragRef.current = {
      kind: 'poly-edge',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      instName: sb.inst_name,
      edgeIndex,
      origSb: sb,
      origWorldBbox: subblockWorldBbox(sb),
      moved: false,
    }
  }

  const startDragPolyVertex = (e: ReactPointerEvent, sb: TopSubblockEntry, vertexIndex: number) => {
    setHoveredTarget(null)
    if (tool !== 'place' && tool !== 'polygon') return
    if (e.button !== 0) return
    e.stopPropagation()
    setContextMenu(null)
    if (sb.locked || sb.kind !== 'subblock') return
    ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
    basePlanBeforeDragRef.current = planRef.current
    dragRef.current = {
      kind: 'poly-vertex',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panX,
      startPanY: panY,
      instName: sb.inst_name,
      vertexIndex,
      origSb: sb,
      origWorldBbox: subblockWorldBbox(sb),
      moved: false,
    }
  }

  const openEdgeContextMenu = (e: ReactMouseEvent, sb: TopSubblockEntry, edgeIndex: number) => {
    e.preventDefault()
    e.stopPropagation()
    if ((tool !== 'place' && tool !== 'polygon') || sb.locked || sb.kind !== 'subblock') return
    onSelectInst(sb.inst_name)
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return
    const [wx, wy] = clientToWorld(e.clientX, e.clientY)
    const [lu, lv] = transformWorldToLocal(wx, wy, sb.width, sb.height, sb.orient, sb.llx, sb.lly)
    const localPoly = getSubblockLocalPolygon(sb)
    const corners: { key: CornerKey; pt: [number, number] }[] = [
      { key: 'sw', pt: [0, 0] },
      { key: 'se', pt: [sb.width, 0] },
      { key: 'ne', pt: [sb.width, sb.height] },
      { key: 'nw', pt: [0, sb.height] },
    ]
    let suggestedCorner: CornerKey | null = null
    let bestD = Infinity
    for (const c of corners) {
      const intact = localPoly.some(([px, py]) => Math.hypot(px - c.pt[0], py - c.pt[1]) <= 0.5)
      if (!intact) continue
      const d = Math.hypot(lu - c.pt[0], lv - c.pt[1])
      if (d < bestD) {
        bestD = d
        suggestedCorner = c.key
      }
    }
    const menuW = 228
    const menuH = 148
    const x = Math.max(8, Math.min(rect.width - menuW - 8, e.clientX - rect.left))
    const y = Math.max(8, Math.min(rect.height - menuH - 8, e.clientY - rect.top))
    setContextMenu({
      x,
      y,
      instName: sb.inst_name,
      kind: 'edge',
      edgeIndex,
      clickLocalU: lu,
      clickLocalV: lv,
      suggestedCorner,
      isPolygon: localPoly.length > 4 || Boolean(sb.polygon && sb.polygon.length > 4),
    })
  }

  const openVertexContextMenu = (e: ReactMouseEvent, sb: TopSubblockEntry, vertexIndex: number) => {
    e.preventDefault()
    e.stopPropagation()
    if ((tool !== 'place' && tool !== 'polygon') || sb.locked || sb.kind !== 'subblock') return
    onSelectInst(sb.inst_name)
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return
    const localPoly = getSubblockLocalPolygon(sb)
    const collinear = isCollinearVertex(localPoly, vertexIndex)
    const canRemove = collinear || countCornerVertices(localPoly) > 4
    const menuW = 216
    const menuH = 112
    const x = Math.max(8, Math.min(rect.width - menuW - 8, e.clientX - rect.left))
    const y = Math.max(8, Math.min(rect.height - menuH - 8, e.clientY - rect.top))
    setContextMenu({
      x,
      y,
      instName: sb.inst_name,
      kind: 'vertex',
      vertexIndex,
      isCollinear: collinear,
      canRemoveVertex: canRemove,
      isPolygon: localPoly.length > 4 || Boolean(sb.polygon && sb.polygon.length > 4),
    })
  }

  const openBlockContextMenu = (clientX: number, clientY: number, sb: TopSubblockEntry) => {
    setHoveredTarget(null)
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return
    const localPoly = getSubblockLocalPolygon(sb)
    const menuW = 248
    const menuH = 330
    const x = Math.max(8, Math.min(rect.width - menuW - 8, clientX - rect.left))
    const y = Math.max(8, Math.min(rect.height - menuH - 8, clientY - rect.top))
    setContextMenu({
      x,
      y,
      instName: sb.inst_name,
      kind: 'block',
      isPolygon: sb.kind === 'subblock' && (localPoly.length > 4 || Boolean(sb.polygon && sb.polygon.length > 4)),
    })
  }

  const commitSubblockGeometry = (prevSb: TopSubblockEntry, nextSb: TopSubblockEntry) => {
    let nextLinks = planRef.current.bus_links
    if (Math.abs(nextSb.width - prevSb.width) > 1e-4 || Math.abs(nextSb.height - prevSb.height) > 1e-4) {
      nextLinks = resizeBusLinksForSubblock(nextLinks, nextSb.inst_name, prevSb.width, prevSb.height, nextSb.width, nextSb.height)
    }
    const nextSubblocks = planRef.current.subblocks.map(s => (s.inst_name === prevSb.inst_name ? nextSb : s))
    onCommitPlanChange({ ...planRef.current, subblocks: nextSubblocks, bus_links: nextLinks })
  }

  const handleInsertVertexAction = (sb: TopSubblockEntry, edgeIndex: number, clickU: number, clickV: number) => {
    const res = insertPolygonEdgeVertex(sb, edgeIndex, clickU, clickV, snapGrid)
    if (!res) {
      onNotify?.('변이 너무 짧아 꼭짓점을 추가할 수 없습니다.')
      return
    }
    commitSubblockGeometry(sb, res.subblock)
    onToolChange('polygon')
    onNotify?.(`${sb.inst_name} 변에 꼭짓점을 추가했습니다. 분할된 변을 안팎으로 드래그해 L자/계단형으로 조정하세요.`)
  }

  const handleRemoveVertexAction = (sb: TopSubblockEntry, vertexIndex: number) => {
    const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
    const res = removePolygonVertex(sb, vertexIndex, bundle)
    if (!res.subblock) {
      onNotify?.(res.reason || '이 꼭짓점을 제거할 수 없습니다.')
      return
    }
    commitSubblockGeometry(sb, res.subblock)
    onNotify?.(`${sb.inst_name} 꼭짓점을 제거했습니다.`)
  }

  const handleCarveCornerAction = (sb: TopSubblockEntry, corner: CornerKey) => {
    const bundle = sb.mode === 'real_db' && sb.bound_fp_version_id ? bundlesByFpId[sb.bound_fp_version_id] : undefined
    const res = carveCornerNotchWithMacroClamp(sb, corner, bundle, snapGrid)
    if (!res.subblock) {
      onNotify?.(res.reason || '이 코너를 L자로 깎을 수 없습니다.')
      return
    }
    commitSubblockGeometry(sb, res.subblock)
    onToolChange('polygon')
    onNotify?.(`${sb.inst_name} 코너를 L자로 깎았습니다. 변·코너 핸들을 드래그해 세밀하게 조정하세요.`)
  }

  const handleResetRectAction = (sb: TopSubblockEntry) => {
    const nextSb = resetSubblockToRectangle(sb)
    commitSubblockGeometry(sb, nextSb)
    onNotify?.(`${sb.inst_name} 외곽을 직사각형으로 복원했습니다.`)
  }

  const handlePointerMove = (e: ReactPointerEvent) => {
    // Live X, Y coordinate readout without React re-render
    if (readoutRef.current) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      readoutRef.current.textContent = `${wx.toFixed(1)}, ${wy.toFixed(1)}`
    }

    const drag = dragRef.current
    const umPerPx = 1 / Math.max(effScale, 1e-4)

    // Ruler hover snap preview & click-mode draft tracking
    if (tool === 'ruler' && !drag) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const thresholdUm = Math.max(8, 12 * umPerPx)
      if (rulerDraft && rulerDraft.clickMode) {
        const res = resolveRulerEnd(
          rulerDraft.x1,
          rulerDraft.y1,
          wx,
          wy,
          umPerPx,
          !e.shiftKey,
          snapEnabled && !e.altKey,
          rulerObstacles,
          rulers,
          thresholdUm,
          rulerGuideRef.current,
        )
        rulerGuideRef.current = res.nextGuide
        setRulerDraft(prev => (prev ? { ...prev, x2: res.x, y2: res.y, manhattan: res.manhattan } : null))
        setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      } else {
        const snap = snapRulerPoint(wx, wy, rulerObstacles, rulers, thresholdUm, snapEnabled && !e.altKey)
        setRulerSnapPreview(snap.snapped ? snap : null)
      }
      return
    }

    if (!drag || drag.pointerId !== e.pointerId) return
    const dxPx = e.clientX - drag.startClientX
    const dyPx = e.clientY - drag.startClientY
    if (!drag.moved && Math.hypot(dxPx, dyPx) < 3) return
    drag.moved = true

    if (drag.kind === 'pan') {
      setView(prev => ({ ...prev, panX: drag.startPanX + dxPx, panY: drag.startPanY + dyPx }))
      return
    }

    if (drag.kind === 'marquee') {
      const rect = stageRef.current?.getBoundingClientRect()
      const box = marqueeRef.current
      if (rect && box) {
        const x1 = drag.startClientX - rect.left
        const y1 = drag.startClientY - rect.top
        const x2 = e.clientX - rect.left
        const y2 = e.clientY - rect.top
        box.style.display = 'block'
        box.style.left = `${Math.min(x1, x2)}px`
        box.style.top = `${Math.min(y1, y2)}px`
        box.style.width = `${Math.abs(x2 - x1)}px`
        box.style.height = `${Math.abs(y2 - y1)}px`
      }
      return
    }

    if (drag.kind === 'ruler' && drag.rulerX1 !== undefined && drag.rulerY1 !== undefined) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const thresholdUm = Math.max(8, 12 * umPerPx)
      const res = resolveRulerEnd(
        drag.rulerX1,
        drag.rulerY1,
        wx,
        wy,
        umPerPx,
        !e.shiftKey,
        snapEnabled && !e.altKey,
        rulerObstacles,
        rulers,
        thresholdUm,
        rulerGuideRef.current,
      )
      rulerGuideRef.current = res.nextGuide
      setRulerDraft({
        x1: drag.rulerX1,
        y1: drag.rulerY1,
        x2: res.x,
        y2: res.y,
        manhattan: res.manhattan,
        clickMode: false,
      })
      setRulerSnapPreview(res.snap.snapped ? res.snap : null)
      return
    }

    const dxUm = dxPx / effScale
    const dyUm = -dyPx / effScale // SVG +Y is world -Y
    const curPlan = planRef.current
    const orig = drag.origSb
    const origBox = drag.origWorldBbox
    if (!orig || !origBox) return

    if (drag.kind === 'move') {
      const movingSet = drag.multiOrigins
      const useMagnetSnap = snapEnabled && !e.altKey
      const useGrid = e.altKey ? 0 : snapGrid
      let nextLlx = snapValue(orig.llx + dxUm, useGrid)
      let nextLly = snapValue(orig.lly + dyUm, useGrid)
      const [ow, oh] = orientedSize(orig.width, orig.height, orig.orient)

      const guideXs: number[] = []
      const guideYs: number[] = []
      if (useMagnetSnap) {
        const snapTol = Math.max(8, 12 / effScale)
        const targetXs = [0, dieW]
        const targetYs = [0, dieH]
        for (const other of curPlan.subblocks) {
          if (other.inst_name === orig.inst_name || movingSet?.has(other.inst_name)) continue
          const [ox0, oy0, ox1, oy1] = subblockWorldBbox(other)
          targetXs.push(ox0, ox1)
          targetYs.push(oy0, oy1)
        }
        for (const tx of targetXs) {
          if (Math.abs(nextLlx - tx) <= snapTol) {
            nextLlx = tx
            guideXs.push(tx)
            break
          }
          if (Math.abs(nextLlx + ow - tx) <= snapTol) {
            nextLlx = tx - ow
            guideXs.push(tx)
            break
          }
        }
        for (const ty of targetYs) {
          if (Math.abs(nextLly - ty) <= snapTol) {
            nextLly = ty
            guideYs.push(ty)
            break
          }
          if (Math.abs(nextLly + oh - ty) <= snapTol) {
            nextLly = ty - oh
            guideYs.push(ty)
            break
          }
        }
      }
      setAlignGuides({ xs: guideXs, ys: guideYs })
      const deltaX = Math.round((nextLlx - orig.llx) * 10) / 10
      const deltaY = Math.round((nextLly - orig.lly) * 10) / 10
      const nextSubblocks = curPlan.subblocks.map(s => {
        const basePos = movingSet?.get(s.inst_name)
        if (!basePos) return s
        return {
          ...s,
          llx: Math.round((basePos.llx + deltaX) * 10) / 10,
          lly: Math.round((basePos.lly + deltaY) * 10) / 10,
        }
      })
      onPreviewPlanChange({ ...curPlan, subblocks: nextSubblocks })
      setLiveHud({ inst: orig.inst_name, x: nextLlx + ow * 0.5, y: nextLly + oh })
      return
    }

    if (drag.kind === 'resize' && drag.handle) {
      let [x0, y0, x1, y1] = origBox
      const minSpan = 40
      const h = drag.handle
      if (h.includes('w')) x0 = Math.min(x1 - minSpan, snapValue(x0 + dxUm, snapGrid))
      if (h.includes('e')) x1 = Math.max(x0 + minSpan, snapValue(x1 + dxUm, snapGrid))
      if (h.includes('s')) y0 = Math.min(y1 - minSpan, snapValue(y0 + dyUm, snapGrid))
      if (h.includes('n')) y1 = Math.max(y0 + minSpan, snapValue(y1 + dyUm, snapGrid))

      const bundle = orig.mode === 'real_db' && orig.bound_fp_version_id ? bundlesByFpId[orig.bound_fp_version_id] : undefined
      const guarded = resizeSubblockWithMacroGuard(orig, h, x0, y0, x1, y1, bundle, { autoCarveL, snapGrid })
      const resized = guarded.subblock
      const baseLinks = basePlanBeforeDragRef.current?.bus_links ?? curPlan.bus_links
      const nextLinks = resizeBusLinksForSubblock(baseLinks, orig.inst_name, orig.width, orig.height, resized.width, resized.height)
      const nextSubblocks = curPlan.subblocks.map(s => (s.inst_name === orig.inst_name ? resized : s))
      onPreviewPlanChange({ ...curPlan, subblocks: nextSubblocks, bus_links: nextLinks })
      const [rx0, , rx1, ry1] = subblockWorldBbox(resized)
      setLiveHud({
        inst: orig.inst_name,
        x: (rx0 + rx1) * 0.5,
        y: ry1,
        note: guarded.clampReason,
        isClamped: guarded.clamped,
        isAutoL: guarded.autoCarvedL,
      })
      return
    }

    if (drag.kind === 'poly-edge' && drag.edgeIndex !== undefined) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const [lu, lv] = transformWorldToLocal(wx, wy, orig.width, orig.height, orig.orient, orig.llx, orig.lly)
      const localPoly = getSubblockLocalPolygon(orig)
      const a = localPoly[drag.edgeIndex]
      const b = localPoly[(drag.edgeIndex + 1) % localPoly.length]
      const isVert = Math.abs(a[0] - b[0]) <= Math.abs(a[1] - b[1])
      const targetCoord = snapValue(isVert ? lu : lv, snapGrid)
      const bundle = orig.mode === 'real_db' && orig.bound_fp_version_id ? bundlesByFpId[orig.bound_fp_version_id] : undefined
      const moved = movePolygonEdgeWithMacroClamp(orig, drag.edgeIndex, targetCoord, bundle, snapGrid)
      const nextSb = moved.subblock
      const baseLinks = basePlanBeforeDragRef.current?.bus_links ?? curPlan.bus_links
      const nextLinks = resizeBusLinksForSubblock(baseLinks, orig.inst_name, orig.width, orig.height, nextSb.width, nextSb.height)
      const nextSubblocks = curPlan.subblocks.map(s => (s.inst_name === orig.inst_name ? nextSb : s))
      onPreviewPlanChange({ ...curPlan, subblocks: nextSubblocks, bus_links: nextLinks })
      const [rx0, , rx1, ry1] = subblockWorldBbox(nextSb)
      setLiveHud({
        inst: orig.inst_name,
        x: (rx0 + rx1) * 0.5,
        y: ry1,
        note: moved.clampReason,
        isClamped: moved.clamped,
      })
      return
    }

    if (drag.kind === 'poly-vertex' && drag.vertexIndex !== undefined) {
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const [lu, lv] = transformWorldToLocal(wx, wy, orig.width, orig.height, orig.orient, orig.llx, orig.lly)
      const bundle = orig.mode === 'real_db' && orig.bound_fp_version_id ? bundlesByFpId[orig.bound_fp_version_id] : undefined
      const moved = movePolygonVertexWithMacroClamp(orig, drag.vertexIndex, snapValue(lu, snapGrid), snapValue(lv, snapGrid), bundle)
      const nextSb = moved.subblock
      const baseLinks = basePlanBeforeDragRef.current?.bus_links ?? curPlan.bus_links
      const nextLinks = resizeBusLinksForSubblock(baseLinks, orig.inst_name, orig.width, orig.height, nextSb.width, nextSb.height)
      const nextSubblocks = curPlan.subblocks.map(s => (s.inst_name === orig.inst_name ? nextSb : s))
      onPreviewPlanChange({ ...curPlan, subblocks: nextSubblocks, bus_links: nextLinks })
      const [rx0, , rx1, ry1] = subblockWorldBbox(nextSb)
      setLiveHud({
        inst: orig.inst_name,
        x: (rx0 + rx1) * 0.5,
        y: ry1,
        note: moved.clampReason,
        isClamped: moved.clamped,
      })
    }
  }

  const handlePointerUp = (e: ReactPointerEvent) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    setAlignGuides({ xs: [], ys: [] })
    setLiveHud(null)
    if (drag.kind === 'pan') {
      if (!drag.moved && drag.contextBlockInst) {
        const sb = planRef.current.subblocks.find(s => s.inst_name === drag.contextBlockInst)
        if (sb) {
          if (!activeSelectionSet.has(sb.inst_name)) {
            onSelectedSetChange(new Set([sb.inst_name]), sb.inst_name)
          } else if (selectedInst !== sb.inst_name) {
            onSelectInst(sb.inst_name)
          }
          if (!embeddedReadOnly) openBlockContextMenu(e.clientX, e.clientY, sb)
        }
      } else if (!drag.moved && drag.clearOnClick) {
        onSelectedSetChange(new Set(), '')
        onSelectBusId('')
      }
      basePlanBeforeDragRef.current = null
      return
    }
    if (drag.kind === 'marquee') {
      hideMarquee()
      if (!drag.moved) {
        if (!drag.additive) {
          onSelectedSetChange(new Set(), '')
          onSelectBusId('')
        }
      } else {
        const [wx1, wy1] = clientToWorld(drag.startClientX, drag.startClientY)
        const [wx2, wy2] = clientToWorld(e.clientX, e.clientY)
        const rx0 = Math.min(wx1, wx2)
        const rx1 = Math.max(wx1, wx2)
        const ry0 = Math.min(wy1, wy2)
        const ry1 = Math.max(wy1, wy2)
        const hits = planRef.current.subblocks.filter(sb => {
          const [bx0, by0, bx1, by1] = subblockWorldBbox(sb)
          return bx1 >= rx0 && bx0 <= rx1 && by1 >= ry0 && by0 <= ry1
        })
        const nextSel = drag.additive ? new Set(activeSelectionSet) : new Set<string>()
        for (const h of hits) nextSel.add(h.inst_name)
        const primary = hits[0]?.inst_name || Array.from(nextSel)[0] || ''
        onSelectedSetChange(nextSel, primary)
      }
      basePlanBeforeDragRef.current = null
      return
    }
    if (drag.kind === 'ruler' && drag.rulerX1 !== undefined && drag.rulerY1 !== undefined) {
      if (drag.moved && rulerDraft) {
        if (Math.hypot(rulerDraft.x2 - rulerDraft.x1, rulerDraft.y2 - rulerDraft.y1) >= 0.5) {
          onRulersChange(prev => [
            ...prev,
            {
              id: makeRulerId(),
              x1: rulerDraft.x1,
              y1: rulerDraft.y1,
              x2: rulerDraft.x2,
              y2: rulerDraft.y2,
              autoChop: rulerAutoChop,
              channelsOnly: rulerChannelsOnly,
              manhattan: rulerDraft.manhattan,
            },
          ])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      } else {
        // Click-mode ruler start (click second point to finish)
        setRulerDraft({
          x1: drag.rulerX1,
          y1: drag.rulerY1,
          x2: drag.rulerX1,
          y2: drag.rulerY1,
          clickMode: true,
        })
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      }
      basePlanBeforeDragRef.current = null
      return
    }
    if (
      (drag.kind === 'move' || drag.kind === 'resize' || drag.kind === 'poly-edge' || drag.kind === 'poly-vertex') &&
      drag.moved
    ) {
      onCommitPlanChange(planRef.current)
    }
    basePlanBeforeDragRef.current = null
  }

  const updateSelectedOrient = useCallback((fn: (o: Orient) => Orient) => {
    if (activeSelectionSet.size === 0) return
    const res = orientTopSubblocks(planRef.current, activeSelectionSet, fn)
    if (res.changedCount > 0) onCommitPlanChange(res.plan)
  }, [activeSelectionSet, onCommitPlanChange])

  const handleFlipX = useCallback(() => updateSelectedOrient(flipOrientX), [updateSelectedOrient])
  const handleFlipY = useCallback(() => updateSelectedOrient(flipOrientY), [updateSelectedOrient])
  const handleRotateCcw = useCallback(() => updateSelectedOrient(o => rotateOrient90(o)), [updateSelectedOrient])
  const handleRotateCw = useCallback(
    () => updateSelectedOrient(rotateOrientCw90),
    [updateSelectedOrient],
  )

  const orientTargetBlocks = useCallback((targets: string[], op: MacroOrientOp, explicitOrient?: Orient) => {
    if (!targets.length) return
    const res = orientTopSubblocks(planRef.current, new Set(targets), o => applyMacroOrientOp(o, op, explicitOrient))
    if (res.changedCount > 0) onCommitPlanChange(res.plan)
  }, [onCommitPlanChange])

  const toggleLockTargetBlocks = useCallback((targets: string[]) => {
    if (!targets.length) return
    const res = toggleLockTopSubblocks(planRef.current, new Set(targets))
    if (res.changedCount > 0) onCommitPlanChange(res.plan)
  }, [onCommitPlanChange])

  const toggleSelectedLock = useCallback(() => {
    if (activeSelectionSet.size === 0) return
    const res = toggleLockTopSubblocks(planRef.current, activeSelectionSet)
    if (res.changedCount > 0) onCommitPlanChange(res.plan)
  }, [activeSelectionSet, onCommitPlanChange])

  const handleQuickSelect = useCallback((filter: TopQuickSelectFilter) => {
    const names = selectTopSubblocksByFilter(planRef.current.subblocks, filter)
    onSelectedSetChange(new Set(names), names[0] || '')
  }, [onSelectedSetChange])

  const handleAlignSelected = useCallback((edge: TopAlignEdge) => {
    const res = alignTopSubblocks(planRef.current, activeSelectionSet, edge)
    if (res.movedCount > 0) {
      onCommitPlanChange(res.plan)
      onNotify?.(`${res.movedCount}개 블록 정렬 완료`)
    }
  }, [activeSelectionSet, onCommitPlanChange, onNotify])

  const handleStackSelected = useCallback((axis: 'x' | 'y') => {
    const gap = Math.max(0, Number(channelGapUm) || 0)
    const res = stackTopSubblocks(planRef.current, activeSelectionSet, axis, gap)
    if (res.movedCount > 0) {
      onCommitPlanChange(res.plan)
      onNotify?.(`${res.movedCount}개 블록 ${axis === 'x' ? '가로' : '세로'} 배열 완료 (채널 ${gap}µm)`)
    }
  }, [activeSelectionSet, channelGapUm, onCommitPlanChange, onNotify])

  const handleHeaderToolChange = useCallback((next: TopCanvasTool) => {
    setContextMenu(null)
    onToolChange(next)
    if (next === 'bus') {
      onLayersChange(prev => ({ ...prev, buses: true, ports: true }))
    }
  }, [onToolChange, onLayersChange])

  const handleToggleLayer = useCallback((key: keyof TopCanvasLayers) => {
    onLayersChange(prev => ({ ...prev, [key]: !prev[key] }))
  }, [onLayersChange])

  const handleToggleAutoCarveL = useCallback(() => setAutoCarveL(v => !v), [])
  const handleClearSelection = useCallback(() => {
    onSelectedSetChange(new Set(), '')
    onSelectBusId('')
  }, [onSelectedSetChange, onSelectBusId])
  const handleToggleSnapEnabled = useCallback(() => onSnapEnabledChange(v => !v), [onSnapEnabledChange])
  const handleExportPlan = useCallback((fmt: 'innovus' | 'icc2' | 'csv') => {
    downloadTopPlanExport(planRef.current, fmt)
    onNotify?.(`TOP 계획 ${fmt.toUpperCase()} 내보내기 완료`)
  }, [onNotify])
  const handleToggleRulerAutoChop = useCallback(() => setRulerAutoChop(v => !v), [])
  const handleToggleRulerChannelsOnly = useCallback(() => setRulerChannelsOnly(v => !v), [])
  const handleRemoveLastRuler = useCallback(() => onRulersChange(prev => prev.slice(0, -1)), [onRulersChange])
  const handleClearRulers = useCallback(() => {
    onRulersChange([])
    setRulerDraft(null)
  }, [onRulersChange])

  const handleStageBackgroundPointerDown = (e: ReactPointerEvent) => {
    setContextMenu(null)
    if (tool === 'ruler' && e.button === 0 && !spaceRef.current) {
      e.stopPropagation()
      const [wx, wy] = clientToWorld(e.clientX, e.clientY)
      const umPerPx = 1 / Math.max(effScale, 1e-4)
      const thresholdUm = Math.max(8, 12 * umPerPx)
      if (rulerDraft && rulerDraft.clickMode) {
        const res = resolveRulerEnd(
          rulerDraft.x1,
          rulerDraft.y1,
          wx,
          wy,
          umPerPx,
          !e.shiftKey,
          snapEnabled && !e.altKey,
          rulerObstacles,
          rulers,
          thresholdUm,
          rulerGuideRef.current,
        )
        if (Math.hypot(res.x - rulerDraft.x1, res.y - rulerDraft.y1) >= 0.5) {
          onRulersChange(prev => [
            ...prev,
            {
              id: makeRulerId(),
              x1: rulerDraft.x1,
              y1: rulerDraft.y1,
              x2: res.x,
              y2: res.y,
              autoChop: rulerAutoChop,
              channelsOnly: rulerChannelsOnly,
              manhattan: res.manhattan,
            },
          ])
        }
        setRulerDraft(null)
        rulerGuideRef.current = { primaryAxis: null, unfolded: false }
        return
      }
      const snap = snapRulerPoint(wx, wy, rulerObstacles, rulers, thresholdUm, snapEnabled && !e.altKey)
      const sx = snap.snapped ? snap.x : wx
      const sy = snap.snapped ? snap.y : wy
      ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
      rulerGuideRef.current = { primaryAxis: null, unfolded: false }
      dragRef.current = {
        kind: 'ruler',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: panX,
        startPanY: panY,
        rulerX1: sx,
        rulerY1: sy,
        moved: false,
      }
      return
    }

    if (e.button === 1 || e.button === 2 || e.altKey || spaceRef.current) {
      startPan(e)
      return
    }

    if (tool === 'inspect' || tool === 'bus') {
      if (e.button === 0 && e.shiftKey) {
        ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
        dragRef.current = {
          kind: 'marquee',
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startPanX: panX,
          startPanY: panY,
          additive: true,
          moved: false,
        }
        return
      }
      if (e.button === 0) {
        startPan(e, true)
      }
      return
    }

    if (e.button === 0) {
      ;(stageRef.current as Element)?.setPointerCapture?.(e.pointerId)
      dragRef.current = {
        kind: 'marquee',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: panX,
        startPanY: panY,
        additive: e.shiftKey || e.ctrlKey || e.metaKey,
        moved: false,
      }
    }
  }

  const handleStageDoubleClick = (e: ReactMouseEvent) => {
    if (tool !== 'ruler') return
    const [wx, wy] = clientToWorld(e.clientX, e.clientY)
    const axis: 'x' | 'y' = e.shiftKey ? 'y' : 'x'
    const expanded = expandChannelRuler(wx, wy, axis, [0, 0, dieW, dieH], rulerObstacles, makeRulerId)
    if (expanded) {
      setRulerDraft(null)
      onRulersChange(prev => [...prev, expanded])
    }
  }

  // Space-to-pan + unified Macro Place keyboard shortcuts
  useEffect(() => {
    if (embeddedReadOnly) return
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('input:not([type="range"]), textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]')) return
      if (e.code === 'Space' && !e.repeat) {
        spaceRef.current = true
        e.preventDefault()
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) onRedo()
        else onUndo()
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        const allNames = planRef.current.subblocks.map(s => s.inst_name)
        onSelectedSetChange(new Set(allNames), allNames[0] || '')
        return
      }
      if (e.key === 'Escape') {
        if (e.defaultPrevented || target?.closest('[role="menu"], [role="menubar"], [role="listbox"], [data-radix-popper-content-wrapper]')) return
        if (contextMenu) {
          setContextMenu(null)
          return
        }
        if (rulerDraft || dragRef.current?.kind === 'ruler') {
          setRulerDraft(null)
          setRulerSnapPreview(null)
          rulerGuideRef.current = { primaryAxis: null, unfolded: false }
          if (dragRef.current?.kind === 'ruler') dragRef.current = null
          return
        }
        if (tool !== 'inspect') {
          onToolChange('inspect')
          return
        }
        if (activeSelectionSet.size > 0 || selectedBusId) {
          onSelectedSetChange(new Set(), '')
          onSelectBusId('')
          return
        }
        if (
          isFullscreen &&
          !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]')
        ) {
          onToggleFullscreen()
          return
        }
        return
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === 'f' || e.key === 'F' || e.code === 'KeyF') {
          fitView()
        } else if (e.key === 'k' || e.key === 'K') {
          if (e.shiftKey) {
            onRulersChange([])
            setRulerDraft(null)
          } else {
            onToolChange(tool === 'ruler' ? 'inspect' : 'ruler')
          }
        } else if ((e.key === 'r' || e.key === 'R') && (tool === 'place' || tool === 'polygon') && anySelectedUnlocked) {
          updateSelectedOrient(o => (e.shiftKey ? rotateOrient90(o) : rotateOrient90(rotateOrient90(rotateOrient90(o)))))
        } else if (
          e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown'
        ) {
          if ((tool === 'place' || tool === 'polygon') && anySelectedUnlocked && !spaceRef.current) {
            e.preventDefault()
            const step = (snapGrid > 0 ? snapGrid : 5) * (e.shiftKey ? 10 : 1)
            const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
            const dy = e.key === 'ArrowDown' ? -step : e.key === 'ArrowUp' ? step : 0
            const res = nudgeTopSubblocks(planRef.current, activeSelectionSet, dx, dy)
            if (res.movedCount > 0) onCommitPlanChange(res.plan)
          } else {
            e.preventDefault()
            const panStep = e.shiftKey ? 180 : 60
            const dpx = e.key === 'ArrowLeft' ? panStep : e.key === 'ArrowRight' ? -panStep : 0
            const dpy = e.key === 'ArrowUp' ? panStep : e.key === 'ArrowDown' ? -panStep : 0
            setView(prev => ({ ...prev, panX: prev.panX + dpx, panY: prev.panY + dpy }))
          }
        }
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') spaceRef.current = false
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  })

  // Adaptive grid step in um
  const gridStepUm = useMemo(() => {
    const maxDim = Math.max(dieW, dieH)
    if (maxDim <= 1000) return 100
    if (maxDim <= 4000) return 200
    if (maxDim <= 10000) return 500
    return 1000
  }, [dieW, dieH])

  const diePoly = useMemo(
    () =>
      plan.die_polygon && plan.die_polygon.length >= 3
        ? plan.die_polygon
        : ([[0, 0], [dieW, 0], [dieW, dieH], [0, dieH]] as [number, number][]),
    [plan.die_polygon, dieW, dieH],
  )
  const dieSvgPoints = useMemo(() => pointsAttr(diePoly, dieH), [diePoly, dieH])

  // Precompute zoom/pan-invariant SVG geometry for subblocks, halos, orig outlines, internal macros and pins
  const subblockGeomById = useMemo(() => {
    type ShapeGeom = {
      isPolygon: boolean
      rect?: { x: number; y: number; w: number; h: number }
      svgPoly: [number, number][]
      svgPoints: string
      svgBbox: SvgClipRect
      perimeter: number
    }
    type MacroGeom = {
      key: string
      pm: SubblockMacroLayoutResult['macros'][number]
      svgPoly: [number, number][]
      svgPoints: string
      svgBbox: SvgClipRect
      perimeter: number
    }
    type PinGeom = {
      svgX: number
      svgY: number
      color: string
    }
    type SubblockGeom = {
      worldBbox: [number, number, number, number]
      bw: number
      bh: number
      svgPoly: [number, number][]
      svgPoints: string
      svgBbox: SvgClipRect
      bodyRectsSvg: SvgClipRect[]
      perimeter: number
      halo: ShapeGeom | null
      origOutline: ShapeGeom | null
      outerSvgBbox: SvgClipRect
      macros: MacroGeom[]
      pins: PinGeom[]
    }
    const map = new Map<string, SubblockGeom>()
    for (const sb of plan.subblocks) {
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
      let halo: ShapeGeom | null = null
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
      let origOutline: ShapeGeom | null = null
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
      const macros: MacroGeom[] = []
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
      const pins: PinGeom[] = []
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
  }, [plan.subblocks, bundlesByFpId, macroLayoutsByInst, dieH])

  const busGeomById = useMemo(() => {
    const map = new Map<string, { pts: SvgPt[]; d: string; svgBbox: SvgClipRect; perimeter: number }>()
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

  const hasBusSpotlight = Boolean(selectedBusId || hoveredBusId || (selectedInst && (focusConnectedOnly || tool === 'bus')))
  // Focus, opacity and stroke width of one bus line, shared by its casing and its line.
  const busStrokeStyle = (bus: ResolvedTopBusGeometry) => {
    const isBusFocused =
      bus.link.id === selectedBusId ||
      bus.link.id === hoveredBusId ||
      (Boolean(selectedInst) && (bus.link.src_inst === selectedInst || bus.link.dst_inst === selectedInst))
    const dimmed = hasBusSpotlight && !isBusFocused
    // A selected block isolates its own buses: everything else nearly disappears.
    const opacity = dimmed ? (selectedInst ? 0.06 : 0.14) : isBusFocused ? 1 : 0.85
    // Width grows with log2(bit width) but never exceeds the gap to the neighbouring track,
    // so parallel buses in a crowded channel stay visibly separate.
    const basePx = Math.min(5, Math.max(1.5, 1.2 + 0.42 * Math.log2(Math.max(1, bus.link.bit_width))))
    const pitchPx = (busTrackPitchUm.get(bus.link.id) ?? Infinity) * effScale
    const widthPx = Math.max(1.3, Math.min(basePx, pitchPx * 0.7)) + (isBusFocused ? 0.8 : 0)
    return { isBusFocused, opacity, widthPx }
  }
  const liveHudSb = liveHud ? plan.subblocks.find(s => s.inst_name === liveHud.inst) : null
  const liveHudUtil = liveHudSb ? utilByInst.get(liveHudSb.inst_name) : null
  const liveHudMacroLayout = liveHudSb ? macroLayoutsByInst[liveHudSb.inst_name] : undefined
  const totalMacroOverflow = useMemo(
    () => Object.values(macroLayoutsByInst).reduce((s, r) => s + r.overflowCount, 0),
    [macroLayoutsByInst],
  )

  const placePopover = useCallback(() => {
    const stage = stageRef.current
    const pop = popoverRef.current
    if (!stage || !pop) return
    const r = stage.getBoundingClientRect()
    const x = pointerRef.current.x - r.left
    const y = pointerRef.current.y - r.top
    let left = x + 16
    let top = y + 18
    if (left + pop.offsetWidth > r.width - 8) left = x - 16 - pop.offsetWidth
    if (top + pop.offsetHeight > r.height - 8) top = y - 14 - pop.offsetHeight
    pop.style.transform = `translate(${Math.round(Math.max(8, left))}px, ${Math.round(Math.max(8, top))}px)`
  }, [])

  const handleBlockPointerHover = (e: ReactPointerEvent<SVGGElement>, sb: TopSubblockEntry) => {
    pointerRef.current = { x: e.clientX, y: e.clientY }
    if (dragRef.current || contextMenu || liveHud || tool === 'ruler') {
      if (hoveredTarget) setHoveredTarget(null)
      return
    }
    let next:
      | { kind: 'block'; instName: string }
      | { kind: 'internal_macro'; parentInst: string; macroKey: string } = {
      kind: 'block',
      instName: sb.inst_name,
    }
    if (layers.internalMacros && sb.mode === 'real_db') {
      const geom = subblockGeomById.get(sb.id)
      if (geom && geom.macros.length > 0) {
        const [wx, wy] = clientToWorld(e.clientX, e.clientY)
        const svgY = dieH - wy
        for (let i = geom.macros.length - 1; i >= 0; i--) {
          const mg = geom.macros[i]
          if (
            wx >= mg.svgBbox.x0 &&
            wx <= mg.svgBbox.x1 &&
            svgY >= mg.svgBbox.y0 &&
            svgY <= mg.svgBbox.y1 &&
            pointInPolygon(wx, svgY, mg.svgPoly)
          ) {
            next = { kind: 'internal_macro', parentInst: sb.inst_name, macroKey: mg.key }
            break
          }
        }
      }
    }
    const unchanged =
      hoveredTarget !== null &&
      hoveredTarget.kind === next.kind &&
      (next.kind === 'block'
        ? hoveredTarget.kind === 'block' && hoveredTarget.instName === next.instName
        : hoveredTarget.kind === 'internal_macro' &&
          hoveredTarget.parentInst === next.parentInst &&
          hoveredTarget.macroKey === next.macroKey)
    if (unchanged) {
      placePopover()
    } else {
      setHoveredTarget(next)
    }
  }

  const clearBlockHover = (instName: string) => {
    setHoveredTarget(prev => {
      if (!prev) return null
      if (prev.kind === 'block' && prev.instName === instName) return null
      if (prev.kind === 'internal_macro' && prev.parentInst === instName) return null
      return prev
    })
  }

  const hoverPopoverData = useMemo<TopHoverPopoverData | null>(() => {
    if (!hoveredTarget || contextMenu || liveHud || tool === 'ruler') return null
    if (hoveredTarget.kind === 'internal_macro') {
      if (!layers.internalMacros) return null
      const parentSb = plan.subblocks.find(s => s.inst_name === hoveredTarget.parentInst)
      if (!parentSb) return null
      const geom = subblockGeomById.get(parentSb.id)
      const mg = geom?.macros.find(m => m.key === hoveredTarget.macroKey)
      if (!mg) return null
      return { kind: 'internal_macro', parentSb, pm: mg.pm }
    }
    const sb = plan.subblocks.find(s => s.inst_name === hoveredTarget.instName)
    if (!sb) return null
    return {
      kind: 'block',
      sb,
      util: utilByInst.get(sb.inst_name),
      macroLayout: macroLayoutsByInst[sb.inst_name],
      busStats: busStatsByInst.get(sb.inst_name),
      isOverlap: collisions.overlapSet.has(sb.inst_name),
      isOob: collisions.oobSet.has(sb.inst_name),
    }
  }, [
    hoveredTarget,
    contextMenu,
    liveHud,
    tool,
    layers.internalMacros,
    plan.subblocks,
    subblockGeomById,
    utilByInst,
    macroLayoutsByInst,
    busStatsByInst,
    collisions,
  ])

  useLayoutEffect(() => {
    if (hoverPopoverData) placePopover()
  }, [hoverPopoverData, placePopover])

  useEffect(() => {
    if (tool === 'ruler') setHoveredTarget(null)
  }, [tool])

  // Scale-invariant UI sizes in SVG world units & viewport clip rect (with 64px screen margin)
  const invS = 1 / Math.max(effScale, 0.01)
  const handleHalf = 5.5 * invS
  const viewRect: SvgClipRect = {
    x0: (0 - originScreenX) / effScale,
    y0: (0 - originScreenY) / effScale,
    x1: (stageSize.w - originScreenX) / effScale,
    y1: (stageSize.h - originScreenY) / effScale,
  }
  const clipPadUm = 64 * invS
  const clipRect: SvgClipRect = {
    x0: viewRect.x0 - clipPadUm,
    y0: viewRect.y0 - clipPadUm,
    x1: viewRect.x1 + clipPadUm,
    y1: viewRect.y1 + clipPadUm,
  }
  const rulerClipRect: SvgClipRect = {
    x0: clipRect.x0,
    y0: clipRect.y0 - dieH,
    x1: clipRect.x1,
    y1: clipRect.y1 - dieH,
  }

  const bgCanvas = isDark ? '#0f172a' : '#f1f5f9'
  const dieFill = isDark ? '#1e293b' : '#ffffff'
  const dieStroke = isDark ? '#94a3b8' : '#334155'
  const gridColor = isDark ? 'rgba(148,163,184,0.12)' : 'rgba(100,116,139,0.14)'

  return (
    <div className="fp-top-canvas-shell">
      <TopFloorplanCanvasHeader
        dieW={dieW}
        dieH={dieH}
        summary={summary}
        overlapCount={collisions.overlaps.length}
        oobCount={collisions.outOfBounds.length}
        totalMacroOverflow={totalMacroOverflow}
        tool={tool}
        onToolChange={handleHeaderToolChange}
        rulerCount={rulers.length}
        layers={layers}
        onToggleLayer={handleToggleLayer}
        autoCarveL={autoCarveL}
        onToggleAutoCarveL={handleToggleAutoCarveL}
        focusConnectedOnly={focusConnectedOnly}
        onToggleFocusConnectedOnly={onToggleFocusConnectedOnly}
        onFitView={fitView}
        isFullscreen={isFullscreen}
        onToggleFullscreen={onToggleFullscreen}
        embeddedReadOnly={embeddedReadOnly}
      />

      {(!embeddedReadOnly || tool === 'ruler') && (
      <TopFloorplanPlacementSubbar
        plan={plan}
        tool={tool}
        selectedCount={activeSelectionSet.size}
        anySelectedUnlocked={anySelectedUnlocked}
        allSelectedLocked={allSelectedLocked}
        hasSubblockKind={hasSubblockKind}
        hasMacroKind={hasMacroKind}
        hasRealDb={hasRealDb}
        hasBlackbox={hasBlackbox}
        lockedCount={lockedCount}
        overlapCount={collisions.overlaps.length}
        oobCount={collisions.outOfBounds.length}
        totalMacroOverflow={totalMacroOverflow}
        channelGapUm={channelGapUm}
        onChannelGapUmChange={setChannelGapUm}
        onQuickSelect={handleQuickSelect}
        onClearSelection={handleClearSelection}
        onFlipX={handleFlipX}
        onFlipY={handleFlipY}
        onRotateCcw={handleRotateCcw}
        onRotateCw={handleRotateCw}
        onToggleLock={toggleSelectedLock}
        onAlign={handleAlignSelected}
        onStack={handleStackSelected}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={onUndo}
        onRedo={onRedo}
        snapEnabled={snapEnabled}
        onToggleSnapEnabled={handleToggleSnapEnabled}
        snapGrid={snapGrid}
        onSnapGridChange={onSnapGridChange}
        canWrite={canWrite}
        isDirty={isDirty}
        savingPlan={savingPlan}
        onSavePlan={onSavePlan}
        onExport={handleExportPlan}
        rulerAutoChop={rulerAutoChop}
        onToggleRulerAutoChop={handleToggleRulerAutoChop}
        rulerChannelsOnly={rulerChannelsOnly}
        onToggleRulerChannelsOnly={handleToggleRulerChannelsOnly}
        rulerCount={rulers.length}
        onRemoveLastRuler={handleRemoveLastRuler}
        onClearRulers={handleClearRulers}
      />
      )}

      {/* Main SVG Interactive Stage */}
      <div
        ref={stageRef}
        className={`fp-top-stage${tool === 'ruler' ? ' is-ruler' : ''}`}
        style={{ background: bgCanvas }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={() => setHoveredTarget(null)}
        onDoubleClick={handleStageDoubleClick}
        onClick={() => {
          if (contextMenu) setContextMenu(null)
        }}
      >
        <div ref={marqueeRef} className="fp-marquee" style={{ display: 'none' }} aria-hidden="true" />
        <svg
          width={stageSize.w}
          height={stageSize.h}
          className="fp-top-svg"
          onPointerDown={e => {
            if (e.target === e.currentTarget || tool === 'ruler') {
              handleStageBackgroundPointerDown(e)
            }
          }}
          onContextMenu={e => e.preventDefault()}
        >
          <defs>
            <pattern id="fp-top-bb-hatch" width={14} height={14} patternUnits="userSpaceOnUse" patternTransform={`scale(${invS}) rotate(45)`}>
              <line x1="0" y1="0" x2="0" y2={14} stroke={isDark ? 'rgba(148,163,184,0.2)' : 'rgba(71,85,105,0.14)'} strokeWidth={1.5} />
            </pattern>
            <pattern id="fp-top-err-hatch" width={10} height={10} patternUnits="userSpaceOnUse" patternTransform={`scale(${invS}) rotate(-45)`}>
              <line x1="0" y1="0" x2="0" y2={10} stroke="rgba(220,38,38,0.45)" strokeWidth={2.5} />
            </pattern>
          </defs>

          <g transform={`translate(${originScreenX}, ${originScreenY}) scale(${effScale})`}>
            {/* Die background & outline */}
            <polygon
              points={dieSvgPoints}
              fill={dieFill}
              stroke={dieStroke}
              strokeWidth={2 * invS}
              onPointerDown={handleStageBackgroundPointerDown}
            />

            {/* Coordinate grid & axis ruler ticks (viewport-culled & clamped) */}
            {(() => {
              const gridLineY0 = Math.max(0, clipRect.y0)
              const gridLineY1 = Math.min(dieH, clipRect.y1)
              const drawVertLines = gridLineY0 < gridLineY1
              const showXAxisTicks = dieH + 14 * invS >= clipRect.y0 && dieH + 14 * invS <= clipRect.y1
              const gxStart = Math.max(0, Math.floor(clipRect.x0 / gridStepUm))
              const gxEnd = Math.min(Math.floor(dieW / gridStepUm), Math.ceil(clipRect.x1 / gridStepUm))
              const xNodes = []
              if (drawVertLines || showXAxisTicks) {
                for (let i = gxStart; i <= gxEnd; i++) {
                  const gx = i * gridStepUm
                  xNodes.push(
                    <g key={`gx-${gx}`} pointerEvents="none">
                      {drawVertLines && (
                        <line x1={gx} y1={gridLineY0} x2={gx} y2={gridLineY1} stroke={gridColor} strokeWidth={1 * invS} />
                      )}
                      {showXAxisTicks && (
                        <text
                          transform={`translate(${gx} ${dieH + 14 * invS}) scale(${invS})`}
                          textAnchor="middle"
                          fontSize={9.5}
                          fill={isDark ? '#94a3b8' : '#64748b'}
                        >
                          {gx}
                        </text>
                      )}
                    </g>,
                  )
                }
              }

              const gridLineX0 = Math.max(0, clipRect.x0)
              const gridLineX1 = Math.min(dieW, clipRect.x1)
              const drawHorizLines = gridLineX0 < gridLineX1
              const showYAxisTicks = -8 * invS >= clipRect.x0 && -8 * invS <= clipRect.x1
              const gyStart = Math.max(0, Math.floor((dieH - clipRect.y1) / gridStepUm))
              const gyEnd = Math.min(Math.floor(dieH / gridStepUm), Math.ceil((dieH - clipRect.y0) / gridStepUm))
              const yNodes = []
              if (drawHorizLines || showYAxisTicks) {
                for (let i = gyStart; i <= gyEnd; i++) {
                  const gy = i * gridStepUm
                  const ySvg = dieH - gy
                  yNodes.push(
                    <g key={`gy-${gy}`} pointerEvents="none">
                      {drawHorizLines && (
                        <line x1={gridLineX0} y1={ySvg} x2={gridLineX1} y2={ySvg} stroke={gridColor} strokeWidth={1 * invS} />
                      )}
                      {showYAxisTicks && (
                        <text
                          transform={`translate(${-8 * invS} ${ySvg + 3 * invS}) scale(${invS})`}
                          textAnchor="end"
                          fontSize={9.5}
                          fill={isDark ? '#94a3b8' : '#64748b'}
                        >
                          {gy}
                        </text>
                      )}
                    </g>,
                  )
                }
              }
              return (
                <>
                  {xNodes}
                  {yNodes}
                </>
              )
            })()}

            {/* Alignment snap guides during move (viewport-clipped to avoid high-zoom dash explosion) */}
            {alignGuides.xs.map(gx => {
              const clipped = clipSegmentToRect(gx, -30 * invS, gx, dieH + 30 * invS, clipRect)
              if (!clipped) return null
              const dashPeriod = 8 * invS
              return (
                <line
                  key={`agx-${gx}`}
                  x1={clipped.x1}
                  y1={clipped.y1}
                  x2={clipped.x2}
                  y2={clipped.y2}
                  stroke="#0ea5e9"
                  strokeWidth={1.3 * invS}
                  strokeDasharray={`${5 * invS} ${3 * invS}`}
                  strokeDashoffset={clipped.startDist > 0 ? -(clipped.startDist % dashPeriod) : undefined}
                  pointerEvents="none"
                />
              )
            })}
            {alignGuides.ys.map(gy => {
              const ySvg = dieH - gy
              const clipped = clipSegmentToRect(-30 * invS, ySvg, dieW + 30 * invS, ySvg, clipRect)
              if (!clipped) return null
              const dashPeriod = 8 * invS
              return (
                <line
                  key={`agy-${gy}`}
                  x1={clipped.x1}
                  y1={clipped.y1}
                  x2={clipped.x2}
                  y2={clipped.y2}
                  stroke="#0ea5e9"
                  strokeWidth={1.3 * invS}
                  strokeDasharray={`${5 * invS} ${3 * invS}`}
                  strokeDashoffset={clipped.startDist > 0 ? -(clipped.startDist % dashPeriod) : undefined}
                  pointerEvents="none"
                />
              )
            })}

            {/* TOP-level IO pins on die perimeter */}
            {layers.ports && plan.top_pins.map((pin, idx) => {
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
            {plan.subblocks.map(sb => {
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

              // Determine fill tint: subtle utilization tint or block accent
              const baseFill = sb.kind === 'macro'
                ? (isDark ? 'rgba(139, 92, 246, 0.22)' : 'rgba(139, 92, 246, 0.13)')
                : layers.utilTint && util && util.severity !== 'empty'
                  ? `${utilColor}${isDark ? '2e' : '1d'}`
                  : `${sb.color}${isDark ? '29' : '18'}`

              const strokeCol = isOob || isOverlap || hasMacroOverflow
                ? '#dc2626'
                : isSelected
                  ? '#2563eb'
                  : sb.mode === 'real_db'
                    ? (isDark ? '#60a5fa' : '#1d4ed8')
                    : (isDark ? '#94a3b8' : '#475569')

              // Check if this block participates in selected bus
              const isBusPeer = layers.buses && busPeerInsts.has(sb.inst_name)
              const bodyStrokeCol = isBusPeer ? '#f59e0b' : strokeCol
              const bodyStrokeWidth = (isSelected || isBusPeer ? 2.6 : sb.mode === 'real_db' ? 1.9 : 1.5) * invS
              const isBodyDashed = sb.kind === 'subblock' && sb.mode === 'blackbox' && !isSelected
              const clipBodyDash = isBodyDashed && geom.perimeter * effScale > DASH_CLIP_THRESHOLD_PX

              return (
                <g
                  key={sb.id}
                  data-top-inst={sb.inst_name}
                  style={{ cursor: tool === 'ruler' ? 'crosshair' : (tool === 'place' || tool === 'polygon') && !sb.locked ? 'move' : 'pointer' }}
                  onPointerEnter={e => handleBlockPointerHover(e, sb)}
                  onPointerMove={e => handleBlockPointerHover(e, sb)}
                  onPointerLeave={() => clearBlockHover(sb.inst_name)}
                  onPointerDown={e => startMoveSubblock(e, sb)}
                >
                  {/* Halo outer keepout (polygon-aware for L/T-shaped sub-blocks; viewport-clipped dash at high zoom) */}
                  {layers.halo && geom.halo && bboxIntersectsRect(geom.halo.svgBbox.x0, geom.halo.svgBbox.y0, geom.halo.svgBbox.x1, geom.halo.svgBbox.y1, clipRect) && (() => {
                    const h = geom.halo
                    const hStroke = isOverlap ? '#dc2626' : (isDark ? 'rgba(148,163,184,0.35)' : 'rgba(100,116,139,0.35)')
                    if (h.perimeter * effScale > DASH_CLIP_THRESHOLD_PX) {
                      return renderClippedDashLines(`${sb.id}-halo`, h.svgPoly, true, clipRect, hStroke, 1 * invS, 4 * invS, 3 * invS)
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

                  {/* Original DB outline ghost when resized (uses original die_polygon if L/T-shaped; viewport-clipped dash at high zoom) */}
                  {layers.origOutline && geom.origOutline && bboxIntersectsRect(geom.origOutline.svgBbox.x0, geom.origOutline.svgBbox.y0, geom.origOutline.svgBbox.x1, geom.origOutline.svgBbox.y1, clipRect) && (() => {
                    const o = geom.origOutline
                    const origStroke = isDark ? 'rgba(148,163,184,0.65)' : 'rgba(71,85,105,0.55)'
                    if (o.perimeter * effScale > DASH_CLIP_THRESHOLD_PX) {
                      return renderClippedDashLines(`${sb.id}-orig`, o.svgPoly, true, clipRect, origStroke, 1.4 * invS, 6 * invS, 4 * invS)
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
                  {clipBodyDash && renderClippedDashLines(`${sb.id}-body`, geom.svgPoly, true, clipRect, bodyStrokeCol, bodyStrokeWidth, 7 * invS, 4 * invS)}

                  {/* Black-box diagonal hatch texture (only BLK sub-blocks; fixed Macros are drawn solid) */}
                  {sb.kind === 'subblock' && sb.mode === 'blackbox' &&
                    renderHatchPolygon(geom.svgPoly, geom.svgPoints, geom.svgBbox, 'url(#fp-top-bb-hatch)', effScale, stageSize.w, stageSize.h, clipRect)}

                  {/* Collision / OOB hazard overlay */}
                  {(isOob || isOverlap) &&
                    renderHatchPolygon(geom.svgPoly, geom.svgPoints, geom.svgBbox, 'url(#fp-top-err-hatch)', effScale, stageSize.w, stageSize.h, clipRect)}

                  {/* Real DB Internal Hard Macros (SRAM / IP / Macro): strictly fixed 1:1 physical size & orientation, viewport-culled */}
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
                              {clipOvDash && renderClippedDashLines(mg.key, mg.svgPoly, true, clipRect, ovStroke, 1.6 * invS, 4 * invS, 2.5 * invS)}
                              {renderHatchPolygon(mg.svgPoly, mg.svgPoints, mg.svgBbox, 'url(#fp-top-err-hatch)', effScale, stageSize.w, stageSize.h, clipRect)}
                            </g>
                          )
                        }
                        const m = pm.macro
                        const mFill = m.kind === 'sram'
                          ? (isDark ? 'rgba(59,130,246,0.45)' : 'rgba(37,99,235,0.28)')
                          : (isDark ? 'rgba(20,184,166,0.42)' : 'rgba(13,148,136,0.26)')
                        const mStroke = m.kind === 'sram'
                          ? (isDark ? '#60a5fa' : '#2563eb')
                          : (isDark ? '#2dd4bf' : '#0f766e')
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

                  {/* Boundary Ports (Real DB pins or Black-box custom pins; viewport-culled) */}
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

                  {/* Macro card label (sub-block labels render in a dedicated viewport-sticky pass above bus lines) */}
                  {sb.kind === 'macro' && layers.labels && layers.macroLabels && (() => {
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
                            MACRO · 고정{sb.locked ? ' 🔒' : ''}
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

            {/* Casing: every bus line first gets a thin band of the die colour, all before any line, so
                lines lift off block outlines, halos and the grid without ever covering each other. */}
            {layers.buses && (
              <g pointerEvents="none">
                {visibleBuses.map(bus => {
                  const bGeom = busGeomById.get(bus.link.id)
                  if (!bGeom || !bboxIntersectsRect(bGeom.svgBbox.x0, bGeom.svgBbox.y0, bGeom.svgBbox.x1, bGeom.svgBbox.y1, clipRect)) {
                    return null
                  }
                  const { opacity, widthPx } = busStrokeStyle(bus)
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
            )}

            {/* Port / Bus Connectivity Overlay: one colour per bus, width ∝ bit count, no arrowheads. */}
            {layers.buses && visibleBuses.map(bus => {
              const bGeom = busGeomById.get(bus.link.id)
              if (!bGeom || !bboxIntersectsRect(bGeom.svgBbox.x0, bGeom.svgBbox.y0, bGeom.svgBbox.x1, bGeom.svgBbox.y1, clipRect)) {
                return null
              }
              const { isBusFocused, opacity, widthPx } = busStrokeStyle(bus)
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
                  {/* Port span bands on source and destination block edges */}
                  {[bus.srcSpanWorld, bus.dstSpanWorld].map((span, i) => span && (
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
                  ))}

                  {/* Wide invisible hit target for easy clicking */}
                  <path d={d} fill="none" stroke="transparent" strokeWidth={12 * invS} />

                  {/* Halo under the focused bus for crisp legibility */}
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

                  {/* Main bus bundle: orthogonal (Manhattan) route; dashed when it has to detour */}
                  {clipBusDash ? (
                    renderClippedDashLines(`bus-${bus.link.id}`, pts, false, clipRect, strokeCol, thickness, 7 * invS, 4 * invS, {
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

                  {/* Endpoint port dots on the real port; where the line start was spread off it for
                      readability, a short tick along the block edge joins the two. */}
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

            {/* Sub-block labels in a dedicated viewport-sticky pass so every visible sub-block keeps its name when zoomed in */}
            {layers.labels && (
              <g pointerEvents="none" data-layer="top-subblock-labels">
                {plan.subblocks.map(sb => {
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
                  const pillWPx = Math.max(48, nameTextWPx + 14)
                  const pillHPx = 20
                  const halfWUm = pillWPx * 0.5 * invS
                  const halfHUm = pillHPx * 0.5 * invS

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
                    cySvg - 24 * invS >= viewRect.y0 + 6 * invS &&
                    cySvg + 30 * invS <= viewRect.y1 - 6 * invS
                  const isSticky = !(centerInsideBody && centerInsideView)

                  let labelX = cx
                  let labelY = cySvg
                  if (isSticky) {
                    const padBlockX = Math.min((bestVis.x1 - bestVis.x0) * 0.5, halfWUm + 6 * invS)
                    const padBlockY = Math.min((bestVis.y1 - bestVis.y0) * 0.5, halfHUm + 6 * invS)
                    labelX = Math.max(bestVis.x0 + padBlockX, Math.min(bestVis.x1 - padBlockX, cx))
                    labelY = Math.max(bestVis.y0 + padBlockY, Math.min(bestVis.y1 - padBlockY, cySvg))
                    const vpPadX = halfWUm + 8 * invS
                    const vpPadY = halfHUm + 8 * invS
                    if (viewRect.x1 - viewRect.x0 > vpPadX * 2) {
                      labelX = Math.max(viewRect.x0 + vpPadX, Math.min(viewRect.x1 - vpPadX, labelX))
                    }
                    if (viewRect.y1 - viewRect.y0 > vpPadY * 2) {
                      labelY = Math.max(viewRect.y0 + vpPadY, Math.min(viewRect.y1 - vpPadY, labelY))
                    }
                    if (showModeBadge && Math.abs(labelY - modeY) < 18 * invS && labelX - halfWUm < modeX + 160 * invS) {
                      const nudged = modeY + 20 * invS
                      if (nudged + halfHUm <= viewRect.y1 - 6 * invS) labelY = nudged
                    }
                  }

                  const util = utilByInst.get(sb.inst_name)
                  const utilColor = util ? utilSeverityColor(util.severity) : '#64748b'
                  const macroLayout = macroLayoutsByInst[sb.inst_name]
                  const hasMacroOverflow = Boolean(macroLayout && macroLayout.overflowCount > 0)
                  const baseUtilText = util
                    ? util.severity === 'empty'
                      ? '면적 미입력'
                      : util.stdUtilPct !== null && util.stdUtilPct < 999
                        ? `Std ${util.stdUtilPct.toFixed(1)}%${util.totalUtilPct !== null ? ` · Tot ${util.totalUtilPct.toFixed(0)}%` : ''}`
                        : 'Macro 초과!'
                    : ''
                  const utilText = hasMacroOverflow && macroLayout
                    ? `매크로 초과 ${macroLayout.overflowCount}/${macroLayout.totalCount}`
                    : baseUtilText
                  const badgeFill = hasMacroOverflow ? '#dc2626' : utilColor
                  const desiredBadgeWPx = Math.max(92, utilText.length * 6.8 + 18)
                  const badgeWPx = hasMacroOverflow ? desiredBadgeWPx : Math.min(Math.max(screenW, visWPx) * 0.92, desiredBadgeWPx)
                  const badgeHPx = 19
                  const showFullCard = !isSticky && screenW >= 42 && screenH >= 28
                  const isSelected = activeSelectionSet.has(sb.inst_name)
                  const pillBorder = isSelected
                    ? '#2563eb'
                    : sb.mode === 'real_db'
                      ? (isDark ? '#60a5fa' : '#3b82f6')
                      : (isDark ? '#64748b' : '#94a3b8')

                  return (
                    <g key={`sb-lbl-${sb.id}`} data-top-subblock-label={sb.inst_name}>
                      {showModeBadge && (
                        <text
                          transform={`translate(${modeX} ${modeY}) scale(${invS})`}
                          fontSize={9}
                          fontWeight={700}
                          fill={sb.mode === 'real_db' ? (isDark ? '#93c5fd' : '#1d4ed8') : (isDark ? '#cbd5e1' : '#475569')}
                        >
                          {sb.mode === 'real_db'
                            ? `DB · ${sb.bound_block_name || sb.master}`
                            : 'BLACK-BOX'}
                          {sb.locked ? ' 🔒' : ''}
                        </text>
                      )}
                      {showFullCard ? (
                        <g transform={`translate(${labelX} ${labelY}) scale(${invS})`}>
                          <text
                            x={0}
                            y={screenH >= 64 ? -10 : 0}
                            textAnchor="middle"
                            fontSize={12.5}
                            fontWeight={700}
                            fill={isDark ? '#f8fafc' : '#0f172a'}
                            stroke={dieFill}
                            strokeWidth={3}
                            strokeLinejoin="round"
                            paintOrder="stroke"
                          >
                            {nameText}
                          </text>
                          {screenH >= 52 && (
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
                          {screenH >= 72 && utilText && (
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
                      ) : (
                        <g transform={`translate(${labelX} ${labelY}) scale(${invS})`}>
                          <rect
                            x={-pillWPx * 0.5}
                            y={-pillHPx * 0.5}
                            width={pillWPx}
                            height={pillHPx}
                            rx={5}
                            fill={isDark ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.9)'}
                            stroke={pillBorder}
                            strokeWidth={1.2}
                          />
                          <text
                            x={0}
                            y={4}
                            textAnchor="middle"
                            fontSize={fontSize}
                            fontWeight={700}
                            fill={isDark ? '#f8fafc' : '#0f172a'}
                          >
                            {nameText}
                          </text>
                        </g>
                      )}
                    </g>
                  )
                })}
              </g>
            )}

            {/* Bus labels in a second pass so every pill sits above all bus lines. */}
            {layers.buses && visibleBuses.map(bus => {
              const label = busLabelLayout.get(bus.link.id)
              if (!label) return null
              const x0 = label.cx - label.w * 0.5
              const y0 = label.cy - label.h * 0.5
              if (!bboxIntersectsRect(x0, y0, x0 + label.w, y0 + label.h, clipRect)) {
                if (!label.leader || !clipSegmentToRect(label.leader[0][0], label.leader[0][1], label.leader[1][0], label.leader[1][1], clipRect)) {
                  return null
                }
              }
              const { isBusFocused } = busStrokeStyle(bus)
              const dimmed = hasBusSpotlight && !isBusFocused
              const strokeCol = topBusDisplayColor(bus.color, isDark)
              return (
                <g key={`lbl-${bus.link.id}`} opacity={dimmed ? 0.14 : 1}>
                  {/* Collision-free pill: "NAME | 128b" — the name in plain ink on a neutral pill
                      outlined in the bus colour, the bit count on a chip of that colour. */}
                  {(() => {
                    const lpx = 1 / labelScale
                    const fg = readableTextOn(strokeCol)
                    const ink = isDark ? '#e2e8f0' : '#0f172a'
                    const wPx = label.w * labelScale
                    const hPx = label.h * labelScale
                    const mainWPx = label.mainW * labelScale
                    const bitsWPx = wPx - mainWPx
                    return (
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
                          {label.main && (
                            <rect x={mainWPx} y={0} width={bitsWPx} height={hPx} rx={4} fill={strokeCol} />
                          )}
                          {label.main && (
                            <text x={mainWPx * 0.5} y={hPx * 0.5 + 3.5} textAnchor="middle" fontSize={10} fontWeight={600} fill={ink}>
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
                    )
                  })()}
                </g>
              )
            })}

            {/* Selection Frame + Outer Resize Handles + Interactive Rectilinear Polygon Edge/Vertex Handles */}
            {(tool === 'place' || tool === 'polygon') && activeSelectionSet.size === 1 && selectedSb && !selectedSb.locked && (() => {
              const [wx0, wy0, wx1, wy1] = subblockWorldBbox(selectedSb)
              const canResizeSelected = selectedSb.kind === 'subblock'
              const localPoly = getSubblockLocalPolygon(selectedSb)
              const worldPolyPts = localPoly.map(([u, v]) =>
                transformLocalToWorld(u, v, selectedSb.width, selectedSb.height, selectedSb.orient, selectedSb.llx, selectedSb.lly),
              )
              const isPolygonShape = localPoly.length > 4
              const showOuterHandles = canResizeSelected && tool === 'place'
              const showPolyHandles = canResizeSelected && (tool === 'polygon' || isPolygonShape)

              const mx = 0.5 * (wx0 + wx1)
              const my = 0.5 * (wy0 + wy1)
              const rawOuterHandles: { key: ResizeHandleKey; x: number; y: number; cursor: string }[] = showOuterHandles
                ? [
                    { key: 'nw', x: wx0, y: wy1, cursor: 'nwse-resize' },
                    { key: 'n', x: mx, y: wy1, cursor: 'ns-resize' },
                    { key: 'ne', x: wx1, y: wy1, cursor: 'nesw-resize' },
                    { key: 'e', x: wx1, y: my, cursor: 'ew-resize' },
                    { key: 'se', x: wx1, y: wy0, cursor: 'nwse-resize' },
                    { key: 's', x: mx, y: wy0, cursor: 'ns-resize' },
                    { key: 'sw', x: wx0, y: wy0, cursor: 'nesw-resize' },
                    { key: 'w', x: wx0, y: my, cursor: 'ew-resize' },
                  ]
                : []

              // Avoid placing an outer midpoint handle right on top of a polygon vertex
              const outerHandles = showPolyHandles
                ? rawOuterHandles.filter(h =>
                    h.key.length === 2 ||
                    !worldPolyPts.some(([px, py]) => Math.hypot(px - h.x, py - h.y) < 12 * invS),
                  )
                : rawOuterHandles

              const isOuterBboxCorner = (px: number, py: number) =>
                (Math.abs(px - wx0) < 0.5 || Math.abs(px - wx1) < 0.5) &&
                (Math.abs(py - wy0) < 0.5 || Math.abs(py - wy1) < 0.5)

              const vRadius = 5.4 * invS
              const barLenHalf = 10 * invS
              const barThick = 4.6 * invS

              return (
                <g>
                  {/* Selection outline */}
                  {tool === 'polygon' && canResizeSelected ? (
                    <polygon
                      points={pointsAttr(worldPolyPts, dieH)}
                      fill="none"
                      stroke="#0ea5e9"
                      strokeWidth={2.2 * invS}
                      pointerEvents="none"
                    />
                  ) : (() => {
                    const isDashedSel = !(canResizeSelected && !isPolygonShape)
                    const selPerim = 2 * ((wx1 - wx0) + (wy1 - wy0))
                    if (isDashedSel && selPerim * effScale > DASH_CLIP_THRESHOLD_PX) {
                      return renderClippedDashLines(
                        'sel-frame',
                        svgRectCorners(wx0, dieH - wy1, wx1, dieH - wy0),
                        true,
                        clipRect,
                        '#2563eb',
                        1.8 * invS,
                        5 * invS,
                        3 * invS,
                      )
                    }
                    return (
                      <rect
                        x={wx0}
                        y={dieH - wy1}
                        width={wx1 - wx0}
                        height={wy1 - wy0}
                        fill="none"
                        stroke="#2563eb"
                        strokeWidth={1.8 * invS}
                        strokeDasharray={isDashedSel ? `${5 * invS} ${3 * invS}` : undefined}
                        pointerEvents="none"
                      />
                    )
                  })()}

                  {/* Interactive Edge Hit-Targets (Right-click to add vertex/L-carve on ANY sub-block edge; drag in polygon mode) */}
                  {canResizeSelected && worldPolyPts
                    .map((wA, ei) => {
                      const nextIdx = (ei + 1) % worldPolyPts.length
                      const wB = worldPolyPts[nextIdx]
                      const edgeLen = Math.hypot(wB[0] - wA[0], wB[1] - wA[1])
                      const isCollinearSeg = isCollinearVertex(localPoly, ei) || isCollinearVertex(localPoly, nextIdx)
                      return { wA, wB, ei, edgeLen, isCollinearSeg }
                    })
                    // Render collinear pass-through segments & longer outer edges underneath shorter non-collinear inner/slit edges
                    .sort((a, b) => Number(b.isCollinearSeg) - Number(a.isCollinearSeg) || b.edgeLen - a.edgeLen)
                    .map(({ wA, wB, ei, edgeLen }) => {
                    const isWorldVert = Math.abs(wA[0] - wB[0]) <= Math.abs(wA[1] - wB[1])
                    const edgeLenPx = edgeLen * effScale
                    const midWx = 0.5 * (wA[0] + wB[0])
                    const midWy = 0.5 * (wA[1] + wB[1])
                    const isHov = hoveredEdgeIdx === ei
                    const collidesOuter = showOuterHandles && outerHandles.some(h => Math.hypot(h.x - midWx, h.y - midWy) < 14 * invS)
                    return (
                      <g key={`poly-edge-${ei}`}>
                        {/* Wide transparent hit target along full edge for right-click & drag */}
                        <line
                          data-poly-edge={ei}
                          x1={wA[0]}
                          y1={dieH - wA[1]}
                          x2={wB[0]}
                          y2={dieH - wB[1]}
                          stroke={isHov ? 'rgba(14,165,233,0.45)' : 'transparent'}
                          strokeWidth={11 * invS}
                          strokeLinecap="butt"
                          style={{ cursor: showPolyHandles ? (isWorldVert ? 'ew-resize' : 'ns-resize') : 'context-menu' }}
                          onPointerEnter={() => setHoveredEdgeIdx(ei)}
                          onPointerLeave={() => setHoveredEdgeIdx(prev => (prev === ei ? null : prev))}
                          onPointerDown={e => {
                            if (e.button === 2) {
                              e.stopPropagation()
                              return
                            }
                            if (showPolyHandles && e.button === 0) {
                              startDragPolyEdge(e, selectedSb, ei)
                            }
                          }}
                          onDoubleClick={e => {
                            e.stopPropagation()
                            const [wx, wy] = clientToWorld(e.clientX, e.clientY)
                            const [lu, lv] = transformWorldToLocal(wx, wy, selectedSb.width, selectedSb.height, selectedSb.orient, selectedSb.llx, selectedSb.lly)
                            handleInsertVertexAction(selectedSb, ei, lu, lv)
                          }}
                          onContextMenu={e => openEdgeContextMenu(e, selectedSb, ei)}
                        />
                        {/* Visible edge-push bar at midpoint when polygon handles active */}
                        {showPolyHandles && edgeLenPx >= 24 && !collidesOuter && (
                          <rect
                            data-poly-edge-handle={ei}
                            x={isWorldVert ? midWx - barThick * 0.5 : midWx - barLenHalf}
                            y={isWorldVert ? dieH - midWy - barLenHalf : dieH - midWy - barThick * 0.5}
                            width={isWorldVert ? barThick : barLenHalf * 2}
                            height={isWorldVert ? barLenHalf * 2 : barThick}
                            rx={2.2 * invS}
                            fill={isHov ? '#0284c7' : '#0ea5e9'}
                            stroke="#ffffff"
                            strokeWidth={1.3 * invS}
                            style={{ cursor: isWorldVert ? 'ew-resize' : 'ns-resize' }}
                            onPointerEnter={() => setHoveredEdgeIdx(ei)}
                            onPointerLeave={() => setHoveredEdgeIdx(prev => (prev === ei ? null : prev))}
                            onPointerDown={e => {
                              if (e.button === 2) {
                                e.stopPropagation()
                                return
                              }
                              startDragPolyEdge(e, selectedSb, ei)
                            }}
                            onContextMenu={e => openEdgeContextMenu(e, selectedSb, ei)}
                          />
                        )}
                      </g>
                    )
                  })}

                  {/* Outer 8-point bbox resize handles (in edit mode) */}
                  {outerHandles.map(h => (
                    <rect
                      key={h.key}
                      data-resize-handle={h.key}
                      x={h.x - handleHalf}
                      y={dieH - h.y - handleHalf}
                      width={handleHalf * 2}
                      height={handleHalf * 2}
                      rx={1.8 * invS}
                      fill="#ffffff"
                      stroke="#2563eb"
                      strokeWidth={1.8 * invS}
                      style={{ cursor: h.cursor }}
                      onPointerDown={e => startResizeSubblock(e, selectedSb, h.key)}
                    />
                  ))}

                  {/* Polygon Vertex Handles (draggable 2D corners & right-clickable to remove) */}
                  {showPolyHandles && (() => {
                    const items = worldPolyPts.map(([px, py], vi) => ({
                      px,
                      py,
                      vi,
                      isSplit: isCollinearVertex(localPoly, vi),
                    }))
                    const cornerPts = items.filter(it => !it.isSplit)
                    // Render split diamonds underneath real 90-degree corners and hide slit pass-through duplicates
                    const ordered = items
                      .filter(it =>
                        !it.isSplit ||
                        !cornerPts.some(c => Math.hypot(c.px - it.px, c.py - it.py) <= 0.5),
                      )
                      .sort((a, b) => Number(b.isSplit) - Number(a.isSplit))
                    return ordered.map(({ px, py, vi, isSplit }) => {
                      // In place mode, skip the 4 outer bbox corners (already have outer corner resize handles)
                      if (tool === 'place' && !isSplit && isOuterBboxCorner(px, py)) return null
                      const isReflexNotch = !isSplit && isReflexVertex(localPoly, vi)
                      if (isSplit) {
                        const d = vRadius * 1.15
                        const diamondPts = `${px},${dieH - py - d} ${px + d},${dieH - py} ${px},${dieH - py + d} ${px - d},${dieH - py}`
                        return (
                          <polygon
                            key={`poly-v-${vi}`}
                            data-poly-vertex={vi}
                            data-poly-vertex-split="1"
                            points={diamondPts}
                            fill="#f59e0b"
                            stroke="#ffffff"
                            strokeWidth={1.6 * invS}
                            style={{ cursor: 'context-menu' }}
                            onPointerDown={e => {
                              if (e.button === 2) e.stopPropagation()
                            }}
                            onContextMenu={e => openVertexContextMenu(e, selectedSb, vi)}
                          />
                        )
                      }
                      return (
                        <circle
                          key={`poly-v-${vi}`}
                          data-poly-vertex={vi}
                          data-poly-vertex-notch={isReflexNotch ? '1' : '0'}
                          cx={px}
                          cy={dieH - py}
                          r={isReflexNotch ? vRadius * 1.08 : vRadius * 0.92}
                          fill={isReflexNotch ? '#f59e0b' : '#ffffff'}
                          stroke={isReflexNotch ? '#ffffff' : '#0284c7'}
                          strokeWidth={1.8 * invS}
                          style={{ cursor: 'move' }}
                          onPointerDown={e => {
                            if (e.button === 2) {
                              e.stopPropagation()
                              return
                            }
                            startDragPolyVertex(e, selectedSb, vi)
                          }}
                          onContextMenu={e => openVertexContextMenu(e, selectedSb, vi)}
                        />
                      )
                    })
                  })()}
                </g>
              )
            })()}

            {/* Live Drag / Resize Utilization HUD */}
            {liveHud && liveHudSb && liveHudUtil && (() => {
              const hasOverflow = Boolean(liveHudMacroLayout && liveHudMacroLayout.overflowCount > 0)
              const uStr = hasOverflow && liveHudMacroLayout
                ? `매크로 ${liveHudMacroLayout.overflowCount}/${liveHudMacroLayout.totalCount}개 배치 불가!`
                : liveHudUtil.stdUtilPct !== null && liveHudUtil.stdUtilPct < 999
                  ? `Std ${liveHudUtil.stdUtilPct.toFixed(1)}% · Tot ${liveHudUtil.totalUtilPct?.toFixed(1) ?? '—'}%`
                  : 'Macro 면적 초과!'
              const statusNote = liveHud.note
                ? ` · ${liveHud.note}`
                : !hasOverflow && liveHudMacroLayout && !liveHudMacroLayout.isExactDb && liveHudMacroLayout.relocatedCount > 0
                  ? ` · 매크로 ${liveHudMacroLayout.totalCount}개 자동배치`
                  : ''
              const txt = `${liveHudSb.width.toFixed(0)} × ${liveHudSb.height.toFixed(0)} µm | ${uStr}${statusNote}`
              const wPx = Math.max(175, txt.length * 6.4 + 22)
              const hPx = 24
              const cx = liveHud.x
              const topY = dieH - liveHud.y - (hPx + 10) * invS
              const hudFill = hasOverflow
                ? '#dc2626'
                : liveHud.isAutoL
                  ? '#0284c7'
                  : liveHud.isClamped
                    ? '#d97706'
                    : utilSeverityColor(liveHudUtil.severity)
              return (
                <g pointerEvents="none" data-testid="top-live-hud" transform={`translate(${cx} ${topY}) scale(${invS})`}>
                  <rect
                    x={-wPx * 0.5}
                    y={0}
                    width={wPx}
                    height={hPx}
                    rx={5}
                    fill={hudFill}
                    stroke="#ffffff"
                    strokeWidth={1.4}
                  />
                  <text
                    x={0}
                    y={15.5}
                    textAnchor="middle"
                    fontSize={10}
                    fontWeight={700}
                    fill="#ffffff"
                  >
                    {txt}
                  </text>
                </g>
              )
            })()}
            {/* Shared EDA Measurement Rulers (same RulerOverlay as Macro Place) */}
            {(computedRulers.length > 0 || draftComputed || rulerSnapPreview) && (
              <g transform={`translate(0, ${dieH})`}>
                <RulerOverlay
                  computedRulers={computedRulers}
                  draftComputed={draftComputed}
                  rulerSnapPreview={rulerSnapPreview}
                  chopHover={null}
                  chopBox={null}
                  tool={tool === 'ruler' ? 'ruler' : tool === 'place' || tool === 'polygon' ? 'sandbox' : 'inspect'}
                  rulerSubMode="measure"
                  k={invS}
                  px={n => n * invS}
                  screen={(x, y) => `translate(${x} ${y}) scale(${invS})`}
                  commitRulers={onRulersChange}
                  clipRect={rulerClipRect}
                />
              </g>
            )}
          </g>
        </svg>

        <TopFloorplanHoverPopover popoverRef={popoverRef} data={hoverPopoverData} />

        {/* Right-click CAD Context Menu for Block Orient/Flip & Polygon Edge/Vertex Editing */}
        {contextMenu && (() => {
          const targetSb = plan.subblocks.find(s => s.inst_name === contextMenu.instName)
          if (!targetSb) return null
          const targetInsts = contextMenu.kind === 'block' && activeSelectionSet.has(targetSb.inst_name) && activeSelectionSet.size > 1
            ? Array.from(activeSelectionSet).filter(n => plan.subblocks.some(s => s.inst_name === n))
            : [targetSb.inst_name]
          const targetBlocks = targetInsts
            .map(n => plan.subblocks.find(s => s.inst_name === n))
            .filter((s): s is TopSubblockEntry => Boolean(s))
          const unlockedCount = targetBlocks.filter(s => !s.locked).length
          const allLocked = targetBlocks.length > 0 && targetBlocks.every(s => s.locked)
          const firstOri = targetBlocks[0]?.orient ?? targetSb.orient
          const sharedOrient = targetBlocks.every(s => s.orient === firstOri) ? firstOri : null
          const canOrientBlock = unlockedCount > 0
          const cornerLabel: Record<CornerKey, string> = {
            nw: '좌상(NW)',
            ne: '우상(NE)',
            se: '우하(SE)',
            sw: '좌하(SW)',
          }
          return (
            <div
              className="fp-top-context-menu"
              role="menu"
              aria-label={contextMenu.kind === 'block' ? `${targetSb.inst_name} 방향·편집 메뉴` : '폴리곤 편집 메뉴'}
              data-testid="top-polygon-context-menu"
              style={{ left: contextMenu.x, top: contextMenu.y }}
              onClick={e => e.stopPropagation()}
              onContextMenu={e => e.preventDefault()}
            >
              <div className="fp-top-ctx-header">
                <strong title={targetSb.inst_name}>{targetSb.inst_name}</strong>
                <span>
                  {contextMenu.kind === 'block'
                    ? `${targetInsts.length > 1 ? `${targetInsts.length}개 선택 · ` : ''}${targetSb.kind === 'macro' ? 'Macro' : 'Sub-block'} · ${targetSb.orient} (${DEF_TO_ICC2[targetSb.orient]})`
                    : contextMenu.kind === 'edge'
                      ? '변 편집'
                      : contextMenu.isCollinear
                        ? '분할 꼭짓점'
                        : '코너 꼭짓점'}
                </span>
              </div>
              {contextMenu.kind === 'block' && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-top-ctx-item"
                    disabled={!canOrientBlock}
                    onClick={() => {
                      orientTargetBlocks(targetInsts, 'rotate_cw')
                      setContextMenu(null)
                    }}
                  >
                    <RotateCw size={13} />
                    <span className="fp-top-ctx-label">시계 방향 90° 회전</span>
                    <span className="fp-top-ctx-hint">{canOrientBlock ? 'CW · R' : '잠금됨'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-top-ctx-item"
                    disabled={!canOrientBlock}
                    onClick={() => {
                      orientTargetBlocks(targetInsts, 'rotate_90')
                      setContextMenu(null)
                    }}
                  >
                    <RotateCcw size={13} />
                    <span className="fp-top-ctx-label">반시계 방향 90° 회전</span>
                    <span className="fp-top-ctx-hint">{canOrientBlock ? 'CCW' : '잠금됨'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-top-ctx-item"
                    disabled={!canOrientBlock}
                    onClick={() => {
                      orientTargetBlocks(targetInsts, 'rotate_180')
                      setContextMenu(null)
                    }}
                  >
                    <RefreshCw size={13} />
                    <span className="fp-top-ctx-label">180° 회전</span>
                    <span className="fp-top-ctx-hint">{canOrientBlock ? 'R180' : '잠금됨'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-top-ctx-item"
                    disabled={!canOrientBlock}
                    onClick={() => {
                      orientTargetBlocks(targetInsts, 'flip_x')
                      setContextMenu(null)
                    }}
                  >
                    <FlipHorizontal2 size={13} />
                    <span className="fp-top-ctx-label">좌우 반전 (Flip X)</span>
                    <span className="fp-top-ctx-hint">{canOrientBlock ? 'MY' : '잠금됨'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-top-ctx-item"
                    disabled={!canOrientBlock}
                    onClick={() => {
                      orientTargetBlocks(targetInsts, 'flip_y')
                      setContextMenu(null)
                    }}
                  >
                    <FlipVertical2 size={13} />
                    <span className="fp-top-ctx-label">상하 반전 (Flip Y)</span>
                    <span className="fp-top-ctx-hint">{canOrientBlock ? 'MX' : '잠금됨'}</span>
                  </button>
                  <div className="fp-top-ctx-orient-grid" role="group" aria-label="방향 직접 선택">
                    {ALL_ORIENTS.map(ori => {
                      const isCur = sharedOrient === ori
                      return (
                        <button
                          key={ori}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isCur}
                          className={`fp-top-ctx-orient-btn${isCur ? ' is-active' : ''}`}
                          disabled={!canOrientBlock}
                          title={`${ori} (${DEF_TO_ICC2[ori]})`}
                          onClick={() => {
                            orientTargetBlocks(targetInsts, 'set', ori)
                            setContextMenu(null)
                          }}
                        >
                          <strong>{ori}</strong>
                          <span>{DEF_TO_ICC2[ori]}</span>
                        </button>
                      )
                    })}
                  </div>
                  <div className="fp-top-ctx-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-top-ctx-item"
                    onClick={() => {
                      toggleLockTargetBlocks(targetInsts)
                      setContextMenu(null)
                    }}
                  >
                    {allLocked ? <Unlock size={13} /> : <Lock size={13} />}
                    <span className="fp-top-ctx-label">{allLocked ? '위치 잠금 해제' : '위치 잠금'}</span>
                    <span className="fp-top-ctx-hint">{allLocked ? 'LOCKED' : 'UNLOCKED'}</span>
                  </button>
                </>
              )}
              {contextMenu.kind === 'edge' && contextMenu.edgeIndex !== undefined && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-top-ctx-item"
                    onClick={() => {
                      handleInsertVertexAction(
                        targetSb,
                        contextMenu.edgeIndex!,
                        contextMenu.clickLocalU ?? 0,
                        contextMenu.clickLocalV ?? 0,
                      )
                      setContextMenu(null)
                    }}
                  >
                    <Plus size={13} />
                    <span>여기에 꼭짓점 추가 (변 분할)</span>
                  </button>
                  {contextMenu.suggestedCorner && (
                    <button
                      type="button"
                      role="menuitem"
                      className="fp-top-ctx-item"
                      onClick={() => {
                        handleCarveCornerAction(targetSb, contextMenu.suggestedCorner!)
                        setContextMenu(null)
                      }}
                    >
                      <Scissors size={13} />
                      <span>{cornerLabel[localCornerToWorldCorner(contextMenu.suggestedCorner, targetSb.orient)]} 코너 L자 깎기</span>
                    </button>
                  )}
                </>
              )}
              {contextMenu.kind === 'vertex' && contextMenu.vertexIndex !== undefined && (
                <button
                  type="button"
                  role="menuitem"
                  className="fp-top-ctx-item is-danger"
                  disabled={!contextMenu.canRemoveVertex}
                  title={contextMenu.canRemoveVertex ? '선택한 꼭짓점을 제거하고 인접 변을 합칩니다' : '사각형(4개 꼭짓점) 이하로는 제거할 수 없습니다'}
                  onClick={() => {
                    handleRemoveVertexAction(targetSb, contextMenu.vertexIndex!)
                    setContextMenu(null)
                  }}
                >
                  <Trash2 size={13} />
                  <span>{contextMenu.isCollinear ? '분할 꼭짓점 제거' : '꼭짓점 제거 (계단 합치기)'}</span>
                </button>
              )}
              {contextMenu.isPolygon && (
                <>
                  <div className="fp-top-ctx-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="fp-top-ctx-item"
                    onClick={() => {
                      handleResetRectAction(targetSb)
                      setContextMenu(null)
                    }}
                  >
                    <Square size={13} />
                    <span>직사각형으로 복원</span>
                  </button>
                </>
              )}
            </div>
          )
        })()}

        {/* Shared Floorplan Status Bar (same layout & classes as Macro Place) */}
      </div>
      <TopFloorplanCanvasFooter
        tool={tool}
        readoutRef={readoutRef}
        dieW={dieW}
        dieH={dieH}
        zoom={zoom}
      />
    </div>
  )
}
